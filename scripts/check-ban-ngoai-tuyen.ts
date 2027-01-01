/**
 * Bộ soát PHIẾU BÁN LÚC MẤT MẠNG — GET + POST /api/transactions/ngoai-tuyen, lọc khách nợ GET /api/customers?coNo=1 (27/12/2026).
 *   npx tsx scripts/check-ban-ngoai-tuyen.ts
 *
 * App máy tính ghi phiếu vào hàng chờ trên máy rồi gửi lên sau, gửi lại nhiều lần là chuyện bình thường. Canh:
 *   - gửi lại / hai lượt gửi cùng lúc ⇒ MỘT phiếu, một lần trừ kho; trùng số mà khác nội dung ⇒ 409, không coi là đã ghi;
 *   - hai máy trùng số, cùng tổng tiền, cùng số dòng mà khác hàng / khác khách ⇒ 409 (28/12/2026); ngược lại gửi lại ĐÚNG phiếu đó thì
 *     hàng đã gộp mã, khách đã xoá, phiếu đã thu nợ / đã huỷ… đều vẫn nhận ra (nói nhầm «phiếu khác» là máy lấy số mới, ghi hai phiếu);
 *   - số đã báo bỏ trên máy mà quay lại (máy chạy từ bản chép cũ) ⇒ 409 DA_BO, không ghi;
 *   - phiếu mang đúng giờ bán, không vào kỳ đã khoá sổ, không quá cũ, đồng hồ máy chạy nhanh không làm rớt phiếu;
 *   - hàng / khách đã xoá ⇒ 409 có lý do (rơi vào khoá ngoại là 500, máy bán gửi lại mãi không xong);
 *   - người khác gửi thay ⇒ phiếu vẫn đứng tên người bán, có dòng nhật ký; sai chi nhánh ⇒ 409, không ghi;
 *   - bỏ phiếu trên máy ⇒ một dòng nhật ký cho chủ shop, không nói «đã bỏ» khi số đó đã vào sổ;
 *   - POST /api/transactions thường VẪN không cho client đặt số phiếu và ngày bán.
 *
 * Không DB: chạy requirePermission + validate + handler THẬT với storePrisma giả giữ phiếu trong bộ nhớ, khoá trùng số như unique thật.
 */
import transactionsRouter from '../src/routes/transactions'
import customersRouter from '../src/routes/customers'
import { BAN_LUI_TOI_DA_NGAY, SO_PHIEU_MAY, cungMotPhieu, gioBanCuaMay, laPhieuDaGhi } from '../src/lib/banNgoaiTuyen'
import { ngayVN } from '../src/lib/vnTime'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const PHUT = 60_000, NGAY = 24 * 60 * PHUT
const SO = 'HDM261227-101530-K7Q'

const NGUOI: Record<string, any> = {
    u1: { id: 'u1', name: 'Thu Ngân', permissions: '[]' },
    u2: { id: 'u2', name: 'Chị Hoa', permissions: '[]' },
}

/** `khachMat`, `gop` đổi được SAU khi phiếu đã ghi (sửa thẳng đối tượng truyền vào); `gop`: mã đã gộp ⇒ mã đích. */
type Tuy = {
    banAm?: boolean; ton?: number; khoaDen?: string; hangMat?: boolean; khachMat?: boolean; docKhachHong?: boolean; kmMat?: boolean
    gop?: Record<string, string>; chenTruocKhiGhi?: (kho: Map<string, any>) => void
    /** chạy lúc vừa giành được khoá của số phiếu = việc của lượt kia vừa xong */
    luotKia?: (ch: { phieu: Map<string, any>; nhatKy: any[] }) => void
}
/** Như Prisma thật: chỉ trả các cột được chọn. */
const chon = (x: any, select?: any) => (x && select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, x[k]])) : x)

/** Cửa hàng giả: phiếu nằm trong `phieu` (khoá = số phiếu), create trùng số ⇒ ném P2002 như Postgres. */
function cuaHang(o: Tuy = {}) {
    const phieu = new Map<string, any>()
    const ghi: { ten: string; a: any }[] = []
    const nhatKy: any[] = []
    let ton = o.ton ?? 10
    let chen = o.chenTruocKhiGhi
    const SP = { id: 'p1', name: 'Hàng A', sku: 'A1', productType: 'goods', baseUnit: 'Cái', costPrice: 50000, unitConversions: [{ fromUnit: 'Cái', toUnit: 'Hộp', conversionRate: 10 }] }
    const hang = () => [SP, { ...SP, id: 'p2', name: 'Hàng B', sku: 'B1' }, { ...SP, id: 'p9', name: 'Hàng A (cái)', sku: 'A9' }]
        .map((p) => ({ ...p, stock: ton, mergedIntoId: o.gop?.[p.id] ?? null, mergedRate: o.gop?.[p.id] ? 10 : null }))
    const ham: Record<string, Record<string, (a?: any) => any>> = {
        user: { findUnique: (a: any) => NGUOI[a?.where?.id] || null, findFirst: () => null },
        auditLog: {
            findUnique: (a: any) => chon(nhatKy.find((n) => n.id === a.where.id) || null, a.select),
            create: (a: any) => {
                const d = { id: `n${nhatKy.length + 1}`, createdAt: new Date(), ...a.data }
                if (nhatKy.some((n) => n.id === d.id)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['id'] } })
                nhatKy.push(d)
                return d
            },
        },
        transaction: {
            findUnique: (a: any) => phieu.get(a?.where?.receiptNumber) || null,
            count: () => phieu.size,
            create: (a: any) => {
                chen?.(phieu)
                chen = undefined
                if (phieu.has(a.data.receiptNumber)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: ['receiptNumber'] } })
                const p = { ...a.data, id: `t${phieu.size + 1}`, createdAt: new Date(), items: a.data.items.create.map((i: any) => ({ ...i, product: { costPrice: 50000 } })), payments: a.data.payments?.create || [] }
                phieu.set(p.receiptNumber, p)
                return p
            },
        },
        product: {
            findMany: (a: any) => (o.hangMat ? [] : hang().filter((p) => a.where.id.in.includes(p.id)).map((p) => chon(p, a.select))),
            update: (a: any) => ({ ...SP, stock: (ton -= a.data.stock.decrement) }),
            updateMany: (a: any) => {
                if (ton < a.where.stock.gte) return { count: 0 }
                ton -= a.data.stock.decrement
                return { count: 1 }
            },
            findUnique: () => ({ stock: ton, costPrice: 50000 }),
        },
        promotion: { findMany: (a: any) => (o.kmMat ? [] : a.where.id.in.map((id: string) => ({ id }))), update: () => ({}) },
        storeSettings: { findFirst: () => ({ allowNegativeStock: o.banAm ?? true, autoCreateJournalEntries: false }) },
        periodLock: { findFirst: () => (o.khoaDen ? { lockDate: o.khoaDen, periodType: 'month', createdAt: new Date() } : null) },
        branch: { findFirst: () => null, findUnique: () => null, count: () => 1 },
        warehouse: { findFirst: () => ({ id: 'w1', type: 'main', isDefault: true, branchId: null }), findUnique: () => null },
        warehouseStock: { upsert: () => ({}), findUnique: () => null, update: () => ({}), updateMany: () => ({ count: 1 }) },
        inventoryTransaction: { create: () => ({}) },
        customer: {
            findUnique: (a: any) => {
                if (o.docKhachHong) throw new Error('mất kết nối CSDL')
                return o.khachMat ? null : chon({ id: a.where.id, name: 'Chị Lan', phone: '090', debt: 0, totalPurchases: 0, loyaltyPoints: 0, tier: 'bronze' }, a.select)
            },
            update: (a: any) => ({ id: 'k1', name: 'Chị Lan', phone: '090', debt: 0, ...a.data }),
            count: () => 1,
            findMany: () => [{ id: 'k1', name: 'Chị Lan', debt: 150000, createdAt: new Date(), updatedAt: new Date(), lastPurchaseDate: null }],
        },
        debtEntry: { create: () => ({}) },
        journalEntry: { findMany: () => [], create: () => ({}) },
        kiotVietConfig: { findUnique: () => null },
    }
    const moHinh = (ten: string) => new Proxy({}, {
        get: (_f, fn: string) => async (a?: any) => {
            ghi.push({ ten: `${ten}.${fn}`, a })
            const f = ham[ten]?.[fn]
            return f ? f(a) : null
        },
    })
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === 'then') return undefined
            if (model === '$executeRawUnsafe') return async () => 0
            if (model === '$queryRawUnsafe' || model === '$queryRaw') return async () => []
            // giao dịch hỏng ⇒ trả tồn về như trước (đủ cho phép «hết hàng thì không ghi gì»)
            if (model === '$transaction') return async (fn: any, tuy: any) => {
                ghi.push({ ten: 'giaoDich', a: tuy })
                const [tonCu, phieuCu] = [ton, new Map(phieu)]
                try {
                    const khoa = async (_cau: string, ...tham: any[]) => { ghi.push({ ten: 'khoa', a: tham }); o.luotKia?.({ phieu, nhatKy }); return [] }
                    return await fn(new Proxy({}, { get: (_t, m: string) => (m === 'then' ? undefined : m === '$queryRawUnsafe' ? khoa : moHinh(m)) }))
                } catch (e: any) {
                    if (e?.code !== 'P2002') { ton = tonCu; phieu.clear(); phieuCu.forEach((v, k) => phieu.set(k, v)) }
                    throw e
                }
            }
            return moHinh(model)
        },
    })
    return { prisma, ghi, phieu, nhatKy, ton: () => ton }
}

const cacBuoc = (router: any, method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

async function goi(ch: ReturnType<typeof cuaHang>, router: any, method: string, duong: string, body: any, them: any = {}) {
    const req: any = {
        params: {}, query: {}, headers: {}, method: method.toUpperCase(), originalUrl: '/api/transactions', body: structuredClone(body),
        storePrisma: ch.prisma, user: { userId: 'u1', email: 'a@b.c', role: 'admin', storeSchema: 'store_thu', ...them.user }, ...them.req,
    }
    const res: any = { ma: 200, get statusCode() { return this.ma }, than: null as any, headersSent: false, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; this.headersSent = true; return this } }
    for (const b of cacBuoc(router, method, duong).slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    await new Promise((r) => setTimeout(r, 10))
    return { ma: res.ma, than: res.than }
}

const phieuMay = (them: any = {}) => ({
    receiptNumber: SO, transactionDate: new Date(Date.now() - 90 * PHUT).toISOString(),
    items: [{ productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 2, unitPrice: 100000, lineTotal: 200000, discount: 0 }],
    payments: [{ type: 'cash', amount: 200000 }], subtotal: 200000, total: 200000, amountReceived: 200000, status: 'completed',
    ...them,
})
const gui = (ch: ReturnType<typeof cuaHang>, body: any, them?: any) => goi(ch, transactionsRouter, 'post', '/ngoai-tuyen', body, them)

async function main() {
    const duongGet = (transactionsRouter as any).stack.filter((l: any) => l.route?.methods.get).map((l: any) => l.route.path)
    dung('GET /ngoai-tuyen đứng TRƯỚC GET /:id', duongGet.indexOf('/ngoai-tuyen') >= 0 && duongGet.indexOf('/ngoai-tuyen') < duongGet.indexOf('/:id'), duongGet)
    const hoi = await goi(cuaHang(), transactionsRouter, 'get', '/ngoai-tuyen', undefined)
    dung('hỏi hỗ trợ ⇒ hoTro, số ngày lùi tối đa, giờ máy chủ', hoi.than?.data?.hoTro === true && hoi.than.data.toiDaNgay === BAN_LUI_TOI_DA_NGAY && Math.abs(Date.parse(hoi.than.data.gioMayChu) - Date.now()) < 5000, hoi)

    // 1. ghi một lần, gửi lại không ghi thêm
    const a = cuaHang()
    const p = phieuMay()
    const lan1 = await gui(a, p)
    dung('phiếu máy ⇒ 201, giữ đúng số máy đặt', lan1.ma === 201 && lan1.than?.data?.receiptNumber === SO, lan1)
    dung('phiếu mang GIỜ BÁN của máy, không phải lúc gửi', lan1.than?.data?.transactionDate === p.transactionDate, lan1.than?.data?.transactionDate)
    const lan2 = await gui(a, p)
    dung('gửi lại ⇒ 200 kèm daCo, vẫn đúng phiếu cũ', lan2.ma === 200 && lan2.than?.data?.daCo === true && lan2.than.data.id === lan1.than.data.id, lan2)
    dung('… câu trả lời không kèm giá vốn, lãi', !/costPrice|"cogs"|"profit"/.test(JSON.stringify(lan2.than)) && lan2.than.data.items.length === 1, lan2.than?.data)
    dung('gửi hai lần: một phiếu, trừ kho một lần', a.phieu.size === 1 && a.ton() === 8, { phieu: a.phieu.size, ton: a.ton() })
    const khac = await gui(a, phieuMay({ total: 150000, subtotal: 150000 }))
    dung('trùng số nhưng khác tiền ⇒ 409 TRUNG_SO, không coi là đã ghi', khac.ma === 409 && khac.than?.code === 'TRUNG_SO' && a.phieu.size === 1, khac)
    a.phieu.get(SO).branchId = 'cn-khac'
    const khacCN = await gui(a, p, { user: { branchId: 'cn-1', role: 'staff', permissions: ['pos.create_order'] } })
    dung('phiếu cùng số ở chi nhánh khác ⇒ không trả nội dung ra', khacCN.ma === 409 && !khacCN.than?.data, khacCN)

    // 2. hai lượt gửi cùng lúc: lượt kia ghi xong giữa lúc lượt này đang ghi
    const b = cuaHang({ chenTruocKhiGhi: (kho) => kho.set(SO, { ...phieuMay(), id: 't-luot-kia', branchId: null, createdAt: new Date(), transactionDate: new Date(), payments: [] }) })
    const dua = await gui(b, p)
    dung('hai lượt gửi đua nhau ⇒ trả phiếu lượt kia vừa ghi, KHÔNG đổi số ghi thêm', dua.ma === 200 && dua.than?.data?.id === 't-luot-kia' && b.phieu.size === 1, { dua, so: [...b.phieu.keys()] })

    // 3. giờ bán
    const nhanh = await gui(cuaHang(), phieuMay({ transactionDate: new Date(Date.now() + 3 * 60 * PHUT).toISOString() }))
    dung('đồng hồ máy chạy nhanh 3 giờ ⇒ vẫn nhận, lấy giờ máy chủ', nhanh.ma === 201 && Math.abs(Date.parse(nhanh.than.data.transactionDate) - Date.now()) < 5000, nhanh.than?.data?.transactionDate)
    const cu = cuaHang()
    const quaCu = await gui(cu, phieuMay({ transactionDate: new Date(Date.now() - (BAN_LUI_TOI_DA_NGAY + 1) * NGAY).toISOString() }))
    dung(`quá ${BAN_LUI_TOI_DA_NGAY} ngày ⇒ 409 QUA_CU, không ghi`, quaCu.ma === 409 && quaCu.than?.code === 'QUA_CU' && cu.phieu.size === 0, quaCu)
    dung('còn trong hạn (đúng mốc trừ 1 phút) ⇒ nhận', gioBanCuaMay(new Date(Date.now() - BAN_LUI_TOI_DA_NGAY * NGAY + PHUT).toISOString()).ok)

    // 4. khoá sổ
    const homQua = new Date(Date.now() - NGAY)
    const khoa = cuaHang({ khoaDen: ngayVN(homQua) })
    const biKhoa = await gui(khoa, phieuMay({ transactionDate: homQua.toISOString() }))
    dung('bán trong kỳ đã khoá sổ ⇒ 409 PERIOD_LOCKED có lý do, không ghi', biKhoa.ma === 409 && biKhoa.than?.code === 'PERIOD_LOCKED' && /khoá đến ngày \d\d\/\d\d\/\d{4}/.test(biKhoa.than.error) && khoa.phieu.size === 0, biKhoa)
    dung('khoá sổ đến hôm qua, bán hôm nay ⇒ vẫn ghi', (await gui(cuaHang({ khoaDen: ngayVN(homQua) }), phieuMay({ transactionDate: new Date().toISOString() }))).ma === 201)

    // 5. thứ đã đổi trong lúc mất mạng
    const matHang = cuaHang({ hangMat: true })
    const m1 = await gui(matHang, p)
    dung('mặt hàng đã xoá ⇒ 409 nêu tên hàng, không ghi', m1.ma === 409 && m1.than?.code === 'HANG_DA_XOA' && m1.than.error.includes('Hàng A') && matHang.phieu.size === 0, m1)
    const m2 = await gui(cuaHang({ khachMat: true }), phieuMay({ customerId: 'k1', customerName: 'Chị Lan' }))
    dung('khách đã xoá ⇒ 409 nêu tên khách', m2.ma === 409 && m2.than?.code === 'KHACH_DA_XOA' && m2.than.error.includes('Chị Lan'), m2)
    const km = cuaHang({ kmMat: true })
    const m3 = await gui(km, phieuMay({ appliedPromotionIds: ['km-xoa'] }))
    dung('khuyến mãi đã xoá ⇒ vẫn ghi phiếu, chỉ bỏ phần đếm lượt', m3.ma === 201 && !km.ghi.some((g) => g.ten === 'promotion.update'), m3)
    const con = cuaHang()
    await gui(con, phieuMay({ appliedPromotionIds: ['km1'] }))
    dung('khuyến mãi còn ⇒ đếm lượt dùng như bán lúc có mạng', con.ghi.some((g) => g.ten === 'promotion.update' && g.a?.where?.id === 'km1'))

    // 6. chặn bán âm vẫn chạy, và không để lại phiếu dở
    const het = cuaHang({ banAm: false, ton: 1 })
    const m4 = await gui(het, p)
    dung('cửa hàng tắt bán âm, kho không đủ ⇒ 409, không ghi phiếu, tồn nguyên', m4.ma === 409 && het.phieu.size === 0 && het.ton() === 1, { m4, ton: het.ton() })

    // 7. khuôn số phiếu
    for (const so of ['HD261227', 'HDM261227-101530-111', `${SO}.1`, 'ONLINE-SPE-1', 'HDM261227-101530-k7q', '', undefined]) {
        const c = cuaHang()
        const r = await gui(c, phieuMay({ receiptNumber: so }))
        dung(`số phiếu "${so}" ⇒ 400, không ghi`, r.ma === 400 && c.phieu.size === 0, r)
    }
    dung('giờ bán không phải ISO ⇒ 400', (await gui(cuaHang(), phieuMay({ transactionDate: '27/12/2026' }))).ma === 400)
    dung('cập nhật phiếu cũ qua đường này ⇒ 400', (await gui(cuaHang(), phieuMay({ revisionOfId: 'g1' }))).ma === 400)
    dung('khuôn số không nhầm với số KiotViet / số web', !SO_PHIEU_MAY.test('HD025312284') && !SO_PHIEU_MAY.test(`HD${Date.now()}0001`) && SO_PHIEU_MAY.test(SO))
    const d = (productId: string, quantity = 1, unitPrice = 50000) => ({ productId, quantity, unitPrice })
    const cung = (a: any[], b: any[], doi?: any) => cungMotPhieu({ total: 1000, items: a }, { total: 1000, items: b }, doi)
    dung('so phiếu: cùng tiền nhưng khác số dòng ⇒ không phải một phiếu', !cung([d('p1'), d('p1')], [d('p1')]) && cung([d('p1')], [d('p1')]))
    dung('so phiếu: đổi thứ tự dòng, hai dòng cùng mã ⇒ vẫn một phiếu', cung([d('p1', 2), d('p2'), d('p1', 1)], [d('p1', 1), d('p1', 2), d('p2')]))
    dung('so phiếu: đếm cả số lần một mã xuất hiện (A A B khác A B B)', !cung([d('p1'), d('p1'), d('p2')], [d('p1'), d('p2'), d('p2')]))
    dung('so phiếu: đơn giá lẻ lệch dưới 1 đồng ⇒ một phiếu; lệch từ 1 đồng ⇒ khác', cung([d('p1', 3, 33333.333333)], [d('p1', 3, 33333.33)]) && !cung([d('p1', 3, 33333)], [d('p1', 3, 33334)]))
    dung('so phiếu: cùng hàng, cùng đơn giá, cùng tổng (một bên có giảm giá) mà khác số lượng ⇒ khác', !cung([d('p1', 2)], [d('p1', 1)]))

    // 8. gửi thay, sai chi nhánh
    const thay = cuaHang()
    const g1 = await gui(thay, phieuMay({ nguoiBan: 'u2' }))
    const dongGhi = thay.ghi.find((g) => g.ten === 'transaction.create')?.a?.data
    dung('người khác gửi thay ⇒ phiếu đứng tên và tính doanh số cho NGƯỜI BÁN', g1.ma === 201 && dongGhi?.createdBy === 'u2' && dongGhi.createdByName === 'Chị Hoa' && dongGhi.salespersonId === 'u2', dongGhi)
    dung('… và nhật ký ghi ai đã gửi', thay.nhatKy.length === 1 && thay.nhatKy[0].userId === 'u1' && thay.nhatKy[0].action === 'gui_thay_phieu' && thay.nhatKy[0].details.includes('Chị Hoa'), thay.nhatKy)
    await gui(thay, phieuMay({ nguoiBan: 'u2' }))
    dung('… gửi lại không thêm dòng nhật ký', thay.nhatKy.length === 1)
    const minh = cuaHang()
    await gui(minh, phieuMay({ nguoiBan: 'u1' }))
    dung('tự gửi phiếu của mình ⇒ không có dòng «gửi thay»', minh.nhatKy.length === 0 && minh.ghi.find((g) => g.ten === 'transaction.create')?.a?.data?.createdBy === 'u1')
    const mat = cuaHang()
    const g2 = await gui(mat, phieuMay({ nguoiBan: 'da-xoa' }))
    dung('tài khoản người bán không còn ⇒ vẫn ghi, đứng tên người gửi', g2.ma === 201 && mat.ghi.find((g) => g.ten === 'transaction.create')?.a?.data?.createdBy === 'u1')
    const nvCN1 = { user: { branchId: 'cn-1', role: 'staff', permissions: ['pos.create_order'] } }
    const saiCN = cuaHang()
    const g3 = await gui(saiCN, phieuMay({ chiNhanh: 'cn-2' }), nvCN1)
    dung('đang ở chi nhánh khác nơi bán ⇒ 409 SAI_CHI_NHANH, không ghi', g3.ma === 409 && g3.than?.code === 'SAI_CHI_NHANH' && saiCN.phieu.size === 0, g3)
    dung('đúng chi nhánh ⇒ ghi', (await gui(saiCN, phieuMay({ chiNhanh: 'cn-1' }), nvCN1)).ma === 201)
    saiCN.phieu.get(SO).branchId = 'cn-2'
    const g4 = await gui(saiCN, phieuMay({ chiNhanh: 'cn-2' }), nvCN1)
    dung('phiếu đã vào sổ ở chi nhánh bán, người gửi đã sang chi nhánh khác ⇒ vẫn trả daCo để máy thôi gửi', g4.ma === 200 && g4.than?.data?.daCo === true, g4)
    dung('phiên chưa gắn chi nhánh ⇒ không chặn oan', (await gui(cuaHang(), phieuMay({ chiNhanh: 'cn-2' }))).ma === 201)

    // 9. bỏ phiếu trên máy
    const hoiSo = (ch: ReturnType<typeof cuaHang>, so: string) => goi(ch, transactionsRouter, 'get', '/ngoai-tuyen', undefined, { req: { query: { so } } })
    const bo = cuaHang()
    dung('hỏi một số chưa vào sổ ⇒ phieu: null', (await hoiSo(bo, SO)).than?.data?.phieu === null)
    dung('hỏi số sai khuôn ⇒ 400', (await hoiSo(bo, 'HD1')).ma === 400)
    const thanBo = { receiptNumber: SO, luc: '2026-12-27T03:15:30Z', boLuc: '2026-12-27T03:40:00Z', tong: 212000, nguoiBan: 'Chị Hoa', nguoiBo: 'Thu Ngân', vaoGio: false, hang: [{ ten: 'Hàng A', soLuong: 2 }] }
    const guiBo = (ch: ReturnType<typeof cuaHang>, b: any) => goi(ch, transactionsRouter, 'post', '/ngoai-tuyen/bo', b)
    const b1 = await guiBo(bo, thanBo)
    const chu = bo.nhatKy[0]?.details || ''
    dung('bỏ phiếu ⇒ một dòng nhật ký đủ số phiếu, tiền, ai bán, ai bỏ, giờ VN, hàng', b1.ma === 200 && bo.nhatKy.length === 1 && [SO, '212.000₫', 'Chị Hoa bán lúc 10:15 27/12/2026', 'Thu Ngân bỏ lúc 10:40 27/12/2026', '2 × Hàng A'].every((x) => chu.includes(x)), chu)
    const b2 = await guiBo(bo, thanBo)
    dung('báo lại ⇒ không thêm dòng', b2.ma === 200 && b2.than?.data?.daCo === true && bo.nhatKy.length === 1)
    const b4 = await gui(bo, phieuMay({ customerId: 'k1', customerName: 'Chị Lan', status: 'partial', amountReceived: 0 }))
    dung('phiếu đã báo bỏ mà máy gửi lên (máy chạy từ bản chép cũ) ⇒ 409 DA_BO, câu nói rõ số phiếu và lúc báo bỏ', b4.ma === 409 && b4.than?.code === 'DA_BO'
        && b4.than.error.includes(SO) && /đã được bỏ .*lúc \d\d:\d\d \d\d\/\d\d\/\d{4}/.test(b4.than.error), b4)
    dung('… không ghi phiếu, không trừ kho, không ghi nợ khách', bo.phieu.size === 0 && bo.ton() === 10 && !bo.ghi.some((g) => /^(transaction|debtEntry|inventoryTransaction)\.create$|^customer\.update$/.test(g.ten)), bo.ghi.map((g) => g.ten))
    dung('… số khác của cùng máy ⇒ vẫn ghi', (await gui(bo, phieuMay({ receiptNumber: 'HDM261227-101531-K7Q' }))).ma === 201)
    const vaoSo = cuaHang()
    await gui(vaoSo, p)
    dung('số đã vào sổ ⇒ hỏi ra id', !!(await hoiSo(vaoSo, SO)).than?.data?.phieu?.id)
    const b3 = await guiBo(vaoSo, thanBo)
    dung('bỏ một phiếu đã vào sổ ⇒ 409 DA_GHI, không thêm dòng nhật ký', b3.ma === 409 && b3.than?.code === 'DA_GHI' && vaoSo.nhatKy.length === 0, b3)
    const nhatKyBo = { ...bo.nhatKy[0] }
    dung('mã dòng nhật ký đặt theo số phiếu, tìm bằng khoá chính', String(nhatKyBo.id).includes(SO) && !bo.ghi.some((g) => g.ten === 'auditLog.findFirst'), nhatKyBo.id)
    vaoSo.nhatKy.push(nhatKyBo)
    dung('đã vào sổ rồi thì gửi lại vẫn là daCo, kể cả khi có dòng báo bỏ (hai việc chạy sát nhau)', (await gui(vaoSo, p)).than?.data?.daCo === true)
    // gửi và bỏ cùng một số đúng lúc nhau (lượt gửi bị máy bỏ cuộc vẫn đang chạy trên máy chủ): lượt sau phải thấy việc của lượt trước
    const boTruoc = cuaHang({ luotKia: (ch) => { if (!ch.nhatKy.length) ch.nhatKy.push(nhatKyBo) } })
    const b5 = await gui(boTruoc, p)
    dung('đang gửi thì số vừa được báo bỏ ⇒ 409 DA_BO, không ghi phiếu, không trừ kho', b5.ma === 409 && b5.than?.code === 'DA_BO' && boTruoc.phieu.size === 0 && boTruoc.ton() === 10, b5)
    const guiTruoc = cuaHang({ luotKia: (ch) => { ch.phieu.set(SO, { id: 't1', receiptNumber: SO }) } })
    const b6 = await guiBo(guiTruoc, thanBo)
    dung('đang báo bỏ thì phiếu vừa vào sổ ⇒ 409 DA_GHI, không thêm dòng nhật ký', b6.ma === 409 && b6.than?.code === 'DA_GHI' && guiTruoc.nhatKy.length === 0, b6)
    const khoaSo = (ch: ReturnType<typeof cuaHang>) => ch.ghi.filter((g) => g.ten === 'khoa').map((g) => g.a[0])
    dung('hai việc giành CÙNG một khoá theo số phiếu', khoaSo(boTruoc)[0] === khoaSo(guiTruoc)[0] && String(khoaSo(boTruoc)[0]).includes(SO), [khoaSo(boTruoc), khoaSo(guiTruoc)])
    // một kết nối CSDL cho mọi phiếu đang tới: đợi mặc định 2 giây là trả 500, đợi quá giây 15 thì web đã bỏ cuộc mà phiếu vẫn vào sổ
    const choKetNoi = [boTruoc, guiTruoc].flatMap((ch) => ch.ghi.filter((g) => g.ten === 'giaoDich').map((g) => g.a?.maxWait))
    dung('giao dịch bán và báo bỏ đợi kết nối 5 tới 10 giây', choKetNoi.length === 2 && choKetNoi.every((ms) => ms >= 5000 && ms <= 10000), choKetNoi)
    const chiGuiThay = cuaHang()
    chiGuiThay.nhatKy.push({ id: 'n1', createdAt: new Date(), entity: 'Transaction', action: 'gui_thay_phieu', entityId: SO })
    dung('dòng nhật ký khác của cùng số ⇒ không coi là đã bỏ', (await gui(chiGuiThay, p)).ma === 201)
    dung('thân bỏ phiếu thiếu tiền ⇒ 400', (await guiBo(cuaHang(), { ...thanBo, tong: undefined })).ma === 400)

    // 10. đường bán thường không đổi luật
    const thuong = cuaHang()
    const t1 = await goi(thuong, transactionsRouter, 'post', '/', p)
    dung('POST / : client gửi số phiếu + ngày bán ⇒ vẫn bị bỏ', t1.ma === 201 && /^HD\d+$/.test(t1.than?.data?.receiptNumber) && thuong.ghi.find((g) => g.ten === 'transaction.create')?.a?.data?.transactionDate === null, t1.than?.data)
    const t2 = cuaHang({ chenTruocKhiGhi: undefined })
    const goc = Date.now
    Date.now = () => 1_800_000_000_000
    t2.phieu.set('HD18000000000000002', { receiptNumber: 'x' })
    const t3 = await goi(t2, transactionsRouter, 'post', '/', p)
    Date.now = goc
    dung('POST / : trùng số do máy chủ cấp ⇒ vẫn tự đổi số rồi ghi', t3.ma === 201 && t2.phieu.size === 2, { ma: t3.ma, so: [...t2.phieu.keys()] })

    const t4 = cuaHang()
    await goi(t4, transactionsRouter, 'post', '/', phieuMay({ nguoiBan: 'u2', chiNhanh: 'cn-9' }))
    dung('POST / : client tự khai người bán ⇒ vẫn bị bỏ', t4.ghi.find((g) => g.ten === 'transaction.create')?.a?.data?.createdBy === 'u1')

    // 11. khách đang nợ
    const kh = cuaHang()
    const n1 = await goi(kh, customersRouter, 'get', '/', undefined, { req: { query: { coNo: '1', pageSize: '30' } } })
    const cau = kh.ghi.find((g) => g.ten === 'customer.findMany')?.a
    dung('khách ?coNo=1 ⇒ lọc nợ > 0, nợ nhiều trước, báo locNo', n1.than?.data?.locNo === true && cau?.where?.debt?.gt === 0 && cau.orderBy[0].debt === 'desc' && cau.take === 30, { cau, d: n1.than?.data })
    const kh2 = cuaHang()
    const n2 = await goi(kh2, customersRouter, 'get', '/', undefined, { req: { query: {} } })
    const cau2 = kh2.ghi.find((g) => g.ten === 'customer.findMany')?.a
    dung('không có coNo ⇒ y như cũ', !('locNo' in n2.than.data) && !cau2.where.debt && cau2.orderBy[0].createdAt === 'desc', cau2)

    // 12. trùng số: phiếu KHÁC thì không nuốt…
    const motMon = (id: string, ten: string) => phieuMay({ items: [{ productId: id, productName: ten, quantity: 1, unitPrice: 50000, lineTotal: 50000 }], subtotal: 50000, total: 50000, amountReceived: 50000 })
    const haiMay = cuaHang()
    await gui(haiMay, motMon('p1', 'Hàng A'))
    const may2 = await gui(haiMay, motMon('p2', 'Hàng B'))
    dung('hai máy cùng đuôi bán cùng giây, cùng 50.000đ một dòng mà khác hàng ⇒ 409 TRUNG_SO, không trả phiếu máy kia', may2.ma === 409 && may2.than?.code === 'TRUNG_SO' && !may2.than.data && haiMay.phieu.size === 1, may2)
    const haiCai = await gui(haiMay, phieuMay({ items: [{ productId: 'p1', productName: 'Hàng A', quantity: 2, unitPrice: 25000, lineTotal: 50000 }], subtotal: 50000, total: 50000 }))
    dung('… cùng hàng, cùng tiền mà khác số lượng / đơn giá ⇒ 409', haiCai.ma === 409 && haiCai.than?.code === 'TRUNG_SO', haiCai)
    const coKhach = cuaHang()
    await gui(coKhach, phieuMay({ customerId: 'k1', customerName: 'Chị Lan' }))
    dung('… cùng hàng mà khác khách ⇒ 409', (await gui(coKhach, phieuMay({ customerId: 'k2', customerName: 'Anh Nam' }))).than?.code === 'TRUNG_SO')
    dung('… phiếu đã ghi có khách, phiếu gửi là khách lẻ ⇒ 409', (await gui(coKhach, p)).than?.code === 'TRUNG_SO')
    const khachLe = cuaHang()
    await gui(khachLe, p)
    dung('… phiếu đã ghi là khách lẻ, phiếu gửi có khách ⇒ 409', (await gui(khachLe, phieuMay({ customerId: 'k1', customerName: 'Chị Lan' }))).than?.code === 'TRUNG_SO')
    const duaKhac = cuaHang({ chenTruocKhiGhi: (kho) => kho.set(SO, { ...motMon('p2', 'Hàng B'), id: 't-may-kia', branchId: null, createdAt: new Date(), transactionDate: new Date() }) })
    const dk = await gui(duaKhac, motMon('p1', 'Hàng A'))
    dung('… phiếu máy kia vào sổ đúng lúc phiếu này đang ghi ⇒ 409 TRUNG_SO, không nói «đã ghi»', dk.ma === 409 && dk.than?.code === 'TRUNG_SO' && duaKhac.phieu.size === 1, dk)

    // … còn gửi lại ĐÚNG phiếu đó thì phải nhận ra, dữ liệu trên máy chủ có đổi sau khi ghi cũng vậy
    const duDang = phieuMay({
        customerId: 'k1', customerName: 'Chị Lan', customerPhone: '090', status: 'partial', amountReceived: 100000, subtotal: 1199999.999999, total: 1200000,
        items: [
            { productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 1, unitPrice: 900000, lineTotal: 900000, selectedUnit: 'Hộp' },
            { productId: 'p2', productName: 'Hàng B', sku: 'B1', quantity: 3, unitPrice: 33333.333333, lineTotal: 99999.999999, isBundle: true, bundleId: 'cb1' },
            { productId: 'p1', productName: 'Hàng A', sku: 'A1', quantity: 2, unitPrice: 100000, lineTotal: 200000, selectedUnit: 'Cái', isBundle: true, bundleId: 'cb1' },
            { productId: 'p2', productName: 'Hàng B', sku: 'B1', quantity: 1, unitPrice: 0, lineTotal: 0 },
        ],
    })
    const tuy: Tuy = { ton: 100 }
    const doiSau = cuaHang(tuy)
    const d1 = await gui(doiSau, duDang)
    const nhanRa = async (ten: string) => {
        const r = await gui(doiSau, duDang)
        dung(`gửi lại đúng phiếu, ${ten} ⇒ vẫn nhận ra, không ghi thêm`, r.ma === 200 && r.than?.data?.daCo === true && r.than.data.id === d1.than?.data?.id && doiSau.phieu.size === 1, r)
    }
    dung('phiếu đơn vị quy đổi + combo + quà 0 đồng + đơn giá lẻ ⇒ ghi, trừ kho theo đơn vị gốc', d1.ma === 201 && doiSau.ton() === 100 - 16, { ma: d1.ma, ton: doiSau.ton() })
    await nhanRa('chưa có gì đổi')
    const daGhi = doiSau.phieu.get(SO)
    daGhi.items.reverse()
    await nhanRa('máy chủ trả các dòng theo thứ tự khác')
    Object.assign(daGhi, { amountReceived: 1200000, status: 'completed', payments: [...daGhi.payments, { type: 'transfer', amount: 1100000 }] })
    await nhanRa('khách đã trả hết nợ')
    Object.assign(daGhi, { customerName: 'Chị Lan (sửa tên)', customerPhone: '091', notes: 'sửa ghi chú' })
    await nhanRa('đã sửa tên khách và ghi chú trên phiếu')
    Object.assign(daGhi, { status: 'voided', notes: `[Cập nhật] → ${SO}.1` })
    await nhanRa('phiếu đã được sửa thành phiếu .1')
    Object.assign(daGhi, { status: 'returned', returnedAt: new Date() })
    await nhanRa('phiếu đã trả hàng')
    // như lib/mergeProduct: dòng phiếu cũ sang mã đích, số lượng × hệ số, đơn giá ÷ hệ số
    tuy.gop = { p1: 'p9' }
    for (const i of daGhi.items) if (i.productId === 'p1') Object.assign(i, { productId: 'p9', sku: 'A9', productName: 'Hàng A (cái)', quantity: i.quantity * 10, unitPrice: i.unitPrice / 10 })
    await nhanRa('một mặt hàng đã gộp sang mã khác')
    Object.assign(daGhi, { customerId: null })
    tuy.khachMat = true
    await nhanRa('khách đã bị xoá khỏi danh sách (phiếu mất khách)')
    tuy.gop = { p1: 'p9', p9: 'p1' }
    await nhanRa('con trỏ gộp mã đi vòng tròn')
    const gopKhacHang = await laPhieuDaGhi(cuaHang({ gop: { p1: 'p9' } }).prisma, { total: 1, items: [d('p9', 10, 5000)] }, { total: 1, items: [d('p2')] })
    dung('gộp mã không làm hai mặt hàng khác nhau thành một', gopKhacHang === false)

    const docHong = cuaHang({ docKhachHong: true })
    docHong.phieu.set(SO, { ...p, customerId: null, id: 't1', branchId: null, createdAt: new Date() })
    const dh = await gui(docHong, phieuMay({ customerId: 'k1' }))
    dung('đang so mà CSDL hỏng ⇒ 500 (máy gửi lại sau), không kết luận «phiếu khác»', dh.ma === 500 && dh.than?.code === undefined, dh)
    const gopHong = await laPhieuDaGhi({ product: { findMany: async () => { throw new Error('mất kết nối CSDL') } } }, { total: 1, items: [d('p1')] }, { total: 1, items: [d('p2')] }).catch((e) => e.message)
    dung('… đọc mã đã gộp mà hỏng cũng vậy: ném ra, không kết luận «đã ghi»', gopHong === 'mất kết nối CSDL', gopHong)
    const chuaChiNhanh = cuaHang()
    await gui(chuaChiNhanh, p)
    const cn = await gui(chuaChiNhanh, p, nvCN1)
    dung('phiếu ghi lúc phiên chưa gắn chi nhánh, người ở chi nhánh gửi lại ⇒ vẫn nhận ra', cn.ma === 200 && cn.than?.data?.daCo === true, cn)

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(2) })
