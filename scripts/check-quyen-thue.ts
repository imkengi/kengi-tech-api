/**
 * Bộ soát QUYỀN mảng Thuế & Kế toán — mọi route /api/tax (tax.ts + taxAudit.ts + taxDeclarations.ts), 01/12/2026.
 *   npx tsx scripts/check-quyen-thue.ts
 *
 * Trước 01/12/2026 chỉ 5/152 route /api/tax có khoá quyền (lương + quyết toán TNCN) ⇒ thu ngân / nhân viên / tài xế đọc
 * và SỬA được tờ khai, sổ thuế, bút toán, cấu hình thuế của cả tiệm. Bộ này canh không tái phát:
 *  A. KIỂM KÊ: mọi route của 3 router đi qua authMiddleware rồi NGAY SAU đó là khoá requirePermission — trừ NGOAI_LE (mỗi
 *     mục một lý do). Route mới quên khoá ⇒ đỏ. Khoá đọc được nhờ requirePermission gắn `quyenCan` lên hàm chặn.
 *  B. MA TRẬN: chạy CHÍNH hàm chặn (đọc quyền lẻ của user trong CSDL giả, fallback ROLE_PERMISSIONS thật) cho MỌI route ×
 *     từng kiểu người: chủ / quản lý ⇒ qua; thu ngân / nhân viên / bảo hành / tài xế / vai trò lạ / quản lý có quyền lẻ
 *     không gồm thuế ⇒ 403; chỉ xem thuế ⇒ đọc được, không ghi được; quyền lẻ hẹp (kê khai GTGT, tạo bút toán, QL tài
 *     khoản, lương, HĐĐT, sửa thông tin cửa hàng) ⇒ đúng phần việc của mình, không hơn.
 *  C. HTTP THẬT: Express đúng thứ tự mount ở src/index.ts (taxDeclarations → taxAudit → tax), authMiddleware thay bằng bản
 *     giả gắn sẵn req.user + storePrisma giả (theo select), gọi route đại diện mỗi nhóm: thu ngân 403 (và KHÔNG ghi gì),
 *     quản lý 200, chủ 200; /store-info mở cho mọi người nhưng chỉ người có quyền thấy CCCD chủ hộ; DELETE /:id vẫn nhường
 *     route tên cố định (xoá phí sàn không bị khoá cấu hình thuế chặn, không xoá nhầm cấu hình).
 *  D. (01/12/2026, đợt 2) ba chỗ cùng mảng còn hở: /api/accounting/reconcile (+ ghi bù /fix), /api/compliance/*, và trợ lý AI
 *     /api/mcp-agent/chat (AI đọc hộ thuế / sổ sách / lương). Kiểm kê + ma trận + HTTP thật; AI chạy với Gemini GIẢ (chặn
 *     fetch ra Google, đọc bộ công cụ gửi đi) ⇒ thu ngân không thấy công cụ thuế, model gọi bừa cũng không chạy.
 *
 * Không DB, không mạng ngoài (máy chủ thử nghe 127.0.0.1 cổng ngẫu nhiên; mọi fetch ra ngoài bị chặn ở phần D).
 */
import express from 'express'
import type { AddressInfo } from 'net'
import taxRouter from '../src/routes/tax'
import taxAuditRouter from '../src/routes/taxAudit'
import taxDeclRouter from '../src/routes/taxDeclarations'
import reconcileRouter from '../src/routes/accountingReconcile'
import complianceRouter from '../src/routes/compliance'
import mcpAgentRouter from '../src/routes/mcpAgent'
import { TOOLS } from '../src/routes/mcp'
import { TEN_TOOL_THUE } from '../src/routes/mcpTaxTools'
import { REPAIR_TOOLS } from '../src/routes/mcpRepairTools'
import { HR_TOOLS } from '../src/routes/mcpHrTools'
import { QUYEN_TOOL_AI, toolAiBiChan } from '../src/lib/quyenToolAi'
import { chonTool } from '../src/services/aiAgentRunner'
import { authMiddleware } from '../src/middleware/auth'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)

// ─── CSDL giả (theo select) ───────────────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
const soMoc = (v: any) => (v instanceof Date ? v.getTime() : typeof v === 'string' && /^\d{4}-\d\d-\d\d/.test(v) ? Date.parse(v) : v)
function khopDieuKien(v: any, dk: any): boolean {
    if (dk === null) return v === null || v === undefined
    if (dk instanceof Date) return soMoc(v) === dk.getTime()
    if (typeof dk === 'object') {
        if ('in' in dk) return dk.in.includes(v)
        if ('equals' in dk) return v === dk.equals
        if ('contains' in dk) return String(v ?? '').toLowerCase().includes(String(dk.contains).toLowerCase())
        if ('not' in dk) return v !== dk.not
        const x = soMoc(v)
        if (dk.gte !== undefined && !(x >= soMoc(dk.gte))) return false
        if (dk.gt !== undefined && !(x > soMoc(dk.gt))) return false
        if (dk.lt !== undefined && !(x < soMoc(dk.lt))) return false
        if (dk.lte !== undefined && !(x <= soMoc(dk.lte))) return false
        return true
    }
    return v === dk
}
function khop(r: Dong, where: any): boolean {
    for (const [k, dk] of Object.entries(where || {})) {
        if (k === 'NOT') { if (khop(r, dk)) return false; continue }
        if (k === 'OR') { if (!(dk as any[]).some((w) => khop(r, w))) return false; continue }
        if (k === 'AND') { if (!(dk as any[]).every((w) => khop(r, w))) return false; continue }
        if (!khopDieuKien(r[k], dk)) return false
    }
    return true
}
function sapXep(ds: Dong[], orderBy: any): Dong[] {
    if (!orderBy) return ds
    const tieuChi = Array.isArray(orderBy) ? orderBy : [orderBy]
    return [...ds].sort((a, b) => {
        for (const tc of tieuChi) {
            const [k, huong] = Object.entries(tc)[0] as [string, string]
            const x = soMoc(a[k]), y = soMoc(b[k])
            if (x < y) return huong === 'desc' ? 1 : -1
            if (x > y) return huong === 'desc' ? -1 : 1
        }
        return 0
    })
}
const chon = (r: Dong, select?: any) =>
    select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, r[k]])) : { ...r }

let soThuTu = 0
function bang(ten: string, rows: Dong[] = []) {
    const moi = (data: any) => ({ id: `${ten}-${++soThuTu}`, createdAt: new Date(), updatedAt: new Date(), ...data })
    return {
        rows,
        findMany: async (a: any = {}) => {
            let ds = sapXep(rows.filter((r) => khop(r, a.where)), a.orderBy)
            if (a.take) ds = ds.slice(0, a.take)
            return ds.map((r) => chon(r, a.select))
        },
        findFirst: async (a: any = {}) => {
            const r = sapXep(rows.filter((x) => khop(x, a.where)), a.orderBy)[0]
            return r ? chon(r, a.select) : null
        },
        findUnique: async (a: any) => {
            const r = rows.find((x) => khop(x, a.where))
            return r ? chon(r, a.select) : null
        },
        create: async (a: any) => { const r = moi(a.data); rows.push(r); return chon(r, a.select) },
        createMany: async (a: any) => { for (const d of a.data) rows.push(moi(d)); return { count: a.data.length } },
        update: async (a: any) => {
            const r = rows.find((x) => khop(x, a.where))
            if (!r) throw Object.assign(new Error('Record to update not found'), { code: 'P2025' })
            Object.assign(r, a.data, { updatedAt: new Date() })
            return chon(r, a.select)
        },
        updateMany: async (a: any = {}) => {
            const ds = rows.filter((x) => khop(x, a.where))
            for (const r of ds) Object.assign(r, a.data)
            return { count: ds.length }
        },
        upsert: async (a: any) => {
            const r = rows.find((x) => khop(x, a.where))
            if (r) { Object.assign(r, a.update, { updatedAt: new Date() }); return chon(r, a.select) }
            const m = moi(a.create); rows.push(m); return chon(m, a.select)
        },
        delete: async (a: any) => {
            const i = rows.findIndex((x) => khop(x, a.where))
            if (i < 0) throw Object.assign(new Error('Record to delete does not exist'), { code: 'P2025' })
            return rows.splice(i, 1)[0]
        },
        deleteMany: async (a: any = {}) => {
            const truoc = rows.length
            for (let i = rows.length - 1; i >= 0; i--) if (khop(rows[i], a.where)) rows.splice(i, 1)
            return { count: truoc - rows.length }
        },
        count: async (a: any = {}) => rows.filter((r) => khop(r, a.where)).length,
        aggregate: async (a: any = {}) => {
            const ds = rows.filter((r) => khop(r, a.where))
            const tong = (f: string) => ds.reduce((s, r) => s + (Number(r[f]) || 0), 0)
            return { _sum: Object.fromEntries(Object.keys(a._sum || {}).map((f) => [f, tong(f)])), _count: { _all: ds.length }, _max: {}, _min: {}, _avg: {} }
        },
        groupBy: async () => [],
    }
}

/** storePrisma giả: model nào được đọc tới cũng có (rỗng) — handler đọc 5–10 bảng vẫn chạy được tới cuối. */
function taoPrisma(nguoi: Dong[]) {
    const cacBang: Record<string, ReturnType<typeof bang>> = { user: bang('user', nguoi) }
    const goc: any = {
        $executeRawUnsafe: async () => 0,
        $executeRaw: async () => 0,
        $queryRawUnsafe: async () => [],
        $queryRaw: async () => [],
        $transaction: async (fn: any) => (typeof fn === 'function' ? fn(prisma) : Promise.all(fn)),
    }
    const prisma: any = new Proxy(goc, {
        get(t, k) {
            if (k in t) return t[k]
            if (typeof k !== 'string' || k === 'then' || k.startsWith('$') || k.startsWith('_')) return undefined
            return (cacBang[k] ||= bang(k))
        },
    })
    return { prisma, cacBang }
}

// ─── Người dùng thử ──────────────────────────────────────────────────────────────────────────────────────
const Q = (ds: string[]) => JSON.stringify(ds)
const NGUOI: Dong[] = [
    { id: 'chu', role: 'admin' },
    { id: 'chu2', role: 'owner' },
    { id: 'ql', role: 'manager', permissions: null },
    { id: 'tn', role: 'cashier', permissions: null },
    { id: 'nv', role: 'staff', permissions: '[]' },
    { id: 'bh', role: 'warranty' },
    { id: 'tx', role: 'driver' },
    { id: 'sp', role: 'shipper' }, // vai trò ngoài ma trận (prod có 1 tài khoản) ⇒ không có quyền nào
    // Quản lý có quyền lẻ KHÔNG gồm thuế (đo prod 01/12: hai tài khoản quản lý có 75 và 90 quyền lẻ, không quyền thuế nào) — menu web đã ẩn mọi trang thuế
    { id: 'qlLe', role: 'manager', permissions: Q(['dashboard.view', 'pos', 'products', 'customers', 'transactions', 'inventory', 'reports.view_sales']) },
    { id: 'tnLe', role: 'cashier', permissions: Q(['pos', 'products.view_list', 'customers.view_list', 'transactions.view_list', 'returns']) },
    { id: 'xem', role: 'staff', permissions: Q(['tax.view']) },
    { id: 'sua', role: 'staff', permissions: Q(['tax.view', 'tax.edit']) },
    { id: 'kevat', role: 'staff', permissions: Q(['tax.view', 'tax.file_vat']) },
    { id: 'butoan', role: 'staff', permissions: Q(['tax.view', 'tax.create_entry']) },
    { id: 'taikhoan', role: 'staff', permissions: Q(['tax.view', 'tax.manage_accounts']) },
    { id: 'luong', role: 'staff', permissions: Q(['payroll.view']) },
    { id: 'hddt', role: 'staff', permissions: Q(['einvoice.view']) },
    { id: 'caidat', role: 'staff', permissions: Q(['settings.view', 'settings.edit_store']) },
]
const nguoiDung = (id: string) => NGUOI.find((u) => u.id === id)!
const reqUser = (id: string) => {
    const u = nguoiDung(id)
    return { userId: u.id, email: `${u.id}@x.vn`, role: u.role, storeSchema: 'store_thu_quyen_thue', isMainBranch: true }
}

// ─── Danh sách route ─────────────────────────────────────────────────────────────────────────────────────
type Tuyen = { tep: string; k: string; khoa: string; method: string; path: string; stack: any[] }
/** Thứ tự y như src/index.ts: taxDeclarationRoutes, taxAuditRoutes, rồi taxRoutes (cùng tiền tố /api/tax). */
const ROUTER: Array<[string, any]> = [['taxDeclarations.ts', taxDeclRouter], ['taxAudit.ts', taxAuditRouter], ['tax.ts', taxRouter]]
const TUYEN: Tuyen[] = []
for (const [tep, r] of ROUTER) {
    for (const l of r.stack) {
        if (!l.route) continue
        for (const m of Object.keys(l.route.methods)) {
            const k = `${m.toUpperCase()} ${l.route.path}`
            TUYEN.push({ tep, k, khoa: `${tep} ${k}`, method: m, path: l.route.path, stack: l.route.stack.map((x: any) => x.handle) })
        }
    }
}
const lopKhoa = (t: Tuyen) => t.stack.filter((h) => Array.isArray(h?.quyenCan))

/** Không có requirePermission — mỗi mục một lý do. Thêm mục mới phải nói được vì sao. */
const NGOAI_LE: Record<string, string> = {
    'tax.ts GET /store-info': 'MỞ cố ý: bố cục dashboard / lệnh in phiếu / trang Nhập hàng / Cài đặt đọc tên–ĐC–MST–loại hình; CCCD chủ hộ giấu bằng coQuyen (ca C)',
    'tax.ts POST /seed-test-data': "requireRole('admin','owner','superadmin') từ 21/08/2026 — dữ liệu mẫu demo, chỉ chủ",
}
/** Route có requireRole (mọi lớp giữa authMiddleware và handler đều là lớp chặn) ⇒ ma trận chạy ĐỦ các lớp đó. */
const CHAN_VAI_TRO = new Set(['tax.ts POST /seed-test-data', 'taxAudit.ts POST /einvoice-fkey-repair'])
/** Khoá đứng sau một middleware khác — chỉ chấp nhận khi middleware đó KHÔNG đụng dữ liệu. */
const KHOA_DUNG_SAU: Record<string, string> = {
    'tax.ts DELETE /:id': 'nhuongTenCoDinh chỉ nhường route tên cố định (next("route")), không đọc / ghi gì',
}
/** POST chỉ DỰNG dữ liệu (không ghi) — người chỉ xem thuế được gọi. */
const POST_CHI_DOC = new Set(['taxDeclarations.ts POST /export-xml'])
const laGhi = (t: Tuyen) => t.method !== 'get' && !POST_CHI_DOC.has(t.khoa)

/** Chạy các lớp chặn của route (KHÔNG chạy handler) ⇒ 0 = qua, khác 0 = mã HTTP bị chặn. */
async function quaKhoa(t: Tuyen, ai: string, prisma: any): Promise<number> {
    const req: any = { user: reqUser(ai), storePrisma: prisma, params: {}, query: {}, headers: {}, body: {} }
    const lop = CHAN_VAI_TRO.has(t.khoa) ? t.stack.slice(1, -1) : lopKhoa(t)
    for (const h of lop) {
        let tiep = false
        const res: any = { ma: 200, status(c: number) { this.ma = c; return this }, json() { return this } }
        await h(req, res, () => { tiep = true })
        if (!tiep) return res.ma
    }
    return 0
}

async function main() {
    // ══ A. KIỂM KÊ ═════════════════════════════════════════════════════════════════════════════════════════
    nhom('A. Kiểm kê route /api/tax')
    for (const [tep] of ROUTER) {
        const ds = TUYEN.filter((t) => t.tep === tep)
        console.log(`  ${tep}: ${ds.length} route — ${ds.filter((t) => lopKhoa(t).length).length} có requirePermission`)
    }
    dung('đọc được route của cả 3 router (≥ 150 — tax.ts 131, taxAudit.ts 15, taxDeclarations.ts 6 lúc viết)', TUYEN.length >= 150, TUYEN.length)
    const trung = TUYEN.map((t) => t.khoa).filter((k, i, a) => a.indexOf(k) !== i)
    dung('không route nào khai hai lần trong cùng router', trung.length === 0, trung)
    const khongAuth = TUYEN.filter((t) => t.stack[0] !== authMiddleware).map((t) => t.khoa)
    dung('mọi route mở đầu bằng authMiddleware', khongAuth.length === 0, khongAuth)
    const thieuKhoa = TUYEN.filter((t) => !NGOAI_LE[t.khoa] && lopKhoa(t).length === 0).map((t) => t.khoa)
    dung('mọi route (ngoài NGOAI_LE) có khoá requirePermission', thieuKhoa.length === 0, thieuKhoa)
    const ngoaiLeCu = Object.keys(NGOAI_LE).filter((k) => !TUYEN.some((t) => t.khoa === k))
    dung('NGOAI_LE không còn mục cũ (route đã đổi / xoá)', ngoaiLeCu.length === 0, ngoaiLeCu)
    const ngoaiLeCoKhoa = Object.keys(NGOAI_LE).filter((k) => TUYEN.some((t) => t.khoa === k && lopKhoa(t).length > 0))
    dung('mục NGOAI_LE thật sự không có requirePermission (có rồi thì gỡ khỏi danh sách)', ngoaiLeCoKhoa.length === 0, ngoaiLeCoKhoa)
    const khoaMuon = TUYEN.filter((t) => lopKhoa(t).length && t.stack.indexOf(lopKhoa(t)[0]) !== 1 && !KHOA_DUNG_SAU[t.khoa]).map((t) => t.khoa)
    dung('khoá đứng NGAY sau authMiddleware (không middleware nào đọc / ghi dữ liệu trước khi xét quyền)', khoaMuon.length === 0, khoaMuon)
    const sauDung = TUYEN.filter((t) => KHOA_DUNG_SAU[t.khoa]).every((t) => t.stack.indexOf(lopKhoa(t)[0]) === 2)
    dung('DELETE /:id: nhuongTenCoDinh đứng TRƯỚC khoá (nhường route tên cố định trước khi xét quyền cấu hình)', sauDung)

    // ══ B. MA TRẬN QUYỀN — chạy hàm chặn thật ═════════════════════════════════════════════════════════════
    nhom('B. Ma trận quyền (hàm chặn thật × mọi route)')
    const { prisma: pB } = taoPrisma(NGUOI.map((u) => ({ ...u })))
    const coKhoa = TUYEN.filter((t) => lopKhoa(t).length || CHAN_VAI_TRO.has(t.khoa))
    const ketQua = new Map<string, Map<string, number>>() // ai → khoa route → mã
    for (const u of NGUOI) {
        const m = new Map<string, number>()
        for (const t of coKhoa) m.set(t.khoa, await quaKhoa(t, u.id, pB))
        ketQua.set(u.id, m)
    }
    const qua = (ai: string, t: Tuyen) => ketQua.get(ai)!.get(t.khoa) === 0
    const thuong = coKhoa.filter((t) => !CHAN_VAI_TRO.has(t.khoa))

    for (const ai of ['chu', 'chu2', 'ql']) {
        const bi = thuong.filter((t) => !qua(ai, t)).map((t) => t.khoa)
        dung(`${nguoiDung(ai).role} (${ai}) qua MỌI route có khoá quyền (${thuong.length})`, bi.length === 0, bi)
    }
    for (const ai of ['tn', 'nv', 'bh', 'tx', 'sp', 'qlLe', 'tnLe']) {
        const lot = coKhoa.filter((t) => ketQua.get(ai)!.get(t.khoa) !== 403).map((t) => `${t.khoa} ⇒ ${ketQua.get(ai)!.get(t.khoa)}`)
        const ten = { tn: 'thu ngân', nv: 'nhân viên', bh: 'bảo hành', tx: 'tài xế', sp: 'vai trò lạ (shipper)', qlLe: 'quản lý có quyền lẻ KHÔNG gồm thuế', tnLe: 'thu ngân có quyền lẻ' }[ai]
        dung(`${ten} ⇒ 403 ở MỌI route có khoá (${coKhoa.length}, gồm cả route chặn theo vai trò)`, lot.length === 0, lot)
    }
    {
        const docBi = thuong.filter((t) => !laGhi(t) && !qua('xem', t)).map((t) => t.khoa)
        dung('chỉ xem thuế (tax.view) ⇒ ĐỌC được mọi trang thuế / kế toán / lương KT', docBi.length === 0, docBi)
        const ghiLot = thuong.filter((t) => laGhi(t) && qua('xem', t)).map((t) => t.khoa)
        dung('chỉ xem thuế ⇒ KHÔNG ghi được route nào', ghiLot.length === 0, ghiLot)
        dung('chỉ xem thuế ⇒ xuất XML tờ khai được (POST chỉ dựng tệp)', [...POST_CHI_DOC].every((k) => ketQua.get('xem')!.get(k) === 0))
        const suaBi = thuong.filter((t) => !qua('sua', t)).map((t) => t.khoa)
        dung('xem + sửa thuế (tax.view + tax.edit) ⇒ qua mọi route có khoá quyền', suaBi.length === 0, suaBi)
    }
    /** Quyền lẻ hẹp ⇒ tập route GHI qua được phải ĐÚNG bằng tập kỳ vọng (không thiếu, không thừa). */
    const soTapGhi = (ai: string, tenQuyen: string, kyVong: string[], ghiChu = '') => {
        const thuc = thuong.filter((t) => laGhi(t) && qua(ai, t)).map((t) => t.khoa).sort()
        const muon = [...kyVong].sort()
        const thieu = muon.filter((k) => !thuc.includes(k)), thua = thuc.filter((k) => !muon.includes(k))
        dung(`${tenQuyen} ⇒ ghi được đúng ${muon.length} route${ghiChu}`, !thieu.length && !thua.length, { thieu, thua })
    }
    soTapGhi('kevat', 'kê khai GTGT (tax.file_vat)', [
        'tax.ts POST /declarations', 'tax.ts PUT /declarations/:id', 'tax.ts DELETE /declarations/:id',
        'tax.ts POST /vat-amendment', 'tax.ts POST /vat-amendment/:id/submit',
        'tax.ts POST /deadlines/:id/submit', 'tax.ts PUT /deadlines/:id',
    ], ' (tờ khai, khai bổ sung, đánh dấu đã nộp mốc)')
    soTapGhi('butoan', 'tạo bút toán (tax.create_entry)', [
        'tax.ts POST /hkd-revenue', 'tax.ts POST /journal-entries', 'tax.ts POST /platform-fee-invoice', 'tax.ts POST /platform-settlement',
        'tax.ts POST /fixed-assets/depreciation/run', 'tax.ts POST /auto-journal', 'tax.ts POST /closing-entries',
        'tax.ts POST /hkd/bank-transactions', 'tax.ts POST /hkd/s6', 'tax.ts POST /exchange-rates/revalue',
    ], ' (chỉ TẠO, không sửa / xoá)')
    soTapGhi('taikhoan', 'quản lý tài khoản (tax.manage_accounts)', [
        'tax.ts POST /chart-of-accounts/seed', 'tax.ts POST /chart-of-accounts', 'tax.ts PUT /chart-of-accounts/:code', 'tax.ts DELETE /chart-of-accounts/:code',
    ])
    soTapGhi('caidat', 'sửa thông tin cửa hàng (settings.edit_store)', ['tax.ts PUT /store-info'])
    const tapQua = (ai: string) => coKhoa.filter((t) => qua(ai, t)).map((t) => t.khoa).sort()
    const tapLuong = ['tax.ts GET /payroll-accounting', 'tax.ts GET /pit-settlement', 'tax.ts GET /pit-settlement/:year/employees', 'tax.ts GET /pit-settlement/calculate'].sort()
    dung('chỉ xem lương (payroll.view) ⇒ chỉ đọc được 4 route lương KT / quyết toán TNCN', JSON.stringify(tapQua('luong')) === JSON.stringify(tapLuong), tapQua('luong'))
    dung('chỉ xem HĐĐT (einvoice.view) ⇒ chỉ đọc được bảng lỗi HĐĐT', JSON.stringify(tapQua('hddt')) === JSON.stringify(['taxAudit.ts GET /einvoice-errors']), tapQua('hddt'))
    dung('sửa thông tin cửa hàng (settings.edit_store) ⇒ không đọc được sổ / tờ khai nào', tapQua('caidat').every((k) => k === 'tax.ts PUT /store-info'), tapQua('caidat'))
    {
        // Hai route chặn theo VAI TRÒ — giữ đúng luật cũ, cộng khoá quyền cho ghi bù HĐĐT
        const ma = (ai: string, k: string) => ketQua.get(ai)!.get(k)
        const fk = 'taxAudit.ts POST /einvoice-fkey-repair', sd = 'tax.ts POST /seed-test-data'
        dung('ghi bù HĐĐT kẹt fkey: admin + quản lý qua (như cũ)', ma('chu', fk) === 0 && ma('ql', fk) === 0, { chu: ma('chu', fk), ql: ma('ql', fk) })
        dung('ghi bù HĐĐT kẹt fkey: quản lý có quyền lẻ KHÔNG gồm HĐĐT / thuế ⇒ 403 (trước 01/12 lọt vì requireRole chỉ nhìn vai trò)', ma('qlLe', fk) === 403, ma('qlLe', fk))
        dung('ghi bù HĐĐT kẹt fkey: nhân viên có einvoice.view vẫn 403 (vai trò phải admin / manager)', ma('hddt', fk) === 403, ma('hddt', fk))
        dung('dữ liệu mẫu demo (seed-test-data): admin + owner qua, quản lý 403', ma('chu', sd) === 0 && ma('chu2', sd) === 0 && ma('ql', sd) === 403, { chu: ma('chu', sd), chu2: ma('chu2', sd), ql: ma('ql', sd) })
    }

    // ══ C. HTTP THẬT ══════════════════════════════════════════════════════════════════════════════════════
    nhom('C. Gọi HTTP thật qua Express (thứ tự mount như src/index.ts)')
    const { prisma: pC, cacBang } = taoPrisma(NGUOI.map((u) => ({ ...u })))
    const authGia = (req: any, res: any, next: any) => {
        const u = NGUOI.find((x) => x.id === String(req.headers['x-thu-ai'] || ''))
        if (!u) return res.status(401).json({ success: false, error: 'chưa đăng nhập (bộ soát)' })
        req.user = reqUser(u.id)
        req.storePrisma = pC
        next()
    }
    let soThay = 0
    for (const [, r] of ROUTER) for (const l of r.stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) { s.handle = authGia; soThay++ }
    dung('thay authMiddleware ở mọi route bằng bản giả', soThay === TUYEN.length, { soThay, soRoute: TUYEN.length })

    const app = express()
    app.use(express.json())
    app.use('/api/tax', taxDeclRouter)
    app.use('/api/tax', taxAuditRouter)
    app.use('/api/tax', taxRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise((ok) => sv.once('listening', ok))
    const cong = (sv.address() as AddressInfo).port
    const goi = async (ai: string, method: string, url: string, body?: any) => {
        const r = await fetch(`http://127.0.0.1:${cong}${url}`, {
            method, headers: { 'x-thu-ai': ai, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        })
        let than: any = null
        try { than = await r.json() } catch { than = null }
        return { ma: r.status, than }
    }

    try {
        const DAI_DIEN: Array<[string, string]> = [
            ['cấu hình thuế suất', '/api/tax'],
            ['danh sách tờ khai', '/api/tax/declarations'],
            ['nhật ký chung', '/api/tax/journal-entries?year=2026'],
            ['sổ doanh thu HKD', '/api/tax/hkd-revenue?year=2026'],
            ['tài sản cố định', '/api/tax/fixed-assets'],
            ['hệ thống tài khoản', '/api/tax/chart-of-accounts'],
            ['ngân sách thuế', '/api/tax/budget?year=2026'],
            ['nhật ký thao tác thuế', '/api/tax/audit-log'],
            ['lịch sử soát thanh tra (taxAudit.ts)', '/api/tax/audit-history?year=2026'],
            ['bảng kê mua vào (taxDeclarations.ts)', '/api/tax/vat-purchase-list?year=2026&month=11'],
        ]
        for (const [ten, url] of DAI_DIEN) {
            const [tn, ql, chu] = [await goi('tn', 'GET', url), await goi('ql', 'GET', url), await goi('chu', 'GET', url)]
            dung(`GET ${ten}: thu ngân 403 · quản lý 200 · chủ 200`,
                tn.ma === 403 && ql.ma === 200 && ql.than?.success === true && chu.ma === 200 && chu.than?.success === true,
                { tn: tn.ma, ql: [ql.ma, ql.than?.error], chu: [chu.ma, chu.than?.error] })
        }
        const auditTn = await goi('tn', 'GET', '/api/tax/audit-check?year=2026')
        dung('GET /audit-check (router taxAudit mount trước tax): thu ngân 403', auditTn.ma === 403, auditTn.ma)
        const khongCo = await goi('ql', 'GET', '/api/tax/khong-co-route-nay')
        dung('đường không tồn tại ⇒ 404 (không có route bắt-tất-cả lọt qua)', khongCo.ma === 404, khongCo.ma)

        // Ghi: cấu hình thuế suất (Android «Cấu hình thuế» + trang Thuế)
        const cauHinh = () => cacBang.taxConfig?.rows || []
        const taoTn = await goi('tn', 'POST', '/api/tax', { name: 'Thuế thử', rate: 8 })
        dung('POST cấu hình: thu ngân 403 và KHÔNG tạo dòng nào', taoTn.ma === 403 && cauHinh().length === 0, { ma: taoTn.ma, soDong: cauHinh().length })
        const taoQl = await goi('ql', 'POST', '/api/tax', { name: 'Thuế thử', rate: 8 })
        const id = taoQl.than?.data?.id
        dung('POST cấu hình: quản lý 201', taoQl.ma === 201 && !!id, taoQl)
        const taoChu = await goi('chu', 'POST', '/api/tax', { name: 'Thuế thử 2', rate: 5 })
        dung('POST cấu hình: chủ 201', taoChu.ma === 201, taoChu.ma)
        const mucTn = await goi('tn', 'PUT', '/api/tax/cit-rate', { year: 2026, rate: 17 })
        dung('PUT thuế suất TNDN: thu ngân 403, không ghi dòng nào', mucTn.ma === 403 && !cauHinh().some((r) => r.id === 'TNDN-2026'), mucTn.ma)
        const mucQl = await goi('ql', 'PUT', '/api/tax/cit-rate', { year: 2026, rate: 17 })
        dung('PUT thuế suất TNDN: quản lý 200, vào đúng route (không rơi vào PUT /:id)', mucQl.ma === 200 && cauHinh().find((r) => r.id === 'TNDN-2026')?.rate === 17, mucQl)
        const suaTn = await goi('tn', 'PUT', `/api/tax/${id}`, { rate: 0 })
        dung('PUT cấu hình: thu ngân 403, thuế suất giữ nguyên', suaTn.ma === 403 && cauHinh().find((r) => r.id === id)?.rate === 8, suaTn.ma)
        const suaQl = await goi('ql', 'PUT', `/api/tax/${id}`, { rate: 10 })
        dung('PUT cấu hình: quản lý 200, thuế suất đổi', suaQl.ma === 200 && cauHinh().find((r) => r.id === id)?.rate === 10, suaQl.ma)
        const xoaTn = await goi('tn', 'DELETE', `/api/tax/${id}`)
        dung('DELETE cấu hình: thu ngân 403, dòng còn nguyên', xoaTn.ma === 403 && cauHinh().some((r) => r.id === id), xoaTn.ma)
        const xoaQl = await goi('ql', 'DELETE', `/api/tax/${id}`)
        dung('DELETE cấu hình: quản lý 200, dòng đã xoá', xoaQl.ma === 200 && !cauHinh().some((r) => r.id === id), xoaQl.ma)

        // DELETE /:id nhường route tên cố định
        const soCauHinhTruoc = cauHinh().length
        const phiTn = await goi('tn', 'DELETE', '/api/tax/platform-fee-invoice?platform=shopee')
        dung('DELETE /platform-fee-invoice: thu ngân 403', phiTn.ma === 403, phiTn.ma)
        const phiQl = await goi('ql', 'DELETE', '/api/tax/platform-fee-invoice?platform=shopee')
        dung('DELETE /platform-fee-invoice: quản lý tới ĐÚNG route phí sàn (400 «Thiếu key»), không chạm cấu hình thuế',
            phiQl.ma === 400 && /Thiếu key/.test(String(phiQl.than?.error)) && cauHinh().length === soCauHinhTruoc, phiQl)
        const ajTn = await goi('tn', 'DELETE', '/api/tax/auto-journal?year=2026')
        dung('DELETE /auto-journal: thu ngân 403', ajTn.ma === 403, ajTn.ma)

        // Bút toán: thu ngân không ghi được, và không có dòng nào lọt vào sổ
        const soButToan = () => (cacBang.journalEntry?.rows || []).length
        const btTruoc = soButToan()
        const btTn = await goi('tn', 'POST', '/api/tax/journal-entries', { date: '2026-11-30', debitAccount: '642', creditAccount: '111', amount: 1000, description: 'thử' })
        dung('POST bút toán: thu ngân 403, sổ không thêm dòng', btTn.ma === 403 && soButToan() === btTruoc, { ma: btTn.ma })
        const tkTn = await goi('tn', 'POST', '/api/tax/declarations', { year: 2026, month: 11, taxCode: '0312345678', companyName: 'X' })
        dung('POST tờ khai: thu ngân 403', tkTn.ma === 403, tkTn.ma)
        const xmlXem = await goi('xem', 'POST', '/api/tax/export-xml', { type: 'vat', year: 2026, month: 11 })
        dung('POST /export-xml: người chỉ xem thuế dựng được XML (200)', xmlXem.ma === 200 && /<HSoThueDTu|<\?xml/.test(String(xmlXem.than?.data?.xml || '')), xmlXem.ma)
        const xmlTn = await goi('tn', 'POST', '/api/tax/export-xml', { type: 'vat', year: 2026, month: 11 })
        dung('POST /export-xml: thu ngân 403', xmlTn.ma === 403, xmlTn.ma)

        // Thông tin cửa hàng: mở cho mọi người (in phiếu), CCCD chủ hộ chỉ cho người có quyền
        await pC.storeSettings.create({ data: { id: 'default', name: 'Cửa hàng thử', address: '1 Lê Lợi', phone: '0900000000', taxCode: '0312345678', businessType: 'household', ownerName: 'Chủ Hộ', ownerIdNumber: '079200000001' } })
        const docTn = await goi('tn', 'GET', '/api/tax/store-info')
        dung('GET /store-info: thu ngân 200 — đủ tên / địa chỉ / MST / loại hình để in phiếu',
            docTn.ma === 200 && docTn.than?.data?.name === 'Cửa hàng thử' && docTn.than?.data?.taxCode === '0312345678' && docTn.than?.data?.businessType === 'household', docTn)
        dung('GET /store-info: thu ngân KHÔNG nhận trường ownerIdNumber (CCCD chủ hộ)', docTn.than?.data && !('ownerIdNumber' in docTn.than.data), docTn.than?.data)
        for (const ai of ['ql', 'chu', 'xem', 'caidat']) {
            const d = await goi(ai, 'GET', '/api/tax/store-info')
            dung(`GET /store-info: ${ai} (${nguoiDung(ai).role}${nguoiDung(ai).permissions ? ' + ' + nguoiDung(ai).permissions : ''}) thấy CCCD`, d.ma === 200 && d.than?.data?.ownerIdNumber === '079200000001', d.than?.data?.ownerIdNumber)
        }
        const ghiTn = await goi('tn', 'PUT', '/api/tax/store-info', { name: 'Bị đổi', taxCode: '', businessType: 'company' })
        const sau = (cacBang.storeSettings?.rows || [])[0]
        dung('PUT /store-info: thu ngân 403, tên / MST / loại hình giữ nguyên', ghiTn.ma === 403 && sau?.name === 'Cửa hàng thử' && sau?.taxCode === '0312345678' && sau?.businessType === 'household', { ma: ghiTn.ma, sau })
        const ghiCd = await goi('caidat', 'PUT', '/api/tax/store-info', { name: 'Cửa hàng thử 2', ownerIdNumber: '079200000001' })
        dung('PUT /store-info: người có settings.edit_store 200 (trang Cài đặt lưu được)', ghiCd.ma === 200 && (cacBang.storeSettings?.rows || [])[0]?.name === 'Cửa hàng thử 2', ghiCd.ma)
        const ghiQl = await goi('ql', 'PUT', '/api/tax/store-info', { name: 'Cửa hàng thử 3' })
        dung('PUT /store-info: quản lý 200', ghiQl.ma === 200, ghiQl.ma)
    } finally {
        sv.close()
    }

    await phanD()

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}

// ══ D. ĐỐI CHIẾU SỔ SÁCH · TUÂN THỦ · TRỢ LÝ AI ══════════════════════════════════════════════════════════
async function phanD() {
    nhom('D1. Kiểm kê /api/accounting/reconcile* + /api/compliance/*')
    const ROUTER_D: Array<[string, any]> = [['accountingReconcile.ts', reconcileRouter], ['compliance.ts', complianceRouter]]
    const TUYEN_D: Tuyen[] = []
    for (const [tep, r] of ROUTER_D) {
        for (const l of r.stack) {
            if (!l.route) continue
            for (const m of Object.keys(l.route.methods)) {
                const k = `${m.toUpperCase()} ${l.route.path}`
                TUYEN_D.push({ tep, k, khoa: `${tep} ${k}`, method: m, path: l.route.path, stack: l.route.stack.map((x: any) => x.handle) })
            }
        }
    }
    dung('đọc được 4 route (reconcile, reconcile/fix, compliance profile, snapshot)', TUYEN_D.length === 4, TUYEN_D.map((t) => t.khoa))
    const saiCho = TUYEN_D.filter((t) => t.stack[0] !== authMiddleware || !lopKhoa(t).length || t.stack.indexOf(lopKhoa(t)[0]) !== 1).map((t) => t.khoa)
    dung('mọi route: authMiddleware rồi NGAY SAU là khoá requirePermission', saiCho.length === 0, saiCho)

    nhom('D2. Ma trận quyền (hàm chặn thật)')
    const { prisma: pD } = taoPrisma(NGUOI.map((u) => ({ ...u })))
    const ma = new Map<string, number>()
    for (const t of TUYEN_D) for (const u of NGUOI) ma.set(`${u.id} ${t.khoa}`, await quaKhoa(t, u.id, pD))
    const ai = (khoa: string) => NGUOI.filter((u) => ma.get(`${u.id} ${khoa}`) === 0).map((u) => u.id).sort()
    const coTaxView = ['chu', 'chu2', 'ql', 'xem', 'sua', 'kevat', 'butoan', 'taikhoan'].sort()
    for (const k of ['accountingReconcile.ts GET /reconcile', 'compliance.ts GET /profile', 'compliance.ts GET /snapshot'])
        dung(`${k}: đúng những người có tax.view qua, còn lại 403`, JSON.stringify(ai(k)) === JSON.stringify(coTaxView), ai(k))
    const coGhiBu = ['chu', 'chu2', 'ql', 'sua', 'butoan'].sort()
    dung('accountingReconcile.ts POST /reconcile/fix: chỉ tax.edit / tax.create_entry qua (chỉ xem thuế, kê khai, QL tài khoản ⇒ 403)',
        JSON.stringify(ai('accountingReconcile.ts POST /reconcile/fix')) === JSON.stringify(coGhiBu), ai('accountingReconcile.ts POST /reconcile/fix'))

    nhom('D3. HTTP thật: đối chiếu sổ sách + tuân thủ')
    const { prisma: pH, cacBang: bH } = taoPrisma(NGUOI.map((u) => ({ ...u })))
    await pH.storeSettings.create({ data: { id: 'default', name: 'Cửa hàng thử', businessType: 'company', taxCode: '0312345678', geminiApiKey: 'AIza-bo-soat-khong-that' } })
    await pH.transaction.create({ data: { id: 'tx1', receiptNumber: 'HD000001', status: 'completed', createdAt: new Date('2026-11-15T03:00:00Z'), subtotal: 100000, total: 100000, tax: 0, discount: 0, paidAmount: 100000, paymentMethod: 'cash', items: [], payments: [] } })
    const authGiaD = (req: any, res: any, next: any) => {
        const u = NGUOI.find((x) => x.id === String(req.headers['x-thu-ai'] || ''))
        if (!u) return res.status(401).json({ success: false, error: 'chưa đăng nhập (bộ soát)' })
        req.user = reqUser(u.id)
        req.storePrisma = pH
        next()
    }
    let soThay = 0
    for (const r of [reconcileRouter, complianceRouter, mcpAgentRouter] as any[])
        for (const l of r.stack) for (const s of l.route?.stack || []) if (s.handle === authMiddleware) { s.handle = authGiaD; soThay++ }
    dung('thay authMiddleware ở 4 route + /chat bằng bản giả', soThay === 5, soThay)
    const app = express()
    app.use(express.json())
    app.use('/api/accounting', reconcileRouter)
    app.use('/api/compliance', complianceRouter)
    app.use('/api/mcp-agent', mcpAgentRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise((ok) => sv.once('listening', ok))
    const cong = (sv.address() as AddressInfo).port
    const fetchGoc = globalThis.fetch
    const goi = async (nguoi: string, method: string, url: string, body?: any) => {
        const r = await fetchGoc(`http://127.0.0.1:${cong}${url}`, {
            method, headers: { 'x-thu-ai': nguoi, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        })
        let than: any = null
        try { than = await r.json() } catch { than = null }
        return { ma: r.status, than }
    }

    // Gemini GIẢ: chặn mọi fetch ra ngoài, ghi lại thân gửi tới Google (bộ công cụ + system prompt)
    const daGui: any[] = []
    let kichBan: (lan: number) => any = () => ({ candidates: [{ content: { parts: [{ text: 'trả lời giả của bộ soát' }] } }] })
    globalThis.fetch = (async (url: any, init?: any) => {
        const u = String(url)
        if (u.includes('generativelanguage.googleapis.com')) {
            daGui.push(JSON.parse(String(init?.body || '{}')))
            return new Response(JSON.stringify(kichBan(daGui.length)), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        throw new Error(`bộ soát chặn gọi mạng ngoài: ${u.slice(0, 80)}`)
    }) as any

    try {
        for (const [ten, url] of [['hồ sơ pháp lý', '/api/compliance/profile'], ['số liệu tuân thủ', '/api/compliance/snapshot?year=2026'], ['soát sổ', '/api/accounting/reconcile?from=2026-11-01&to=2026-11-30']]) {
            const [tn, ql, chu] = [await goi('tn', 'GET', url), await goi('ql', 'GET', url), await goi('chu', 'GET', url)]
            dung(`GET ${ten}: thu ngân 403 · quản lý 200 · chủ 200`,
                tn.ma === 403 && ql.ma === 200 && ql.than?.success === true && chu.ma === 200 && chu.than?.success === true,
                { tn: tn.ma, ql: [ql.ma, ql.than?.error], chu: [chu.ma, chu.than?.error] })
        }
        const soBT = () => (bH.journalEntry?.rows || []).length
        const KY = { from: '2026-11-01', to: '2026-11-30' }
        const fixTn = await goi('tn', 'POST', '/api/accounting/reconcile/fix', KY)
        dung('POST ghi bù: thu ngân 403, sổ không thêm dòng', fixTn.ma === 403 && soBT() === 0, { ma: fixTn.ma, soBT: soBT() })
        const fixXem = await goi('xem', 'POST', '/api/accounting/reconcile/fix', KY)
        dung('POST ghi bù: người chỉ xem thuế 403', fixXem.ma === 403 && soBT() === 0, fixXem.ma)
        for (const nguoi of ['butoan', 'ql']) {
            const r = await goi(nguoi, 'POST', '/api/accounting/reconcile/fix', { ...KY, boQuaKhoaSo: true })
            dung(`POST ghi bù VÀO KỲ ĐÃ KHOÁ: ${nguoi} 403 CAN_QUYEN_MO_KHOA_SO (ngang quyền mở khoá sổ), sổ không thêm dòng`,
                r.ma === 403 && r.than?.code === 'CAN_QUYEN_MO_KHOA_SO' && soBT() === 0, { ma: r.ma, code: r.than?.code, soBT: soBT() })
        }
        const fixBt = await goi('butoan', 'POST', '/api/accounting/reconcile/fix', KY)
        dung('POST ghi bù: người có tax.create_entry 200, ghi bù được bút toán còn thiếu', fixBt.ma === 200 && fixBt.than?.success === true && soBT() > 0, { ma: fixBt.ma, loi: fixBt.than?.error, soBT: soBT() })
        const fixChu = await goi('chu', 'POST', '/api/accounting/reconcile/fix', { ...KY, boQuaKhoaSo: true })
        dung('POST ghi bù vào kỳ đã khoá: chủ 200', fixChu.ma === 200 && fixChu.than?.success === true, { ma: fixChu.ma, loi: fixChu.than?.error })

        nhom('D4. Trợ lý AI: công cụ thuế / sổ sách / lương theo quyền')
        const tenTool = TOOLS.map((t) => t.name)
        const chuaKhai = tenTool.filter((n) => /^(tax_|accounting_|hkd_|einvoice_)/.test(n) && !QUYEN_TOOL_AI[n])
        dung('mọi công cụ tax_* / accounting_* / hkd_* / einvoice_* của bộ MCP có mục quyền ở lib/quyenToolAi', chuaKhai.length === 0, chuaKhai)
        const tenCu = Object.keys(QUYEN_TOOL_AI).filter((n) => !tenTool.includes(n))
        dung('lib/quyenToolAi không còn tên công cụ đã xoá / đổi tên', tenCu.length === 0, tenCu)
        // Công cụ Sửa chữa / Nhân sự (16/12/2026) khoá theo quyền TRANG của chúng (repairs / attendance / schedule / vehicles /
        // employees_sales) — check:mcp-sua-chua-nhan-su canh. Ở đây chỉ xét thuế / sổ sách / lương; payroll_status CÙNG khoá
        // với tax_pit (payroll.view | tax.view) nên vẫn xét.
        const NGOAI_THUE = new Set([...REPAIR_TOOLS, ...HR_TOOLS].map((t) => t.name).filter((n) => n !== 'payroll_status'))
        const KHOA = Object.keys(QUYEN_TOOL_AI).filter((n) => !NGOAI_THUE.has(n)).sort()
        // chỉ xét công cụ thuế / sổ sách / lương — toolAiBiChan còn chặn bộ khác theo luật riêng (lazada_* theo quyền xem Lazada
        // Pilot, số cả cửa hàng theo chi nhánh), bộ kiểm riêng của chúng canh
        const biChan = async (nguoi: string) => [...(await toolAiBiChan({ user: reqUser(nguoi), storePrisma: pD } as any))].filter((n) => QUYEN_TOOL_AI[n] && !NGOAI_THUE.has(n)).sort()
        for (const nguoi of ['chu', 'chu2', 'ql', 'xem', 'sua']) {
            const b = await biChan(nguoi)
            dung(`${nguoi} (${nguoiDung(nguoi).role}${nguoiDung(nguoi).permissions ? ' + ' + nguoiDung(nguoi).permissions : ''}): không bị ẩn công cụ nào`, b.length === 0, b)
        }
        for (const nguoi of ['tn', 'nv', 'bh', 'tx', 'sp', 'qlLe', 'tnLe', 'caidat']) {
            const b = await biChan(nguoi)
            dung(`${nguoi} (${nguoiDung(nguoi).role}): ẩn ĐỦ ${KHOA.length} công cụ thuế / sổ sách / lương`, JSON.stringify(b) === JSON.stringify(KHOA), b)
        }
        const bHd = await biChan('hddt')
        dung('chỉ einvoice.view: chỉ còn einvoice_status + tax_stock', JSON.stringify(bHd) === JSON.stringify(KHOA.filter((n) => n !== 'einvoice_status' && n !== 'tax_stock')), bHd)
        const bL = await biChan('luong')
        dung('chỉ payroll.view: chỉ còn tax_pit (quyết toán TNCN) + payroll_status (tình trạng kỳ lương)', JSON.stringify(bL) === JSON.stringify(KHOA.filter((n) => n !== 'tax_pit' && n !== 'payroll_status')), bL)
        const c1 = chonTool(false, ['tax_vat_return', 'get_store_overview'], true, ['tax_vat_return']).dung.map((t) => t.name)
        dung('chonTool: boTool loại cả khi allowedTools có khai tên', !c1.includes('tax_vat_return') && c1.includes('get_store_overview'), c1)

        nhom('D5. HTTP thật /api/mcp-agent/chat (Gemini giả, không gọi mạng)')
        const toolGui = (than: any): string[] => (than?.tools?.[0]?.functionDeclarations || []).map((f: any) => f.name)
        const chat = async (nguoi: string, body: any) => {
            daGui.length = 0
            const r = await goi(nguoi, 'POST', '/api/mcp-agent/chat', body)
            return { ...r, gui: daGui.map(toolGui), prompt: String(daGui[0]?.systemInstruction?.parts?.[0]?.text || '') }
        }
        const HOI = 'Tháng này phải nộp thuế GTGT bao nhiêu?'
        const tnThue = await chat('tn', { message: HOI, chuDe: 'thue' })
        dung('chế độ thuế: thu ngân 403 và KHÔNG gọi tới AI', tnThue.ma === 403 && tnThue.gui.length === 0, { ma: tnThue.ma, soLanGoiAi: tnThue.gui.length })
        const tnThuong = await chat('tn', { message: HOI })
        const g0 = tnThuong.gui[0] || []
        dung('chế độ thường: thu ngân 200, AI KHÔNG thấy công cụ thuế / sổ sách / lương nào', tnThuong.ma === 200 && tnThuong.gui.length === 1 && !g0.some((n) => QUYEN_TOOL_AI[n]),
            { ma: tnThuong.ma, loi: tnThuong.than?.error, lot: g0.filter((n) => QUYEN_TOOL_AI[n]) })
        dung('chế độ thường: thu ngân vẫn còn công cụ bán hàng (get_store_overview)', g0.includes('get_store_overview'), g0.length)
        dung('chế độ thường: system prompt báo AI người hỏi thiếu quyền (không ước đoán số)', /CHƯA được cấp quyền/.test(tnThuong.prompt))
        const qlThuong = await chat('ql', { message: HOI })
        const thieuQl = KHOA.filter((n) => !(qlThuong.gui[0] || []).includes(n))
        dung('chế độ thường: quản lý thấy đủ công cụ thuế như cũ, prompt không có ghi chú thiếu quyền', qlThuong.ma === 200 && !thieuQl.length && !/CHƯA được cấp quyền/.test(qlThuong.prompt), { ma: qlThuong.ma, thieuQl })
        const qlThue = await chat('ql', { message: HOI, chuDe: 'thue' })
        const muonThue = TOOLS.filter((t) => TEN_TOOL_THUE.includes(t.name) && !t.write).map((t) => t.name).sort()
        dung('chế độ thuế: quản lý 200, đúng bộ TEN_TOOL_THUE (chỉ đọc)', qlThue.ma === 200 && JSON.stringify([...(qlThue.gui[0] || [])].sort()) === JSON.stringify(muonThue),
            { ma: qlThue.ma, gui: (qlThue.gui[0] || []).length, muon: muonThue.length })
        const hdThue = await chat('hddt', { message: 'Còn bao nhiêu đơn chưa xuất hoá đơn?', chuDe: 'thue' })
        const gH = hdThue.gui[0] || []
        dung('chế độ thuế: chỉ einvoice.view ⇒ 200, có einvoice_status + tax_stock, KHÔNG có tờ khai / sổ sách / TNCN',
            hdThue.ma === 200 && gH.includes('einvoice_status') && gH.includes('tax_stock') && !gH.includes('tax_vat_return') && !gH.includes('accounting_ledger') && !gH.includes('tax_pit'), { ma: hdThue.ma, gH })
        // Model gọi bừa công cụ đã ẩn ⇒ runner không chạy, trả lời "không nằm trong danh sách"
        kichBan = (lan) => lan === 1
            ? { candidates: [{ content: { parts: [{ functionCall: { name: 'tax_vat_return', args: {} } }] } }] }
            : { candidates: [{ content: { parts: [{ text: 'xong' }] } }] }
        const bua = await chat('tn', { message: HOI })
        const tc = bua.than?.data?.toolCalls?.[0]
        dung('model gọi bừa tax_vat_return cho thu ngân ⇒ KHÔNG chạy (toolCalls ok=false)', bua.ma === 200 && tc?.name === 'tax_vat_return' && tc?.ok === false, bua.than?.data)
        const traVe = JSON.stringify(daGui[1]?.contents?.slice(-1) || '')
        dung('… và AI nhận lại lỗi "không nằm trong danh sách được phép", không có số liệu', /không nằm trong danh sách được phép/.test(traVe), traVe.slice(0, 200))
    } finally {
        globalThis.fetch = fetchGoc
        sv.close()
    }
}

main().catch((e) => {
    console.error(e)
    process.exit(1)
})
