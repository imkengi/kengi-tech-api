/**
 * Soát luật ĐA CHI NHÁNH (06/12/2026) — chạy: npm run check:chi-nhanh-dang-nhap
 *
 *   1. Đăng nhập chọn chi nhánh (lib/chiNhanhDangNhap.ts): ca PHẢI CHẶN lẫn ca PHẢI CHO.
 *   2. Các chốt đã vá trong route vẫn còn (soát văn bản): đăng nhập gọi luật trên SAU khi xác thực; khoá đệm
 *      danh sách chi nhánh mang phạm vi; POS bỏ kho khác chi nhánh; sổ sách đòi tax.view; ghi tồn đòi quyền;
 *      duyệt xoá chi nhánh không xoá cứng; chi tiết chi nhánh chính đếm cả phiếu không gắn chi nhánh;
 *      khoá API đi thẳng mang cờ chi nhánh chính như lúc đăng nhập.
 */
import fs from 'fs'
import path from 'path'
import { lyDoChanChiNhanhDangNhap, docChiNhanhGuiLen } from '../src/lib/chiNhanhDangNhap'

let dat = 0, hong = 0
function ok(ten: string, dung: boolean) {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else { hong++; console.log(`  ✗ ${ten}`) }
}
const doc = (tep: string) => fs.readFileSync(path.resolve(__dirname, '..', tep), 'utf8')

const A = { id: 'cn-a', status: 'active' }
const B = { id: 'cn-b', status: 'active' }
const NGUNG = { id: 'cn-c', status: 'inactive' }

console.log('\n1. Đăng nhập chọn chi nhánh')
ok('thu ngân CN A chọn CN B ⇒ CHẶN', !!lyDoChanChiNhanhDangNhap({ role: 'cashier', chiNhanhGoc: 'cn-a', chiNhanhChon: B }))
ok('nhân viên CN A chọn CN chính B ⇒ CHẶN', !!lyDoChanChiNhanhDangNhap({ role: 'staff', chiNhanhGoc: 'cn-a', chiNhanhChon: B }))
ok('tài xế CN A chọn CN B ⇒ CHẶN', !!lyDoChanChiNhanhDangNhap({ role: 'driver', chiNhanhGoc: 'cn-a', chiNhanhChon: B }))
ok('chi nhánh không tồn tại ⇒ CHẶN (kể cả admin)', !!lyDoChanChiNhanhDangNhap({ role: 'admin', chiNhanhGoc: 'cn-a', chiNhanhChon: null }))
ok('chi nhánh ngừng hoạt động ⇒ CHẶN (kể cả admin)', !!lyDoChanChiNhanhDangNhap({ role: 'admin', chiNhanhGoc: 'cn-a', chiNhanhChon: NGUNG }))
ok('thu ngân CN A chọn đúng CN A ⇒ CHO', lyDoChanChiNhanhDangNhap({ role: 'cashier', chiNhanhGoc: 'cn-a', chiNhanhChon: A }) === null)
ok('admin CN A chọn CN B ⇒ CHO', lyDoChanChiNhanhDangNhap({ role: 'admin', chiNhanhGoc: 'cn-a', chiNhanhChon: B }) === null)
ok('quản lý CN A chọn CN B ⇒ CHO (khớp switch-branch)', lyDoChanChiNhanhDangNhap({ role: 'manager', chiNhanhGoc: 'cn-a', chiNhanhChon: B }) === null)
ok('vai trò viết hoa "Owner" ⇒ CHO', lyDoChanChiNhanhDangNhap({ role: 'Owner', chiNhanhGoc: 'cn-a', chiNhanhChon: B }) === null)
ok('thu ngân CHƯA gán chi nhánh chọn CN B ⇒ CHO (vốn thấy mọi CN, chọn chỉ thu hẹp)', lyDoChanChiNhanhDangNhap({ role: 'cashier', chiNhanhGoc: null, chiNhanhChon: B }) === null)
ok('branchId rỗng / khoảng trắng ⇒ coi như không gửi', docChiNhanhGuiLen('') === null && docChiNhanhGuiLen('   ') === null)
ok('branchId có khoảng trắng hai đầu ⇒ cắt', docChiNhanhGuiLen('  cn-a ') === 'cn-a')
ok('branchId không phải chuỗi (số, đối tượng, mảng) ⇒ coi như không gửi', docChiNhanhGuiLen(123) === null && docChiNhanhGuiLen({ id: 'x' }) === null && docChiNhanhGuiLen(['cn-a']) === null && docChiNhanhGuiLen(undefined) === null)

console.log('\n2. Chốt trong route còn nguyên')
{
    const auth = doc('src/routes/auth.ts')
    const iLuat = auth.indexOf('lyDoChanChiNhanhDangNhap({ role: user.role')
    const iMatKhau = auth.indexOf("const valid = await bcrypt.compare(password, user.password)")
    const iPhat = auth.indexOf('// 6. Sign JWT + refresh token')
    ok('đăng nhập gọi luật chi nhánh SAU so mật khẩu, TRƯỚC phát token/2FA', iLuat > iMatKhau && iMatKhau > 0 && iLuat < iPhat)
    ok('đăng nhập đọc branchId qua docChiNhanhGuiLen', /const targetBranchId: string \| null = docChiNhanhGuiLen\(branchId\)/.test(auth))

    const br = doc('src/routes/branches.ts')
    ok('khoá đệm GET /branches mang phạm vi người gọi', /const cacheKey = `\$\{schema\}:branches:\$\{phamVi\}:/.test(br))
    ok('chi tiết chi nhánh CHÍNH gồm phiếu không gắn chi nhánh', /branch\.isMainBranch \? \{ OR: \[\{ branchId \}, \{ branchId: null \}\] \}/.test(br))

    const tx = doc('src/routes/transactions.ts')
    ok('POS: kho gửi kèm phải thuộc chi nhánh ghi phiếu', /const dungChiNhanh = !branchId \|\| chon\?\.branchId === branchId/.test(tx)
        && /chon\.isActive !== false && dungChiNhanh\) \{\s*defaultWarehouseId = chon\.id/.test(tx))

    const so = doc('src/routes/accountingReports.ts')
    for (const d of ['/trial-balance', '/general-journal', '/general-ledger/:accountCode', '/sub-ledger/:type/:id', '/cash-book', '/bank-book']) {
        ok(`GET /reports${d} đòi tax.view`, so.includes(`router.get('${d}', authMiddleware, XEM_SO,`))
    }
    ok('XEM_SO = requirePermission(tax.view)', /const XEM_SO = requirePermission\('tax\.view'\)/.test(so))
    const bc = doc('src/routes/financialStatements.ts')
    for (const d of ['/balance-sheet', '/income-statement', '/cash-flow']) {
        ok(`GET /reports${d} đòi tax.view`, bc.includes(`router.get('${d}', authMiddleware, XEM_BAO_CAO,`))
    }

    const inv = doc('src/routes/inventory.ts')
    ok('POST /inventory/adjustments đòi inventory.adjust | inventory.stocktake | products.edit_stock (10/12: quyền XEM không đủ)', inv.includes("router.post('/adjustments', authMiddleware, requirePermission('inventory.adjust', 'inventory.stocktake', 'products.edit_stock'),"))
    ok('POST /inventory/receipts đòi import.create', inv.includes("router.post('/receipts', authMiddleware, requirePermission('import.create'),"))
    ok('POST /inventory/free-return đòi import.create | import.edit', inv.includes("router.post('/free-return', authMiddleware, requirePermission('import.create', 'import.edit'),"))
    ok('trang Tồn kho (overview + ton-kho) rơi về chi nhánh phụ trong token', (inv.match(/const branchId = chiNhanhXemTon\(req\)/g) || []).length === 2)

    const ad = doc('src/routes/admin.ts')
    const iDuyet = ad.indexOf("router.put('/branch-delete-requests/:id/approve'")
    const doanDuyet = iDuyet > 0 ? ad.slice(iDuyet, ad.indexOf('router.put(', iDuyet + 10)) : ''
    ok('duyệt xoá chi nhánh KHÔNG xoá cứng', doanDuyet.length > 0 && !/branch\.delete\(/.test(doanDuyet))
    ok('duyệt xoá chi nhánh: còn tồn / còn nhân viên ⇒ từ chối; sạch ⇒ inactive', /soMa > 0 \|\| soNguoi > 0/.test(doanDuyet) && /data: \{ status: 'inactive' \}/.test(doanDuyet))
    ok('duyệt xoá chi nhánh: đánh dấu "approved" SAU khi ngừng chi nhánh', doanDuyet.indexOf("data: { status: 'inactive' }") < doanDuyet.indexOf(`SET "status" = 'approved'`))
    /* Khoá API đi thẳng (X-API-Key) phải mang isMainBranch như lúc đăng nhập — thiếu thì getBranchFilter lọc theo chi nhánh
     * của chủ khoá ⇒ khoá của người ở chi nhánh chính mất mọi phiếu branchId NULL (đơn sàn, hoá đơn KiotViet). */
    const au = doc('src/middleware/auth.ts')
    const iKhoa = au.indexOf('async function tryApiKeyAuth')
    const doanKhoa = iKhoa > 0 ? au.slice(iKhoa, au.indexOf('export const authMiddleware', iKhoa)) : ''
    ok('khoá API: tra cờ chi nhánh chính của chủ khoá rồi gắn vào req.user', /laChiNhanhChinh = cn\?\.isMainBranch === true/.test(doanKhoa)
        && /isMainBranch: laChiNhanhChinh,/.test(doanKhoa))
    ok('khoá API: đọc chi nhánh hỏng ⇒ mặc định false (giữ lọc, không lộ thêm) + có log', /let laChiNhanhChinh = false/.test(doanKhoa)
        && /console\.error\('\[auth\] khoá API/.test(doanKhoa))
    ok('khoá API đổi lấy token (POST /auth/token) vẫn là chi nhánh chính', /isMainBranch: true,\s*apiKeyScopes: scope/.test(doc('src/routes/auth.ts')))
}

console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
if (hong) process.exit(1)
