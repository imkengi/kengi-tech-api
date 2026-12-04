/**
 * Kiểm THU NỢ KHÁCH = PHIẾU THU SỔ QUỸ (lib/thuNoKhach.ts) — npx tsx scripts/check-thu-no-khach.ts
 *
 * Từ 04/12/2026 MỌI chỗ thu nợ chung của khách (trang Khách hàng, Công Nợ, máy bán hàng, app Android, MCP) đi qua
 * `thuNoKhach`: một phiếu thu «Thu nợ» + trừ nợ có điều kiện + dòng sổ nợ + bút toán trong MỘT giao dịch; huỷ qua
 * `huyDongThuNo` / `huyPhieuThu`. Prisma giả trong bộ này giữ trạng thái thật (khách, phiếu, sổ nợ, bút toán, ngân hàng),
 * `$transaction` lỗi thì TRẢ LẠI trạng thái cũ như DB thật, và chỉ trả cột được `select` — ca nào cũng soát cả
 * "phải ghi đúng" lẫn "phải KHÔNG ghi gì".
 */
import { thuNoKhach, huyDongThuNo, cachNhanTuHinhThuc, loiThuNoChoHttp, LoiThuNo, RX_DONG_PHIEU_THU } from '../src/lib/thuNoKhach'

let dem = 0, hong = 0
function kiem(ten: string, dung: boolean, chiTiet?: unknown) {
    dem++
    if (dung) console.log(`  ✓ ${ten}`)
    else { hong++; console.log(`  ✗ ${ten}${chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`) }
}

type TrangThai = {
    khach: any[]; phieu: any[]; so: any[]; butToan: any[]; nganHang: any[]
    kvCfg: any | null; kvMap: any[]; khoa: any[]
}
let soId = 0
const id = (tien: string) => `${tien}${(++soId).toString(36).padStart(6, '0')}`
const chon = (r: any, select?: any) => {
    if (!r) return r
    if (!select) return { ...r }
    const o: any = {}
    for (const k of Object.keys(select)) if (select[k]) o[k] = r[k]
    return o
}
const khop = (r: any, where: any): boolean => {
    if (!where) return true
    for (const [k, v] of Object.entries(where)) {
        if (k === 'OR') { if (!(v as any[]).some(w => khop(r, w))) return false; continue }
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            const o: any = v
            if ('in' in o && !o.in.includes(r[k])) return false
            if ('gte' in o && !(Number(r[k]) >= o.gte)) return false
            if ('contains' in o && !String(r[k] ?? '').includes(o.contains)) return false
            if ('equals' in o && r[k] !== o.equals) return false
            continue
        }
        if (r[k] !== v) return false
    }
    return true
}
const doiNo = (r: any, data: any) => {
    const d = data.debt
    if (d && typeof d === 'object') {
        if ('decrement' in d) r.debt = Number(r.debt) - d.decrement
        if ('increment' in d) r.debt = Number(r.debt) + d.increment
    } else if (d !== undefined) r.debt = d
}

function taoDb(dau: Partial<TrangThai> = {}, o: { docNoCu?: number } = {}) {
    let st: TrangThai = {
        khach: [], phieu: [], so: [], butToan: [], nganHang: [], kvCfg: null, kvMap: [], khoa: [],
        ...structuredClone(dau),
    }
    let docNoCu = o.docNoCu   // giả lần đọc nợ NGOÀI giao dịch thấy số cũ (máy khác vừa thu xong)
    const db: any = {
        customer: {
            findUnique: async ({ where, select }: any) => {
                const r = st.khach.find(k => k.id === where.id)
                if (!r) return null
                const ra = chon(r, select)
                if (docNoCu !== undefined && 'debt' in ra) { ra.debt = docNoCu; docNoCu = undefined }
                return ra
            },
            updateMany: async ({ where, data }: any) => {
                const ds = st.khach.filter(k => khop(k, where))
                ds.forEach(k => doiNo(k, data))
                return { count: ds.length }
            },
            update: async ({ where, data }: any) => {
                const r = st.khach.find(k => k.id === where.id)
                if (!r) { const e: any = new Error('Record to update not found'); e.code = 'P2025'; throw e }
                doiNo(r, data)
                return { ...r }
            },
        },
        cashReceipt: {
            create: async ({ data }: any) => { const r = { id: id('cr'), status: 'active', ...data }; st.phieu.push(r); return { ...r } },
            findUnique: async ({ where }: any) => { const r = st.phieu.find(p => p.id === where.id); return r ? { ...r } : null },
            update: async ({ where, data }: any) => { const r = st.phieu.find(p => p.id === where.id); Object.assign(r, data); return { ...r } },
        },
        debtEntry: {
            create: async ({ data }: any) => { const r = { id: id('de'), createdAt: new Date(), ...data }; st.so.push(r); return { ...r } },
            findFirst: async ({ where }: any) => { const r = st.so.find(d => khop(d, where)); return r ? { ...r } : null },
            delete: async ({ where }: any) => { const i = st.so.findIndex(d => d.id === where.id); const [r] = st.so.splice(i, 1); return r },
        },
        journalEntry: {
            create: async ({ data }: any) => {
                if (st.butToan.some(b => b.reference === data.reference)) { const e: any = new Error('Unique constraint failed'); e.code = 'P2002'; throw e }
                const r = { id: id('je'), ...data }; st.butToan.push(r); return { ...r }
            },
            findMany: async ({ where }: any) => st.butToan.filter(b => khop(b, where)).map(b => ({ ...b })),
        },
        bankTransaction: { create: async ({ data }: any) => { st.nganHang.push({ ...data }); return { ...data } } },
        kiotVietConfig: { findUnique: async ({ select }: any) => (st.kvCfg ? chon(st.kvCfg, select) : null) },
        kiotVietMap: { findMany: async ({ where, select }: any) => st.kvMap.filter(m => khop(m, where)).map(m => chon(m, select)) },
        periodLock: { findFirst: async ({ where }: any) => st.khoa.find(l => khop(l, { isActive: where.isActive })) ?? null },
        $transaction: async (fn: (tx: any) => Promise<any>) => {
            const truoc = structuredClone(st)
            try { return await fn(db) } catch (e) { st = truoc; throw e }
        },
    }
    return { db, st: () => st }
}

const homNayVN = () => new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10)
const ngayVNCua = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)
async function loiCua(p: Promise<unknown>): Promise<any> { try { await p; return null } catch (e) { return e } }
const K = (no: number, x: any = {}) => ({ id: 'k1', name: 'Chị Lan', code: 'KH0001', phone: '09xx-mau', debt: no, ...x })

async function main() {
    console.log('— thu nợ: ghi đúng')
    {
        const { db, st } = taoDb({ khach: [K(1_000_000)] })
        const kq = await thuNoKhach(db, { customerId: 'k1', soTien: 400_000, hinhThuc: 'cash', ghiChu: 'trả bớt tháng 11' })
        const s = st()
        const p = s.phieu[0]
        kiem('một phiếu thu debt_collection gắn khách', s.phieu.length === 1 && p.category === 'debt_collection' && p.customerId === 'k1' && p.amount === 400_000, p)
        kiem('«Nhận bằng» = Tiền mặt, mô tả có tên + mã + ghi chú', p.receivedVia === 'Tiền mặt' && p.description === 'Thu nợ khách Chị Lan (KH0001) — trả bớt tháng 11', p)
        kiem('nợ còn 600.000 và trả noConLai đúng', s.khach[0].debt === 600_000 && kq.noConLai === 600_000)
        const d = s.so[0]
        kiem('dòng sổ nợ «Thu nợ - phiếu thu <id>» mang số dư sau thu', s.so.length === 1 && d.type === 'payment' && d.amount === 400_000
            && RX_DONG_PHIEU_THU.exec(d.description)?.[1] === p.id && d.balance === 600_000, d)
        const b = s.butToan[0]
        kiem('bút toán COLLECT-CR-<phiếu> Nợ 111 / Có 131 đúng số', s.butToan.length === 1 && b.reference === `COLLECT-CR-${p.id}`
            && b.debitAccount === '111' && b.creditAccount === '131' && b.amount === 400_000, b)
        kiem('tiền mặt thì không soi gương ngân hàng', s.nganHang.length === 0)
        kiem('ngày bút toán = ngày phiếu theo giờ VN', b.date === ngayVNCua(p.date), { b: b.date, p: p.date })
    }
    {
        const { db, st } = taoDb({ khach: [K(1_000_000)] })
        await thuNoKhach(db, { customerId: 'k1', soTien: 300_000, hinhThuc: 'transfer' })
        const s = st()
        kiem('mã transfer (app/máy bán hàng) ⇒ «Chuyển khoản», bút toán Nợ 112', s.phieu[0].receivedVia === 'Chuyển khoản' && s.butToan[0].debitAccount === '112', [s.phieu[0].receivedVia, s.butToan[0].debitAccount])
    }
    {
        const { db, st } = taoDb({ khach: [K(1_000_000)] })
        await thuNoKhach(db, { customerId: 'k1', soTien: 250_000, bankAccountId: 'tk-1' })
        const s = st()
        kiem('có tài khoản ⇒ «Chuyển khoản», Nợ 112, soi gương ngân hàng TIỀN VÀO đúng số',
            s.phieu[0].receivedVia === 'Chuyển khoản' && s.butToan[0].debitAccount === '112'
            && s.nganHang.length === 1 && s.nganHang[0].type === 'credit' && s.nganHang[0].amount === 250_000 && s.nganHang[0].bankAccountId === 'tk-1', s.nganHang)
    }
    {
        const { db, st } = taoDb({ khach: [K(1_000_000)] })
        await thuNoKhach(db, { customerId: 'k1', soTien: 100_000, hinhThuc: 'ewallet' })
        kiem('ví điện tử ⇒ «Ví điện tử», Nợ 112 như đường cũ', st().phieu[0].receivedVia === 'Ví điện tử' && st().butToan[0].debitAccount === '112')
    }
    {
        const { db, st } = taoDb({ khach: [K(99_999.6)] })
        const kq = await thuNoKhach(db, { customerId: 'k1', soTien: 100_000 })
        kiem('nợ lẻ 99.999,6 thu tròn 100.000 ⇒ kẹp về 0, không âm', st().khach[0].debt === 0 && kq.noConLai === 0 && st().so[0].balance === 0, st().khach[0].debt)
    }
    {
        const { db, st } = taoDb({ khach: [K(1_000_000)] })
        const hom = new Date(Date.now() - 2 * 86400_000)
        await thuNoKhach(db, { customerId: 'k1', soTien: 100_000, ngay: hom })
        const s = st()
        kiem('thu lùi ngày: phiếu, dòng sổ, bút toán cùng ngày đó', +s.phieu[0].date === +hom && +s.so[0].createdAt === +hom && s.butToan[0].date === ngayVNCua(hom))
    }

    console.log('— thu nợ: phải từ chối và KHÔNG ghi gì')
    const tuChoi = async (ten: string, dau: Partial<TrangThai>, vao: any, status: number, code?: string, chu?: RegExp, o: { docNoCu?: number } = {}) => {
        const { db, st } = taoDb(dau, o)
        const truoc = JSON.stringify(st())
        const e = await loiCua(thuNoKhach(db, vao))
        const h = loiThuNoChoHttp(e)
        kiem(ten, !!h && h.status === status && (!code || h.code === code) && (!chu || chu.test(h.error)) && JSON.stringify(st()) === truoc,
            h ?? String(e))
    }
    await tuChoi('thu QUÁ nợ ⇒ 400 nói rõ số nợ (bản cũ cắt âm thầm)', { khach: [K(800_000)] }, { customerId: 'k1', soTien: 1_000_000 }, 400, undefined, /800\.000/)
    await tuChoi('khách hết nợ ⇒ 400', { khach: [K(0)] }, { customerId: 'k1', soTien: 1_000 }, 400, undefined, /không còn nợ/)
    await tuChoi('khách trả trước (nợ âm) ⇒ 400', { khach: [K(-50_000)] }, { customerId: 'k1', soTien: 1_000 }, 400)
    await tuChoi('số tiền 0 ⇒ 400', { khach: [K(800_000)] }, { customerId: 'k1', soTien: 0 }, 400)
    await tuChoi('không có khách ⇒ 404', { khach: [] }, { customerId: 'k9', soTien: 1_000 }, 404)
    await tuChoi('khách nợ theo KiotViet ⇒ 409 NO_THEO_KIOTVIET',
        { khach: [K(800_000)], kvCfg: { id: 'default', enabled: true, syncCustomers: true }, kvMap: [{ entity: 'customer', localId: 'k1' }] },
        { customerId: 'k1', soTien: 100_000 }, 409, 'NO_THEO_KIOTVIET')
    await tuChoi('ngày sau hôm nay ⇒ 400', { khach: [K(800_000)] }, { customerId: 'k1', soTien: 100_000, ngay: new Date(Date.now() + 2 * 86400_000) }, 400, undefined, /sau hôm nay/)
    await tuChoi('lùi ngày vào kỳ đã khoá sổ ⇒ 423 PERIOD_LOCKED',
        { khach: [K(800_000)], khoa: [{ isActive: true, lockDate: '2026-11-30', periodType: 'month', createdAt: new Date() }] },
        { customerId: 'k1', soTien: 100_000, ngay: new Date('2026-11-15T05:00:00Z') }, 423, 'PERIOD_LOCKED')
    await tuChoi('máy khác vừa thu (đọc thấy nợ cũ) ⇒ 409, không phiếu nào, nợ giữ nguyên',
        { khach: [K(100_000)] }, { customerId: 'k1', soTien: 500_000 }, 409, undefined, /vừa thay đổi/, { docNoCu: 1_000_000 })
    {
        const { db, st } = taoDb({ khach: [K(800_000)], kvCfg: { id: 'default', enabled: false, syncCustomers: true }, kvMap: [{ entity: 'customer', localId: 'k1' }] })
        await thuNoKhach(db, { customerId: 'k1', soTien: 100_000 })
        kiem('KiotViet đã TẮT ⇒ thu bình thường (không chặn oan)', st().phieu.length === 1)
    }
    {
        const { db, st } = taoDb({ khach: [K(800_000)], khoa: [{ isActive: true, lockDate: '2026-11-30', periodType: 'month', createdAt: new Date() }] })
        await thuNoKhach(db, { customerId: 'k1', soTien: 100_000 })
        kiem('có khoá sổ kỳ trước ⇒ thu HÔM NAY vẫn được', st().phieu.length === 1 && homNayVN() > '2026-11-30')
    }

    console.log('— huỷ dòng thu nợ')
    {
        const { db, st } = taoDb({ khach: [K(1_000_000)] })
        await thuNoKhach(db, { customerId: 'k1', soTien: 400_000, bankAccountId: 'tk-1' })
        const dong = st().so[0]
        const cach = await huyDongThuNo(db, dong, { lyDo: 'Huỷ từ sổ Công Nợ' })
        const s = st()
        const p = s.phieu[0]
        kiem('dòng của phiếu Sổ quỹ ⇒ huỷ CHÍNH phiếu (Sổ quỹ thấy «đã huỷ», có lý do)', cach === 'phieu-thu' && p.status === 'cancelled' && p.cancelReason === 'Huỷ từ sổ Công Nợ', p)
        kiem('nợ về lại 1.000.000, dòng sổ biến mất', s.khach[0].debt === 1_000_000 && s.so.length === 0)
        kiem('bút toán thu nợ được đảo (VOID-COLLECT-CR-…)', s.butToan.some(b => b.reference === `VOID-COLLECT-CR-${p.id}` && b.debitAccount === '131' && b.amount === 400_000))
        kiem('ngân hàng ghi TIỀN RA đảo đúng số', s.nganHang.length === 2 && s.nganHang[1].type === 'debit' && s.nganHang[1].amount === 400_000)
    }
    {
        const dong = { id: 'de-hd', customerId: 'k1', type: 'payment', amount: 200_000, description: 'Thanh toán nợ HĐ HD000123' }
        const { db, st } = taoDb({ khach: [K(500_000)], so: [dong] })
        const truoc = JSON.stringify(st())
        const e = await loiCua(huyDongThuNo(db, dong, { lyDo: 'x' }))
        kiem('dòng thu nợ THEO HOÁ ĐƠN ⇒ 409 chỉ đường, không đổi gì', e instanceof LoiThuNo && e.status === 409 && /HD000123/.test(e.message) && JSON.stringify(st()) === truoc, String(e))
    }
    {
        const dong = { id: 'de-cu', customerId: 'k1', type: 'payment', amount: 150_000, description: 'Trả nợ' }
        const { db, st } = taoDb({
            khach: [K(500_000)], so: [dong],
            butToan: [{ id: 'je-cu', reference: 'COLLECT-DEBT-de-cu', debitAccount: '111', creditAccount: '131', amount: 150_000, date: '2026-11-01' }],
        })
        const cach = await huyDongThuNo(db, dong, { lyDo: 'x' })
        const s = st()
        kiem('dòng thủ công cũ ⇒ xoá dòng, cộng lại nợ', cach === 'thu-cong' && s.so.length === 0 && s.khach[0].debt === 650_000)
        kiem('… và ĐẢO bút toán COLLECT-DEBT của chính dòng đó (bản cũ để nguyên)', s.butToan.some(b => b.reference === 'VOID-COLLECT-DEBT-de-cu' && b.debitAccount === '131'))
    }
    {
        const e = await loiCua(huyDongThuNo(taoDb({ khach: [K(1)] }).db, { id: 'x', type: 'debt', amount: 1, description: 'Ghi nợ' }, { lyDo: 'x' }))
        kiem('dòng ghi nợ (không phải thu) ⇒ 400', e instanceof LoiThuNo && e.status === 400)
    }

    console.log('— đổi hình thức / lỗi ra HTTP')
    const cap: Array<[unknown, string]> = [['', 'Tiền mặt'], [undefined, 'Tiền mặt'], ['cash', 'Tiền mặt'], ['transfer', 'Chuyển khoản'],
        ['bank', 'Chuyển khoản'], ['ewallet', 'Ví điện tử'], ['card', 'Thẻ'], ['MoMo', 'MoMo']]
    for (const [vao, ra] of cap) kiem(`hình thức ${JSON.stringify(vao)} ⇒ «${ra}»`, cachNhanTuHinhThuc(vao) === ra, cachNhanTuHinhThuc(vao))
    const khoa: any = new Error('Kỳ kế toán đã khóa sổ đến 2026-11-30.'); khoa.code = 'PERIOD_LOCKED'
    kiem('lỗi khoá sổ từ bút toán ⇒ 423', loiThuNoChoHttp(khoa)?.status === 423)
    kiem('lỗi lạ ⇒ null (nơi gọi trả 500)', loiThuNoChoHttp(new Error('mất kết nối')) === null)

    console.log(`\n${dem - hong}/${dem} đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
