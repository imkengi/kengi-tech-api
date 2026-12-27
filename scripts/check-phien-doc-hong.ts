/**
 * Bộ soát PHIÊN ĐĂNG NHẬP LÚC CSDL CHẬP CHỜN — POST /api/auth/refresh, authMiddleware, sseAuthMiddleware (28/12/2026).
 *   npx tsx scripts/check-phien-doc-hong.ts
 *
 * Đọc HỎNG ≠ hết quyền. Trước đó: đọc tài khoản hỏng ở /refresh ⇒ 401 + XOÁ refresh token; đọc trạng thái cửa hàng hỏng ở middleware ⇒ 401
 * «Access token required» — cả hai đều đá thu ngân ra màn đăng nhập giữa giờ bán. Canh hai chiều:
 *   - chưa đọc được ⇒ 503, giữ refresh token, KHÔNG cấp token mới, KHÔNG cho qua;
 *   - đọc được và thật sự hết quyền (token lạ / hết hạn, tài khoản đã xoá / khoá / nghỉ việc, cửa hàng tạm dừng) ⇒ vẫn 401 / 403 như cũ.
 *
 * Không DB: chạy tuyến và middleware THẬT trên prisma giả cài vào require.cache TRƯỚC khi nạp; `hong` = các bảng đang đọc là ném lỗi.
 */
import Module from 'module'
import jwt from 'jsonwebtoken'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

// ─── CSDL giả ─────────────────────────────────────────────────────────────────
type Hang = Record<string, any>
const DB: Record<string, Hang[]> = { store: [], refreshToken: [], user: [] }
const hong = new Set<string>()
const khop = (h: Hang, where: Hang) => Object.entries(where).every(([k, v]) => h[k] === v)
const bang = (ten: string) => ({
    findUnique: async ({ where, select }: any) => {
        if (hong.has(ten)) throw Object.assign(new Error("Can't reach database server"), { code: 'P1001' })
        const h = DB[ten].find((x) => khop(x, where))
        return h ? (select ? Object.fromEntries(Object.keys(select).map((k) => [k, h[k]])) : { ...h }) : null
    },
    updateMany: async ({ where, data }: any) => { const ds = DB[ten].filter((x) => khop(x, where)); ds.forEach((x) => Object.assign(x, data)); return { count: ds.length } },
    deleteMany: async ({ where }: any) => { const truoc = DB[ten].length; DB[ten] = DB[ten].filter((x) => !khop(x, where)); return { count: truoc - DB[ten].length } },
})
const registryGia: any = { store: bang('store'), refreshToken: bang('refreshToken') }

process.env.JWT_SECRET = 'khoa-thu-check-phien-doc-hong'
process.env.DATABASE_URL = 'postgresql://khong-dung-db@127.0.0.1:9/khong' // phòng hờ: bộ soát không bao giờ chạm CSDL thật
delete process.env.REDIS_URL
const ten = require.resolve('../src/lib/prisma')
const gia: any = new (Module as any)(ten, module)
gia.filename = ten
gia.loaded = true
gia.exports = {
    __esModule: true, default: registryGia, registryPrisma: registryGia, getStorePrisma: () => ({ user: bang('user') }),
    branchIdToSchema: (id: string) => `branch_${id}`, storeCodeToSchema: (id: string) => `branch_${id}`,
    createBranchSchema: async () => { throw new Error('không dùng trong ca thử') }, dropBranchSchema: async () => { throw new Error('không dùng trong ca thử') },
    laLoiMatKetNoi: () => false, giuClient: async (f: () => unknown) => f(),
}
;(require.cache as any)[ten] = gia

const authRouter = require('../src/routes/auth').default
const { authMiddleware, sseAuthMiddleware } = require('../src/middleware/auth')
const { clearStoreStatusCache } = require('../src/lib/storeStatusCache')

// ─── Gọi ──────────────────────────────────────────────────────────────────────
const resGia = () => ({ ma: 200, than: null as any, setHeader() { }, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } })
const lamMoi = authRouter.stack.find((l: any) => l.route?.path === '/refresh' && l.route.methods.post).route.stack.map((l: any) => l.handle).pop()
const refresh = async (refreshToken?: string) => {
    const res = resGia()
    await lamMoi({ body: { refreshToken }, headers: {} }, res)
    return { ma: res.ma, than: res.than }
}
const PHIEN = { userId: 'u1', email: 'thu@shop.vn', role: 'cashier', storeId: 'st1', storeCode: 'SHOPTHU', branchId: null, branchSchema: 'store_thu', storeSchema: 'store_thu', isMainBranch: true }
const ky = (them: any = {}, khoa = process.env.JWT_SECRET!, han: any = '5m') => jwt.sign({ ...PHIEN, ...them }, khoa, { algorithm: 'HS256', expiresIn: han })
const quaCua = async (mw: any, token?: string) => {
    const req: any = { headers: token && mw === authMiddleware ? { authorization: `Bearer ${token}` } : {}, query: token && mw === sseAuthMiddleware ? { token } : {}, method: 'GET', originalUrl: '/api/transactions' }
    const res = resGia()
    let qua = false
    await mw(req, res, () => { qua = true })
    return { ma: res.ma, qua, loi: res.than?.error, code: res.than?.code }
}

const NGAY = 24 * 3600_000
/** Mỗi ca một refresh token riêng: bản trong RAM của routes/auth.ts sống qua các ca. */
let so = 0
function dat(cuaHang: Hang = {}, nguoi: Hang | null = {}, phien: Hang = {}): string {
    const token = `rt-${++so}`
    DB.store = [{ id: 'st1', status: 'active', ...cuaHang }]
    DB.user = nguoi ? [{ id: 'u1', email: 'thu@shop.vn', role: 'cashier', isLocked: false, employeeStatus: 'active', permissions: '[]', ...nguoi }] : []
    DB.refreshToken = [{ token, ...PHIEN, deviceId: null, expiresAt: new Date(Date.now() + 30 * NGAY), ...phien }]
    hong.clear()
    clearStoreStatusCache()
    return token
}
const conPhien = (token: string) => DB.refreshToken.some((r) => r.token === token)

async function main() {
    // 1. /refresh lúc CSDL khoẻ
    const t1 = dat({}, { role: 'manager', permissions: '["pos.create_order"]' })
    const r1 = await refresh(t1)
    const moi: any = r1.than?.data?.token ? jwt.verify(r1.than.data.token, process.env.JWT_SECRET!) : null
    dung('CSDL khoẻ ⇒ cấp token mới theo vai trò + quyền HIỆN TẠI', r1.ma === 200 && moi?.role === 'manager' && moi.permissions?.[0] === 'pos.create_order' && moi.storeSchema === 'store_thu', r1)
    dung('… refresh token vẫn còn, dòng CSDL theo vai trò mới', conPhien(t1) && DB.refreshToken[0].role === 'manager')

    // 2. đọc hỏng ⇒ 503, giữ token, không cấp gì; khoẻ lại là đổi được ngay
    for (const [b, viec] of [['refreshToken', 'đọc refresh token'], ['store', 'đọc trạng thái cửa hàng'], ['user', 'đọc tài khoản']] as const) {
        const t = dat()
        hong.add(b)
        const r = await refresh(t)
        dung(`${viec} hỏng ⇒ 503, câu nói máy chủ bận, không cấp token`, r.ma === 503 && r.than?.success === false && /Máy chủ đang bận.*Thử lại/.test(r.than.error) && !r.than.data, r)
        dung(`… giữ nguyên refresh token`, conPhien(t))
        hong.clear()
        dung(`… CSDL khoẻ lại ⇒ đúng token đó đổi được`, (await refresh(t)).ma === 200)
    }
    const t3 = dat()
    await refresh(t3)
    hong.add('refreshToken')
    dung('đọc refresh token hỏng nhưng máy chủ còn bản trong RAM, tài khoản đọc được ⇒ vẫn đổi được (như từ 03/12)', (await refresh(t3)).ma === 200)
    hong.add('user')
    const r3 = await refresh(t3)
    dung('… mà tài khoản cũng không đọc được ⇒ 503, không tin bản RAM để cấp token', r3.ma === 503 && !r3.than?.data && conPhien(t3), r3)

    // 3. đọc được và thật sự hết quyền ⇒ như cũ
    const het: [string, () => string, number][] = [
        ['tài khoản đã xoá', () => dat({}, null), 401],
        ['tài khoản bị khoá', () => dat({}, { isLocked: true }), 403],
        ['nhân viên đã nghỉ việc', () => dat({}, { employeeStatus: 'inactive' }), 403],
        ['cửa hàng tạm dừng', () => dat({ status: 'suspended' }), 403],
        ['refresh token hết hạn', () => dat({}, {}, { expiresAt: new Date(Date.now() - NGAY) }), 401],
    ]
    for (const [viec, dung_, ma] of het) {
        const t = dung_()
        const r = await refresh(t)
        dung(`${viec} ⇒ ${ma}, xoá refresh token`, r.ma === ma && !r.than?.data && !conPhien(t), r)
    }
    dat()
    dung('refresh token lạ ⇒ 401', (await refresh('khong-co')).ma === 401)
    dung('không gửi refresh token ⇒ 400', (await refresh()).ma === 400)
    const t4 = dat({}, { permissions: '[hỏng' })
    const r4 = await refresh(t4)
    dung('hỏng vì lý do khác (cột quyền không phải JSON) ⇒ vẫn 500, không nói «máy chủ bận»', r4.ma === 500 && !r4.than?.data && conPhien(t4), r4)

    // 4. middleware
    for (const [tenMw, mw] of [['authMiddleware', authMiddleware], ['sseAuthMiddleware', sseAuthMiddleware]] as const) {
        dat()
        hong.add('store')
        const a = await quaCua(mw, ky())
        dung(`${tenMw}: JWT đúng mà đọc trạng thái cửa hàng hỏng ⇒ 503, KHÔNG cho qua`, a.ma === 503 && !a.qua && /Máy chủ đang bận/.test(a.loi), a)
        dung(`${tenMw}: … JWT sai chữ ký / hết hạn / không có ⇒ vẫn 401 (app cần 401 để đổi token)`, (await Promise.all([ky({}, 'khoa-khac'), ky({}, undefined, '-1m'), undefined].map((t) => quaCua(mw, t)))).every((x) => x.ma === 401 && !x.qua))
        hong.clear()
        dung(`${tenMw}: … CSDL khoẻ lại ⇒ qua ngay, lỗi không bị nhớ lại`, (await quaCua(mw, ky())).qua)
        hong.add('store')
        dung(`${tenMw}: trạng thái vừa đọc còn trong bộ đệm ⇒ CSDL hỏng vẫn qua, như cũ`, (await quaCua(mw, ky())).qua)
        dat({ status: 'suspended' })
        const b = await quaCua(mw, ky())
        dung(`${tenMw}: cửa hàng tạm dừng ⇒ 403 STORE_SUSPENDED`, b.ma === 403 && b.code === 'STORE_SUSPENDED' && !b.qua, b)
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
