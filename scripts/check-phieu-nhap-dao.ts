/**
 * Bộ soát PHIẾU NHẬP — tạo / xác nhận nháp / huỷ / xoá / trả tiền NCC (03/12/2026).
 *   npx tsx scripts/check-phieu-nhap-dao.ts
 *
 * Lỗi đã sửa mà bộ này canh:
 *  · XOÁ phiếu đã nhập kho trừ tồn KẸP Ở 0 ⇒ mã đang âm 557 mà xoá phiếu 10 cái thì tồn về 0 = CỘNG 557 cái ma;
 *    không đảo bút toán IMP-/IMPPAY-; không xét phiếu đã trả hàng / đã trả tiền NCC.
 *  · HUỶ phiếu đã nhập kho bị từ chối («Only drafts…») trong khi màn phiếu trùng bảo «huỷ sẽ trừ lại tồn + đảo bút toán».
 *  · XÁC NHẬN nháp không ghi bút toán, ghi tồn từng lệnh rời (gãy giữa chừng ⇒ kẹt 'processing').
 *  · Dòng tặng 0đ (chiết khấu 100%) bị tính lại thành SL × giá ⇒ nợ NCC + giá vốn ma.
 *  · Hạn trả gõ tay lưu 07:00 sáng VN ⇒ so ngày lệch một ngày.
 *  · Nháp ghi trả tiền NCC được ⇒ lúc xác nhận ghi chi lần hai (IMPPAY-).
 * Mỗi nhóm có ca PHẢI LÀM và ca PHẢI ĐỨNG YÊN (không ghi gì).
 *
 * Không DB: lấy đúng các bước của tuyến trong router, bỏ authMiddleware (gắn sẵn req.user), chạy handler thật với
 * storePrisma giả CÓ TRẠNG THÁI (tồn, kho main, thẻ kho, bút toán). Prisma giả trả đúng theo `select`.
 */
import importRouter, { thanhTienDong, hanTraGoTay } from '../src/routes/importReceipts'
import poRouter from '../src/routes/purchaseOrders'
import { tinhHanTraTheoQuyTac } from '../src/lib/dieuKhoanThanhToan'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const cacBuoc = (method: string, duong: string, router: any = importRouter): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

const sao = <T>(x: T): T => (x == null ? x : structuredClone(x))
const chon = (o: any, select?: any) => (o && select ? Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, o[k]])) : o)
const apDuLieu = (dich: any, data: any) => {
    for (const [k, v] of Object.entries(data || {})) {
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            if ('increment' in (v as any)) dich[k] = (Number(dich[k]) || 0) + Number((v as any).increment)
            else if ('decrement' in (v as any)) dich[k] = (Number(dich[k]) || 0) - Number((v as any).decrement)
        } else dich[k] = v
    }
}

interface TuyChon {
    phuongPhap?: 'fixed' | 'average'
    businessType?: string
    khoaSo?: string              // ngày khoá sổ 'YYYY-MM-DD'
    demChi?: number | 'loi'      // expense.count (phiếu chi trả NCC sau khi lập)
    tranhGianh?: boolean         // updateMany của phiếu trả count 0
    loiGhiSoDao?: boolean        // journalEntry.create hỏng với bút toán VOID-
    loiGhiSoNhap?: boolean       // journalEntry.create hỏng với bút toán IMP-
}

function taoTheGioi(phieu: any, sanPham: any[], soCu: any[] = [], tc: TuyChon = {}, donDat: any = null) {
    const w = {
        phieu: sao(phieu) as any,
        don: sao(donDat) as any,
        sp: new Map<string, any>(sanPham.map(s => [s.id, { ...s }])),
        kho: new Map<string, number>(sanPham.map(s => [s.id, Number(s.stock) || 0])),   // kho main = Product.stock lúc đầu
        the: [] as any[], theXoa: 0, so: [...soCu] as any[], chi: [] as any[], nhatKy: [] as any[], goi: [] as string[],
    }
    const khopPhieu = (where: any) => !!w.phieu && (!where?.id || where.id === w.phieu.id) && (!where?.status || where.status === w.phieu.status)
    const mau: Record<string, Record<string, (a?: any) => any>> = {
        importReceipt: {
            findUnique: (a: any) => (w.phieu && a.where.id === w.phieu.id ? sao(w.phieu) : null),
            findMany: () => (w.phieu ? [sao(w.phieu)] : []),
            findFirst: () => null,
            updateMany: (a: any) => {
                if (tc.tranhGianh || !khopPhieu(a.where)) return { count: 0 }
                if ('paidAmount' in (a.where || {}) && a.where.paidAmount !== w.phieu.paidAmount) return { count: 0 }
                apDuLieu(w.phieu, a.data); return { count: 1 }
            },
            update: (a: any) => { apDuLieu(w.phieu, a.data); return sao(w.phieu) },
            delete: () => { const cu = w.phieu; w.phieu = null; return cu },
            deleteMany: (a: any) => { if (!khopPhieu(a.where)) return { count: 0 }; w.phieu = null; return { count: 1 } },
            create: (a: any) => {
                const { items, ...d } = a.data
                w.phieu = {
                    id: 'r-moi', createdAt: new Date(), updatedAt: new Date(), ...d,
                    items: (items?.create || []).map((it: any, i: number) => ({ id: `it${i + 1}`, receiptId: 'r-moi', returnedQuantity: 0, discount: 0, ...it })),
                }
                return sao(w.phieu)
            },
        },
        purchaseOrder: {
            findFirst: () => sao(w.don),
            findUnique: () => sao(w.don),
            updateMany: (a: any) => {
                if (tc.tranhGianh || !w.don || (a.where?.status && a.where.status !== w.don.status)) return { count: 0 }
                apDuLieu(w.don, a.data); return { count: 1 }
            },
        },
        importReceiptItem: {
            update: (a: any) => { const it = w.phieu?.items.find((x: any) => x.id === a.where.id); if (it) apDuLieu(it, a.data); return it },
        },
        product: {
            findUnique: (a: any) => chon(w.sp.get(a.where.id) ?? null, a.select),
            findFirst: (a: any) => {
                const sku = a?.where?.sku?.equals, ten = a?.where?.name?.equals
                const s2 = [...w.sp.values()].find(x => (sku && String(x.sku).toLowerCase() === String(sku).toLowerCase()) || (ten && String(x.name).toLowerCase() === String(ten).toLowerCase()))
                return chon(s2 ?? null, a?.select)
            },
            findMany: (a: any) => [...w.sp.values()].filter(s => !a?.where?.id?.in || a.where.id.in.includes(s.id)).map(s => chon({ mergedIntoId: null, mergedRate: null, baseUnit: 'Cái', ...s }, a?.select)),
            update: (a: any) => {
                const s = w.sp.get(a.where.id)
                if (!s) { const e: any = new Error('Record to update not found.'); e.code = 'P2025'; throw e }
                apDuLieu(s, a.data); return chon({ ...s }, a.select)
            },
        },
        branch: { findFirst: () => null, findUnique: () => null },
        warehouse: { findFirst: () => ({ id: 'w1', type: 'main', isDefault: true, branchId: null }), create: () => ({ id: 'w1' }) },
        warehouseStock: {
            upsert: (a: any) => {
                const pid = a.where.warehouseId_productId.productId
                const delta = Number(a.update?.quantity?.increment ?? 0)
                w.kho.set(pid, (w.kho.get(pid) ?? 0) + delta)
                return {}
            },
            findUnique: () => null, update: () => ({}),
        },
        inventoryTransaction: {
            create: (a: any) => { w.the.push(a.data); return a.data },
            deleteMany: () => { w.theXoa++; return { count: 1 } },
            findMany: () => [],
        },
        storeSettings: { findFirst: () => ({ businessType: tc.businessType || 'company', costPriceMethod: tc.phuongPhap || 'fixed' }) },
        user: { findUnique: () => ({ id: 'u1', name: 'Thủ Kho' }) },
        journalEntry: {
            create: (a: any) => {
                const ref = String(a.data.reference || '')
                if (tc.loiGhiSoDao && ref.startsWith('VOID-')) throw new Error('mất kết nối')
                if (tc.loiGhiSoNhap && ref.startsWith('IMP-')) throw new Error('mất kết nối')
                if (w.so.some(b => b.reference === ref)) { const e: any = new Error('Unique constraint failed'); e.code = 'P2002'; throw e }
                w.so.push(a.data); return { id: `je${w.so.length}` }
            },
            findMany: (a: any) => w.so.filter(b => !a?.where?.reference?.in || a.where.reference.in.includes(b.reference)),
            count: (a: any) => w.so.filter(b => b.reference === a?.where?.reference).length,
        },
        periodLock: {
            findFirst: () => (tc.khoaSo ? { lockDate: tc.khoaSo, periodType: 'month', isActive: true, branchId: null, createdAt: new Date() } : null),
        },
        expense: {
            count: () => { if (tc.demChi === 'loi') throw new Error('bảng Expense đọc hỏng'); return Number(tc.demChi) || 0 },
            create: (a: any) => { const e = { id: `e${w.chi.length + 1}`, ...a.data }; w.chi.push(e); return e },
        },
        auditLog: { count: () => 0, create: (a: any) => { w.nhatKy.push(a.data); return {} } },
        bankAccount: { findUnique: () => null },
        webhookEndpoint: { findMany: () => [] },
        supplier: { findUnique: () => null, findMany: () => [] },
    }
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === '$executeRawUnsafe') return async () => 0
            if (model === '$queryRawUnsafe') return async (sql: string) => (/is_called/.test(sql) ? [{ is_called: true }] : [{ n: 7, nextval: 7 }])
            if (model === '$transaction') return async (fn: any) => { w.goi.push('$transaction'); return typeof fn === 'function' ? fn(prisma) : Promise.all(fn) }
            if (model === 'then') return undefined
            return new Proxy({}, {
                get: (_f, fn: string) => async (a?: any) => {
                    w.goi.push(`${model}.${fn}`)
                    const f = mau[model]?.[fn]
                    return f ? f(a) : null
                },
            })
        },
    })
    return { prisma, w }
}

async function goi(method: 'put' | 'delete' | 'post', duong: string, the: ReturnType<typeof taoTheGioi>, body: any = {}, id = 'r1', router: any = importRouter) {
    const buoc = cacBuoc(method, duong, router)
    if (!buoc.length) throw new Error(`không thấy tuyến ${method} ${duong}`)
    const req: any = {
        params: { id }, body, query: {}, headers: {}, method: method.toUpperCase(), originalUrl: `/api/import-receipts${duong}`,
        storePrisma: the.prisma, user: { userId: 'u1', email: 'kho@vi.du', role: 'admin', storeSchema: 'store_thu' },
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma, than: res.than }
}

const daGhiGi = (g: string[]) => g.some(x => /^(product\.update|warehouseStock\.upsert|inventoryTransaction\.(create|deleteMany)|journalEntry\.create|importReceipt\.(update|updateMany|delete|deleteMany|create)|expense\.create|purchaseOrder\.(update|updateMany))$/.test(x))

const phieuMau = (sua: any = {}) => ({
    id: 'r1', code: 'NH-20261110-001', branchId: null, supplierId: 'ncc1', supplierName: 'NCC Thử Nghiệm',
    status: 'completed', totalCost: 1_500_000, totalItems: 10, paidAmount: 0, paymentStatus: 'unpaid',
    vatAmount: 0, shippingFee: 0, importTax: 0, otherFees: 0, totalDiscount: 0,
    transactionDate: new Date('2026-11-10T03:00:00Z'), createdAt: new Date('2026-11-10T03:00:00Z'), updatedAt: new Date('2026-11-10T03:00:00Z'),
    items: [{ id: 'it1', receiptId: 'r1', productId: 'p1', productName: 'Hàng A', productSku: 'A1', quantity: 10, returnedQuantity: 0, costPrice: 150_000, discount: 0, total: 1_500_000 }],
    ...sua,
})
const btNhap = (code = 'NH-20261110-001', tien = 1_500_000) => ({ reference: `IMP-${code}`, debitAccount: '156', debitAccountName: 'Hàng hóa', creditAccount: '331', creditAccountName: 'Phải trả người bán', amount: tien, description: `Nhập hàng ${code}` })

async function main() {
    console.log('\n▶ Thành tiền dòng + hạn gõ tay')
    dung('total > 0 ⇒ lấy total', thanhTienDong({ quantity: 3, costPrice: 100, total: 290 }) === 290)
    dung('dòng tặng: total 0 + chiết khấu ≥ giá gốc ⇒ 0 (không tính lại SL × giá)', thanhTienDong({ quantity: 2, costPrice: 50_000, total: 0, discount: 100_000 }) === 0)
    dung('total 0 KHÔNG kèm chiết khấu (client cũ chưa tính) ⇒ vẫn SL × giá', thanhTienDong({ quantity: 2, costPrice: 50_000, total: 0 }) === 100_000)
    dung('không gửi total ⇒ SL × giá', thanhTienDong({ quantity: 4, costPrice: 25 }) === 100)
    dung('total âm ⇒ SL × giá', thanhTienDong({ quantity: 1, costPrice: 10, total: -5 }) === 10)
    const han = hanTraGoTay('2026-12-05')
    dung('hạn gõ tay 2026-12-05 ⇒ 00:00 giờ VN (17:00Z hôm trước)', han?.toISOString() === '2026-12-04T17:00:00.000Z', han?.toISOString())
    dung('hạn trống / rác ⇒ null', hanTraGoTay('') === null && hanTraGoTay('abc') === null && hanTraGoTay(null) === null)
    const hanCu = tinhHanTraTheoQuyTac(new Date('2026-11-01'), new Date('2026-12-05T00:00:00Z'), null)
    dung('hạn CŨ lưu 07:00 VN ⇒ đọc ra 00:00 VN cùng ngày', hanCu?.toISOString() === '2026-12-04T17:00:00.000Z', hanCu?.toISOString())

    console.log('\n▶ XOÁ phiếu đã nhập kho')
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: -557, costPrice: 150_000 }], [btNhap()])
        const r = await goi('delete', '/:id', t)
        dung('200', r.ma === 200, r)
        dung('tồn −557 trừ 10 ⇒ −567 (KHÔNG kẹp về 0 = không cộng 557 cái ma)', t.w.sp.get('p1').stock === -567, t.w.sp.get('p1').stock)
        dung('kho main trừ cùng 10 (bất biến kho main = Product.stock)', t.w.kho.get('p1') === -567, t.w.kho.get('p1'))
        dung('đã xoá dòng thẻ kho nhập của phiếu', t.w.theXoa === 1)
        dung('đảo bút toán IMP- (VOID-IMP-…)', t.w.so.some(b => b.reference === 'VOID-IMP-NH-20261110-001' && b.debitAccount === '331' && b.creditAccount === '156'))
        dung('phiếu không còn', t.w.phieu === null)
        dung('không cảnh báo sổ', r.than?.canhBaoSo == null, r.than)
        dung('ghi nhật ký delete_import_receipt', t.w.nhatKy.some(x => x.action === 'delete_import_receipt'))
    }
    {
        const t = taoTheGioi(phieuMau({ paidAmount: 1_500_000, paymentStatus: 'paid' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }],
            [btNhap(), { reference: 'IMPPAY-NH-20261110-001', debitAccount: '331', creditAccount: '1111', amount: 1_500_000 }])
        const r = await goi('delete', '/:id', t)
        dung('trả ngay lúc lập (IMPPAY-) ⇒ vẫn xoá được, đảo cả IMPPAY-', r.ma === 200 && t.w.so.some(b => b.reference === 'VOID-IMPPAY-NH-20261110-001'), r)
        dung('tồn 40 − 10 = 30', t.w.sp.get('p1').stock === 30)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'partial_return', items: [{ ...phieuMau().items[0], returnedQuantity: 3 }] }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }], [btNhap()])
        const r = await goi('delete', '/:id', t)
        dung('đã trả hàng NCC ⇒ 409', r.ma === 409, r)
        dung('… và KHÔNG ghi gì', !daGhiGi(t.w.goi) && t.w.sp.get('p1').stock === 40, t.w.goi)
    }
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }], [btNhap()], { demChi: 1 })
        const r = await goi('delete', '/:id', t)
        dung('đã có phiếu chi trả NCC sau khi lập ⇒ 409', r.ma === 409 && /trả tiền NCC/.test(r.than?.error || ''), r)
        dung('… và KHÔNG ghi gì', !daGhiGi(t.w.goi) && t.w.sp.get('p1').stock === 40)
    }
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }], [btNhap()], { demChi: 'loi' })
        const r = await goi('delete', '/:id', t)
        dung('đọc hỏng lịch sử trả ⇒ 500, KHÔNG coi như chưa trả', r.ma === 500, r)
        dung('… và KHÔNG ghi gì', !daGhiGi(t.w.goi) && t.w.sp.get('p1').stock === 40)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'processing' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }])
        const r = await goi('delete', '/:id', t)
        dung('phiếu đang xác nhận ⇒ 409, không ghi', r.ma === 409 && !daGhiGi(t.w.goi), r)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }])
        const r = await goi('delete', '/:id', t)
        dung('xoá nháp ⇒ 200, xoá phiếu', r.ma === 200 && t.w.phieu === null, r)
        dung('… KHÔNG đụng tồn/thẻ kho/sổ', t.w.sp.get('p1').stock === 40 && t.w.theXoa === 0 && t.w.so.length === 0)
    }
    {
        const t = taoTheGioi(null, [])
        const r = await goi('delete', '/:id', t)
        dung('phiếu đã xoá trước đó (bấm 2 lần) ⇒ 200 daXoaTruoc, không báo lỗi', r.ma === 200 && r.than?.daXoaTruoc === true, r)
    }
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 40, costPrice: 150_000 }], [btNhap()], { tranhGianh: true })
        const r = await goi('delete', '/:id', t)
        dung('hai người cùng xoá ⇒ người sau 409, tồn KHÔNG trừ hai lần', r.ma === 409 && t.w.sp.get('p1').stock === 40, r)
    }

    console.log('\n▶ HUỶ phiếu')
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 25, costPrice: 150_000 }], [btNhap()])
        const r = await goi('put', '/:id/cancel', t)
        dung('huỷ phiếu đã nhập kho ⇒ 200 (trước đây «Only drafts can be cancelled»)', r.ma === 200, r)
        dung('tồn 25 − 10 = 15, kho main theo', t.w.sp.get('p1').stock === 15 && t.w.kho.get('p1') === 15)
        dung('phiếu CÒN, trạng thái cancelled', t.w.phieu?.status === 'cancelled')
        dung('đảo bút toán IMP-', t.w.so.some(b => b.reference === 'VOID-IMP-NH-20261110-001'))
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 25, costPrice: 150_000 }])
        const r = await goi('put', '/:id/cancel', t)
        dung('huỷ nháp ⇒ cancelled, KHÔNG đụng tồn/sổ', r.ma === 200 && t.w.phieu?.status === 'cancelled' && t.w.sp.get('p1').stock === 25 && t.w.so.length === 0, r)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'cancelled' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 25, costPrice: 150_000 }])
        const r = await goi('put', '/:id/cancel', t)
        dung('huỷ phiếu đã huỷ ⇒ 409, không trừ tồn lần hai', r.ma === 409 && t.w.sp.get('p1').stock === 25, r)
    }
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 25, costPrice: 150_000 }], [btNhap()], { loiGhiSoDao: true })
        const r = await goi('put', '/:id/cancel', t)
        dung('đảo bút toán hỏng ⇒ vẫn huỷ + trừ tồn, NHƯNG trả canhBaoSo nêu ref thiếu', r.ma === 200 && t.w.sp.get('p1').stock === 15 && /IMP-NH-20261110-001/.test(r.than?.data?.canhBaoSo || ''), r.than)
    }

    console.log('\n▶ Giá vốn bình quân khi đảo')
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 30, costPrice: 120 }], [], { phuongPhap: 'average' })
        t.w.phieu.items[0].costPrice = 150
        await goi('put', '/:id/cancel', t)
        dung('30 @120 rút 10 @150 ⇒ 20 @105', t.w.sp.get('p1').costPrice === 105, t.w.sp.get('p1').costPrice)
    }
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 12, costPrice: 100 }], [], { phuongPhap: 'average' })
        t.w.phieu.items[0].costPrice = 150
        await goi('put', '/:id/cancel', t)
        dung('bình quân ra số âm ⇒ GIỮ giá cũ 100 (bản cũ kẹp về 0đ)', t.w.sp.get('p1').costPrice === 100, t.w.sp.get('p1').costPrice)
    }
    {
        const t = taoTheGioi(phieuMau(), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: -5, costPrice: 100 }], [], { phuongPhap: 'average' })
        await goi('put', '/:id/cancel', t)
        dung('tồn âm ⇒ không tính lại bình quân', t.w.sp.get('p1').costPrice === 100 && t.w.sp.get('p1').stock === -15)
    }

    console.log('\n▶ XÁC NHẬN nháp (nhập kho)')
    {
        const nhap = phieuMau({ status: 'draft', paidAmount: 500_000, paymentStatus: 'partial', items: [
            { id: 'it1', receiptId: 'r1', productId: 'p1', productName: 'Hàng A', productSku: 'A1', quantity: 10, returnedQuantity: 0, costPrice: 150_000, discount: 0, total: 1_500_000 },
            { id: 'it2', receiptId: 'r1', productId: 'p2', productName: 'Hàng tặng', productSku: 'B1', quantity: 2, returnedQuantity: 0, costPrice: 20_000, discount: 40_000, total: 0 },
        ] })
        const t = taoTheGioi(nhap, [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 3, costPrice: 140_000 }, { id: 'p2', sku: 'B1', name: 'Hàng tặng', stock: 0, costPrice: 0 }])
        const r = await goi('put', '/:id/complete', t)
        dung('200', r.ma === 200, r)
        dung('tồn cộng đúng: A 3+10, tặng 0+2; kho main theo', t.w.sp.get('p1').stock === 13 && t.w.sp.get('p2').stock === 2 && t.w.kho.get('p1') === 13 && t.w.kho.get('p2') === 2)
        dung('trạng thái completed', t.w.phieu.status === 'completed')
        dung('thẻ kho 2 dòng nhập', t.w.the.filter(x => x.type === 'import').length === 2)
        dung('ghi sổ IMP- (Nợ 156 / Có 331) — trước đây xác nhận nháp KHÔNG ghi', t.w.so.some(b => b.reference === 'IMP-NH-20261110-001' && b.debitAccount === '156' && b.creditAccount === '331' && b.amount === 1_500_000), t.w.so)
        dung('ghi IMPPAY- đúng phần trả lúc lập (500.000)', t.w.so.some(b => b.reference === 'IMPPAY-NH-20261110-001' && b.amount === 500_000))
        dung('chạy trong transaction', t.w.goi.includes('$transaction'))
        dung('không cảnh báo sổ', r.than?.data?.canhBaoSo == null, r.than?.data?.canhBaoSo)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 3, costPrice: 140_000 }], [], { khoaSo: '2026-11-30' })
        const r = await goi('put', '/:id/complete', t)
        dung('kỳ đã khoá sổ ⇒ vẫn nhập kho (hàng đã về) NHƯNG nói rõ chưa ghi sổ', r.ma === 200 && t.w.sp.get('p1').stock === 13 && /khóa sổ|khoá sổ/i.test(r.than?.data?.canhBaoSo || ''), r.than?.data?.canhBaoSo)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 3, costPrice: 140_000 }], [], { loiGhiSoNhap: true })
        const r = await goi('put', '/:id/complete', t)
        dung('bút toán nhập lưu hỏng (bị nuốt bên trong) ⇒ ĐẾM LẠI và cảnh báo', r.ma === 200 && /CHƯA ghi được sổ/.test(r.than?.data?.canhBaoSo || ''), r.than?.data?.canhBaoSo)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'completed' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 3, costPrice: 140_000 }])
        const r = await goi('put', '/:id/complete', t)
        dung('xác nhận phiếu đã nhập kho ⇒ 409 tiếng Việt, không cộng tồn lần hai', r.ma === 409 && /nhập kho rồi/.test(r.than?.error || '') && t.w.sp.get('p1').stock === 3, r)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 3, costPrice: 140_000 }], [], { tranhGianh: true })
        const r = await goi('put', '/:id/complete', t)
        dung('hai lượt bấm cùng lúc ⇒ lượt sau 409, KHÔNG cộng tồn', r.ma === 409 && t.w.sp.get('p1').stock === 3 && t.w.so.length === 0, r)
    }

    console.log('\n▶ Trả tiền NCC trên nháp')
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [])
        const r = await goi('put', '/:id/pay', t, { amount: 100_000, paidBy: 'cash' })
        dung('PUT /pay trên nháp ⇒ 400 «còn là nháp», không phiếu chi', r.ma === 400 && /nháp/.test(r.than?.error || '') && t.w.chi.length === 0 && !daGhiGi(t.w.goi), r)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'draft' }), [])
        const r = await goi('post', '/tra-nhom', t, { receiptIds: ['r1'], paidBy: 'cash' })
        dung('POST /tra-nhom có nháp ⇒ 400 «còn là nháp», không phiếu chi', r.ma === 400 && /nháp/.test(r.than?.error || '') && t.w.chi.length === 0 && !daGhiGi(t.w.goi), r)
    }
    {
        const t = taoTheGioi(phieuMau({ status: 'completed' }), [])
        const r = await goi('put', '/:id/pay', t, { amount: 100_000, paidBy: 'cash' })
        dung('PUT /pay trên phiếu đã nhập kho ⇒ 200 + phiếu chi', r.ma === 200 && t.w.chi.length === 1 && r.than?.data?.canhBaoSo == null, r.than)
    }

    console.log('\n▶ TẠO phiếu nhập kho ngay')
    {
        const t = taoTheGioi(null, [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 5, costPrice: 100_000 }, { id: 'p2', sku: 'B1', name: 'Hàng tặng', stock: 0, costPrice: 0 }])
        const r = await goi('post', '/', t, {
            status: 'completed', supplierName: 'NCC Thử Nghiệm', importDate: '2026-12-01', dueDate: '2026-12-25',
            items: [
                { productId: 'p1', productName: 'Hàng A', productSku: 'A1', quantity: 4, costPrice: 120_000, discount: 0, total: 480_000 },
                { productId: 'p2', productName: 'Hàng tặng', productSku: 'B1', quantity: 2, costPrice: 30_000, discount: 60_000, total: 0 },
            ],
        })
        dung('201', r.ma === 201, r)
        dung('tổng tiền 480.000 (dòng tặng 0đ, không thành 60.000)', t.w.phieu?.totalCost === 480_000, t.w.phieu?.totalCost)
        dung('lưu chiết khấu dòng', t.w.phieu?.items?.[1]?.discount === 60_000)
        dung('tồn cộng: 5+4, 0+2; kho main theo', t.w.sp.get('p1').stock === 9 && t.w.sp.get('p2').stock === 2 && t.w.kho.get('p1') === 9 && t.w.kho.get('p2') === 2)
        dung('hạn gõ tay lưu 00:00 giờ VN', new Date(t.w.phieu?.dueDate).toISOString() === '2026-12-24T17:00:00.000Z', t.w.phieu?.dueDate)
        dung('mã NH- theo ngày VN', /^NH-\d{8}-/.test(t.w.phieu?.code || ''), t.w.phieu?.code)
        dung('phiếu + tồn trong MỘT transaction', t.w.goi.indexOf('$transaction') > -1 && t.w.goi.indexOf('$transaction') < t.w.goi.indexOf('importReceipt.create'))
        dung('ghi sổ IMP- 480.000, không cảnh báo', t.w.so.some(b => String(b.reference).startsWith('IMP-NH-') && b.amount === 480_000) && r.than?.data?.canhBaoSo == null, r.than?.data?.canhBaoSo)
    }
    {
        const t = taoTheGioi(null, [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 5, costPrice: 100_000 }])
        const r = await goi('post', '/', t, { status: 'draft', items: [{ productId: 'p1', productName: 'Hàng A', productSku: 'A1', quantity: 4, costPrice: 120_000, total: 480_000 }] })
        dung('tạo NHÁP ⇒ 201, KHÔNG đụng tồn, KHÔNG ghi sổ', r.ma === 201 && t.w.sp.get('p1').stock === 5 && t.w.so.length === 0, r)
    }

    console.log('\n▶ NHẬN HÀNG đơn đặt NCC ⇒ lập phiếu nhập thật')
    const donMau = (sua: any = {}) => ({
        id: 'po1', code: 'PO-0001', supplierId: 'ncc1', supplierName: 'NCC Thử Nghiệm', status: 'checking', totalAmount: 700_000, branchId: null,
        items: [{ id: 'pi1', productName: 'Hàng A', sku: 'a1', quantity: 5, unitPrice: 100_000 }, { id: 'pi2', productName: 'Hàng B', sku: null, quantity: 2, unitPrice: 100_000 }],
        ...sua,
    })
    {
        const t = taoTheGioi(null, [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 1, costPrice: 90_000 }, { id: 'p2', sku: 'B1', name: 'Hàng B', stock: 0, costPrice: 0 }], [], {}, donMau())
        const r = await goi('put', '/:id/status', t, { status: 'received' }, 'po1', poRouter)
        dung('200', r.ma === 200, r)
        dung('lập phiếu nhập completed CHƯA TRẢ 700.000 (nợ chuyển sang phiếu nhập)', t.w.phieu?.status === 'completed' && t.w.phieu?.totalCost === 700_000 && t.w.phieu?.paymentStatus === 'unpaid' && t.w.phieu?.paidAmount === 0, t.w.phieu)
        dung('khớp SKU không phân biệt hoa thường + khớp theo tên khi thiếu SKU', t.w.phieu?.items?.map((i: any) => i.productId).join(',') === 'p1,p2')
        dung('tồn cộng 1+5, 0+2; kho main theo', t.w.sp.get('p1').stock === 6 && t.w.sp.get('p2').stock === 2 && t.w.kho.get('p1') === 6)
        dung('thẻ kho 2 dòng nhập theo mã phiếu', t.w.the.filter(x => x.referenceType === 'import_receipt').length === 2)
        dung('ghi sổ IMP- 700.000', t.w.so.some(b => String(b.reference).startsWith('IMP-NH-') && b.amount === 700_000))
        dung('đơn → received, trả mã phiếu nhập', t.w.don.status === 'received' && /^NH-/.test(r.than?.phieuNhap?.code || ''), r.than)
    }
    {
        const t = taoTheGioi(null, [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 1, costPrice: 90_000 }], [], {}, donMau())
        const r = await goi('put', '/:id/status', t, { status: 'received' }, 'po1', poRouter)
        dung('dòng không khớp mã hàng ⇒ 409 kèm danh sách (trước đây bỏ qua im lặng)', r.ma === 409 && r.than?.code === 'DONG_CHUA_KHOP' && r.than?.thieu?.length === 1, r)
        dung('… và KHÔNG ghi gì (đơn vẫn chờ kiểm, tồn y nguyên)', !daGhiGi(t.w.goi) && t.w.don.status === 'checking' && t.w.sp.get('p1').stock === 1, t.w.goi)
    }
    {
        const t = taoTheGioi(null, [{ id: 'p1', sku: 'A1', name: 'Hàng A', stock: 1, costPrice: 90_000 }, { id: 'p2', sku: 'B1', name: 'Hàng B', stock: 0, costPrice: 0 }], [], { tranhGianh: true }, donMau())
        const r = await goi('put', '/:id/status', t, { status: 'received' }, 'po1', poRouter)
        dung('hai người cùng bấm Nhận ⇒ người sau 409, KHÔNG lập phiếu / cộng tồn', r.ma === 409 && t.w.phieu === null && t.w.sp.get('p1').stock === 1, r)
    }
    {
        const t = taoTheGioi(null, [], [], {}, donMau({ status: 'pending' }))
        const r = await goi('put', '/:id/status', t, { status: 'received' }, 'po1', poRouter)
        dung('nhận khi chưa qua kiểm hàng ⇒ 409 tiếng Việt', r.ma === 409 && /Chờ duyệt/.test(r.than?.error || ''), r)
    }
    {
        const t = taoTheGioi(null, [], [], {}, donMau())
        const r = await goi('put', '/:id/status', t, { status: 'rejected', rejectReason: 'Thiếu hàng' }, 'po1', poRouter)
        dung('kiểm không đạt ⇒ đổi trạng thái, KHÔNG lập phiếu nhập', r.ma === 200 && t.w.don.status === 'rejected' && t.w.phieu === null, r)
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
