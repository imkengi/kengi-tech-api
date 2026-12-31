/**
 * Bộ soát ĐĂNG NHẬP + QUYỀN TUYẾN (10/12/2026 — soát vận hành, «sửa 3 lỗi CHẶN»).
 *   npx tsx scripts/check-dang-nhap-quyen-tuyen.ts
 *
 *  A. LUẬT THUẦN lib/matKhauDangNhap: độ mạnh mật khẩu (cấm 123456), mật khẩu tạm, chặn theo trạng thái tài khoản.
 *  B. CHỐT TRONG ROUTE (đọc chữ): /login báo MỘT câu cho «không có tài khoản» và «sai mật khẩu», so mật khẩu TRƯỚC khi
 *     xét khoá / nghỉ việc, chặn 123456; /refresh + bước 2 lớp cùng luật; tạo / đặt lại mật khẩu nhân viên không còn
 *     123456; quản lý không tạo được admin.
 *  C. KIỂM KÊ QUYỀN: mọi tuyến ở 6 tệp từng hở (đơn sàn, phiếu nhập, đổ Excel, HĐĐT, kho, flash sale) phải có
 *     requirePermission / requireRole ngay trên dòng khai — trừ danh sách MIỄN có lý do. Thêm tuyến mới quên gắn quyền ⇒ đỏ.
 *  D. MA TRẬN QUYỀN: bộ quyền ĐẠI DIỆN (chỉ tên quyền, không phải dữ liệu thật) chạy qua CHÍNH effectivePermissions +
 *     permissionSatisfied với khoá đọc từ dòng khai tuyến ⇒ người đóng gói / thu ngân đơn sàn vẫn làm được việc hằng
 *     ngày (trang Đơn online tự đồng bộ khi mở, in vận đơn, khiếu nại), người chỉ XEM kho không sửa được tồn, ...
 *  E. HÀNG HOÁ + SỔ QUỸ: PUT /products/:id không ghi tồn, đổi giá đòi quyền giá; phiếu thu «Thu nợ» phải có khách.
 *
 * Không DB, không mạng. Thử ngược: chạy trên routes của origin/master trước bản vá phải đỏ ở B, C, D, E.
 */
import fs from 'fs'
import path from 'path'
import {
    lyDoMatKhauYeu, sinhMatKhauTam, laMatKhauMacDinhCu, lyDoChanDangNhapTrangThai, LUAT_MAT_KHAU,
} from '../src/lib/matKhauDangNhap'
import { permissionSatisfied, effectivePermissions } from '../src/lib/rolePermissions'

let dat = 0, hong = 0
const ok = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)}` : ''}`) }
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)
const GOC = path.join(__dirname, '..')
const doc = (p: string) => fs.readFileSync(path.join(GOC, p), 'utf8')
/** Bỏ chú thích (khối + dòng) — chú thích được phép NHẮC tới 123456 / Math.random để giải thích vì sao bỏ. */
const boChuThich = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
/** Thân một tuyến: từ dòng khai tới dòng `router.` kế tiếp. */
const khoi = (s: string, dau: string) => {
    const i = s.indexOf(dau)
    if (i < 0) return ''
    const j = s.indexOf('\nrouter.', i + dau.length)
    return s.slice(i, j < 0 ? undefined : j)
}

// ═══ A. Luật thuần ═══
nhom('A. Luật mật khẩu + trạng thái (lib/matKhauDangNhap)')
ok('thiếu / rỗng / không phải chuỗi ⇒ từ chối', [undefined, null, '', 12345678].every(x => lyDoMatKhauYeu(x) !== null))
ok('123456 ⇒ từ chối bằng câu RIÊNG (nói rõ là mật khẩu mặc định cũ)', lyDoMatKhauYeu('123456') !== null && lyDoMatKhauYeu('123456') !== LUAT_MAT_KHAU)
const yeu = ['Ab1', 'abcdefg1', 'ABCDEFGH', 'Abcdefgh', '12345678']
ok('dưới 8 ký tự / thiếu chữ hoa / thiếu số ⇒ LUAT_MAT_KHAU', yeu.every(x => lyDoMatKhauYeu(x) === LUAT_MAT_KHAU), yeu.map(x => lyDoMatKhauYeu(x)))
ok('8 ký tự có hoa + số ⇒ đạt', lyDoMatKhauYeu('Abcdefg1') === null)
ok('dài 128 đạt, 129 từ chối (bcrypt chỉ băm 72 byte — chặn chuỗi khổng lồ)', lyDoMatKhauYeu('A1' + 'x'.repeat(126)) === null && lyDoMatKhauYeu('A1' + 'x'.repeat(127)) !== null)
const mau = Array.from({ length: 3000 }, () => sinhMatKhauTam())
ok('mật khẩu tạm: 3.000 mẫu đều dài 10 và ĐẠT luật', mau.every(m => m.length === 10 && lyDoMatKhauYeu(m) === null), mau.find(m => m.length !== 10 || lyDoMatKhauYeu(m) !== null))
ok('mật khẩu tạm: không có ký tự dễ nhầm 0 O 1 l I', mau.every(m => !/[0O1lI]/.test(m)))
ok('mật khẩu tạm: 3.000 mẫu không trùng nhau', new Set(mau).size === mau.length)
ok('mật khẩu tạm: có xáo (chữ hoa không luôn đứng đầu)', mau.some(m => !/^[A-Z]/.test(m)))
ok('mật khẩu tạm sinh bằng crypto, không Math.random', !/Math\.random/.test(boChuThich(doc('src/lib/matKhauDangNhap.ts'))) && /crypto\.randomInt\(/.test(doc('src/lib/matKhauDangNhap.ts')))
ok('laMatKhauMacDinhCu: chỉ đúng chuỗi "123456"', laMatKhauMacDinhCu('123456') && !laMatKhauMacDinhCu(' 123456') && !laMatKhauMacDinhCu(123456) && !laMatKhauMacDinhCu('1234567'))
const choQua = [{}, { employeeStatus: 'active' }, { employeeStatus: null }, { employeeStatus: '' }, { isLocked: false, employeeStatus: 'active' }]
ok('đang làm (active) / trạng thái trống ⇒ cho đăng nhập', choQua.every(u => lyDoChanDangNhapTrangThai(u) === null))
const chan = ['inactive', 'on_leave', 'INACTIVE', 'nghi']
ok('«Nghỉ việc» và MỌI trạng thái khác active ⇒ chặn (web hiện mọi giá trị khác active là «đã nghỉ»)',
    chan.every(s => lyDoChanDangNhapTrangThai({ employeeStatus: s }) !== null), chan.map(s => lyDoChanDangNhapTrangThai({ employeeStatus: s })))
ok('bị khoá ⇒ chặn (kể cả trạng thái active)', lyDoChanDangNhapTrangThai({ isLocked: true, employeeStatus: 'active' }) !== null)

// ═══ B. Chốt trong route ═══
nhom('B. Chốt trong route (đọc chữ)')
const auth = doc('src/routes/auth.ts')
const login = khoi(auth, "router.post('/login',")
const iSo = login.indexOf('bcrypt.compare(password, user.password)')
const iTrangThai = login.indexOf('lyDoChanDangNhapTrangThai(user)')
const iMacDinh = login.indexOf('laMatKhauMacDinhCu(password)')
ok('/login có mặt và có so mật khẩu', login.length > 0 && iSo > 0)
ok('/login: «không có tài khoản» và «sai mật khẩu» cùng MỘT câu (LOI_DANG_NHAP_CHUNG ×2)', (login.match(/error: LOI_DANG_NHAP_CHUNG \}/g) || []).length === 2)
ok('/login: ca không có tài khoản vẫn chạy bcrypt giả (thời gian trả lời không lộ tên đăng nhập có thật)',
    /if \(!user\) \{[\s\S]*?await soMatKhauGia\(password\)[\s\S]*?LOI_DANG_NHAP_CHUNG/.test(login))
ok('/login: xét khoá / nghỉ việc SAU khi so mật khẩu', iTrangThai > iSo, [iSo, iTrangThai])
ok('/login: không đọc isLocked / employeeStatus trước khi so mật khẩu', !/isLocked|employeeStatus/.test(login.slice(0, iSo)))
ok('/login: mật khẩu đúng là 123456 ⇒ 403 MAT_KHAU_MAC_DINH (trừ Google), xét SAU mật khẩu',
    iMacDinh > iSo && login.includes('!quaGoogle && laMatKhauMacDinhCu(password)') && login.includes("code: 'MAT_KHAU_MAC_DINH'"))
const refresh = khoi(auth, "router.post('/refresh',")
ok('/refresh: khoá / nghỉ việc ⇒ thu hồi MỌI phiên + 403 (cùng luật với /login)',
    /select: \{[^}]*employeeStatus: true/.test(refresh) && /lyDoChanDangNhapTrangThai\(currentUser\)[\s\S]{0,160}deleteRefreshTokensForUser\(currentUser\.id\)[\s\S]{0,120}status\(403\)/.test(refresh))
ok('bước 2 lớp (mã app + mã email): cùng luật khoá / nghỉ việc, cả 3 chỗ đọc đều lấy employeeStatus',
    /function chanLucXacMinh[\s\S]{0,700}lyDoChanDangNhapTrangThai\(user\)/.test(auth)
    && (auth.match(/select: \{ isLocked: true, employeeStatus: true, twoFactorEnabled: true/g) || []).length === 3)
const reg = khoi(auth, "router.post('/register',")
ok('/register: người không toàn quyền KHÔNG tạo được admin / owner / superadmin',
    /TOAN_QUYEN_TK\.includes\(String\(role[\s\S]{0,120}!TOAN_QUYEN_TK\.includes\(String\(req\.user\?\.role/.test(reg) && reg.includes('status(403)'))
ok('/register: mật khẩu qua lyDoMatKhauYeu', reg.includes('lyDoMatKhauYeu(password)'))
const suaTk = khoi(auth, "router.put('/users/:id',")
ok('PUT /auth/users/:id: đổi mật khẩu theo luật + khoá / cho nghỉ / đổi mật khẩu ⇒ thu hồi phiên',
    suaTk.includes('lyDoMatKhauYeu(password)') && suaTk.includes('deleteRefreshTokensForUser('))
const nv = doc('src/routes/employees.ts')
const taoNv = khoi(nv, "router.post('/',")
ok('tạo nhân viên: bỏ trống mật khẩu ⇒ mật khẩu tạm ngẫu nhiên trả về MỘT lần (matKhauTam), không còn 123456',
    taoNv.includes('sinhMatKhauTam()') && taoNv.includes('matKhauTam: matKhau') && !/['"]123456['"]/.test(boChuThich(taoNv)))
ok('tạo nhân viên: nhập mật khẩu ⇒ phải đạt luật', taoNv.includes('lyDoMatKhauYeu(customPassword)'))
const datLai = khoi(nv, "router.put('/:id/reset-password',")
ok('đặt lại mật khẩu: người không toàn quyền không đặt được cho admin / quản lý; đạt luật; thu hồi phiên',
    datLai.includes('status(403)') && /'manager'/.test(datLai) && datLai.includes('lyDoMatKhauYeu(password)')
    && datLai.includes('sinhMatKhauTam()') && datLai.includes('deleteRefreshTokensForUser('))
ok('cho nghỉ (toggle-status / PUT) + xoá nhân viên ⇒ thu hồi phiên', (nv.match(/deleteRefreshTokensForUser\(/g) || []).length >= 4)
const coMacDinh = fs.readdirSync(path.join(GOC, 'src', 'routes')).filter(t => t.endsWith('.ts'))
    .filter(t => /['"]123456['"]/.test(boChuThich(doc(`src/routes/${t}`))))
ok('không tuyến nào còn đặt mật khẩu "123456"', coMacDinh.length === 0, coMacDinh)

// ═══ C. Kiểm kê quyền ═══
nhom('C. Kiểm kê quyền — 6 tệp từng hở + phiếu trả hàng NCC')
type Tuyen = { tep: string; method: string; duong: string; dong: string }
const KHAI = /^router\.(get|post|put|patch|delete)\('([^']*)',/
const tuyenCua = (tep: string): Tuyen[] => doc(`src/routes/${tep}`).split(/\r?\n/)
    .map(dong => { const m = dong.match(KHAI); return m ? { tep, method: m[1]!, duong: m[2]!, dong } : null })
    .filter((x): x is Tuyen => !!x)
/* MIỄN — mỗi tuyến một lý do. Thêm vào đây phải nói được vì sao tuyến đó không cần quyền lẻ. */
const MIEN: Record<string, Record<string, string>> = {
    'onlineOrders.ts': {
        'get /tiktok/callback': 'sàn gọi về sau OAuth — không mang phiên người dùng',
        'get /channels/:id/callback': 'sàn gọi về sau OAuth — không mang phiên người dùng',
        'get /channels/:id/video-callback': 'sàn gọi về sau OAuth — không mang phiên người dùng',
        'post /fix-totals': 'soát vai trò admin trong thân hàm + bắt gửi confirm',
    },
    'importData.ts': {
        'get /branches': 'danh sách chi nhánh cho ô chọn của màn nhập Excel',
        'get /template/:type': 'tải tệp Excel mẫu trống',
    },
}
const MIEN_GET_KHO = 'inventory.ts' // đọc tồn: POS / nhân viên bán cần — chỉ tuyến GHI tồn mới đòi quyền
const TEP = ['onlineOrders.ts', 'importReceipts.ts', 'importData.ts', 'einvoice.ts', 'inventory.ts', 'supplierReturns.ts']
const thieu: string[] = []
let soTuyen = 0
for (const tep of TEP) {
    for (const t of tuyenCua(tep)) {
        soTuyen++
        if (/requirePermission\(|requireRole\(/.test(t.dong)) continue
        if (MIEN[tep]?.[`${t.method} ${t.duong}`]) continue
        if (tep === MIEN_GET_KHO && t.method === 'get') continue
        thieu.push(`${tep} ${t.method.toUpperCase()} ${t.duong}`)
    }
}
ok(`mọi tuyến (${soTuyen}) có requirePermission / requireRole trên dòng khai, trừ danh sách miễn`, soTuyen > 100 && thieu.length === 0, thieu)
const thua = Object.entries(MIEN).flatMap(([tep, ds]) => Object.keys(ds)
    .filter(k => !tuyenCua(tep).some(t => `${t.method} ${t.duong}` === k)).map(k => `${tep} ${k}`))
ok('danh sách miễn không còn tuyến đã xoá / đổi tên', thua.length === 0, thua)
ok('đơn sàn: GET /shipping-label-debug (gỡ lỗi, lộ dữ liệu thô) đã gỡ', !tuyenCua('onlineOrders.ts').some(t => t.duong === '/shipping-label-debug/:id'))
const fs_ = doc('src/routes/flashSales.ts')
const iChanChung = fs_.indexOf('return (laXem ? QUYEN_XEM_FLASH_SALE : QUYEN_GHI_FLASH_SALE)(req, res, next)')
const iTuyenDau = fs_.search(/\nrouter\.(get|post|put|patch|delete)\(/)
ok('flash sale: chặn chung (xem / ghi) khai TRƯỚC tuyến đầu tiên', iChanChung > 0 && iTuyenDau > iChanChung, [iChanChung, iTuyenDau])
ok('flash sale: XEM = online_products.view | promotions.view; GHI = online_products.edit_price | online_orders.manage | orders.edit',
    /QUYEN_XEM_FLASH_SALE = requirePermission\('online_products\.view', 'promotions\.view'\)/.test(fs_)
    && /QUYEN_GHI_FLASH_SALE = requirePermission\('online_products\.edit_price', 'online_orders\.manage', 'orders\.edit'\)/.test(fs_))

// ═══ D. Ma trận quyền ═══
nhom('D. Ma trận quyền — bộ quyền đại diện qua CHÍNH permissionSatisfied')
/** Chốt của một tuyến đọc từ dòng khai: quyền lẻ (requirePermission), vai trò (requireRole) hay MỞ (chỉ đăng nhập). */
type Chot = { quyen: string[] | null; vaiTro: string[] | null }
const chotTuyen = (tep: string, method: string, duong: string): Chot | null => {
    const t = tuyenCua(tep).find(x => x.method === method && x.duong === duong)
    if (!t) return null
    const lay = (ten: string) => { const m = t.dong.match(new RegExp(ten + '\\(([^)]*)\\)')); return m ? [...m[1]!.matchAll(/'([^']+)'/g)].map(x => x[1]!) : null }
    return { quyen: lay('requirePermission'), vaiTro: lay('requireRole') }
}
const TOAN_QUYEN = ['owner', 'admin', 'superadmin']
const duoc = (role: string, quyen: string[], c: Chot) => {
    if (TOAN_QUYEN.includes(role)) return true
    if (c.vaiTro && !c.vaiTro.map(v => v.toLowerCase()).includes(role)) return false
    return !c.quyen || c.quyen.some(k => permissionSatisfied(k, effectivePermissions(role, quyen)))
}
const DON_SAN_DU = ['view', 'confirm', 'reject', 'assign_shipper', 'update_status', 'cancel', 'refund', 'print_label', 'export', 'view_tracking']
    .map(a => `online_orders.${a}`)
const HO_SO: Record<string, { role: string; quyen: string[] }> = {
    'thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)': { role: 'cashier', quyen: [...DON_SAN_DU, 'packing.view'] },
    'nhân viên kho (vai trò staff mặc định — có Đóng gói)': { role: 'staff', quyen: [] },
    'tài xế (vai trò driver mặc định)': { role: 'driver', quyen: [] },
    'thu ngân (vai trò cashier mặc định)': { role: 'cashier', quyen: [] },
    'quản lý (vai trò manager mặc định)': { role: 'manager', quyen: [] },
    'quản lý chỉ được ô «Sửa tồn» của Sản phẩm': { role: 'manager', quyen: ['products.view_list', 'products.edit_stock', 'inventory.view'] },
    'chỉ được XEM kho + XEM nhập hàng': { role: 'staff', quyen: ['inventory.view', 'import.view'] },
}
type Ca = [hoSo: string, tep: string, method: string, duong: string, phaiDuoc: boolean, viSao: string]
const CA: Ca[] = [
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'post', '/channels/:id/sync', true, 'trang Đơn online tự đồng bộ khi mở'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'get', '/returns/list', true, 'xem đơn trả'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'post', '/:id/return', true, 'nhận trả hàng'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'post', '/returns/:returnId/khieu-nai', true, 'khiếu nại vụ trả'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'post', '/channels/:id/sync-returns', true, 'kéo vụ trả'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'get', '/shipping-label/:id', true, 'in vận đơn'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'post', '/shipping-label-batch', true, 'in vận đơn hàng loạt'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'post', '/bulk-update', true, 'đổi trạng thái hàng loạt'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'einvoice.ts', 'get', '/buyer/by-order/:orderNumber', true, 'chi tiết đơn tự đọc thông tin xuất HĐ'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'einvoice.ts', 'put', '/buyer/by-order/:orderNumber', true, 'nhập MST khách đòi HĐ'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'get', '/channels/:id/auth-url', false, 'kết nối kênh bán là việc của chủ'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'onlineOrders.ts', 'put', '/channels/:id', false, 'sửa cấu hình kênh'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'importReceipts.ts', 'put', '/:id/pay', false, 'trả tiền NCC'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'importReceipts.ts', 'post', '/tra-theo-ncc', false, 'trả tiền NCC theo NCC (12/12)'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'inventory.ts', 'post', '/adjustments', false, 'sửa tồn'],
    ['thu ngân lo đơn sàn (đủ 10 ô Đơn online + Đóng gói)', 'einvoice.ts', 'get', '/queue', false, 'hàng đợi HĐĐT'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'onlineOrders.ts', 'get', '/returns/theo-van-don', true, 'trạm quét mã hàng hoàn'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'onlineOrders.ts', 'post', '/returns/nhan-hang-hoan', true, 'nhận hàng hoàn ở trạm'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'onlineOrders.ts', 'get', '/shipping-label/:id', true, 'in vận đơn khi đóng gói'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'onlineOrders.ts', 'get', '/', true, 'danh sách đơn cho màn đóng gói'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'onlineOrders.ts', 'post', '/bulk-update', false, 'đổi trạng thái đơn'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'onlineOrders.ts', 'post', '/returns/manual', false, 'tạo vụ trả (tiền)'],
    ['nhân viên kho (vai trò staff mặc định — có Đóng gói)', 'inventory.ts', 'post', '/adjustments', false, 'sửa tồn'],
    ['tài xế (vai trò driver mặc định)', 'onlineOrders.ts', 'post', '/channels/:id/sync', true, 'mở trang Đơn online'],
    ['tài xế (vai trò driver mặc định)', 'onlineOrders.ts', 'post', '/bulk-update', true, 'cập nhật giao hàng'],
    ['tài xế (vai trò driver mặc định)', 'onlineOrders.ts', 'get', '/shipping-label/:id', false, 'in vận đơn'],
    ['thu ngân (vai trò cashier mặc định)', 'onlineOrders.ts', 'post', '/channels/:id/sync', false, 'không có quyền đơn online'],
    ['thu ngân (vai trò cashier mặc định)', 'inventory.ts', 'post', '/adjustments', false, 'sửa tồn'],
    ['thu ngân (vai trò cashier mặc định)', 'importReceipts.ts', 'get', '/', false, 'xem phiếu nhập'],
    ['thu ngân (vai trò cashier mặc định)', 'importReceipts.ts', 'post', '/tra-theo-ncc', false, 'trả tiền NCC theo NCC'],
    ['thu ngân (vai trò cashier mặc định)', 'importData.ts', 'post', '/products', false, 'đổ hàng hoá từ Excel'],
    ['quản lý (vai trò manager mặc định)', 'onlineOrders.ts', 'get', '/channels/:id/auth-url', true, 'quản lý có cả module đơn online'],
    ['quản lý (vai trò manager mặc định)', 'inventory.ts', 'post', '/adjustments', true, 'module kho'],
    ['quản lý (vai trò manager mặc định)', 'importReceipts.ts', 'post', '/', true, 'module nhập hàng'],
    ['quản lý (vai trò manager mặc định)', 'importReceipts.ts', 'put', '/:id/pay', true, 'module nhập hàng'],
    ['quản lý (vai trò manager mặc định)', 'importReceipts.ts', 'post', '/tra-theo-ncc', true, 'trả NCC không chọn phiếu — cùng quyền /:id/pay'],
    ['quản lý (vai trò manager mặc định)', 'einvoice.ts', 'get', '/queue', true, 'module HĐĐT'],
    ['quản lý (vai trò manager mặc định)', 'importData.ts', 'post', '/customers', true, 'module khách hàng'],
    ['quản lý (vai trò manager mặc định)', 'importData.ts', 'post', '/transactions', false, 'đổ phiếu bán cũ = khôi phục dữ liệu, cần ô «Sao lưu»'],
    ['quản lý chỉ được ô «Sửa tồn» của Sản phẩm', 'inventory.ts', 'post', '/adjustments', true, 'chủ đã cấp «Sửa tồn» — form hàng hoá không sửa tồn nữa'],
    ['quản lý chỉ được ô «Sửa tồn» của Sản phẩm', 'inventory.ts', 'post', '/receipts', false, 'nhập hàng'],
    ['chỉ được XEM kho + XEM nhập hàng', 'inventory.ts', 'post', '/adjustments', false, 'LỖI GỐC 10/12: quyền xem từng sửa được tồn'],
    ['chỉ được XEM kho + XEM nhập hàng', 'inventory.ts', 'post', '/receipts', false, 'nhập nhanh'],
    ['chỉ được XEM kho + XEM nhập hàng', 'inventory.ts', 'post', '/free-return', false, 'trả NCC tự do'],
    ['chỉ được XEM kho + XEM nhập hàng', 'importReceipts.ts', 'get', '/', true, 'xem phiếu nhập'],
    ['chỉ được XEM kho + XEM nhập hàng', 'importReceipts.ts', 'post', '/', false, 'tạo phiếu nhập'],
    ['chỉ được XEM kho + XEM nhập hàng', 'importReceipts.ts', 'put', '/:id/pay', false, 'trả tiền NCC'],
    ['chỉ được XEM kho + XEM nhập hàng', 'importReceipts.ts', 'post', '/tra-theo-ncc', false, 'trả tiền NCC theo NCC'],
    // Phiếu trả hàng NCC (31/12/2026): xem theo quyền xem nhập hàng; lập / huỷ / ghi hoá đơn đòi quyền ghi
    ['chỉ được XEM kho + XEM nhập hàng', 'supplierReturns.ts', 'get', '/', true, 'xem phiếu trả NCC'],
    ['chỉ được XEM kho + XEM nhập hàng', 'supplierReturns.ts', 'get', '/:id', true, 'mở một phiếu trả NCC'],
    ['chỉ được XEM kho + XEM nhập hàng', 'supplierReturns.ts', 'post', '/', false, 'lập phiếu trả NCC (kho + công nợ + sổ)'],
    ['chỉ được XEM kho + XEM nhập hàng', 'supplierReturns.ts', 'put', '/:id/cancel', false, 'huỷ phiếu trả NCC'],
    ['chỉ được XEM kho + XEM nhập hàng', 'supplierReturns.ts', 'put', '/:id/hoa-don', false, 'ghi hoá đơn điều chỉnh của NCC'],
    ['thu ngân (vai trò cashier mặc định)', 'supplierReturns.ts', 'get', '/', false, 'xem phiếu trả NCC (có giá nhập)'],
    ['thu ngân (vai trò cashier mặc định)', 'supplierReturns.ts', 'post', '/', false, 'lập phiếu trả NCC'],
    ['quản lý (vai trò manager mặc định)', 'supplierReturns.ts', 'post', '/', true, 'module nhập hàng'],
    ['quản lý (vai trò manager mặc định)', 'supplierReturns.ts', 'put', '/:id/cancel', true, 'module nhập hàng'],
]
for (const [hoSo, tep, method, duong, phaiDuoc, viSao] of CA) {
    const h = HO_SO[hoSo]!
    const c = chotTuyen(tep, method, duong)
    if (!c) { ok(`${hoSo}: ${method.toUpperCase()} ${tep} ${duong} — không tìm thấy tuyến`, false); continue }
    const thuc = duoc(h.role, h.quyen, c)
    ok(`${hoSo}: ${method.toUpperCase()} ${duong} (${tep}) ⇒ ${phaiDuoc ? 'ĐƯỢC' : 'CHẶN'} — ${viSao}`, thuc === phaiDuoc, c)
}

// ═══ E. Hàng hoá + sổ quỹ ═══
nhom('E. Form hàng hoá + phiếu thu')
const sp = khoi(doc('src/routes/products.ts'), "router.put('/:id',")
ok('PUT /products/:id: tồn gửi KHÁC tồn hiện tại ⇒ 409 TON_KHONG_SUA_O_FORM (form cũ mở lâu không ghi đè)', sp.includes("code: 'TON_KHONG_SUA_O_FORM'"))
ok('PUT /products/:id: bỏ stock khỏi dữ liệu ghi, không cộng/trừ tồn', sp.includes('delete updates.stock') && !sp.includes('adjustSellableStock('))
ok('PUT /products/:id: đổi giá bán đòi products.edit_price, giá vốn đòi products.edit_cost (gửi lại giá cũ thì không đòi)',
    sp.includes("coQuyen(req, 'products.edit_price')") && sp.includes("coQuyen(req, 'products.edit_cost')")
    && /Number\(updates\.sellingPrice\) !== Number\(existing\.sellingPrice\)/.test(sp))
const sch = doc('src/schemas/index.ts')
ok('UpdateProductSchema nhận stock bất kỳ (không 400 oan khi tồn đang âm / lẻ — máy chủ tự so)', /UpdateProductSchema = CreateProductSchema\.partial\(\)\.extend\(\{\s*stock: z\.number\(\)\.optional\(\)\.nullable\(\),?\s*\}\)/.test(sch))
const thu = doc('src/routes/cashReceipts.ts')
ok('POST /cash-receipts: «Thu nợ» không có khách ⇒ 400 THU_NO_CAN_KHACH (không thu khống)', /category === 'debt_collection' && !customerId\)[\s\S]{0,160}THU_NO_CAN_KHACH/.test(thu))

console.log(`\n${hong ? '✗' : '✓'} check:dangnhap-quyen — ${dat}/${dat + hong} ca đạt`)
process.exitCode = hong ? 1 : 0
