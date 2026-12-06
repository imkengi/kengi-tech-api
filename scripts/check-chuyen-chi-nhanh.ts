/**
 * check-chuyen-chi-nhanh — CHUYỂN HÀNG GIỮA CHI NHÁNH (phương án A, chủ shop chốt 06/12/2026: nhập tập trung ở chi nhánh
 * chính rồi chuyển). Chạy: npm run check:chuyen-chi-nhanh
 *
 *  A. Hàm thuần: gộp dòng gửi, đọc số thực nhận, ngày VN của bộ lọc.
 *  B. Lõi lib/chuyenChiNhanh trên cửa hàng giả trong bộ nhớ (giao dịch có hoàn tác như Postgres):
 *     gửi từ chi nhánh CHÍNH — chốt theo tồn chi nhánh chính = tồn tổng − hàng ở chi nhánh phụ (cùng số đẩy lên sàn), mã cũ
 *     chưa có dòng kho vẫn gửi được; gửi từ chi nhánh PHỤ — chốt theo dòng kho của nó; thiếu một mã ⇒ huỷ cả phiếu.
 *  C. Nhận đủ / nhận thiếu (phần thiếu về lại kho gửi) / nhận 0, huỷ, hai người bấm cùng lúc; thẻ kho hai đầu mang đúng
 *     chi nhánh + đúng dấu; tổng thẻ kho của một phiếu đã xong = 0; bất biến Σ kho bán được = Product.stock.
 *  D. HTTP thật qua Express, đăng nhập giả: quyền (xem / gửi / nhận), chi nhánh (gửi TỪ chi nhánh mình, nhận phiếu ĐẾN chi
 *     nhánh mình, huỷ phiếu CỦA chi nhánh mình, phiếu không dính chi nhánh mình = 404), dữ liệu sai = 400 trước khi ghi gì.
 *  E. Soát văn bản: mount route, kho chính tạo NGOÀI giao dịch, /admin/migrate + schema có đủ 4 cột, có trong check:all.
 *
 * Không gọi mạng ngoài 127.0.0.1, không đụng CSDL.
 */
import fs from 'fs'
import path from 'path'
import express from 'express'
import type { AddressInfo } from 'net'
import {
    gopDongChuyen, docSoNhan, guiHang, nhanHang, huyPhieu, taiPhieu, tonTaiChiNhanh, LoiChuyenChiNhanh,
} from '../src/lib/chuyenChiNhanh'
import router, { ngayVN } from '../src/routes/chuyenChiNhanh'
import { authMiddleware, canAccessBranch, diDuocMoiChiNhanh } from '../src/middleware/auth'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them: any = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else {
        hong++
        console.log(`  ✗ ${ten}${them !== '' ? ` — ${typeof them === 'string' ? them : JSON.stringify(them)}` : ''}`)
    }
}
const doc = (tep: string) => fs.readFileSync(path.resolve(__dirname, '..', tep), 'utf8')
async function nem(fn: () => Promise<any>): Promise<{ http?: number; msg: string } | null> {
    try { await fn(); return null } catch (e: any) { return { http: e instanceof LoiChuyenChiNhanh ? e.http : undefined, msg: String(e?.message || e) } }
}
function nemNgay(fn: () => any): { http?: number; msg: string } | null {
    try { fn(); return null } catch (e: any) { return { http: e?.http, msg: String(e?.message || e) } }
}

// ═══ Cửa hàng giả trong bộ nhớ ═════════════════════════════════════════════════════════════════════════════════════
/** Trả ĐÚNG các trường được select (bộ giả phải theo select — đọc trường không chọn phải ra undefined như Prisma thật). */
function chon(o: any, select?: any) {
    if (!o) return o ?? null
    if (!select) return { ...o }
    const r: any = {}
    for (const k of Object.keys(select)) if (select[k]) r[k] = o[k]
    return r
}

function taoCuaHang(seed: { branches: any[]; warehouses: any[]; products: any[]; stocks: any[]; users?: any[] }) {
    const st: any = {
        branches: seed.branches.map(x => ({ ...x })),
        warehouses: seed.warehouses.map(x => ({ type: 'main', isDefault: true, isActive: true, ...x })),
        products: seed.products.map(x => ({ productType: 'product', mergedIntoId: null, costPrice: 1000, sku: String(x.id).toUpperCase(), ...x })),
        stocks: seed.stocks.map((x, i) => ({ id: `ws${i}`, ...x })),
        transfers: [] as any[],
        items: [] as any[],
        the: [] as any[],
        users: (seed.users || []).map(x => ({ ...x })),
        tin: [] as any[],      // bảng Notification (lib/baoChuyenChiNhanh)
        dauPush: [] as any[],  // mỗi lần sendPushToStore đọc DeviceToken: người được nhắm tới
    }
    const seq = { n: 0, called: false }   // nextval KHÔNG hoàn tác theo giao dịch — như Postgres
    let dem = 0
    const moiId = (p: string) => `${p}${++dem}`
    const ghi: string[] = []               // mọi lần GHI (để soát "chưa ghi gì")

    const khopGiaTri = (gt: any, dk: any): boolean => {
        if (dk === undefined) return true
        if (dk === null) return gt === null || gt === undefined
        if (typeof dk === 'object' && !(dk instanceof Date)) {
            if ('in' in dk) return dk.in.includes(gt)
            if ('not' in dk) return dk.not === null ? gt != null : (gt != null && gt !== dk.not)   // SQL: NULL <> x không đúng
            if ('contains' in dk) return String(gt ?? '').toLowerCase().includes(String(dk.contains).toLowerCase())
            if ('gte' in dk || 'lte' in dk || 'gt' in dk) {
                if (dk.gte !== undefined && !(gt >= dk.gte)) return false
                if (dk.lte !== undefined && !(gt <= dk.lte)) return false
                if (dk.gt !== undefined && !(gt > dk.gt)) return false
                return true
            }
            throw new Error('bộ giả chưa hiểu điều kiện: ' + JSON.stringify(dk))
        }
        return gt === dk
    }
    const khop = (o: any, where: any, quanHe?: (o: any, k: string, v: any) => boolean | undefined): boolean => {
        if (!where) return true
        for (const [k, v] of Object.entries(where)) {
            if (k === 'AND') { if (!(v as any[]).every(w => khop(o, w, quanHe))) return false; continue }
            if (k === 'OR') { if (!(v as any[]).some(w => khop(o, w, quanHe))) return false; continue }
            const qh = quanHe?.(o, k, v)
            if (qh !== undefined) { if (!qh) return false; continue }
            if (!khopGiaTri(o[k], v)) return false
        }
        return true
    }
    const apDung = (o: any, data: any) => {
        for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === 'object' && !(v instanceof Date) && ('increment' in (v as any) || 'decrement' in (v as any))) {
                o[k] = (Number(o[k]) || 0) + ((v as any).increment ?? 0) - ((v as any).decrement ?? 0)
            } else o[k] = v
        }
        o.updatedAt = new Date()
    }
    const kho = (id: string | null) => st.warehouses.find((w: any) => w.id === id) || null
    const qhPhieu = (o: any, k: string, v: any) => {
        if (k === 'fromWarehouse') return !!kho(o.fromWarehouseId) && khop(kho(o.fromWarehouseId), v.is)
        if (k === 'toWarehouse') return !!kho(o.toWarehouseId) && khop(kho(o.toWarehouseId), v.is)
        return undefined
    }
    const kemPhieu = (p: any, include: any) => {
        const r: any = { ...p }
        if (include?.items) r.items = st.items.filter((i: any) => i.transferId === p.id).map((i: any) => ({ ...i }))
        if (include?.fromWarehouse) r.fromWarehouse = chon(kho(p.fromWarehouseId), include.fromWarehouse.select)
        if (include?.toWarehouse) r.toWarehouse = chon(kho(p.toWarehouseId), include.toWarehouse.select)
        if (include?._count) r._count = { items: st.items.filter((i: any) => i.transferId === p.id).length }
        return r
    }
    const loiP2002 = (cot: string) => Object.assign(new Error(`Unique constraint failed on the fields: (\`${cot}\`)`), { code: 'P2002', meta: { target: [cot] } })

    const pz: any = {
        st, ghi, seq,
        $transaction: async (fn: any, _opts?: any) => {
            const snap = structuredClone(st)
            try { return await fn(pz) } catch (e) { for (const k of Object.keys(snap)) st[k] = snap[k]; throw e }
        },
        $executeRawUnsafe: async (sql: string) => {
            if (/CREATE SEQUENCE|setval/.test(sql)) return 0
            if (/CREATE TABLE IF NOT EXISTS "DeviceToken"/.test(sql)) return 0
            throw new Error('bộ giả: SQL lạ ' + sql)
        },
        $queryRawUnsafe: async (sql: string, ...thamSo: any[]) => {
            // push: ghi lại AI được nhắm tới, trả KHÔNG máy nào (không gọi mạng FCM)
            if (/SELECT token FROM "DeviceToken"/.test(sql)) { st.dauPush.push(/ANY\(\$1/.test(sql) ? [...thamSo[0]].sort() : 'MOI_MAY'); return [] }
            if (/SELECT is_called/.test(sql)) return [{ is_called: seq.called }]
            if (/COALESCE\(MAX/.test(sql)) return [{ m: 0 }]
            if (/nextval/.test(sql)) { seq.n++; seq.called = true; return [{ n: seq.n }] }
            throw new Error('bộ giả: SQL lạ ' + sql)
        },
        branch: {
            findFirst: async ({ where, select }: any = {}) => chon(st.branches.find((b: any) => khop(b, where)), select),
            findUnique: async ({ where, select }: any) => chon(st.branches.find((b: any) => b.id === where.id), select),
            findMany: async ({ where, select }: any = {}) => st.branches.filter((b: any) => khop(b, where)).map((b: any) => chon(b, select)),
            count: async ({ where }: any = {}) => st.branches.filter((b: any) => khop(b, where)).length,
        },
        warehouse: {
            findFirst: async ({ where, select }: any = {}) => chon(st.warehouses.find((w: any) => khop(w, where)), select),
            findMany: async ({ where, select }: any = {}) => st.warehouses.filter((w: any) => khop(w, where)).map((w: any) => chon(w, select)),
            create: async ({ data }: any) => {
                ghi.push('warehouse.create')
                if (st.warehouses.some((w: any) => w.code === data.code)) throw loiP2002('code')
                const w = { id: moiId('w'), isDefault: false, isActive: true, ...data }
                st.warehouses.push(w)
                return { ...w }
            },
            update: async ({ where, data }: any) => {
                ghi.push('warehouse.update')
                const w = st.warehouses.find((x: any) => x.id === where.id)
                apDung(w, data)
                return { ...w }
            },
        },
        warehouseStock: {
            findUnique: async ({ where, select }: any) => {
                const k = where.warehouseId_productId
                return chon(st.stocks.find((s: any) => s.warehouseId === k.warehouseId && s.productId === k.productId), select)
            },
            findMany: async ({ where, select }: any = {}) => st.stocks.filter((s: any) => khop(s, where)).map((s: any) => chon(s, select)),
            updateMany: async ({ where, data }: any) => {
                ghi.push('warehouseStock.updateMany')
                const ds = st.stocks.filter((s: any) => khop(s, where))
                for (const s of ds) apDung(s, data)
                return { count: ds.length }
            },
            upsert: async ({ where, update, create }: any) => {
                ghi.push('warehouseStock.upsert')
                const k = where.warehouseId_productId
                let s = st.stocks.find((x: any) => x.warehouseId === k.warehouseId && x.productId === k.productId)
                if (s) apDung(s, update)
                else { s = { id: moiId('ws'), ...create }; st.stocks.push(s) }
                return { ...s }
            },
        },
        product: {
            findMany: async ({ where, select }: any = {}) => st.products.filter((p: any) => khop(p, where)).map((p: any) => chon(p, select)),
            findUnique: async ({ where, select }: any) => chon(st.products.find((p: any) => p.id === where.id), select),
            updateMany: async ({ where, data }: any) => {
                ghi.push('product.updateMany')
                const ds = st.products.filter((p: any) => khop(p, where))
                for (const p of ds) apDung(p, data)
                return { count: ds.length }
            },
            update: async ({ where, data, select }: any) => {
                ghi.push('product.update')
                const p = st.products.find((x: any) => x.id === where.id)
                if (!p) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
                apDung(p, data)
                return chon(p, select)
            },
        },
        stockTransfer: {
            create: async ({ data, include }: any) => {
                ghi.push('stockTransfer.create')
                if (st.transfers.some((t: any) => t.code === data.code)) throw loiP2002('code')
                const { items, ...rest } = data
                const p = {
                    id: moiId('ct'), notes: null, receivedAt: null, receivedById: null, receivedByName: null,
                    createdAt: new Date(Date.now() + dem), updatedAt: new Date(), ...rest,
                }
                st.transfers.push(p)
                for (const it of items?.create || []) st.items.push({ id: moiId('it'), transferId: p.id, receivedQuantity: null, notes: null, ...it })
                return kemPhieu(p, include)
            },
            updateMany: async ({ where, data }: any) => {
                ghi.push('stockTransfer.updateMany')
                const ds = st.transfers.filter((t: any) => khop(t, where, qhPhieu))
                for (const t of ds) apDung(t, data)
                return { count: ds.length }
            },
            findUnique: async ({ where, include }: any) => {
                const p = st.transfers.find((t: any) => t.id === where.id)
                return p ? kemPhieu(p, include) : null
            },
            findMany: async ({ where, include, skip = 0, take }: any = {}) => st.transfers
                .filter((t: any) => khop(t, where, qhPhieu))
                .sort((a: any, b: any) => b.createdAt - a.createdAt)
                .slice(skip, take ? skip + take : undefined)
                .map((t: any) => kemPhieu(t, include)),
            count: async ({ where }: any = {}) => st.transfers.filter((t: any) => khop(t, where, qhPhieu)).length,
        },
        stockTransferItem: {
            update: async ({ where, data }: any) => {
                ghi.push('stockTransferItem.update')
                const i = st.items.find((x: any) => x.id === where.id)
                if (!i) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
                apDung(i, data)
                return { ...i }
            },
        },
        inventoryTransaction: {
            create: async ({ data }: any) => {
                ghi.push('inventoryTransaction.create')
                for (const k of ['type', 'productId', 'quantity', 'referenceId', 'referenceType', 'branchId']) {
                    if (data[k] === undefined) throw new Error(`thẻ kho thiếu ${k}`)
                }
                st.the.push({ id: moiId('the'), createdAt: new Date(), ...data })
                return data
            },
        },
        user: {
            findUnique: async ({ where, select }: any) => chon(st.users.find((u: any) => u.id === where.id), select),
            // chỉ dạng lib/baoChuyenChiNhanh dùng: OR [role in, branchId =, branchId null]
            findMany: async ({ where, select }: any) => st.users.filter((u: any) => (where?.OR || []).some((dk: any) =>
                (dk.role?.in && dk.role.in.includes(u.role)) || ('branchId' in dk && (dk.branchId === null ? u.branchId == null : u.branchId === dk.branchId))))
                .map((u: any) => chon(u, select)),
        },
        notification: {
            create: async ({ data }: any) => { const t = { id: moiId('tin'), read: false, createdAt: new Date(), ...data }; st.tin.push(t); return t },
        },
    }
    return pz
}

// Cửa hàng mẫu: A chính, B + C phụ đang hoạt động, D phụ đã ngừng
const CN = [
    { id: 'cnA', name: 'Chi nhánh A', code: 'A', isMainBranch: true, status: 'active' },
    { id: 'cnB', name: 'Chi nhánh B', code: 'B', isMainBranch: false, status: 'active' },
    { id: 'cnC', name: 'Chi nhánh C', code: 'C', isMainBranch: false, status: 'active' },
    { id: 'cnD', name: 'Chi nhánh D', code: 'D', isMainBranch: false, status: 'inactive' },
]
const KHO = [
    { id: 'wA', code: 'KHO-A', name: 'Kho A', branchId: 'cnA' },
    { id: 'wB', code: 'KHO-B', name: 'Kho B', branchId: 'cnB' },
    { id: 'wC', code: 'KHO-C', name: 'Kho C', branchId: 'cnC' },
    { id: 'wD', code: 'KHO-D', name: 'Kho D', branchId: 'cnD' },
    { id: 'wBhu', code: 'HU-B', name: 'Kho hư hỏng B', branchId: 'cnB', type: 'damaged', isDefault: false },
]
const SP = [
    { id: 'p1', name: 'Áo thun', stock: 10 },                         // kho A 10
    { id: 'p2', name: 'Mã cũ chưa có dòng kho', stock: 5 },           // KHÔNG có dòng kho nào (dữ liệu cũ, chưa reindex)
    { id: 'p3', name: 'Phí lắp đặt', stock: 0, productType: 'service' },
    { id: 'p4', name: 'Mã đã gộp', stock: 3, mergedIntoId: 'p1' },
    { id: 'p5', name: 'Quần jean', stock: 10 },                       // kho A 4 + kho B 6 (+ 50 hàng hư ở B, ngoài tồn bán được)
    { id: 'p6', name: 'Nón', stock: 1 },                              // kho B báo 3 nhưng tồn tổng 1 — dữ liệu lệch
]
const TON = [
    { warehouseId: 'wA', productId: 'p1', quantity: 10 },
    { warehouseId: 'wA', productId: 'p5', quantity: 4 },
    { warehouseId: 'wB', productId: 'p5', quantity: 6 },
    { warehouseId: 'wBhu', productId: 'p5', quantity: 50 },
    { warehouseId: 'wB', productId: 'p6', quantity: 3 },
]
const NGUOI = [
    { id: 'chu', name: 'Chủ shop', role: 'admin', permissions: '[]' },
    { id: 'nvA', name: 'Thủ kho A', role: 'staff', branchId: 'cnA', isMainBranch: true, permissions: '["inventory.transfer"]' },
    { id: 'nvB', name: 'Thủ kho B', role: 'staff', branchId: 'cnB', isMainBranch: false, permissions: '["inventory.transfer"]' },
    { id: 'nhanB', name: 'Nhận hàng B', role: 'staff', branchId: 'cnB', isMainBranch: false, permissions: '["inventory.receive"]' },
    { id: 'xemB', name: 'Xem kho B', role: 'staff', branchId: 'cnB', isMainBranch: false, permissions: '["inventory.view"]' },
    { id: 'nvC', name: 'Thủ kho C', role: 'staff', branchId: 'cnC', isMainBranch: false, permissions: '["inventory.transfer","inventory.receive"]' },
    { id: 'banB', name: 'Thu ngân B', role: 'staff', branchId: 'cnB', isMainBranch: false, permissions: '["pos.sell"]' },
]
/** Người CHỈ dùng để gọi API, KHÔNG nạp vào bảng User giả (nạp vào thì đổi danh sách nhận push ở D12/D23b/D30c/D33a):
 *  chủ shop / quản lý đã ĐỔI sang đứng ở chi nhánh phụ B (token branchId = cnB, isMainBranch = false). */
const NGUOI_DUNG_O_PHU = [
    { id: 'chuDungB', name: 'Chủ shop đứng ở B', role: 'admin', branchId: 'cnB', isMainBranch: false, permissions: '[]' },
    { id: 'qlDungB', name: 'Quản lý đứng ở B', role: 'manager', branchId: 'cnB', isMainBranch: false, permissions: '[]' },
]
const moi = () => taoCuaHang({ branches: CN, warehouses: KHO, products: SP, stocks: TON, users: NGUOI })
const gon = (id: string) => { const b = CN.find(x => x.id === id)!; return { id: b.id, name: b.name, laChiNhanhChinh: b.isMainBranch } }
const NV_A = { id: 'nvA', ten: 'Thủ kho A' }
const NV_B = { id: 'nhanB', ten: 'Nhận hàng B' }

const ton = (pz: any, p: string) => pz.st.products.find((x: any) => x.id === p)?.stock
const dongKho = (pz: any, w: string, p: string) => pz.st.stocks.find((s: any) => s.warehouseId === w && s.productId === p)?.quantity
/** Σ dòng tồn các kho BÁN ĐƯỢC (type main) — bất biến của dự án: = Product.stock */
const tongKhoBan = (pz: any, p: string) => pz.st.stocks
    .filter((s: any) => s.productId === p && pz.st.warehouses.find((w: any) => w.id === s.warehouseId)?.type === 'main')
    .reduce((t: number, s: any) => t + s.quantity, 0)
const theCua = (pz: any, ma: string) => pz.st.the.filter((t: any) => t.referenceId === ma)
const gui = (pz: any, tu: string, den: string, dong: any, nguoi = NV_A) => pz.$transaction((tx: any) => guiHang(tx, { tu: gon(tu), den: gon(den), dong, nguoi }))
async function nhan(pz: any, id: string, guiLen?: any, nguoi = NV_B) {
    const t = await taiPhieu(pz, id)
    if (!t) throw new Error('không tải được phiếu ' + id)
    const soNhan = docSoNhan(t.phieu.items, guiLen)
    return pz.$transaction((tx: any) => nhanHang(tx, { phieu: t.phieu, tu: t.tu, den: t.den, soNhan, nguoi }))
}
async function huy(pz: any, id: string, lyDo?: string, nguoi = NV_A) {
    const t = await taiPhieu(pz, id)
    if (!t) throw new Error('không tải được phiếu ' + id)
    return pz.$transaction((tx: any) => huyPhieu(tx, { phieu: t.phieu, tu: t.tu, nguoi, lyDo }))
}
const itemCua = (pz: any, phieuId: string, p: string) => pz.st.items.find((i: any) => i.transferId === phieuId && i.productId === p)

/** Báo phiếu chuyển chạy SAU khi trả lời (void) ⇒ chờ tới khi đủ `n` tin, tối đa ~2 giây. */
async function choBao(pz: any, n: number) {
    for (let i = 0; i < 200 && (pz.st.tin.length < n || pz.st.dauPush.length < n); i++) await new Promise(ok => setTimeout(ok, 10))
}

async function main() {
    // ═══ A. Hàm thuần ═══════════════════════════════════════════════════════════════════════════════════════════════
    console.log('\nA. Hàm thuần')
    {
        const g = gopDongChuyen([{ productId: 'p1', quantity: 2 }, { productId: 'p1', quantity: 3 }, { productId: 'p2', quantity: 1 }])
        ca('A1 gộp dòng trùng mã', JSON.stringify(g) === JSON.stringify([{ productId: 'p1', quantity: 5 }, { productId: 'p2', quantity: 1 }]), g)
        const sai = [
            nemNgay(() => gopDongChuyen(null)), nemNgay(() => gopDongChuyen([])), nemNgay(() => gopDongChuyen([{ quantity: 1 }])),
            nemNgay(() => gopDongChuyen([{ productId: 'p1', quantity: 0 }])), nemNgay(() => gopDongChuyen([{ productId: 'p1', quantity: -2 }])),
            nemNgay(() => gopDongChuyen([{ productId: 'p1', quantity: 1.5 }])), nemNgay(() => gopDongChuyen([{ productId: 'p1', quantity: 'abc' }])),
        ]
        ca('A2 không có dòng / thiếu mã / số lượng 0, âm, lẻ, chữ ⇒ 400', sai.every(x => x?.http === 400), sai)
        const nhieu = Array.from({ length: 501 }, (_, i) => ({ productId: `x${i}`, quantity: 1 }))
        ca('A3 quá 500 mã một phiếu ⇒ 400', nemNgay(() => gopDongChuyen(nhieu))?.http === 400)
    }
    {
        const items = [{ id: 'i1', quantity: 5 }, { id: 'i2', quantity: 2 }]
        const du = docSoNhan(items, undefined)
        ca('A4 không gửi dòng nhận ⇒ nhận ĐỦ từng dòng', du.get('i1') === 5 && du.get('i2') === 2)
        const mot = docSoNhan(items, [{ itemId: 'i1', receivedQuantity: 3 }])
        ca('A5 nhận thiếu một dòng, dòng còn lại mặc định đủ', mot.get('i1') === 3 && mot.get('i2') === 2)
        ca('A6 nhận 0 được (cả dòng trả về kho gửi)', docSoNhan(items, [{ id: 'i2', receivedQuantity: 0 }]).get('i2') === 0)
        const sai = [
            nemNgay(() => docSoNhan(items, [{ itemId: 'lạ', receivedQuantity: 1 }])),
            nemNgay(() => docSoNhan(items, [{ itemId: 'i1', receivedQuantity: 6 }])),
            nemNgay(() => docSoNhan(items, [{ itemId: 'i1', receivedQuantity: -1 }])),
            nemNgay(() => docSoNhan(items, [{ itemId: 'i1', receivedQuantity: 1.5 }])),
            nemNgay(() => docSoNhan(items, [{ receivedQuantity: 1 }])),
        ]
        ca('A7 dòng lạ / nhận THỪA / âm / lẻ / thiếu mã dòng ⇒ 400', sai.every(x => x?.http === 400), sai)
        ca('A8 nhận thừa báo rõ lập phiếu mới', /lập phiếu chuyển mới/.test(sai[1]?.msg || ''), sai[1])
    }
    {
        const dau = ngayVN('2026-12-06', false), cuoi = ngayVN('2026-12-06', true)
        ca('A9 lọc ngày theo NGÀY VIỆT NAM (đầu ngày 00:00 +07 = 17:00Z hôm trước)', dau?.toISOString() === '2026-12-05T17:00:00.000Z', dau?.toISOString())
        ca('A10 cuối ngày 23:59:59.999 +07', cuoi?.toISOString() === '2026-12-06T16:59:59.999Z', cuoi?.toISOString())
        ca('A11 ngày sai dạng ⇒ bỏ lọc (null)', ngayVN('06/12/2026', false) === null && ngayVN('', true) === null && ngayVN(undefined, false) === null)
    }

    // ═══ B. Gửi hàng ════════════════════════════════════════════════════════════════════════════════════════════════
    console.log('\nB. Gửi hàng (lib/chuyenChiNhanh.guiHang)')
    {
        const pz = moi()
        const p = await gui(pz, 'cnA', 'cnB', [{ productId: 'p1', quantity: 4 }])
        ca('B1 phiếu ĐANG CHUYỂN: mã CCN-00001, lý do branch_transfer, gắn chi nhánh gửi, kho A → kho B',
            p.code === 'CCN-00001' && p.status === 'in_transit' && p.reason === 'branch_transfer' && p.branchId === 'cnA'
            && p.fromWarehouseId === 'wA' && p.toWarehouseId === 'wB' && p.totalQuantity === 4 && p.items?.length === 1, p)
        ca('B2 trừ tồn tổng + kho A; kho B CHƯA cộng (hàng đang đi đường)', ton(pz, 'p1') === 6 && dongKho(pz, 'wA', 'p1') === 6 && dongKho(pz, 'wB', 'p1') === undefined)
        const the = theCua(pz, 'CCN-00001')
        ca('B3 thẻ kho: MỘT dòng transfer_out −4 mang chi nhánh GỬI, tham chiếu mã phiếu',
            the.length === 1 && the[0].type === 'transfer_out' && the[0].quantity === -4 && the[0].branchId === 'cnA'
            && the[0].referenceType === 'branch_transfer' && the[0].productId === 'p1', the)
        ca('B4 bất biến lúc đang chuyển: Σ kho bán được = tồn tổng', tongKhoBan(pz, 'p1') === ton(pz, 'p1'))
        const p2 = await gui(pz, 'cnA', 'cnC', [{ productId: 'p1', quantity: 1 }])
        ca('B5 phiếu thứ hai lấy mã kế tiếp', p2.code === 'CCN-00002', p2.code)
    }
    {
        const pz = moi()
        const lechTruoc = tongKhoBan(pz, 'p2') - ton(pz, 'p2')
        const p = await gui(pz, 'cnA', 'cnB', [{ productId: 'p2', quantity: 3 }])
        ca('B6 mã CŨ chưa có dòng kho chính vẫn gửi được từ chi nhánh chính (chốt theo tồn tổng − chi nhánh phụ)',
            !!p && ton(pz, 'p2') === 2, { ton: ton(pz, 'p2') })
        ca('B7 … và độ lệch kho cũ KHÔNG to thêm', tongKhoBan(pz, 'p2') - ton(pz, 'p2') === lechTruoc, { truoc: lechTruoc, sau: tongKhoBan(pz, 'p2') - ton(pz, 'p2') })
    }
    {
        const pz = moi()
        const loi = await nem(() => gui(pz, 'cnA', 'cnB', [{ productId: 'p5', quantity: 5 }]))
        ca('B8 chi nhánh chính chỉ gửi được phần CỦA NÓ: tồn 10 nhưng 6 đang ở B (hàng hư không tính) ⇒ gửi 5 = 409 "còn 4"',
            loi?.http === 409 && /còn 4\)/.test(loi.msg), loi)
        ca('B9 … không đổi gì', ton(pz, 'p5') === 10 && dongKho(pz, 'wA', 'p5') === 4 && pz.st.transfers.length === 0 && pz.st.the.length === 0)
        const ok = await gui(pz, 'cnA', 'cnB', [{ productId: 'p5', quantity: 4 }])
        ca('B10 gửi đúng 4 thì được', !!ok && ton(pz, 'p5') === 6 && dongKho(pz, 'wA', 'p5') === 0)
    }
    {
        const pz = moi()
        const loi = await nem(() => gui(pz, 'cnA', 'cnB', [{ productId: 'p1', quantity: 2 }, { productId: 'p5', quantity: 5 }]))
        ca('B11 một mã thiếu ⇒ HUỶ CẢ PHIẾU: mã đủ cũng không bị trừ, không phiếu, không thẻ kho',
            loi?.http === 409 && ton(pz, 'p1') === 10 && dongKho(pz, 'wA', 'p1') === 10 && pz.st.transfers.length === 0 && pz.st.the.length === 0, loi)
    }
    {
        const pz = moi()
        const sai = [
            await nem(() => gui(pz, 'cnA', 'cnB', [{ productId: 'p3', quantity: 1 }])),
            await nem(() => gui(pz, 'cnA', 'cnB', [{ productId: 'p4', quantity: 1 }])),
            await nem(() => gui(pz, 'cnA', 'cnB', [{ productId: 'khongco', quantity: 1 }])),
            await nem(() => gui(pz, 'cnA', 'cnA', [{ productId: 'p1', quantity: 1 }])),
        ]
        ca('B12 dịch vụ / mã đã gộp / mã không tồn tại / cùng chi nhánh ⇒ 400', sai.every(x => x?.http === 400), sai)
        ca('B13 … không ghi gì', pz.st.transfers.length === 0 && ton(pz, 'p1') === 10)
        const g = await gui(pz, 'cnA', 'cnB', [{ productId: 'p1', quantity: 1 }, { productId: 'p1', quantity: 2 }])
        ca('B14 hai dòng trùng mã gộp thành một dòng 3', g.items.length === 1 && g.items[0].quantity === 3 && ton(pz, 'p1') === 7)
    }
    {
        const pz = moi()
        const p = await gui(pz, 'cnB', 'cnA', [{ productId: 'p5', quantity: 2 }], { id: 'nvB', ten: 'Thủ kho B' })
        ca('B15 gửi từ chi nhánh PHỤ: trừ dòng kho B + tồn tổng, phiếu gắn chi nhánh B, kho B → kho A',
            dongKho(pz, 'wB', 'p5') === 4 && ton(pz, 'p5') === 8 && p.branchId === 'cnB' && p.fromWarehouseId === 'wB' && p.toWarehouseId === 'wA')
        const the = theCua(pz, p.code)
        ca('B16 thẻ kho transfer_out −2 mang chi nhánh B', the.length === 1 && the[0].quantity === -2 && the[0].branchId === 'cnB', the)
        const khongCo = await nem(() => gui(pz, 'cnB', 'cnA', [{ productId: 'p1', quantity: 1 }]))
        ca('B17 chi nhánh phụ CHƯA có dòng kho của mã ⇒ 409 "còn 0" (không gửi khống)', khongCo?.http === 409 && /còn 0\)/.test(khongCo.msg), khongCo)
        const vuot = await nem(() => gui(pz, 'cnB', 'cnA', [{ productId: 'p5', quantity: 5 }]))
        ca('B17a kho B còn 4 mà gửi 5 (tồn tổng 8 vẫn đủ) ⇒ 409 "còn 4" — chốt theo KHO CHI NHÁNH, không theo tồn tổng',
            vuot?.http === 409 && /còn 4\)/.test(vuot.msg) && dongKho(pz, 'wB', 'p5') === 4 && ton(pz, 'p5') === 8, vuot)
        const lech = await nem(() => gui(pz, 'cnB', 'cnA', [{ productId: 'p6', quantity: 2 }]))
        ca('B18 kho B báo đủ mà tồn tổng nhỏ hơn ⇒ 409 "tồn kho đang lệch", dòng kho B hoàn về như cũ',
            lech?.http === 409 && /lệch/.test(lech.msg) && dongKho(pz, 'wB', 'p6') === 3 && ton(pz, 'p6') === 1, lech)
    }

    // ═══ C. Nhận / huỷ ══════════════════════════════════════════════════════════════════════════════════════════════
    console.log('\nC. Nhận + huỷ (nhanHang / huyPhieu)')
    {
        const pz = moi()
        const p = await gui(pz, 'cnA', 'cnB', [{ productId: 'p1', quantity: 4 }])
        const kq = await nhan(pz, p.id)
        const sau = pz.st.transfers.find((t: any) => t.id === p.id)
        ca('C1 nhận đủ: phiếu ĐÃ NHẬN + giờ nhận + người nhận', kq.nhan === 4 && kq.thieu === 0 && sau.status === 'completed'
            && sau.receivedAt instanceof Date && sau.receivedById === 'nhanB' && sau.receivedByName === 'Nhận hàng B', { kq, sau })
        ca('C2 kho B +4, kho A giữ 6, tồn tổng về lại 10, dòng phiếu ghi số thực nhận',
            dongKho(pz, 'wB', 'p1') === 4 && dongKho(pz, 'wA', 'p1') === 6 && ton(pz, 'p1') === 10 && itemCua(pz, p.id, 'p1').receivedQuantity === 4)
        const the = theCua(pz, p.code)
        const vao = the.find((t: any) => t.type === 'transfer_in')
        ca('C3 thẻ kho transfer_in +4 mang chi nhánh NHẬN; không có dòng trả về', !!vao && vao.quantity === 4 && vao.branchId === 'cnB'
            && !the.some((t: any) => t.type === 'transfer_return'), the)
        ca('C4 bất biến sau khi nhận: Σ kho bán được = tồn tổng', tongKhoBan(pz, 'p1') === ton(pz, 'p1'))
        const lan2 = await nem(() => nhan(pz, p.id))
        ca('C5 bấm nhận lần hai (hai người cùng lúc) ⇒ 409, kho không cộng lần nữa', lan2?.http === 409 && dongKho(pz, 'wB', 'p1') === 4 && ton(pz, 'p1') === 10, lan2)
        const huyMuon = await nem(() => huy(pz, p.id))
        ca('C6 phiếu đã nhận thì KHÔNG huỷ được', huyMuon?.http === 409 && dongKho(pz, 'wA', 'p1') === 6, huyMuon)
    }
    {
        const pz = moi()
        const p = await gui(pz, 'cnA', 'cnB', [{ productId: 'p1', quantity: 5 }, { productId: 'p5', quantity: 4 }])
        const i1 = itemCua(pz, p.id, 'p1'), i5 = itemCua(pz, p.id, 'p5')
        const kq = await nhan(pz, p.id, [{ itemId: i1.id, receivedQuantity: 3 }, { itemId: i5.id, receivedQuantity: 0 }])
        ca('C7 nhận thiếu: tổng nhận 3, thiếu 6', kq.nhan === 3 && kq.thieu === 6, kq)
        ca('C8 phần thiếu VỀ LẠI kho gửi: kho B áo +3; kho A áo 10 − 5 + 2 = 7; quần ở A về đủ 4, B giữ 6',
            dongKho(pz, 'wB', 'p1') === 3 && dongKho(pz, 'wA', 'p1') === 7 && dongKho(pz, 'wA', 'p5') === 4 && dongKho(pz, 'wB', 'p5') === 6,
            { wBp1: dongKho(pz, 'wB', 'p1'), wAp1: dongKho(pz, 'wA', 'p1'), wAp5: dongKho(pz, 'wA', 'p5'), wBp5: dongKho(pz, 'wB', 'p5') })
        ca('C9 tồn tổng không mất không đẻ', ton(pz, 'p1') === 10 && ton(pz, 'p5') === 10)
        const the = theCua(pz, p.code)
        const tra1 = the.find((t: any) => t.type === 'transfer_return' && t.productId === 'p1')
        const tra5 = the.find((t: any) => t.type === 'transfer_return' && t.productId === 'p5')
        ca('C10 thẻ kho trả về +2 (áo) / +4 (quần) mang chi nhánh GỬI; quần nhận 0 thì KHÔNG có dòng nhận',
            tra1?.quantity === 2 && tra1?.branchId === 'cnA' && tra5?.quantity === 4 && tra5?.branchId === 'cnA'
            && !the.some((t: any) => t.type === 'transfer_in' && t.productId === 'p5'), the)
        ca('C11 dòng phiếu ghi số thực nhận 3 và 0', itemCua(pz, p.id, 'p1').receivedQuantity === 3 && itemCua(pz, p.id, 'p5').receivedQuantity === 0)
        const tongThe = (sp: string) => the.filter((t: any) => t.productId === sp).reduce((s: number, t: any) => s + t.quantity, 0)
        ca('C12 phiếu đã xong: tổng thẻ kho mỗi mã = 0 (hàng chỉ đổi chỗ)', tongThe('p1') === 0 && tongThe('p5') === 0)
        ca('C13 bất biến kho sau nhận thiếu', tongKhoBan(pz, 'p1') === ton(pz, 'p1') && tongKhoBan(pz, 'p5') === ton(pz, 'p5'))
    }
    {
        const pz = moi()
        const p = await gui(pz, 'cnA', 'cnB', [{ productId: 'p1', quantity: 4 }])
        const tra = await huy(pz, p.id, 'Gửi nhầm chi nhánh')
        const sau = pz.st.transfers.find((t: any) => t.id === p.id)
        ca('C14 huỷ: trả 4 về kho A, tồn tổng về 10, phiếu ĐÃ HUỶ kèm người + lý do',
            tra === 4 && dongKho(pz, 'wA', 'p1') === 10 && ton(pz, 'p1') === 10 && sau.status === 'cancelled'
            && /\[Huỷ bởi Thủ kho A: Gửi nhầm chi nhánh\]/.test(sau.notes || ''), { tra, sau })
        const the = theCua(pz, p.code)
        ca('C15 thẻ kho transfer_return +4 mang chi nhánh GỬI; tổng thẻ kho của phiếu = 0',
            the.some((t: any) => t.type === 'transfer_return' && t.quantity === 4 && t.branchId === 'cnA')
            && the.reduce((s: number, t: any) => s + t.quantity, 0) === 0, the)
        const nhanSau = await nem(() => nhan(pz, p.id))
        ca('C16 phiếu đã huỷ thì KHÔNG nhận được, kho B không cộng', nhanSau?.http === 409 && dongKho(pz, 'wB', 'p1') === undefined, nhanSau)
        const huy2 = await nem(() => huy(pz, p.id))
        ca('C17 huỷ lần hai ⇒ 409, không trả thêm', huy2?.http === 409 && dongKho(pz, 'wA', 'p1') === 10, huy2)
    }
    {
        const pz = moi()
        const soGhi = pz.ghi.length
        const a = await tonTaiChiNhanh(pz, gon('cnA'), ['p1', 'p5'])
        const b = await tonTaiChiNhanh(pz, gon('cnB'), ['p1', 'p5'])
        ca('C18 tồn gửi được của chi nhánh CHÍNH = tồn tổng − hàng ở chi nhánh phụ (áo 10, quần 4)', a.get('p1') === 10 && a.get('p5') === 4, [...a])
        ca('C19 tồn của chi nhánh PHỤ = dòng kho của nó; chưa có dòng = 0', b.get('p1') === 0 && b.get('p5') === 6, [...b])
        ca('C20 đọc tồn KHÔNG ghi gì (không tạo kho)', pz.ghi.length === soGhi, pz.ghi.slice(soGhi))
    }

    // ═══ D. HTTP thật ═══════════════════════════════════════════════════════════════════════════════════════════════
    console.log('\nD. HTTP thật qua Express (đăng nhập giả)')
    const XEM = ['inventory.receive', 'inventory.transfer', 'inventory.view']
    const MONG: Record<string, string[]> = {
        'GET /chi-nhanh': XEM, 'GET /ton': XEM, 'GET /': XEM, 'GET /:id': XEM,
        'POST /': ['inventory.transfer'], 'POST /:id/nhan': ['inventory.receive', 'inventory.transfer'], 'POST /:id/huy': ['inventory.transfer'],
    }
    const tuyen: Array<{ khoa: string; stack: any[] }> = []
    for (const l of (router as any).stack) {
        if (!l.route) continue
        for (const m of Object.keys(l.route.methods)) tuyen.push({ khoa: `${m.toUpperCase()} ${l.route.path}`, stack: l.route.stack })
    }
    ca('D1 đủ 7 route, không thừa không thiếu', tuyen.length === 7 && tuyen.every(t => MONG[t.khoa]), tuyen.map(t => t.khoa))
    const saiQuyen = tuyen.filter(t => {
        const q = t.stack[1]?.handle?.quyenCan
        return t.stack[0]?.handle !== authMiddleware || !Array.isArray(q) || JSON.stringify([...q].sort()) !== JSON.stringify(MONG[t.khoa])
    }).map(t => t.khoa)
    ca('D2 mọi route: đăng nhập trước, rồi đúng bộ quyền (xem = view|transfer|receive; gửi + huỷ = transfer; nhận = transfer|receive)', saiQuyen.length === 0, saiQuyen)
    {
        const iGet = tuyen.findIndex(t => t.khoa === 'GET /:id')
        ca('D3 /chi-nhanh và /ton khai TRƯỚC /:id (không bị /:id nuốt)', iGet > tuyen.findIndex(t => t.khoa === 'GET /chi-nhanh') && iGet > tuyen.findIndex(t => t.khoa === 'GET /ton'))
    }

    const pH = moi()
    const authGia = (req: any, res: any, next: any) => {
        const u = [...NGUOI, ...NGUOI_DUNG_O_PHU].find(x => x.id === String(req.headers['x-thu-ai'] || '')) as any
        if (!u) return res.status(401).json({ success: false, error: 'chưa đăng nhập (bộ soát)' })
        req.user = { userId: u.id, email: `${u.id}@thu.local`, role: u.role, branchId: u.branchId, isMainBranch: u.isMainBranch, storeSchema: 'thu_chuyen_cn' }
        req.storePrisma = pH
        next()
    }
    let soThay = 0
    for (const l of (router as any).stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) { s.handle = authGia; soThay++ }
    ca('D4 thay đăng nhập ở mọi route bằng bản giả', soThay === tuyen.length, { soThay })

    const app = express()
    app.use(express.json())
    app.use('/api/chuyen-chi-nhanh', router)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(ok => sv.once('listening', ok))
    const cong = (sv.address() as AddressInfo).port
    const goi = async (ai: string, method: string, url: string, body?: any) => {
        const r = await fetch(`http://127.0.0.1:${cong}/api/chuyen-chi-nhanh${url}`, {
            method, headers: { 'x-thu-ai': ai, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        })
        let than: any = null
        try { than = await r.json() } catch { than = null }
        return { ma: r.status, than }
    }
    try {
        const cn = await goi('nvB', 'GET', '/chi-nhanh')
        const ds: any[] = cn.than?.data?.chiNhanh || []
        ca('D5 /chi-nhanh: chỉ chi nhánh ĐANG HOẠT ĐỘNG; người ở B chỉ gửi được TỪ B; chi nhánh của tôi = B; được chuyển',
            cn.ma === 200 && ds.length === 3 && !ds.some(b => b.id === 'cnD') && ds.filter(b => b.guiTuDuoc).map(b => b.id).join() === 'cnB'
            && cn.than.data.chiNhanhCuaToi === 'cnB' && cn.than.data.duocChuyen === true, cn.than)
        ca('D6 thu ngân không có quyền kho ⇒ 403', (await goi('banB', 'GET', '/chi-nhanh')).ma === 403)

        const tonP1 = ton(pH, 'p1')
        const tuChinh = await goi('nvB', 'POST', '/', { tuChiNhanhId: 'cnA', denChiNhanhId: 'cnB', items: [{ productId: 'p1', quantity: 1 }] })
        ca('D7 người ở chi nhánh phụ gửi hàng TỪ chi nhánh chính ⇒ 403, không trừ gì', tuChinh.ma === 403 && ton(pH, 'p1') === tonP1, tuChinh)
        ca('D8 chỉ có quyền xem ⇒ gửi 403', (await goi('xemB', 'POST', '/', { denChiNhanhId: 'cnA', items: [{ productId: 'p5', quantity: 1 }] })).ma === 403)

        const soGhi = pH.ghi.length
        const sai = [
            await goi('nvA', 'POST', '/', { denChiNhanhId: 'cnB', items: [{ productId: 'p1', quantity: 0 }] }),
            await goi('nvA', 'POST', '/', { denChiNhanhId: 'cnB' }),
            await goi('nvA', 'POST', '/', { denChiNhanhId: 'cnA', items: [{ productId: 'p1', quantity: 1 }] }),
            await goi('nvA', 'POST', '/', { denChiNhanhId: 'cnD', items: [{ productId: 'p1', quantity: 1 }] }),
            await goi('nvA', 'POST', '/', { items: [{ productId: 'p1', quantity: 1 }] }),
        ]
        ca('D9 số lượng 0 / không dòng / gửi cho chính mình / chi nhánh đã ngừng / thiếu chi nhánh nhận ⇒ 400', sai.every(x => x.ma === 400), sai.map(x => [x.ma, x.than?.error]))
        ca('D10 … và CHƯA ghi gì', pH.ghi.length === soGhi, pH.ghi.slice(soGhi))
        ca('D11 chi nhánh đã ngừng: nói rõ lý do', /ngừng hoạt động/.test(sai[3].than?.error || ''), sai[3].than)

        const g1 = await goi('nvA', 'POST', '/', { denChiNhanhId: 'cnB', ghiChu: 'Hàng tuần 49', items: [{ productId: 'p1', quantity: 4 }] })
        const id1 = g1.than?.data?.id
        ca('D12 thủ kho chi nhánh chính gửi (chi nhánh gửi lấy theo đăng nhập) ⇒ 201 đang chuyển, kèm dòng hàng + tên chi nhánh',
            g1.ma === 201 && g1.than.data.status === 'in_transit' && g1.than.data.trangThai === 'Đang chuyển'
            && g1.than.data.tuChiNhanh?.id === 'cnA' && g1.than.data.denChiNhanh?.name === 'Chi nhánh B'
            && g1.than.data.items?.length === 1 && g1.than.data.notes === 'Hàng tuần 49' && ton(pH, 'p1') === 6, g1.than)

        await choBao(pH, 1)
        {
            const tin = pH.st.tin[0]
            ca('D12a gửi ⇒ MỘT tin bền type chuyen_chi_nhanh "📦 Hàng đang tới Chi nhánh B: CCN-…", nói chi nhánh gửi, người gửi, số mã / số lượng',
                pH.st.tin.length === 1 && tin?.type === 'chuyen_chi_nhanh' && /^📦 Hàng đang tới Chi nhánh B: CCN-\d{5}$/.test(tin?.title || '')
                && /^Chi nhánh A \(Thủ kho A\) gửi 1 mã, 4 sản phẩm\./.test(tin?.message || ''), tin)
            ca('D12b push CHỈ tới người mở được trang chuyển hàng ở chi nhánh NHẬN + chủ shop; không tới người bấm, thu ngân B, chi nhánh C',
                JSON.stringify(pH.st.dauPush) === JSON.stringify([['chu', 'nhanB', 'nvB', 'xemB']]), pH.st.dauPush)
        }
        ca('D13 chi nhánh không dính phiếu (C) xem chi tiết ⇒ 404', (await goi('nvC', 'GET', `/${id1}`)).ma === 404)
        const xem = await goi('xemB', 'GET', `/${id1}`)
        ca('D14 chi nhánh nhận (B, chỉ quyền xem) xem được chi tiết + dòng', xem.ma === 200 && xem.than.data.items?.[0]?.quantity === 4, xem.than)
        const dsB = await goi('xemB', 'GET', '/')
        ca('D15 danh sách của B: thấy phiếu đến B, đếm 1 phiếu CHỜ NHẬN', dsB.ma === 200 && dsB.than.data.items.some((x: any) => x.id === id1)
            && dsB.than.data.choNhan === 1 && dsB.than.data.chiNhanhXem?.id === 'cnB', dsB.than?.data)
        const dsC = await goi('nvC', 'GET', '/')
        ca('D16 danh sách của C: KHÔNG thấy phiếu A → B', dsC.ma === 200 && dsC.than.data.items.length === 0 && dsC.than.data.choNhan === 0, dsC.than?.data)
        ca('D17 người ở B xem phiếu của chi nhánh A ⇒ 403', (await goi('nvB', 'GET', '/?chiNhanhId=cnA')).ma === 403)
        ca('D18 trạng thái lọc lạ ⇒ 400', (await goi('chu', 'GET', '/?trangThai=dang_giao')).ma === 400)

        const huyB = await goi('nvB', 'POST', `/${id1}/huy`, { lyDo: 'thử' })
        ca('D19 chi nhánh NHẬN bấm huỷ ⇒ 403 (chỉ chi nhánh gửi huỷ được)', huyB.ma === 403 && /chi nhánh gửi/.test(huyB.than?.error || ''), huyB.than)
        ca('D20 chi nhánh không dính phiếu bấm nhận ⇒ 404', (await goi('nvC', 'POST', `/${id1}/nhan`)).ma === 404)
        ca('D21 chỉ có quyền xem ⇒ nhận 403', (await goi('xemB', 'POST', `/${id1}/nhan`)).ma === 403)

        const itemId = pH.st.items.find((i: any) => i.transferId === id1)?.id
        const nh = await goi('nhanB', 'POST', `/${id1}/nhan`, { items: [{ itemId, receivedQuantity: 3 }] })
        ca('D22 người có quyền NHẬN ở B nhận thiếu 1 ⇒ 200 đã nhận, ketQua {3, 1}, ai nhận',
            nh.ma === 200 && nh.than.data.status === 'completed' && nh.than.data.ketQua?.nhan === 3 && nh.than.data.ketQua?.thieu === 1
            && nh.than.data.receivedByName === 'Nhận hàng B' && nh.than.data.tongNhan === 3 && nh.than.data.thieu === 1, nh.than)
        ca('D23 kho B +3, phần thiếu 1 về kho A, tồn tổng về 10', dongKho(pH, 'wB', 'p1') === 3 && dongKho(pH, 'wA', 'p1') === 7 && ton(pH, 'p1') === 10)
        await choBao(pH, 2)
        {
            const tin = pH.st.tin[1]
            ca('D23a nhận THIẾU ⇒ tin "⚠️ CCN-…: Chi nhánh B nhận thiếu 1", nói phần thiếu đã về kho A',
                pH.st.tin.length === 2 && /^⚠️ CCN-\d{5}: Chi nhánh B nhận thiếu 1$/.test(tin?.title || '')
                && /chỉ nhận 3\/4 sản phẩm/.test(tin?.message || '') && /đã tự cộng lại kho Chi nhánh A/.test(tin?.message || ''), tin)
            ca('D23b push tới chi nhánh GỬI (A chính: thủ kho A + chủ shop không gán chi nhánh), không tới người bấm nhận',
                JSON.stringify(pH.st.dauPush[1]) === JSON.stringify(['chu', 'nvA']), pH.st.dauPush)
        }
        const nh2 = await goi('nhanB', 'POST', `/${id1}/nhan`)
        ca('D24 nhận lần hai ⇒ 409 "đã nhận"', nh2.ma === 409 && /đã nhận/.test(nh2.than?.error || ''), nh2.than)
        ca('D25 huỷ phiếu đã nhận ⇒ 409', (await goi('nvA', 'POST', `/${id1}/huy`)).ma === 409)

        ca('D26 người ở B đọc tồn chi nhánh A ⇒ 403', (await goi('nvB', 'GET', '/ton?chiNhanhId=cnA&ma=p1')).ma === 403)
        const tA = await goi('chu', 'GET', '/ton?chiNhanhId=cnA&ma=p1,p5')
        const tB = await goi('nvB', 'GET', '/ton?chiNhanhId=cnB&ma=p1,p5')
        ca('D27 tồn gửi được: A áo 10 − 3 = 7, quần 4; B áo 3, quần 6', tA.than?.data?.p1 === 7 && tA.than?.data?.p5 === 4
            && tB.than?.data?.p1 === 3 && tB.than?.data?.p5 === 6, { A: tA.than?.data, B: tB.than?.data })

        const g2 = await goi('nvB', 'POST', '/', { denChiNhanhId: 'cnA', items: [{ productId: 'p5', quantity: 2 }] })
        const id2 = g2.than?.data?.id
        ca('D28 thủ kho B gửi từ B (theo đăng nhập) ⇒ 201', g2.ma === 201 && g2.than.data.tuChiNhanh?.id === 'cnB' && dongKho(pH, 'wB', 'p5') === 4, g2.than)
        const den = await goi('chu', 'GET', '/?chiNhanhId=cnB&huong=den')
        const di = await goi('chu', 'GET', '/?chiNhanhId=cnB&huong=di')
        ca('D29 lọc hướng: ĐẾN B chỉ phiếu A → B; ĐI từ B chỉ phiếu B → A',
            den.than?.data?.items?.map((x: any) => x.id).join() === id1 && di.than?.data?.items?.map((x: any) => x.id).join() === id2,
            { den: den.than?.data?.items?.map((x: any) => x.code), di: di.than?.data?.items?.map((x: any) => x.code) })
        {
            const daNhanThieu = den.than?.data?.items?.[0], dangDi = di.than?.data?.items?.[0]
            ca('D29a danh sách báo phiếu nhận THIẾU (nhận 3, thiếu 1) mà không kèm dòng hàng; phiếu đang chuyển: thiếu = null',
                daNhanThieu?.tongNhan === 3 && daNhanThieu?.thieu === 1 && daNhanThieu?.items === undefined
                && dangDi?.thieu === null && dangDi?.items === undefined, { daNhanThieu, dangDi })
        }
        const tuNhan = await goi('nvB', 'POST', `/${id2}/nhan`)
        ca('D30a chi nhánh GỬI (phụ) tự bấm nhận phiếu của mình ⇒ 403 (chỉ chi nhánh nhận), kho A không cộng',
            tuNhan.ma === 403 && /chi nhánh nhận/.test(tuNhan.than?.error || '') && dongKho(pH, 'wA', 'p5') === 4, tuNhan.than)
        const hu = await goi('nvB', 'POST', `/${id2}/huy`, { lyDo: 'Gửi nhầm' })
        ca('D30 chi nhánh gửi huỷ phiếu đang chuyển ⇒ 200, hàng về kho B, ghi lý do', hu.ma === 200 && hu.than.data.status === 'cancelled'
            && dongKho(pH, 'wB', 'p5') === 6 && ton(pH, 'p5') === 10 && /Gửi nhầm/.test(hu.than.data.notes || ''), hu.than)
        await choBao(pH, 4)
        {
            const tin = pH.st.tin[3]
            ca('D30b gửi B → A rồi huỷ ⇒ tin thứ 3 "hàng đang tới Chi nhánh A", tin thứ 4 "↩️ … đã huỷ" báo chi nhánh NHẬN (A) khỏi chờ',
                /^📦 Hàng đang tới Chi nhánh A:/.test(pH.st.tin[2]?.title || '') && /^↩️ CCN-\d{5} đã huỷ — không phải chờ nhận$/.test(tin?.title || '')
                && /2 sản phẩm đã về lại kho Chi nhánh B/.test(tin?.message || ''), pH.st.tin.slice(2))
            ca('D30c push huỷ tới chi nhánh NHẬN (A): thủ kho A + chủ shop', JSON.stringify(pH.st.dauPush[3]) === JSON.stringify(['chu', 'nvA']), pH.st.dauPush)
        }

        const g3 = await goi('chu', 'POST', '/', { denChiNhanhId: 'cnC', items: [{ productId: 'p1', quantity: 1 }] })
        ca('D31 chủ shop (không gắn chi nhánh) gửi không chọn nơi gửi ⇒ lấy chi nhánh CHÍNH', g3.ma === 201 && g3.than.data.tuChiNhanh?.id === 'cnA', g3.than)
        const dsC2 = await goi('nvC', 'GET', '/')
        ca('D32 C thấy 1 phiếu chờ nhận', dsC2.than?.data?.choNhan === 1, dsC2.than?.data)
        const nhC = await goi('nvC', 'POST', `/${g3.than?.data?.id}/nhan`, {})
        ca('D33 C nhận không gửi dòng ⇒ nhận đủ', nhC.ma === 200 && nhC.than.data.ketQua?.nhan === 1 && dongKho(pH, 'wC', 'p1') === 1, nhC.than)
        await choBao(pH, 5)
        await new Promise(ok => setTimeout(ok, 50))
        ca('D33a nhận ĐỦ ⇒ KHÔNG báo gì thêm (chỉ tin "hàng đang tới C" lúc gửi); chủ shop tự gửi thì không push cho chính mình',
            pH.st.tin.length === 5 && /^📦 Hàng đang tới Chi nhánh C:/.test(pH.st.tin[4]?.title || '')
            && JSON.stringify(pH.st.dauPush[4]) === JSON.stringify(['nvC']), { tin: pH.st.tin.length, push: pH.st.dauPush[4] })
        {
            // Ô «Tất cả chi nhánh» = chiNhanhId rỗng. Lúc này có 3 phiếu: A → B, B → A (đã huỷ), A → C (không dính B).
            const maDs = (r: any) => (r.than?.data?.items || []).map((x: any) => x.id).sort().join()
            const id3 = g3.than?.data?.id
            const goc = await goi('chu', 'GET', '/')
            const tatCa = maDs(goc)
            const dinhB = (goc.than?.data?.items || []).filter((x: any) => x.tuChiNhanh?.id === 'cnB' || x.denChiNhanh?.id === 'cnB')
                .map((x: any) => x.id).sort().join()
            ca('D33b mốc: chủ shop không gắn chi nhánh thấy cả phiếu A → C; phiếu dính B ít hơn tất cả',
                !!id3 && tatCa.split(',').includes(id3) && !dinhB.split(',').includes(id3) && dinhB.split(',').length >= 2, { tatCa, dinhB })
            const chuB = await goi('chuDungB', 'GET', '/')
            ca('D33c chủ shop ĐÃ ĐỔI sang đứng ở B, chọn «Tất cả chi nhánh» ⇒ thấy đủ mọi phiếu (cả A → C), chiNhanhXem = null',
                chuB.ma === 200 && maDs(chuB) === tatCa && chuB.than.data.chiNhanhXem === null,
                { ma: chuB.ma, ds: maDs(chuB), xem: chuB.than?.data?.chiNhanhXem })
            const qlB = await goi('qlDungB', 'GET', '/')
            ca('D33d quản lý đứng ở B chọn «Tất cả» ⇒ cũng thấy đủ mọi phiếu', qlB.ma === 200 && maDs(qlB) === tatCa, { ma: qlB.ma, ds: maDs(qlB) })
            const chuBloc = await goi('chuDungB', 'GET', '/?chiNhanhId=cnB')
            ca('D33e chủ shop đứng ở B chọn đúng dòng B ⇒ chỉ phiếu dính B', chuBloc.ma === 200 && maDs(chuBloc) === dinhB
                && chuBloc.than.data.chiNhanhXem?.id === 'cnB', { ds: maDs(chuBloc) })
            const nvBtatCa = await goi('nvB', 'GET', '/')
            ca('D33f thủ kho B (chỉ đi được B, web/app không có ô «Tất cả») ⇒ máy chủ vẫn ép về B: không thấy phiếu A → C',
                nvBtatCa.ma === 200 && maDs(nvBtatCa) === dinhB && nvBtatCa.than.data.chiNhanhXem?.id === 'cnB', { ds: maDs(nvBtatCa) })
            const nvBlen = await goi('nvB', 'GET', '/?chiNhanhId=cnC')
            ca('D33g thủ kho B tự gõ chiNhanhId=cnC ⇒ 403', nvBlen.ma === 403)
        }
        ca('D34 bất biến cuối: Σ kho bán được = tồn tổng (áo, quần)', tongKhoBan(pH, 'p1') === ton(pH, 'p1') && tongKhoBan(pH, 'p5') === ton(pH, 'p5'))
        const sai404 = await goi('chu', 'GET', '/khong-co-phieu-nay')
        ca('D35 phiếu không tồn tại ⇒ 404', sai404.ma === 404)
    } finally {
        sv.close()
    }

    // ═══ E. Soát văn bản ════════════════════════════════════════════════════════════════════════════════════════════
    console.log('\nE. Soát văn bản')
    const idx = doc('src/index.ts')
    ca('E1 src/index.ts mount /api/chuyen-chi-nhanh', /import chuyenChiNhanhRoutes from '\.\/routes\/chuyenChiNhanh'/.test(idx)
        && /app\.use\('\/api\/chuyen-chi-nhanh', chuyenChiNhanhRoutes\)/.test(idx))
    const rt = doc('src/routes/chuyenChiNhanh.ts')
    const thanGui = rt.slice(rt.indexOf("router.post('/',"), rt.indexOf("router.post('/:id/nhan'"))
    const iTx = thanGui.indexOf('prisma.$transaction(')
    const iKho = [...thanGui.matchAll(/await getOrCreateDefaultWarehouse\(prisma,/g)].map(m => m.index ?? -1)
    ca('E2 POST /: tạo kho chính hai đầu NGOÀI giao dịch (tạo kho đụng mã trong giao dịch Postgres là huỷ cả giao dịch)',
        iTx > 0 && iKho.length === 2 && iKho.every(i => i >= 0 && i < iTx), { iTx, iKho })
    ca('E3 POST /: kiểm dòng (gopDongChuyen) trước mọi thao tác CSDL', thanGui.indexOf('gopDongChuyen(b.items)') >= 0
        && thanGui.indexOf('gopDongChuyen(b.items)') < thanGui.indexOf('prisma.branch.findMany'))
    ca('E4 nhận chốt chi nhánh ĐÍCH, huỷ chốt chi nhánh GỬI', /canAccessBranch\(req, t\.den\.id\)\) \{\s*return res\.status\(403\)/.test(rt)
        && /canAccessBranch\(req, t\.tu\.id\)\) \{\s*return res\.status\(403\)/.test(rt))
    const lib = doc('src/lib/chuyenChiNhanh.ts')
    ca('E5 gửi từ chi nhánh chính chốt theo tồn tổng − hàng ở chi nhánh phụ (cùng công thức đẩy sàn)',
        /tonOChiNhanhPhu\(tx, /.test(lib) && /stock: \{ gte: d\.quantity \+ phu \}/.test(lib))
    ca('E6 đổi trạng thái có điều kiện (updateMany theo id + trạng thái cũ) — hai người bấm cùng lúc chỉ một người qua',
        /stockTransfer\.updateMany\(\{ where: \{ id, status: tuTrangThai \}/.test(lib))
    const ad = doc('src/routes/admin.ts')
    ca('E7 /admin/migrate thêm đủ 4 cột (receivedAt/ById/ByName + receivedQuantity)',
        ['"StockTransfer" ADD COLUMN IF NOT EXISTS "receivedAt" TIMESTAMP(3)', '"StockTransfer" ADD COLUMN IF NOT EXISTS "receivedById" TEXT',
            '"StockTransfer" ADD COLUMN IF NOT EXISTS "receivedByName" TEXT', '"StockTransferItem" ADD COLUMN IF NOT EXISTS "receivedQuantity" INTEGER']
            .every(s => ad.includes(s)))
    const sc = doc('prisma/schema-store.prisma').replace(/\r\n/g, '\n')
    const mST = /model StockTransfer \{[\s\S]*?\n\}/.exec(sc)?.[0] || ''
    const mSTI = /model StockTransferItem \{[\s\S]*?\n\}/.exec(sc)?.[0] || ''
    ca('E8 schema-store có đủ 4 cột (cửa hàng MỚI tạo bảng từ schema)', /receivedAt\s+DateTime\?/.test(mST) && /receivedById\s+String\?/.test(mST)
        && /receivedByName\s+String\?/.test(mST) && /receivedQuantity\s+Int\?/.test(mSTI))
    const pk = JSON.parse(doc('package.json'))
    {
        // «Tất cả chi nhánh» thật sự là tất cả ⇔ canAccessBranch đúng với MỌI chi nhánh (kể cả mã lạ) — một nguồn, không trôi
        const thu = [...NGUOI, ...NGUOI_DUNG_O_PHU, { id: 'khongCn', role: 'staff' },
            { id: 'saB', role: 'superadmin', branchId: 'cnB', isMainBranch: false },
            { id: 'AdminHoa', role: 'Admin', branchId: 'cnB', isMainBranch: false }] as any[]
        const lech: string[] = []
        for (const u of thu) {
            const req: any = { user: { userId: u.id, role: u.role, branchId: u.branchId, isMainBranch: u.isMainBranch } }
            const moiCn = [...CN.map(b => b.id), 'cn-la', null].every(b => canAccessBranch(req, b))
            if (diDuocMoiChiNhanh(req) !== moiCn) lech.push(u.id)
        }
        const soMoi = thu.filter(u => diDuocMoiChiNhanh({ user: { role: u.role, branchId: u.branchId, isMainBranch: u.isMainBranch } } as any)).map(u => u.id)
        ca('E10 diDuocMoiChiNhanh khớp canAccessBranch trên mọi chi nhánh; đi được mọi CN = chu, nvA, chuDungB, qlDungB, khongCn, saB',
            lech.length === 0 && soMoi.join() === 'chu,nvA,chuDungB,qlDungB,khongCn,saB', { lech, soMoi })
    }
    ca('E9 nằm trong check:all', /check:chuyen-chi-nhanh/.test(pk.scripts?.['check:all-goc'] || '') && !!pk.scripts?.['check:chuyen-chi-nhanh'])

    console.log(`\n${hong ? '✗' : '✓'} check-chuyen-chi-nhanh: ${dat}/${dat + hong} ca đạt${hong ? ` — ${hong} ca HỎNG` : ''}`)
    process.exit(hong ? 1 : 0)
}

main().catch(e => { console.error('✗ bộ soát gãy:', e); process.exit(1) })
