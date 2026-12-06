/**
 * check-pham-vi-bao-cao — BÁO CÁO THEO CHI NHÁNH (06/12/2026, chủ shop «ok làm hết đi»). Chạy: npm run check:pham-vi-bao-cao
 *
 *  A. lib/phamViBaoCao: luật phạm vi — người chi nhánh phụ bị giới hạn không mở rộng được bằng ?all / ?branchId; chủ / quản lý
 *     chọn được cả cửa hàng / từng chi nhánh; không gửi gì thì như trước; id lạ bị bỏ qua.
 *  B. Điều kiện Prisma + khoá đệm: chi nhánh chính = { OR: [id, null] }, chi nhánh phụ = chặt, cả cửa hàng = {}.
 *  C. Mảnh SQL: sqlChiNhanh (NULL = cả cửa hàng; chi nhánh chính COALESCE dòng null), sqlTonChiNhanh (tồn của chi nhánh).
 *  D. Cỗ máy Chiến lược (coHoiTangTruong) nhận điều kiện chi nhánh mà không đè điều kiện ngày bán.
 *  E. Nối dây ở các route báo cáo (đọc mã nguồn): mỗi route lấy phạm vi từ lib/phamViBaoCao, khoá đệm mang phạm vi.
 *
 * Phần ngữ nghĩa SQL (chạy thật trên Postgres) đã đo 06/12/2026 bằng Postgres nhúng với bảng sinh từ schema-store: 20/20
 * (doanh thu / biểu đồ / hàng bán chạy / Xuất–Nhập–Tồn / Tài chính cho cả cửa hàng, chi nhánh chính, hai chi nhánh phụ) — bộ
 * này canh để các mảnh SQL đó không bị sửa lệch.
 */
import fs from 'fs'
import path from 'path'
import {
    phamViBaoCao, biGioiHanChiNhanh, whereChiNhanh, locChiNhanhBaoCao, khoaPhamVi, locSqlChiNhanh, napPhamViBaoCao, CA_CUA_HANG,
} from '../src/lib/phamViBaoCao'
import { sqlChiNhanh, sqlTonChiNhanh, SQL_ID_CHI_NHANH_CHINH } from '../src/lib/sqlChiNhanh'
import { coHoiTangTruong } from '../src/lib/growthOpportunity'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them: any = '') {
    if (dung) { dat++; console.log(`  ✓ ${ten}`) } else { hong++; console.log(`  ✗ ${ten} ${typeof them === 'string' ? them : JSON.stringify(them)}`) }
}
const GOC = path.resolve(__dirname, '..')
const doc = (p: string) => fs.readFileSync(path.join(GOC, p), 'utf8').replace(/\r\n/g, '\n')

const CN: Record<string, { id: string; name: string; isMainBranch: boolean }> = {
    M: { id: 'M', name: 'Chi nhánh chính', isMainBranch: true },
    B: { id: 'B', name: 'Chi nhánh B', isMainBranch: false },
    C: { id: 'C', name: 'Chi nhánh C', isMainBranch: false },
}
let soLanDoc = 0
function yeuCau(u: { role: string; branchId: string | null; isMainBranch: boolean }, query: Record<string, any> = {}, schema = 'thu_pv'): any {
    return {
        user: { userId: 'u', role: u.role, branchId: u.branchId, isMainBranch: u.isMainBranch, storeSchema: schema },
        query,
        storePrisma: { branch: { findUnique: async ({ where }: any) => { soLanDoc++; return CN[where.id] || null } } },
    }
}
const chu = { role: 'admin', branchId: 'M', isMainBranch: true }
const quanLyB = { role: 'manager', branchId: 'B', isMainBranch: false }
const nvB = { role: 'staff', branchId: 'B', isMainBranch: false }
const thuNganB = { role: 'cashier', branchId: 'B', isMainBranch: false }
const nvChinh = { role: 'staff', branchId: 'M', isMainBranch: true }
const chuaGan = { role: 'staff', branchId: null, isMainBranch: false }
const hai = (pv: any) => `${pv.id}|${pv.laChinh}`

async function main() {
    console.log('A. Luật phạm vi (lib/phamViBaoCao)')
    ca('A1 chủ, không gửi gì ⇒ cả cửa hàng (như trước)', hai(await phamViBaoCao(yeuCau(chu))) === 'null|false')
    ca('A2 chủ ?all=true ⇒ cả cửa hàng', hai(await phamViBaoCao(yeuCau(chu, { all: 'true' }))) === 'null|false')
    ca('A3 chủ chọn chi nhánh chính ⇒ id + cờ chính', hai(await phamViBaoCao(yeuCau(chu, { branchId: 'M' }))) === 'M|true')
    ca('A4 chủ chọn chi nhánh B ⇒ B, không phải chính', hai(await phamViBaoCao(yeuCau(chu, { branchId: 'B' }))) === 'B|false')
    const a5 = await phamViBaoCao(yeuCau(chu, { branchId: 'B' }))
    ca('A5 có tên chi nhánh để giao diện ghi', a5.ten === 'Chi nhánh B', a5)
    ca('A6 id lạ ⇒ bỏ qua, chủ về cả cửa hàng', hai(await phamViBaoCao(yeuCau(chu, { branchId: 'KHONG_CO' }))) === 'null|false')
    ca('A7 all=true thắng branchId', hai(await phamViBaoCao(yeuCau(chu, { all: 'true', branchId: 'B' }))) === 'null|false')
    ca('A8 nhân viên CN B không gửi gì ⇒ B', hai(await phamViBaoCao(yeuCau(nvB))) === 'B|false')
    ca('A9 nhân viên CN B gõ ?all=true ⇒ VẪN chỉ B', hai(await phamViBaoCao(yeuCau(nvB, { all: 'true' }))) === 'B|false')
    ca('A10 nhân viên CN B gõ ?branchId=C ⇒ VẪN chỉ B', hai(await phamViBaoCao(yeuCau(nvB, { branchId: 'C' }))) === 'B|false')
    ca('A11 thu ngân CN B gõ ?branchId=M ⇒ VẪN chỉ B', hai(await phamViBaoCao(yeuCau(thuNganB, { branchId: 'M' }))) === 'B|false')
    ca('A12 quản lý ở CN B không gửi gì ⇒ B (chi nhánh trên token)', hai(await phamViBaoCao(yeuCau(quanLyB))) === 'B|false')
    ca('A13 quản lý ở CN B ?all=true ⇒ cả cửa hàng (vai trò đi mọi chi nhánh)', hai(await phamViBaoCao(yeuCau(quanLyB, { all: 'true' }))) === 'null|false')
    ca('A14 quản lý ở CN B chọn C ⇒ C', hai(await phamViBaoCao(yeuCau(quanLyB, { branchId: 'C' }))) === 'C|false')
    ca('A15 nhân viên CN chính (như trước: thấy cả cửa hàng) chọn B ⇒ B', hai(await phamViBaoCao(yeuCau(nvChinh, { branchId: 'B' }))) === 'B|false')
    ca('A16 người chưa gán chi nhánh ⇒ cả cửa hàng', hai(await phamViBaoCao(yeuCau(chuaGan))) === 'null|false')
    ca('A17 biGioiHanChiNhanh: chỉ nhân viên/thu ngân chi nhánh phụ',
        biGioiHanChiNhanh(yeuCau(nvB)) && biGioiHanChiNhanh(yeuCau(thuNganB)) && !biGioiHanChiNhanh(yeuCau(quanLyB))
        && !biGioiHanChiNhanh(yeuCau(chu)) && !biGioiHanChiNhanh(yeuCau(nvChinh)) && !biGioiHanChiNhanh(yeuCau({ role: 'owner', branchId: 'B', isMainBranch: false })))
    const rq = yeuCau(chu, { branchId: 'C' }, 'thu_dem_1')
    soLanDoc = 0
    const p1 = await phamViBaoCao(rq), p2 = await phamViBaoCao(rq)
    ca('A18 tính một lần mỗi yêu cầu (giữ trên req)', p1 === p2 && soLanDoc === 1, { soLanDoc })
    soLanDoc = 0
    await phamViBaoCao(yeuCau(chu, { branchId: 'C' }, 'thu_dem_1'))
    ca('A19 đệm cờ chi nhánh theo (cửa hàng, id): yêu cầu sau không đọc lại', soLanDoc === 0, { soLanDoc })
    soLanDoc = 0
    await phamViBaoCao(yeuCau(chu, { branchId: 'C' }, 'thu_dem_2'))
    ca('A20 cửa hàng khác KHÔNG dùng chung đệm', soLanDoc === 1, { soLanDoc })
    const loi: any = yeuCau(chu, { branchId: 'B' }, 'thu_loi')
    loi.storePrisma.branch.findUnique = async () => { throw new Error('mất kết nối') }
    ca('A21 đọc chi nhánh hỏng ⇒ về mặc định, không ném', hai(await phamViBaoCao(loi)) === 'null|false')
    const rqNap: any = yeuCau(nvB, { all: 'true' })
    let goiTiep = false
    await napPhamViBaoCao(rqNap, {} as any, () => { goiTiep = true })
    ca('A22 napPhamViBaoCao tính sẵn rồi đi tiếp', goiTiep && hai(rqNap.__phamViBaoCao) === 'B|false')

    console.log('\nB. Điều kiện Prisma + khoá đệm')
    ca('B1 cả cửa hàng ⇒ {}', JSON.stringify(whereChiNhanh(CA_CUA_HANG)) === '{}')
    ca('B2 chi nhánh phụ ⇒ chặt', JSON.stringify(whereChiNhanh({ id: 'B', laChinh: false, ten: null })) === '{"branchId":"B"}')
    ca('B3 chi nhánh chính ⇒ gồm dòng không gắn chi nhánh',
        JSON.stringify(whereChiNhanh({ id: 'M', laChinh: true, ten: null })) === '{"OR":[{"branchId":"M"},{"branchId":null}]}')
    ca('B4 đổi tên cột', JSON.stringify(whereChiNhanh({ id: 'B', laChinh: false, ten: null }, 'chiNhanhId')) === '{"chiNhanhId":"B"}')
    ca('B5 khoá đệm khác nhau theo phạm vi', khoaPhamVi(CA_CUA_HANG) === 'all' && khoaPhamVi({ id: 'B', laChinh: false, ten: null }) === 'cn:B'
        && khoaPhamVi({ id: 'M', laChinh: true, ten: null }) !== khoaPhamVi(CA_CUA_HANG))
    ca('B6 locSqlChiNhanh cho lib/queries', JSON.stringify(locSqlChiNhanh(CA_CUA_HANG)) === '{}' && JSON.stringify(locSqlChiNhanh({ id: 'M', laChinh: true, ten: null })) === '{"branchId":"M"}')
    const chuaNap: any = yeuCau(nvB)
    ca('B7 route chưa nạp phạm vi ⇒ locChiNhanhBaoCao rơi về getBranchFilter cũ (chặt theo token)', JSON.stringify(locChiNhanhBaoCao(chuaNap)) === '{"branchId":"B"}', locChiNhanhBaoCao(chuaNap))
    const daNap: any = yeuCau(chu, { branchId: 'M' })
    await napPhamViBaoCao(daNap, {} as any, () => {})
    ca('B8 route đã nạp ⇒ theo ô chọn (chi nhánh chính gồm dòng null)', JSON.stringify(locChiNhanhBaoCao(daNap)) === '{"OR":[{"branchId":"M"},{"branchId":null}]}')

    console.log('\nC. Mảnh SQL')
    const s = sqlChiNhanh('t."branchId"', '$3')
    ca('C1 NULL = cả cửa hàng', s.startsWith('($3::text IS NULL OR '))
    ca('C2 dòng không gắn chi nhánh quy về chi nhánh chính', s.includes(`COALESCE(t."branchId", ${SQL_ID_CHI_NHANH_CHINH}) = $3`))
    ca('C3 chi nhánh chính = cờ isMainBranch, cũ nhất nếu lỡ có hai', SQL_ID_CHI_NHANH_CHINH.includes('"isMainBranch" = true') && SQL_ID_CHI_NHANH_CHINH.includes('ORDER BY b."createdAt" ASC LIMIT 1'))
    const tA = sqlTonChiNhanh({ id: null, laChinh: false }, '$1')
    ca('C4 tồn cả cửa hàng = Product.stock, không nối gì', tA.ton === 'p.stock' && tA.noi === '')
    const tM = sqlTonChiNhanh({ id: 'M', laChinh: true }, '$1', 'sp')
    ca('C5 tồn chi nhánh chính = tổng − hàng DƯƠNG ở kho bán được của chi nhánh phụ', tM.ton === '(sp.stock - COALESCE(tcn.qty, 0))'
        && /ws\.quantity > 0/.test(tM.noi) && /w\.type = 'main'/.test(tM.noi) && /w\."branchId" IS NOT NULL AND w\."branchId" <> \$1/.test(tM.noi) && /tcn\."productId" = sp\.id/.test(tM.noi), tM)
    const tB = sqlTonChiNhanh({ id: 'B', laChinh: false }, '$3')
    ca('C6 tồn chi nhánh phụ = kho bán được của nó (không kho hư)', tB.ton === 'COALESCE(tcn.qty, 0)' && /w\.type = 'main' AND w\."branchId" = \$3/.test(tB.noi) && !/quantity > 0/.test(tB.noi), tB)

    console.log('\nD. Cỗ máy Chiến lược')
    const bat: any[] = []
    const pz: any = {
        transaction: { findMany: async (q: any) => { bat.push(q.where); return [] } },
        product: { findMany: async () => [] },
    }
    const ky = { tu: new Date('2026-11-01T00:00:00+07:00'), den: new Date('2026-11-30T23:59:59+07:00'), moTa: 'thử' }
    await coHoiTangTruong(pz, ky).catch(() => null)
    ca('D1 không truyền chi nhánh ⇒ điều kiện y như cũ (không có AND)', bat[0] && !('AND' in bat[0]) && Array.isArray(bat[0].OR), bat[0])
    await coHoiTangTruong(pz, ky, { locChiNhanh: {} }).catch(() => null)
    ca('D2 điều kiện rỗng (cả cửa hàng) ⇒ không thêm AND', bat[1] && !('AND' in bat[1]), bat[1])
    await coHoiTangTruong(pz, ky, { locChiNhanh: whereChiNhanh({ id: 'M', laChinh: true, ten: null }) }).catch(() => null)
    ca('D3 chi nhánh chính ⇒ AND[OR id/null] và GIỮ OR ngày bán',
        JSON.stringify(bat[2]?.AND) === '[{"OR":[{"branchId":"M"},{"branchId":null}]}]' && Array.isArray(bat[2]?.OR) && bat[2].OR.length === 2 && JSON.stringify(bat[2].status) === '{"in":["completed","partial"]}', bat[2])

    console.log('\nE. Nối dây ở route (mã nguồn)')
    const inv = doc('src/routes/inventory.ts')
    const io = inv.slice(inv.indexOf("router.get('/io-report'"), inv.indexOf("router.get('/receipts'"))
    ca('E1 Xuất–Nhập–Tồn: phạm vi + tồn chi nhánh + lọc thẻ kho ở cả ba CTE', /phamViBaoCao\(req\)/.test(io) && /sqlTonChiNhanh\(pv, '\$3'\)/.test(io)
        && (io.match(/AND \$\{locIt\}/g) || []).length === 3 && (io.match(/\$\{tonHienTai\}/g) || []).length === 3 && /\$\{noiTon\}/.test(io) && /\.\.\.thamSo/.test(io))
    const lichSu = inv.slice(inv.indexOf("router.get('/transactions'"), inv.indexOf("router.get('/transactions'") + 2500)
    ca('E2 lịch sử thẻ kho: điều kiện chi nhánh nằm trong AND (không đè OR tìm kiếm)', /whereChiNhanh\(await phamViBaoCao\(req\)\)/.test(lichSu) && /where\.AND = \[/.test(lichSu))
    const tc = doc('src/routes/financialReports.ts')
    ca('E3 Tài chính: khoá đệm mang phạm vi', /reports:financial:\$\{khoaPhamVi\(pv\)\}:\$\{period\}/.test(tc))
    ca('E4 Tài chính: chọn chi nhánh thì KHÔNG đi BigQuery (bảng BQ không có chi nhánh)', /isBigQueryEnabled\(\) && !pv\.id/.test(tc))
    ca('E5 Tài chính: mọi câu Transaction / Expense có kỳ đều lọc chi nhánh', (tc.match(/sqlChiNhanh\(/g) || []).length >= 9, (tc.match(/sqlChiNhanh\(/g) || []).length)
    ca('E6 Tài chính: công nợ khách không tách được ⇒ null + kê tên, không ghi 0', /coCn \? Promise\.resolve\(null\)/.test(tc) && /chungCaCuaHang: coCongNo \? \[\] : \['accountsReceivable', 'debtCollected'\]/.test(tc))
    ca('E7 Tài chính: phải trả NCC theo phiếu nhập của chi nhánh', /createdAt: \{ lte: endDate \}, AND: \[whereChiNhanh\(pv\)\]/.test(tc))
    const db = doc('src/routes/dashboard.ts')
    ca('E8 Tổng quan /stats /revenue /top-products: phạm vi từ lib/phamViBaoCao', (db.match(/await phamViBaoCao\(req\)/g) || []).length >= 3 && (db.match(/khoaPhamVi\(pv\)/g) || []).length >= 3)
    const gd = doc('src/routes/transactions.ts')
    ca('E9 Giao dịch: dieuKienLocGiaoDich + /stats + /by-salesperson theo phạm vi', /\{ \.\.\.locChiNhanhBaoCao\(req\) \}/.test(gd) && (gd.match(/napPhamViBaoCao/g) || []).length >= 4 && /AND: \[locChiNhanhBaoCao\(req\)\]/.test(gd))
    ca('E10 Chiến lược /opportunity truyền chi nhánh', /locChiNhanh: whereChiNhanh\(await phamViBaoCao\(req\)\)/.test(doc('src/routes/strategy.ts')))
    const au = doc('src/routes/auth.ts')
    const doiCn = au.slice(au.indexOf("router.post('/switch-branch'"), au.indexOf("router.post('/switch-branch'") + 6000)
    ca('E12 đổi chi nhánh dùng CÙNG danh sách vai trò với đăng nhập + /me (owner không bị 403 khi /me đã liệt kê)',
        /canAccessAll = VAI_TRO_MOI_CHI_NHANH\.includes\(String\(role \|\| ''\)\.toLowerCase\(\)\)/.test(doiCn)
        && !/role === 'admin' \|\| role === 'manager'/.test(doiCn)
        && /const canAccessAll = VAI_TRO_MOI_CHI_NHANH\.includes\(role\)/.test(au))
    const q = doc('src/lib/queries.ts')
    ca('E11 lib/queries: không còn lọc chặt kiểu cũ (rớt đơn sàn khi chọn chi nhánh chính)', !/::text IS NULL OR [a-z0-9]*\.?"branchId" = \$/.test(q) && (q.match(/sqlChiNhanh\(/g) || []).length >= 9)

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
