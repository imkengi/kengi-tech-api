/**
 * Bộ soát MÃ LƯỢT BÁN — POST /api/transactions kèm maLuotBan, GET /api/transactions/luot-ban/:ma (01/01/2027).
 *   npx tsx scripts/check-luot-ban.ts
 *
 * Quầy web chờ 15 giây thì bỏ cuộc trong khi máy chủ có thể đã ghi xong; thu ngân bấm lại là hai phiếu. Canh:
 *   - gửi lại cùng mã, gửi cùng lúc, lượt trước ghi xong giữa lúc lượt này đang chạy ⇒ MỘT phiếu, trừ kho và ghi nợ một lần;
 *   - giỏ đã đổi sau lần bấm hỏng ⇒ 409 LUOT_DA_GHI kèm phiếu đã lưu, KHÔNG nói «đã lưu» cái vừa đổi, cũng không lập thêm phiếu;
 *   - gửi lại một lần cập nhật phiếu ⇒ ra phiếu mới đã lập, không phải «phiếu gốc đã bị huỷ»;
 *   - chưa đọc được lượt này đã ghi chưa ⇒ không ghi;
 *   - gửi lại y nguyên thì phải nhận ra, kể cả khi máy chủ đã ghi khác thứ quầy gửi (người bán đã nghỉ); không thêm dòng nhật ký hoạt động;
 *   - không gửi mã ⇒ y như cũ.
 *
 * Không DB: chạy requirePermission + validate + handler THẬT với storePrisma giả giữ phiếu trong bộ nhớ, khoá chính và số phiếu là duy nhất.
 */
import transactionsRouter from '../src/routes/transactions'
import { MA_LUOT_BAN, laLuotDaGhi } from '../src/lib/luotBan'
import { auditLoggerMiddleware } from '../src/middleware/auditLogger'
import { BanNgoaiTuyenSchema, CreateTransactionSchema } from '../src/schemas'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet).slice(0, 600) : ''}`)
}

const MA = 'cluot00000000000000000001', MA2 = 'cluot00000000000000000002'
const trung = (cot: string) => Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: [cot] } })

type Tuy = {
    banAm?: boolean; ton?: number; docHong?: boolean
    /** chạy ngay trước khi lượt này ghi phiếu = lượt kia vừa ghi xong (Postgres bắt lượt sau đợi ở khoá chính rồi mới báo trùng) */
    chen?: (ch: Kho) => void
    /** chạy khi lượt này vừa đọc phiếu gốc cần cập nhật */
    chenLucDocGoc?: (ch: Kho) => void
}
type Kho = { phieu: Map<string, any>; no: { k1: number }; ton: number }

function cuaHang(o: Tuy = {}) {
    const kho: Kho = { phieu: new Map(), no: { k1: 0 }, ton: o.ton ?? 10 }
    const ghi: { ten: string; a: any }[] = []
    let { chen, chenLucDocGoc } = o
    const SP = { id: 'p1', name: 'Hàng A', sku: 'A1', productType: 'goods', baseUnit: 'Cái', costPrice: 50000, unitConversions: [], mergedIntoId: null, mergedRate: null }
    const theo = (w: any) => w?.id ? kho.phieu.get(w.id) ?? null : [...kho.phieu.values()].find((p) => p.receiptNumber === w?.receiptNumber) ?? null
    const ham: Record<string, Record<string, (a?: any) => any>> = {
        user: { findUnique: (a: any) => ({ id: a.where.id, name: 'Thu Ngân', permissions: '[]' }), findFirst: (a: any) => (a.where.id === 'da-nghi' && a.where.employeeStatus === 'active' ? null : { id: a.where.id, name: 'Chị Hoa' }) },
        transaction: {
            findUnique: (a: any) => {
                if (o.docHong) throw new Error('mất kết nối CSDL')
                const p = theo(a?.where)
                const ban = p && { ...p }
                if (p && a.where.id === 'goc' && chenLucDocGoc) { const f = chenLucDocGoc; chenLucDocGoc = undefined; f(kho) }
                return ban
            },
            count: (a: any) => [...kho.phieu.values()].filter((p) => p.receiptNumber.startsWith(a?.where?.receiptNumber?.startsWith ?? '')).length,
            create: (a: any) => {
                chen?.(kho)
                chen = undefined
                const id = a.data.id ?? `t${kho.phieu.size + 1}`
                if (kho.phieu.has(id)) throw trung('id')
                if ([...kho.phieu.values()].some((p) => p.receiptNumber === a.data.receiptNumber)) throw trung('receiptNumber')
                const p = { status: 'completed', ...a.data, id, createdAt: new Date(), items: a.data.items.create.map((i: any) => ({ ...i, product: { costPrice: 50000 } })), payments: a.data.payments?.create || [] }
                kho.phieu.set(id, p)
                return p
            },
            updateMany: (a: any) => {
                const p = kho.phieu.get(a.where.id)
                if (!p || (a.where.status?.notIn ?? []).includes(p.status) || (a.where.status?.not && p.status === a.where.status.not)) return { count: 0 }
                Object.assign(p, a.data)
                return { count: 1 }
            },
            update: (a: any) => Object.assign(kho.phieu.get(a.where.id) ?? {}, a.data),
        },
        product: {
            findMany: (a: any) => a.where.id.in.filter((i: string) => i === 'p1').map(() => ({ ...SP, stock: kho.ton })),
            update: (a: any) => ({ ...SP, stock: (kho.ton += (a.data.stock?.increment ?? 0) - (a.data.stock?.decrement ?? 0)) }),
            updateMany: (a: any) => {
                if (a.where.stock?.gte !== undefined && kho.ton < a.where.stock.gte) return { count: 0 }
                kho.ton += (a.data.stock?.increment ?? 0) - (a.data.stock?.decrement ?? 0)
                return { count: 1 }
            },
            findUnique: () => ({ ...SP, stock: kho.ton }),
        },
        storeSettings: { findFirst: () => ({ allowNegativeStock: o.banAm ?? true, autoCreateJournalEntries: false }) },
        branch: { findFirst: () => null, findUnique: () => null, count: () => 1 },
        warehouse: { findFirst: () => ({ id: 'w1', type: 'main', isDefault: true, branchId: null }), findUnique: () => null },
        warehouseStock: { upsert: () => ({}), findUnique: () => null, update: () => ({}), updateMany: () => ({ count: 1 }) },
        inventoryTransaction: { create: () => ({}), findMany: () => [] },
        customer: {
            findUnique: () => ({ id: 'k1', name: 'Chị Lan', phone: '090', debt: kho.no.k1, totalPurchases: 0, loyaltyPoints: 0, tier: 'bronze' }),
            update: (a: any) => { kho.no.k1 += (a.data.debt?.increment ?? 0) - (a.data.debt?.decrement ?? 0); return { id: 'k1', name: 'Chị Lan', phone: '090', debt: kho.no.k1 } },
            updateMany: () => ({ count: 1 }),
        },
        debtEntry: { create: () => ({}), findMany: () => [], findFirst: () => null },
        journalEntry: { findMany: () => [], create: () => ({}) },
        returnOrder: { findFirst: () => null, findMany: () => [], updateMany: () => ({ count: 0 }) },
        payment: { findMany: () => [] },
        kiotVietConfig: { findUnique: () => null, findFirst: () => null },
        onlineOrder: { findFirst: () => null, findMany: () => [] },
    }
    const moHinh = (ten: string) => new Proxy({}, {
        get: (_f, fn: string) => async (a?: any) => { ghi.push({ ten: `${ten}.${fn}`, a }); return ham[ten]?.[fn]?.(a) ?? null },
    })
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === 'then') return undefined
            if (model === '$executeRawUnsafe') return async () => 0
            if (model === '$queryRawUnsafe' || model === '$queryRaw') return async () => []
            if (model === '$transaction') return async (fn: any) => {
                const cu = { ton: kho.ton, no: kho.no.k1, phieu: new Map([...kho.phieu].map(([k, v]) => [k, { ...v }])) }
                try {
                    return await fn(new Proxy({}, { get: (_t, m: string) => (m === 'then' ? undefined : m === '$queryRawUnsafe' ? async () => [] : moHinh(m)) }))
                } catch (e: any) {
                    // hỏng thì trả lại như trước; riêng báo trùng thì phiếu lượt kia vừa ghi vẫn còn
                    if (e?.code !== 'P2002') { kho.ton = cu.ton; kho.no.k1 = cu.no; kho.phieu.clear(); cu.phieu.forEach((v, k) => kho.phieu.set(k, v)) }
                    throw e
                }
            }
            return moHinh(model)
        },
    })
    return { prisma, ghi, kho }
}

const cacBuoc = (method: string, duong: string): Function[] =>
    (transactionsRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

async function goi(ch: ReturnType<typeof cuaHang>, method: string, duong: string, body: any, them: any = {}) {
    const req: any = {
        params: {}, query: {}, headers: {}, method: method.toUpperCase(), originalUrl: '/api/transactions', body: structuredClone(body),
        storePrisma: ch.prisma, user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu', ...them.user }, ...them.req,
    }
    let soTraLoi = 0
    const res: any = {
        ma: 200, get statusCode() { return this.ma }, than: null as any, headersSent: false,
        status(c: number) { this.ma = c; return this }, json(b: any) { soTraLoi++; this.than = b; this.headersSent = true; return this }, setHeader() { },
    }
    for (const b of cacBuoc(method, duong).slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    await new Promise((r) => setTimeout(r, 5))
    return { ma: res.ma, than: res.than, soTraLoi }
}
const ban = (ch: ReturnType<typeof cuaHang>, body: any, them?: any) => goi(ch, 'post', '/', body, them)
const hoi = (ch: ReturnType<typeof cuaHang>, ma: string, them: any = {}) => goi(ch, 'get', '/luot-ban/:ma', undefined, { ...them, req: { params: { ma } } })

const gio = (them: any = {}) => ({
    maLuotBan: MA, customerId: 'k1', customerName: 'Chị Lan',
    items: [{ productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 2, unitPrice: 100000, lineTotal: 200000, discount: 0 }],
    payments: [{ type: 'cash', amount: 50000 }], subtotal: 200000, discount: 0, tax: 0, total: 200000, amountReceived: 50000, status: 'partial', notes: 'giao chiều',
    ...them,
})

async function main() {
    // 1. gửi lại cùng mã
    const a = cuaHang()
    const l1 = await ban(a, gio())
    dung('bán có mã lượt ⇒ 201, phiếu mang đúng mã đó', l1.ma === 201 && l1.than?.data?.id === MA && /^HD\d+$/.test(l1.than.data.receiptNumber), l1)
    const l2 = await ban(a, gio())
    dung('bấm lại cùng mã ⇒ 200 kèm daCo, đúng số phiếu đã lưu', l2.ma === 200 && l2.than?.data?.daCo === true && l2.than.data.receiptNumber === l1.than.data.receiptNumber && !!l2.than.data.createdAt, l2)
    dung('… câu trả lời không kèm giá vốn, lãi', !/costPrice|"cogs"|"profit"/.test(JSON.stringify(l2.than)) && l2.than.data.items.length === 1, l2.than?.data)
    dung('… một phiếu, trừ kho một lần, ghi nợ một lần', a.kho.phieu.size === 1 && a.kho.ton === 8 && a.kho.no.k1 === 150000, { so: a.kho.phieu.size, ton: a.kho.ton, no: a.kho.no.k1 })
    for (let i = 0; i < 5; i++) await ban(a, gio())
    dung('… bấm thêm năm lần vẫn thế', a.kho.phieu.size === 1 && a.kho.ton === 8 && a.kho.no.k1 === 150000)
    const khacMa = await ban(a, gio({ maLuotBan: MA2 }))
    dung('khách mua tiếp đúng món đó (mã lượt khác) ⇒ phiếu thứ hai', khacMa.ma === 201 && a.kho.phieu.size === 2 && a.kho.ton === 6, khacMa)

    // 2. lượt trước ghi xong trong lúc lượt này đang chạy
    const phieuLuotKia = (them: any = {}) => ({ ...gio(), id: MA, receiptNumber: 'HD-LUOT-KIA', branchId: null, createdAt: new Date(), transactionDate: null, ...them })
    const b = cuaHang({ chen: (k) => { k.phieu.set(MA, phieuLuotKia()); k.ton -= 2; k.no.k1 += 150000 } })
    const dua = await ban(b, gio())
    dung('hai lượt gửi đua nhau ⇒ trả phiếu lượt kia, không đổi mã để ghi thêm', dua.ma === 200 && dua.than?.data?.receiptNumber === 'HD-LUOT-KIA' && dua.soTraLoi === 1, dua)
    dung('… lượt này không trừ kho, không ghi nợ', b.kho.phieu.size === 1 && b.kho.ton === 8 && b.kho.no.k1 === 150000, b.kho)
    const c = cuaHang({ chen: (k) => { k.phieu.set(MA, phieuLuotKia({ total: 300000, subtotal: 300000 })) } })
    const duaKhac = await ban(c, gio())
    dung('… mà giỏ của hai lượt khác nhau ⇒ 409 LUOT_DA_GHI, không ghi thêm', duaKhac.ma === 409 && duaKhac.than?.code === 'LUOT_DA_GHI' && c.kho.phieu.size === 1 && duaKhac.soTraLoi === 1, duaKhac)
    // trùng SỐ PHIẾU do máy chủ cấp (không phải trùng mã lượt) vẫn phải tự đổi số
    const goc = Date.now
    const d = cuaHang()
    d.kho.phieu.set('x', { id: 'x', receiptNumber: 'HD18000000000000002' })
    Date.now = () => 1_800_000_000_000
    const doiSo = await ban(d, gio())
    Date.now = goc
    dung('trùng số phiếu do máy chủ cấp ⇒ vẫn tự đổi số, giữ nguyên mã lượt', doiSo.ma === 201 && doiSo.than?.data?.id === MA && d.kho.phieu.size === 2, doiSo)

    // 3. giỏ đã đổi sau lần bấm hỏng
    const mon = (quantity: number, unitPrice = 100000) => ({ productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity, unitPrice, lineTotal: quantity * unitPrice, discount: 0 })
    const doi: [string, any][] = [
        ['thêm hàng', { items: [mon(3)], subtotal: 300000, total: 300000 }],
        ['đổi sang khách khác', { customerId: 'k2', customerName: 'Anh Nam' }],
        ['bỏ khách', { customerId: null, customerName: null }],
        ['đổi tiền mặt sang chuyển khoản, cùng số tiền', { payments: [{ type: 'transfer', amount: 50000 }] }],
        ['trả hết thay vì ghi nợ', { payments: [{ type: 'cash', amount: 200000 }], amountReceived: 200000, status: 'completed' }],
        ['giảm giá thêm', { discount: 20000, total: 180000 }],
        ['tăng giá và giảm giá cùng lúc, tổng không đổi', { items: [mon(2, 110000)], subtotal: 220000, discount: 20000 }],
        ['sửa ghi chú', { notes: 'giao sáng mai' }],
        ['đổi nhân viên bán', { salespersonId: 'u9' }],
        ['thêm mã chuyển khoản', { payments: [{ type: 'cash', amount: 50000, reference: 'FT123' }] }],
    ]
    const giamDong = (...giam: number[]) => ({ items: giam.map((g) => ({ ...mon(1, 110000), discount: g, lineTotal: 110000 - g })) })
    const doiTuDau: [string, any, any][] = [
        ['dời giảm giá sang dòng khác, tổng không đổi', giamDong(20000, 0), { items: [{ ...mon(1, 110000), discount: 10000, lineTotal: 100000 }, { ...mon(1, 110000), discount: 10000, lineTotal: 100000 }] }],
        ['người đã nghỉ đổi sang người khác', { salespersonId: 'da-nghi' }, { salespersonId: 'u9' }],
    ]
    for (const [ten, them, truoc] of [...doi.map(([t, sau]) => [t, sau, {}]), ...doiTuDau.map(([t, dau, sau]) => [t, sau, dau])] as [string, any, any][]) {
        const e = cuaHang()
        const dau = await ban(e, gio({ salespersonId: 'u1', ...truoc }))
        const r = await ban(e, gio({ salespersonId: 'u1', ...truoc, ...them }))
        dung(`giỏ đã đổi (${ten}) ⇒ 409 kèm phiếu đã lưu, không lập thêm`, r.ma === 409 && r.than?.code === 'LUOT_DA_GHI' && r.than.data?.id === MA && r.than.data.receiptNumber === dau.than.data.receiptNumber
            && r.than.data.total === 200000 && r.than.error.includes(dau.than.data.receiptNumber) && e.kho.phieu.size === 1 && e.kho.ton === 8 && e.kho.no.k1 === 150000, r)
    }
    // nhầm chiều ngược lại cũng hại: gửi lại y nguyên mà bảo là «đã đổi» thì thu ngân không biết đường nào
    const du = { payments: [{ type: 'cash', amount: 200000 }], amountReceived: 200000, status: 'completed' }
    const kieuPhieu: [string, any, any?][] = [
        ['trả đủ tiền mặt, không khách', { ...du, customerId: null, customerName: null }],
        ['khách đưa 500.000đ, thối lại 300.000đ', { ...du, amountReceived: 500000, change: 300000 }],
        ['… bấm lại gõ đúng 200.000đ', { ...du, amountReceived: 500000, change: 300000 }, { ...du, amountReceived: 200000, change: 0 }],
        ['ghi nợ hết (một dòng credit 0đ)', { payments: [{ type: 'credit', amount: 0 }], amountReceived: 0 }],
        ['chia tiền mặt và chuyển khoản có mã', { ...du, payments: [{ type: 'transfer', amount: 150000, reference: 'FT9' }, { type: 'cash', amount: 50000 }] }],
        ['giảm giá theo phần trăm cả đơn', { discount: 20000, discountType: 'percent', total: 180000, status: 'completed', amountReceived: 180000, payments: [{ type: 'card', amount: 180000 }] }],
        ['có phí giao trong tổng', { total: 235000 }],
        ['giảm giá từng dòng, bán theo thùng', { items: [{ ...mon(2), discount: 5, discountType: 'percent', lineTotal: 190000, selectedUnit: 'Thùng' }], subtotal: 190000, total: 190000 }],
        ['một mặt hàng hai dòng khác giá', { items: [mon(1, 120000), mon(1, 80000)] }],
        ['tên khách gõ tay, không có hồ sơ', { ...du, customerId: null, customerName: 'Khách vãng lai' }],
        ['nhân viên bán khác người đang đăng nhập', { salespersonId: 'u2' }],
        ['nhân viên bán đã nghỉ, máy chủ ghi tên người bấm máy', { salespersonId: 'da-nghi' }],
        ['hai dòng cùng món, giảm giá khác nhau', giamDong(20000, 0)],
        ['… hai dòng đó gửi lại ngược thứ tự', giamDong(20000, 0), giamDong(0, 20000)],
        ['không gửi trạng thái, ghi chú, nhân viên', { ...du, status: undefined, notes: undefined, salespersonId: undefined }],
    ]
    for (const [ten, dau, sau] of kieuPhieu) {
        const q = cuaHang()
        const q1 = await ban(q, gio(dau)), q2 = await ban(q, gio(sau ?? dau))
        dung(`gửi lại y nguyên (${ten}) ⇒ nhận ra, một phiếu`, q1.ma === 201 && q2.ma === 200 && q2.than?.data?.daCo === true && q.kho.phieu.size === 1, { q1: q1.ma, q2 })
    }

    const huy = cuaHang()
    await ban(huy, gio())
    Object.assign(huy.kho.phieu.get(MA), { status: 'voided' })
    const sauHuy = await ban(huy, gio())
    dung('phiếu lượt trước đã bị huỷ ⇒ 409 nói trạng thái đã huỷ, để quầy lấy mã mới', sauHuy.ma === 409 && sauHuy.than?.data?.status === 'voided' && huy.kho.phieu.size === 1, sauHuy)
    dung('số lẻ dưới 1 đồng không tính là đã đổi', await laLuotDaGhi(a.prisma, phieuLuotKia({ total: 200000.4 }), gio()))
    dung('ghi chú rỗng và không có ghi chú là một', await laLuotDaGhi(a.prisma, phieuLuotKia({ notes: null }), gio({ notes: '' })))

    // 4. cập nhật phiếu cũ
    const phieuGoc = () => ({ id: 'goc', receiptNumber: 'HD9', status: 'completed', total: 100000, amountReceived: 100000, subtotal: 100000, customerId: 'k1', customerName: 'Chị Lan', branchId: null, createdAt: new Date(), transactionDate: null, items: [{ productId: 'p1', quantity: 1, baseQuantity: 1, unitPrice: 100000, lineTotal: 100000 }], payments: [] })
    const suaLai = gio({ revisionOfId: 'goc' })
    const f = cuaHang()
    f.kho.phieu.set('goc', phieuGoc())
    const s1 = await ban(f, suaLai)
    const s2 = await ban(f, suaLai)
    dung('gửi lại một lần cập nhật phiếu ⇒ ra phiếu mới đã lập, không phải «phiếu gốc đã bị huỷ»', s1.ma === 201 && s1.than.data.receiptNumber === 'HD9.1' && s2.ma === 200 && s2.than?.data?.receiptNumber === 'HD9.1' && f.kho.phieu.size === 2, { s1, s2 })
    const thoiSua = await ban(f, gio())
    dung('… mà thu ngân đã bấm «Hủy cập nhật» ⇒ 409, không nhận nhầm phiếu sửa là đơn bán mới', thoiSua.ma === 409 && thoiSua.than?.code === 'LUOT_DA_GHI' && f.kho.phieu.size === 2, thoiSua)
    const khacNguoi = await ban(f, { ...suaLai, maLuotBan: MA2 })
    dung('máy KHÁC cập nhật phiếu gốc đã huỷ ⇒ vẫn 409 như cũ', khacNguoi.ma === 409 && /đã bị huỷ hoặc đã được cập nhật/.test(khacNguoi.than?.error) && !khacNguoi.than.code && f.kho.phieu.size === 2, khacNguoi)
    const g = cuaHang({ chenLucDocGoc: (k) => { k.phieu.get('goc').status = 'voided'; k.phieu.set(MA, phieuLuotKia({ receiptNumber: 'HD9.1', revisionOfId: 'goc' })) } })
    g.kho.phieu.set('goc', { ...phieuGoc() })
    const s3 = await ban(g, suaLai)
    dung('lượt trước ghi xong đúng lúc lượt này vừa đọc phiếu gốc ⇒ vẫn trả phiếu đó', s3.ma === 200 && s3.than?.data?.receiptNumber === 'HD9.1' && s3.soTraLoi === 1, s3)

    // 5. hết hàng, mã sai khuôn, không đọc được, chi nhánh khác
    const het = cuaHang({ banAm: false, ton: 1 })
    const h1 = await ban(het, gio())
    dung('hết hàng ⇒ 409 như cũ, không phiếu, tồn nguyên', h1.ma === 409 && /chỉ còn/.test(h1.than?.error) && het.kho.phieu.size === 0 && het.kho.ton === 1 && h1.soTraLoi === 1, h1)
    for (const sai of ['1', 'x'.repeat(25), 'C' + '0'.repeat(24), 'c' + '0'.repeat(25), "c' OR 1=1 --00000000000000"]) {
        const k = cuaHang()
        dung(`mã sai khuôn "${sai.slice(0, 14)}…" ⇒ 400, không ghi`, (await ban(k, gio({ maLuotBan: sai }))).ma === 400 && k.kho.phieu.size === 0)
    }
    const hong = cuaHang({ docHong: true })
    const k1 = await ban(hong, gio())
    dung('không đọc được lượt này đã ghi chưa ⇒ 500, không ghi', k1.ma === 500 && hong.kho.phieu.size === 0 && !hong.ghi.some((x) => x.ten === 'transaction.create'), k1)
    const nvCN1 = { user: { branchId: 'cn-1', role: 'staff', permissions: ['pos.create_order'] } }
    const cn = cuaHang()
    cn.kho.phieu.set(MA, phieuLuotKia({ branchId: 'cn-2' }))
    const m1 = await ban(cn, gio(), nvCN1)
    dung('mã trùng phiếu của chi nhánh khác ⇒ 409, không lộ phiếu đó', m1.ma === 409 && m1.than?.code === 'TRUNG_LUOT' && !m1.than.data && !/HD-LUOT-KIA/.test(JSON.stringify(m1.than)), m1)

    // 6. hỏi lượt
    dung('hỏi lượt chưa ghi ⇒ hoTro, phieu null', JSON.stringify((await hoi(cuaHang(), MA)).than?.data) === '{"hoTro":true,"phieu":null}')
    const daGhi = await hoi(a, MA)
    dung('hỏi lượt đã ghi ⇒ số phiếu, tổng tiền, trạng thái', daGhi.than?.data?.phieu?.receiptNumber === l1.than.data.receiptNumber && daGhi.than.data.phieu.total === 200000 && daGhi.than.data.phieu.status === 'partial', daGhi)
    dung('… không kéo cả dòng hàng, khách ra', !daGhi.than.data.phieu.items && !daGhi.than.data.phieu.customerName)
    const sua = cuaHang()
    await ban(sua, gio())
    const moi = await ban(sua, gio({ maLuotBan: MA2, revisionOfId: MA }))
    const cuDaSua = (await hoi(sua, MA)).than?.data?.phieu, guiLaiCu = await ban(sua, gio())
    dung('phiếu của lượt đã được sửa thành phiếu khác ⇒ nói số phiếu mới, để quầy không lập thêm', cuDaSua?.status === 'voided' && cuDaSua.thayBang === moi.than.data.receiptNumber
        && guiLaiCu.ma === 409 && guiLaiCu.than.data?.thayBang === moi.than.data.receiptNumber && sua.kho.phieu.size === 2, { cuDaSua, guiLaiCu })
    dung('… phiếu huỷ tay, phiếu còn hiệu lực ⇒ không có số nào', (await hoi(huy, MA)).than?.data?.phieu?.thayBang === null && daGhi.than.data.phieu.thayBang === null)
    dung('hỏi mã sai khuôn ⇒ 400', (await hoi(a, 'abc')).ma === 400)
    const hoiCn = await hoi(cn, MA, nvCN1)
    dung('hỏi lượt của chi nhánh khác ⇒ 409, không lộ phiếu, không nói là chưa có phiếu', hoiCn.ma === 409 && hoiCn.than?.code === 'TRUNG_LUOT' && !hoiCn.than.data && !/HD-LUOT-KIA/.test(JSON.stringify(hoiCn.than)), hoiCn)
    const khongQuyen = { user: { role: 'driver' } }
    dung('không có quyền bán ⇒ 403 cả hai đường', (await hoi(a, MA, khongQuyen)).ma === 403 && (await ban(a, gio(), khongQuyen)).ma === 403)
    const duongGet = (transactionsRouter as any).stack.filter((l: any) => l.route?.methods.get).map((l: any) => l.route.path)
    dung('GET /luot-ban/:ma đứng trước GET /:id', duongGet.indexOf('/luot-ban/:ma') >= 0 && duongGet.indexOf('/luot-ban/:ma') < duongGet.indexOf('/:id'), duongGet)

    // 7. chỗ gọi cũ không đổi
    const { maLuotBan: _bo, ...khongMa } = gio()
    const cu = cuaHang()
    const c1 = await ban(cu, khongMa), c2 = await ban(cu, khongMa)
    dung('không gửi mã ⇒ y như cũ: mỗi lần gửi một phiếu, mã do máy chủ đặt', c1.ma === 201 && c2.ma === 201 && cu.kho.phieu.size === 2 && !cu.ghi.some((x) => x.ten === 'transaction.create' && 'id' in x.a.data))
    dung('mã rỗng (null) ⇒ như không gửi', (await ban(cuaHang(), gio({ maLuotBan: null }))).ma === 201)
    dung('khuôn nhận đúng mã máy chủ vẫn tự đặt', MA_LUOT_BAN.test('cmrk4hp9y0000s601znmsx2vu') && MA_LUOT_BAN.test(MA) && !MA_LUOT_BAN.test('9f1c2d3e-0000-4000-8000-000000000000'))
    dung('zod giữ trường này ở đường bán thường, bỏ ở đường phiếu của app máy tính', (CreateTransactionSchema.parse(gio()) as any).maLuotBan === MA
        && !('maLuotBan' in BanNgoaiTuyenSchema.parse({ ...gio(), receiptNumber: 'HDM261227-101530-K7Q', transactionDate: new Date().toISOString() })))

    // 8. nhật ký hoạt động: một lần bán một dòng, gửi lại mấy lần cũng vậy
    const nhatKy = (than: any) => {
        const dong: any[] = []
        const res: any = { statusCode: 200, json: (b: any) => b }
        auditLoggerMiddleware({ method: 'POST', originalUrl: '/api/transactions', headers: {}, body: gio(), user: { userId: 'u1', email: 'a@b.c' }, storePrisma: { auditLog: { create: async (a: any) => { dong.push(a) } } } } as any, res, () => { })
        res.json(than)
        return dong.length
    }
    dung('nhật ký hoạt động: lập phiếu ⇒ một dòng; trả lại phiếu đã ghi ⇒ không thêm dòng', nhatKy(l1.than) === 1 && nhatKy(l2.than) === 0, [nhatKy(l1.than), nhatKy(l2.than)])

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(2) })
