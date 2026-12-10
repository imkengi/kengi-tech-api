/**
 * Bộ soát KHOÁ API KHÔNG QUẢN LÝ ĐƯỢC TÀI KHOẢN ĐĂNG NHẬP — npx tsx scripts/check-khoa-quan-ly-tai-khoan.ts
 *
 * Vì sao (02/12/2026): khoá "API Secret" (vai trò admin, nằm trong máy n8n / công cụ ngoài) từng làm được:
 *   - PUT /api/auth/users/:id {password | email | role | isLocked}: đặt mật khẩu / email của CHÍNH CHỦ (id = mình cũng được);
 *   - PUT /api/employees/:id/reset-password: đặt lại mật khẩu VÀ trả mật khẩu mới về cho người gọi;
 *   - PUT /api/employees/:id {email | username | role}, POST /api/auth/register, POST /api/employees: tạo / chiếm tài khoản;
 *   - setup-2fa + confirm-2fa (TOTP): gài hạt của kẻ cầm khoá ⇒ chủ bị khoá ở ngoài cổng /login;
 *   - disable-2fa / toggle-2fa bằng khoá + mật khẩu lộ; khoá / xoá / phân quyền tài khoản.
 * Mọi quyền đó sống tiếp sau khi thu hồi khoá. Nay chỉ NGƯỜI đăng nhập làm được (lyDoChanQuanLyTaiKhoan, lib/phamViKhoaApi).
 *
 * Canh:
 *   1. Hàm thuần lyDoChanQuanLyTaiKhoan / truongCoMat.
 *   2. Chạy THẬT chuỗi middleware + handler (bỏ authMiddleware) của từng tuyến, req đi bằng khoá (cờ viaApiKey HOẶC claim
 *      apiKeyScopes): phải 403 câu "Khoá API không …" và KHÔNG một lần chạm prisma (prisma giả ghi lại + ném khi bị chạm).
 *   3. Ca phải IM: khoá chỉ sửa tên / SĐT / lương ⇒ luật này không chặn; người đăng nhập thường ⇒ không bị chặn.
 *   4. Kiểm kê chỗ băm mật khẩu (bcrypt.hash) trong src/routes theo từng tệp: số đổi ⇒ đỏ tới khi người soát xem chỗ mới đã
 *      chặn khoá chưa rồi sửa bảng DA_SOAT.
 * Thử ngược: chạy trên routes của origin/master trước bản vá (e77d028) phải đỏ.
 */
import fs from 'fs'
import path from 'path'
import { lyDoChanQuanLyTaiKhoan, truongCoMat, diBangKhoaApi } from '../src/lib/phamViKhoaApi'

let soCa = 0
let loi = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    soCa++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

// ─── 1. Hàm thuần ─────────────────────────────────────────────────────────────
function soatHamThuan() {
    const VIEC = 'làm được việc thử'
    dung('khoá (cờ viaApiKey) ⇒ chặn, câu nói rõ việc bị chặn',
        [true, 1, 'x'].every(c => String(lyDoChanQuanLyTaiKhoan(c, { userId: 'u' }, VIEC)).startsWith(`Khoá API không ${VIEC}`)))
    dung('khoá (claim apiKeyScopes, kể cả read / rỗng) ⇒ chặn',
        ['admin', 'read,write', 'read', '', null, undefined].every(s => !!lyDoChanQuanLyTaiKhoan(undefined, { userId: 'u', apiKeyScopes: s }, VIEC)))
    dung('đăng nhập thường ⇒ cho qua',
        [undefined, false, 0, ''].every(c => lyDoChanQuanLyTaiKhoan(c, { userId: 'u', role: 'admin' }, VIEC) === null)
        && [undefined, null, 'chuoi', 42].every(p => lyDoChanQuanLyTaiKhoan(undefined, p, VIEC) === null))
    dung('cùng lõi nhận diện khoá với diBangKhoaApi',
        [[true, {}], [undefined, { apiKeyScopes: 'read' }], [undefined, { userId: 'u' }], [false, null]]
            .every(([c, p]) => diBangKhoaApi(c, p) === !!lyDoChanQuanLyTaiKhoan(c, p, VIEC)))
    const T = ['email', 'password', 'role']
    dung('truongCoMat: undefined / null = không đụng', truongCoMat({ email: undefined, password: null, name: 'A' }, T).length === 0)
    dung('truongCoMat: chuỗi rỗng VẪN tính (email = "" là khoá chủ khỏi ô đăng nhập)', truongCoMat({ email: '' }, T).join() === 'email')
    dung('truongCoMat: false / 0 VẪN tính', truongCoMat({ role: 0, password: false }, T).join() === 'password,role')
    dung('truongCoMat: thân không phải object ⇒ []', [undefined, null, 'x', 5].every(t => truongCoMat(t, T).length === 0))
}

// ─── 2 + 3. Chạy thật tuyến ─────────────────────────────────────────────────────
const cacBuoc = (router: any, method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

/** prisma giả: MỌI lần chạm đều ghi lại rồi ném — tuyến bị chặn phải trả 403 trước khi chạm lần nào. */
function prismaGia() {
    const cham: string[] = []
    const p: any = new Proxy({}, {
        get(_o, k) {
            if (typeof k === 'symbol' || k === 'then') return undefined
            cham.push(String(k))
            throw new Error(`prisma giả bị chạm: ${String(k)}`)
        },
    })
    return { p, cham }
}

type Cach = 'co' | 'claim' | 'nguoi'
async function goi(router: any, method: string, duong: string, body: any, cach: Cach) {
    const buoc = cacBuoc(router, method, duong)
    if (buoc.length < 2) throw new Error(`không thấy route ${method.toUpperCase()} ${duong}`)
    const { p, cham } = prismaGia()
    const user: any = { userId: 'chu', email: 'chu@vi-du.vn', role: 'admin', storeSchema: 'store_thu_khoa', isMainBranch: true }
    if (cach === 'claim') user.apiKeyScopes = 'admin'
    const req: any = {
        params: { id: 'chu' }, query: {}, headers: {}, method: method.toUpperCase(), body, ip: '127.0.0.1',
        storePrisma: p, user, viaApiKey: cach === 'co' ? true : undefined,
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    // Bỏ buoc[0] = authMiddleware (khoá đã "qua cửa" — đúng cảnh khoá admin bị lộ)
    for (const b of buoc.slice(1)) {
        let tiep = false
        try { await b(req, res, () => { tiep = true }) } catch (e: any) { res.ma = 599; res.than = { error: String(e?.message || e) } }
        if (!tiep) break
    }
    return { ma: res.ma as number, loiCau: String(res.than?.error || ''), cham }
}

// Câu chặn chung (lyDoChanQuanLyTaiKhoan / lyDoChanDoiThongTinDangNhap) hoặc câu cũ của bật 2FA (lyDoChanBat2FAQuaKhoa)
const BI_CHAN = /^Khoá API không |khoá API không làm được việc này$/
const MAT_KHAU = 'MatKhau@123'
const KE_GIAN = 'ke.gian@vi-du.vn'

async function soatTuyen() {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'khoa-thu-check-khoa-quan-ly-tai-khoan'
    process.env.DATABASE_URL = 'postgresql://khong-dung-db@127.0.0.1:9/khong'   // phòng hờ: bộ soát không bao giờ chạm CSDL thật
    const { default: authRouter } = await import('../src/routes/auth')
    const { default: employeesRouter } = await import('../src/routes/employees')

    const PHAI_CHAN: Array<[any, string, string, string, any]> = [
        [authRouter, 'auth', 'post', '/register', { email: KE_GIAN, name: 'Kẻ gian', password: MAT_KHAU, role: 'admin' }],
        [authRouter, 'auth', 'put', '/users/:id', { password: MAT_KHAU }],
        [authRouter, 'auth', 'put', '/users/:id', { email: KE_GIAN }],
        [authRouter, 'auth', 'put', '/users/:id', { email: '' }],
        [authRouter, 'auth', 'put', '/users/:id', { name: 'Đổi tên kèm', role: 'admin' }],
        [authRouter, 'auth', 'put', '/users/:id', { isLocked: true }],
        [authRouter, 'auth', 'put', '/users/:id', { employeeStatus: 'inactive' }],
        [authRouter, 'auth', 'delete', '/users/:id', undefined],
        [authRouter, 'auth', 'put', '/change-password', { oldPassword: 'cu', newPassword: MAT_KHAU }],
        [authRouter, 'auth', 'post', '/setup-2fa', {}],
        [authRouter, 'auth', 'post', '/setup-2fa', { method: 'email' }],
        [authRouter, 'auth', 'post', '/confirm-2fa', { totpCode: '123456' }],
        [authRouter, 'auth', 'post', '/confirm-2fa', { method: 'email', code: '123456' }],
        [authRouter, 'auth', 'delete', '/disable-2fa', { password: MAT_KHAU }],
        [authRouter, 'auth', 'put', '/toggle-2fa', { enabled: false, password: MAT_KHAU }],
        [authRouter, 'auth', 'put', '/update-email', { newEmail: KE_GIAN, password: MAT_KHAU }],
        [employeesRouter, 'employees', 'post', '/', { name: 'Kẻ gian', email: KE_GIAN, password: MAT_KHAU, role: 'admin' }],
        [employeesRouter, 'employees', 'put', '/:id', { email: KE_GIAN }],
        [employeesRouter, 'employees', 'put', '/:id', { username: 'kegian' }],
        [employeesRouter, 'employees', 'put', '/:id', { name: 'Đổi tên kèm', role: 'admin' }],
        [employeesRouter, 'employees', 'put', '/:id', { employeeStatus: 'inactive' }],
        [employeesRouter, 'employees', 'put', '/:id/reset-password', { password: MAT_KHAU }],
        [employeesRouter, 'employees', 'put', '/:id/reset-password', {}],
        [employeesRouter, 'employees', 'put', '/:id/toggle-status', {}],
        [employeesRouter, 'employees', 'delete', '/:id', undefined],
        [employeesRouter, 'employees', 'put', '/:id/permissions', { permissions: ['*'] }],
    ]
    for (const [router, ten, method, duong, body] of PHAI_CHAN) {
        for (const cach of ['co', 'claim'] as Cach[]) {
            const kq = await goi(router, method, duong, body, cach)
            dung(`khoá (${cach === 'co' ? 'X-API-Key' : 'JWT đổi từ khoá'}) ${method.toUpperCase()} /${ten}${duong} ${body ? JSON.stringify(body) : ''} ⇒ 403, 0 lần chạm CSDL`,
                kq.ma === 403 && BI_CHAN.test(kq.loiCau) && kq.cham.length === 0, kq)
        }
    }

    // Ca phải IM — khoá vẫn sửa được thông tin không phải chìa khoá đăng nhập; luật này không được chặn
    const PHAI_IM_KHOA: Array<[any, string, string, string, any]> = [
        [authRouter, 'auth', 'put', '/users/:id', { name: 'Tên mới', phone: '0900000000', code: 'NV09' }],
        [employeesRouter, 'employees', 'put', '/:id', { name: 'Tên mới', salary: 5000000, notes: 'ghi chú' }],
        [employeesRouter, 'employees', 'put', '/:id', { phone: '0900000000', branchId: '' }],
    ]
    for (const [router, ten, method, duong, body] of PHAI_IM_KHOA) {
        const kq = await goi(router, method, duong, body, 'co')
        dung(`khoá sửa ${method.toUpperCase()} /${ten}${duong} ${JSON.stringify(body)} ⇒ KHÔNG bị luật này chặn (đi tiếp tới CSDL)`,
            !BI_CHAN.test(kq.loiCau) && kq.cham.length > 0, kq)
    }
    // Người đăng nhập thường: không tuyến nào bị luật này chặn
    for (const [router, ten, method, duong, body] of PHAI_CHAN) {
        const kq = await goi(router, method, duong, body, 'nguoi')
        dung(`người đăng nhập ${method.toUpperCase()} /${ten}${duong} ⇒ không bị chặn vì khoá`, !BI_CHAN.test(kq.loiCau), kq)
    }
}

// ─── 4. Kiểm kê chỗ băm mật khẩu ────────────────────────────────────────────────
/* Mỗi chỗ đã soát: auth.ts = signup (công khai, chưa có khoá) · register · users/:id · change-password · reset-password
 * qua OTP (công khai); employees.ts = POST / · reset-password; admin.ts = PUT /admin/users/:id (x-admin-key hệ thống, không
 * phải khoá cửa hàng); apiKeys.ts = băm CHÍNH khoá mới, không phải mật khẩu người dùng. auth.ts thêm 1 (10/12/2026):
 * soMatKhauGia() băm một chuỗi ngẫu nhiên để /login so mật khẩu cả khi KHÔNG có tài khoản (đo giờ không dò ra email nào
 * tồn tại) — không ghi vào đâu, không đổi mật khẩu ai. */
const DA_SOAT: Record<string, number> = { 'admin.ts': 1, 'apiKeys.ts': 2, 'auth.ts': 6, 'employees.ts': 2 }
function soatKiemKe() {
    const thuMuc = path.join(__dirname, '..', 'src', 'routes')
    const dem: Record<string, number> = {}
    for (const tep of fs.readdirSync(thuMuc)) {
        if (!tep.endsWith('.ts')) continue
        const n = (fs.readFileSync(path.join(thuMuc, tep), 'utf8').match(/bcrypt\.hash\(/g) || []).length
        if (n) dem[tep] = n
    }
    const lech = [...new Set([...Object.keys(dem), ...Object.keys(DA_SOAT)])].filter(t => (dem[t] || 0) !== (DA_SOAT[t] || 0))
    dung('kiểm kê bcrypt.hash trong src/routes khớp bảng đã soát (chỗ mới ⇒ xem đã chặn khoá chưa rồi sửa DA_SOAT)',
        lech.length === 0, lech.map(t => `${t}: có ${dem[t] || 0}, bảng ${DA_SOAT[t] || 0}`))
}

async function main() {
    soatHamThuan()
    await soatTuyen()
    soatKiemKe()
    console.log(`\n${loi ? '✗' : '✓'} check:khoa-quan-ly-tai-khoan — ${soCa - loi}/${soCa} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error('LỖI:', e?.stack || e); process.exit(1) })
