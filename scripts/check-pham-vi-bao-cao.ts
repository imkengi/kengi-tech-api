/**
 * check-pham-vi-bao-cao — BÁO CÁO THEO CHI NHÁNH (06/12/2026, chủ shop «ok làm hết đi»). Chạy: npm run check:pham-vi-bao-cao
 *
 *  A. lib/phamViBaoCao: luật phạm vi — người chi nhánh phụ bị giới hạn không mở rộng được bằng ?all / ?branchId; chủ / quản lý
 *     chọn được cả cửa hàng / từng chi nhánh; không gửi gì thì như trước; id lạ bị bỏ qua.
 *  B. Điều kiện Prisma + khoá đệm: chi nhánh chính = { OR: [id, null] }, chi nhánh phụ = chặt, cả cửa hàng = {}.
 *  C. Mảnh SQL: sqlChiNhanh (NULL = cả cửa hàng; chi nhánh chính COALESCE dòng null), sqlTonChiNhanh (tồn của chi nhánh).
 *  D. Cỗ máy Chiến lược (coHoiTangTruong) nhận điều kiện chi nhánh mà không đè điều kiện ngày bán.
 *  E. Nối dây ở các route báo cáo (đọc mã nguồn): mỗi route lấy phạm vi từ lib/phamViBaoCao, khoá đệm mang phạm vi.
 *  F. Trợ lý AI: nhân viên chi nhánh phụ bị ẩn công cụ đọc số cả cửa hàng (lib/quyenToolAi.TOOL_SO_CA_CUA_HANG) — cửa hậu
 *     của luật ở phần A; chủ / quản lý / người chi nhánh chính như cũ.
 *  G. Báo Cáo Tài Chính trừ hàng khách trả vào NGÀY TRẢ (29/12/2026, chủ shop chọn; lib/hangTraTrongKy): chạy hàm và cả route trên
 *     CSDL giả. Câu xếp hạng mặt hàng có phần hàng trả đã đo cùng ngày bằng Postgres nhúng (31/31 số tính tay, bản cũ sai 27).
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
import { hangTraTrongKy } from '../src/lib/hangTraTrongKy'
import { ngayVN } from '../src/lib/vnTime'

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
    ca('E3b Tài chính: giá vốn + số bán theo ĐƠN VỊ GỐC (28/12/2026 — nhân ti.quantity thì bán 1 Thùng 6 cái chỉ tính vốn 1 cái)',
        /SL_GOC = 'COALESCE\(NULLIF\(ti\."baseQuantity", 0\), ti\.quantity\)'/.test(tc) && (tc.match(/\$\{SL_GOC\}/g) || []).length === 4
        && !/costPrice[^\n]{0,20}\* ?ti\.quantity\b/.test(tc.replace(/queryBQ\([^\n]*/g, '')))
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

    console.log('F. Trợ lý AI: nhân viên chi nhánh phụ không đọc hộ được số cả cửa hàng (lib/quyenToolAi)')
    // Nạp muộn: bộ MCP kéo theo nhiều module, phần A–E không cần
    const { TOOLS } = await import('../src/routes/mcp')
    const { chonTool } = await import('../src/services/aiAgentRunner')
    const { TOOL_SO_CA_CUA_HANG, toolAiBiChan } = await import('../src/lib/quyenToolAi')
    const tenMcp = new Set(TOOLS.map((t) => t.name))
    const lac = TOOL_SO_CA_CUA_HANG.filter((n) => !tenMcp.has(n))
    ca('F1 mọi tên trong TOOL_SO_CA_CUA_HANG còn trong bộ MCP (đổi tên công cụ ⇒ sửa danh sách, kẻo khoá trượt âm thầm)', lac.length === 0, lac)
    const ghi = TOOL_SO_CA_CUA_HANG.filter((n) => TOOLS.find((t) => t.name === n)?.write)
    ca('F2 danh sách chỉ gồm công cụ ĐỌC (công cụ ghi đã theo vai trò ở /mcp-agent/chat)', ghi.length === 0, ghi)
    const anCua = async (u: { role: string; branchId: string | null; isMainBranch: boolean }) =>
        toolAiBiChan({ user: { userId: 'u', ...u }, storePrisma: { user: { findUnique: async () => ({ permissions: '[]' }) } } } as any)
    const soCaCH = (s: Set<string>) => TOOL_SO_CA_CUA_HANG.filter((n) => s.has(n))
    // F4 chỉ xét ẩn theo CHI NHÁNH: công cụ có khoá quyền riêng (payroll_status — payroll.view | tax.view) bị ẩn theo QUYỀN
    // với nhân viên thường dù ở chi nhánh chính; khoá quyền đó do check:quyen-thue / check:mcp-sua-chua-nhan-su canh
    const { QUYEN_TOOL_AI } = await import('../src/lib/quyenToolAi')
    const soCaCHTheoChiNhanh = (s: Set<string>) => soCaCH(s).filter((n) => !QUYEN_TOOL_AI[n])
    for (const [ten, u] of [['nhân viên B', nvB], ['thu ngân B', thuNganB]] as const) {
        const g = soCaCH(await anCua(u))
        ca(`F3 ${ten}: ẩn ĐỦ ${TOOL_SO_CA_CUA_HANG.length} công cụ số cả cửa hàng`, g.length === TOOL_SO_CA_CUA_HANG.length, g.length)
    }
    const khongGioiHan: [string, { role: string; branchId: string | null; isMainBranch: boolean }][] = [
        ['chủ', chu], ['quản lý B', quanLyB], ['nhân viên chi nhánh chính', nvChinh], ['nhân viên chưa gán chi nhánh', chuaGan],
        ['vai trò owner ở B', { role: 'owner', branchId: 'B', isMainBranch: false }],
        ['vai trò "Admin" viết hoa ở B', { role: 'Admin', branchId: 'B', isMainBranch: false }],
    ]
    for (const [ten, u] of khongGioiHan) {
        const g = soCaCHTheoChiNhanh(await anCua(u))
        ca(`F4 ${ten}: không bị ẩn công cụ số cả cửa hàng nào (như trước)`, g.length === 0, g)
    }
    const traCuu = ['search_products', 'get_product', 'search_customers', 'get_customer', 'get_transaction', 'stock_by_warehouse', 'list_promotions']
    const anB = await anCua(nvB)
    ca('F5 nhân viên B vẫn tra hàng, tra khách, xem một phiếu theo mã, tồn theo kho, khuyến mãi', traCuu.every((n) => tenMcp.has(n) && !anB.has(n)),
        traCuu.filter((n) => !tenMcp.has(n) || anB.has(n)))
    const guiAi = chonTool(false, undefined, true, [...anB]).dung.map((t) => t.name)
    ca('F6 chonTool: bộ công cụ gửi AI của nhân viên B không còn số cả cửa hàng, còn tra hàng',
        !guiAi.some((n) => TOOL_SO_CA_CUA_HANG.includes(n)) && guiAi.includes('search_products'), guiAi.filter((n) => TOOL_SO_CA_CUA_HANG.includes(n)))
    const ag = doc('src/routes/mcpAgent.ts')
    ca('F7 /mcp-agent/chat: bộ ẩn lấy từ toolAiBiChan(req) + prompt báo AI người hỏi là nhân viên chi nhánh phụ',
        /const biChan = await toolAiBiChan\(req\)/.test(ag) && /const ghiChuChiNhanh = biGioiHanChiNhanh\(req\)/.test(ag)
        && /\+ ghiChuQuyen \+ ghiChuChiNhanh,/.test(ag) && /boTool: \[\.\.\.biChan\]/.test(ag))

    // /api/mcp gọi thẳng bằng phiên đăng nhập (không phải API key) — cùng luật. Gọi đúng hàm xử lý POST / (bỏ lớp xác thực),
    // CSDL giả: bảng nào bị đụng ⇒ công cụ đã qua cổng và chạy thật.
    const mcpMod: any = await import('../src/routes/mcp')
    const lop = (mcpMod.default as any).stack.find((l: any) => l.route?.path === '/' && l.route?.methods?.post)
    const xuLy = lop?.route?.stack?.[lop.route.stack.length - 1]?.handle
    const daCham: string[] = []
    const csdlGia = (): any => new Proxy({}, {
        get: (_t, bang: any) => {
            if (bang === 'then') return undefined
            if (bang === 'user') return { findUnique: async () => ({ permissions: '[]' }) }
            const ghi = (ham: string) => async () => { daCham.push(`${String(bang)}.${ham}`); throw new Error('CSDL giả') }
            if (String(bang).startsWith('$')) return ghi('')
            return new Proxy({}, { get: (_t2, ham: any) => ghi(String(ham)) })
        },
    })
    const goiMcp = async (u: { role: string; branchId: string | null; isMainBranch: boolean }, apiKeyScopes?: string) => {
        daCham.length = 0
        const req: any = { user: { userId: 'u', ...u }, storePrisma: csdlGia(), headers: {}, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'sales_report', arguments: {} } } }
        if (apiKeyScopes !== undefined) req.apiKeyScopes = apiKeyScopes
        const res: any = { status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this }, end() { return this } }
        await xuLy(req, res, () => {})
        const chu = JSON.stringify(res.than || {})
        return { chan: /không được dùng công cụ/.test(chu), chay: daCham.length > 0 }
    }
    ca('F8 tìm được hàm xử lý POST /api/mcp', typeof xuLy === 'function')
    if (typeof xuLy === 'function') {
        const nvPhien = await goiMcp(nvB)
        ca('F9 /api/mcp, phiên đăng nhập nhân viên B: sales_report bị chặn, KHÔNG chạm CSDL', nvPhien.chan && !nvPhien.chay, nvPhien)
        const nvKhoa = await goiMcp(nvB, 'read')
        ca('F10 /api/mcp bằng API key (chủ cấp): qua cổng như cũ', !nvKhoa.chan && nvKhoa.chay, nvKhoa)
        const chuPhien = await goiMcp(chu)
        ca('F11 /api/mcp, phiên đăng nhập của chủ: qua cổng như cũ', !chuPhien.chan && chuPhien.chay, chuPhien)
        const nvChinhPhien = await goiMcp(nvChinh)
        ca('F12 /api/mcp, phiên nhân viên chi nhánh chính: sales_report qua cổng như cũ', !nvChinhPhien.chan && nvChinhPhien.chay, nvChinhPhien)
    }
    const mcpSrc = doc('src/routes/mcp.ts')
    ca('F13 /api/mcp tools/list cũng ẩn công cụ bị chặn với phiên đăng nhập', /const biAn = await toolBiAnVoiPhien\(req\)/.test(mcpSrc)
        && /batTienIch\.includes\(t\.tienIch\)\) && !biAn\.has\(t\.name\)/.test(mcpSrc))

    console.log('\nG. Báo Cáo Tài Chính trừ hàng khách trả vào NGÀY TRẢ (số liệu bịa)')
    // CSDL giả lọc thật theo `where` (đủ các phép hangTraTrongKy dùng; gặp phép lạ thì ném để biết mà thêm)
    const hop = (d: any, dk: any): boolean => Object.entries(dk || {}).every(([k, v]: [string, any]) => {
        if (k === 'AND') return v.every((x: any) => hop(d, x))
        if (k === 'OR') return v.some((x: any) => hop(d, x))
        const o = d[k] ?? null
        if (v === null || typeof v !== 'object') return o === v
        return Object.entries(v).every(([phep, m]: [string, any]) => {
            if (phep === 'in') return m.includes(o)
            if (phep === 'notIn') return !m.includes(o)
            if (phep === 'not') return o !== m
            if (phep === 'gte') return o !== null && o >= m
            if (phep === 'lte') return o !== null && o <= m
            if (phep === 'startsWith') return String(o ?? '').startsWith(m)
            throw new Error(`CSDL giả chưa biết phép ${phep}`)
        })
    })
    type Bo = { ban?: any[]; tra?: any[]; the?: any[]; noi?: any[] }
    const csdlTra = (b: Bo): any => {
        const bang = (ds: any[] = []) => ({ findMany: async ({ where }: any) => ds.filter((d) => hop(d, where)) })
        return {
            transaction: bang(b.ban), returnOrder: bang(b.tra), inventoryTransaction: bang(b.the), kiotVietMap: bang(b.noi),
            product: bang([{ id: 'CHAI', costPrice: 7000 }, { id: 'AO', costPrice: 30000 }, { id: 'BUT', costPrice: 4000 }]),
        }
    }
    const ngay = (thangNgay: string) => new Date(`2026-${thangNgay}T10:00:00+07:00`)
    // dòng phiếu bán: [mã hàng, số lượng, đơn giá, số lượng theo đơn vị gốc]
    const phieuBan = (so: string, dong: Array<[string, number, number, number?]>, them: any = {}) => {
        const subtotal = dong.reduce((t, [, sl, gia]) => t + sl * gia, 0)
        return {
            id: `id-${so}`, receiptNumber: so, status: 'completed', branchId: null, createdAt: ngay('11-20'), returnedAt: null, notes: null, subtotal, discount: 0, discountType: 'fixed', tax: 0, total: subtotal,
            items: dong.map(([productId, quantity, gia, goc]) => ({ productId, sku: `SKU-${productId}`, quantity, baseQuantity: goc ?? quantity, lineTotal: quantity * gia })), ...them,
        }
    }
    const phieuTra = (code: string, so: string, luc: string, tien: number, mon: any[], them: any = {}) => ({
        id: `tra-${code}`, code, originalInvoice: so, transactionId: null, status: 'refunded', reason: 'other', channelId: null, refundMethod: 'cash', branchId: null, totalRefund: tien, refundAmount: tien,
        createdAt: ngay(luc), items: mon.map((m) => ({ productId: 'AO', sku: null, quantity: 1, unitPrice: tien, restocked: false, ...m })), ...them,
    })
    const theKho = (code: string, productId: string, quantity: number, luc: string, type = 'return', referenceType = 'return') => ({ type, referenceType, referenceId: code, productId, quantity, createdAt: ngay(luc) })
    const quay = { status: 'completed' }, san = { channelId: 'K', refundMethod: 'platform_refund' }
    // Kết quả gọn: tiền trừ doanh thu | trong đó VAT | giá vốn | số lượng theo đơn vị gốc | tiền theo mặt hàng
    const tru = async (b: Bo, tu = '12-01', den = '12-31', pv = CA_CUA_HANG) => {
        const k = await hangTraTrongKy(csdlTra(b), ngay(tu), ngay(den), pv)
        const t = (ds: any[], cot: string) => ds.reduce((x, d) => x + d[cot], 0)
        return [t(k.phieu, 'tien'), t(k.phieu, 'vat'), t(k.mon, 'giaVon'), t(k.mon, 'soLuong'), t(k.mon, 'tien')].join('|')
    }
    const caTru = async (ten: string, b: Bo, mong: string, ...ky: any[]) => { const ra = await tru(b, ...ky); ca(ten, ra === mong, { mong, ra }) }

    const thung: Bo = {
        ban: [phieuBan('HD1', [['CHAI', 1, 54000, 6], ['CHAI', 2, 10000]])],
        tra: [phieuTra('TH1', 'HD1', '12-05', 54000, [{ productId: 'CHAI', unitPrice: 54000, restocked: true }], quay)], the: [theKho('TH1', 'CHAI', 6, '12-05')],
    }
    await caTru('G1 quầy: bán 1 Thùng 6 chai + 2 chai, trả cả Thùng ⇒ giá vốn + số lượng tính 6 chai, không phải 1', thung, '54000|0|42000|6|54000')
    await caTru('G2 bán tháng 11, trả tháng 12 ⇒ tháng 11 giữ nguyên', thung, '0|0|0|0|0', '11-01', '11-30')
    const veKhoSau: Bo = {
        ban: [phieuBan('HD2', [['AO', 2, 50000]])], tra: [phieuTra('RT2', 'HD2', '11-28', 50000, [{ restocked: true }])], the: [theKho('RT2', 'AO', 1, '12-03', 'return', 'sale_return')],
    }
    await caTru('G3 trả tháng 11, tháng 12 hàng mới nhập lại kho ⇒ tháng 11 trừ tiền', veKhoSau, '50000|0|0|1|50000', '11-01', '11-30')
    await caTru('G4 … và tháng 12 trừ giá vốn', veKhoSau, '0|0|30000|0|0')
    const traSan = (so: string, them: any = {}) => phieuTra(`RTN-SH-${so}`, so, '12-06', 50000, [them], san)
    await caTru('G5 đơn sàn: phiếu bán đã huỷ, hoặc không có trong máy ⇒ không trừ lần nữa', { ban: [phieuBan('ONLINE-SPE-A', [['AO', 1, 50000]], { status: 'voided' })], tra: [traSan('A'), traSan('KHONG-CO')] }, '0|0|0|0|0')
    await caTru('G6 đơn sàn đã trả cả phiếu mà sàn cũng báo ⇒ trừ đúng MỘT lần', { ban: [phieuBan('ONLINE-SPE-B', [['AO', 1, 50000]], { status: 'returned', returnedAt: ngay('12-07') })], tra: [traSan('B')] }, '50000|0|30000|1|50000')
    const sanMotPhan = (restocked: boolean): Bo => ({ ban: [phieuBan('ONLINE-SPE-C', [['AO', 2, 50000]])], tra: [traSan('C', { restocked })], the: [theKho('RTN-SH-C', 'AO', 1, '12-20', 'adjustment')] })
    await caTru('G7 đơn sàn hoàn một phần, hàng bán tiếp ⇒ tháng 12 trừ cả vốn', sanMotPhan(true), '50000|0|30000|1|50000')
    await caTru('G8 … giá vốn theo ngày duyệt nhập kho (20/12), tiền theo ngày trả (06/12)', sanMotPhan(true), '50000|0|0|1|50000', '12-01', '12-15')
    await caTru('G9 … hàng hư ⇒ vốn đã mất, không trừ giá vốn', sanMotPhan(false), '50000|0|0|1|50000')
    const web = await hangTraTrongKy(csdlTra({
        ban: [phieuBan('ONLINE-W1', [['AO', 1, 50000], ['BUT', 2, 9000]])], tra: [phieuTra('RTN-ON-00001', 'W1', '12-08', 9000, [{ productId: null, sku: 'SKU-BUT' }], { refundMethod: 'bank_transfer' })],
    }), ngay('12-01'), ngay('12-31'))
    ca('G10 đơn web: phiếu trả chỉ có SKU ⇒ vẫn trừ đúng mặt hàng', web.phieu[0]?.tien === 9000 && web.mon.length > 0 && web.mon.every((m) => m.productId === 'BUT'), web)
    await caTru('G11 giảm 10% cả phiếu + VAT 8%, trả hết ⇒ trừ đúng số đã hoàn, tách VAT, mặt hàng về đúng 0', {
        ban: [phieuBan('HD3', [['AO', 1, 100000]], { discount: 10, discountType: 'percent', tax: 7200, total: 97200 })],
        tra: [phieuTra('TH3', 'HD3', '12-09', 97200, [{ unitPrice: 90000, restocked: true }], quay)], the: [theKho('TH3', 'AO', 1, '12-09')],
    }, '97200|7200|30000|1|100000')
    await caTru('G12 nút «Hoàn tiền» đời cũ đã lập phiếu bán ÂM mã RF- ⇒ không trừ tiền lần nữa, vẫn trừ hàng', {
        ban: [phieuBan('HD4', [['AO', 2, 50000]]), phieuBan('RF-0001', [], { total: -50000, createdAt: ngay('12-11'), notes: 'Hoàn tiền phiếu RT4' })],
        tra: [phieuTra('RT4', 'HD4', '12-10', 50000, [{ restocked: true }])], the: [theKho('RT4', 'AO', 1, '12-10', 'return', 'sale_return')],
    }, '0|0|30000|1|50000')
    await caTru('G13 phiếu nhập tay hoàn ít hơn giá trị hàng ⇒ trừ số đã hoàn', { tra: [phieuTra('RT5', 'PHIEU-GIAY', '12-12', 50000, [{}], { refundAmount: 40000 })] }, '40000|0|0|1|40000')
    await caTru('G14 phiếu trả KiotViet (nhận ra bằng bảng nối) ⇒ trừ cả vốn dù không đánh dấu nhập kho', { tra: [phieuTra('TH000009', 'HD000009', '12-13', 50000, [{}])], noi: [{ entity: 'return', localId: 'tra-TH000009' }] }, '50000|0|30000|1|50000')
    const traHet = phieuBan('HD6', [['CHAI', 1, 54000, 6]], { status: 'returned', returnedAt: ngay('12-14') })
    await caTru('G15 phiếu bán đời cũ «đã trả» mà không có phiếu trả ⇒ trừ cả phiếu vào ngày trả', { ban: [traHet] }, '54000|0|42000|6|54000')
    await caTru('G16 … có phiếu trả ⇒ chỉ trừ theo phiếu trả', { ban: [traHet], tra: [phieuTra('TH6', 'HD6', '12-14', 54000, [{ productId: 'CHAI', restocked: true }], quay)], the: [theKho('TH6', 'CHAI', 6, '12-14')] }, '54000|0|42000|6|54000')
    await caTru('G17 phiếu trả chưa hoàn tiền, bị từ chối ⇒ không trừ', { tra: ['pending', 'approved', 'rejected'].map((status) => phieuTra(`RT-${status}`, 'HD9', '12-15', 50000, [{}], { status })) }, '0|0|0|0|0')
    const haiCn: Bo = {
        ban: [phieuBan('HD7', [['AO', 1, 20000]], { branchId: 'B' }), phieuBan('ONLINE-SPE-D', [['AO', 2, 50000]])],
        tra: [phieuTra('TH7', 'HD7', '12-16', 20000, [{}], quay), { ...traSan('D'), branchId: 'B' }, phieuTra('RT8', 'PHIEU-GIAY', '12-16', 3000, [{}], { branchId: 'B' }), phieuTra('RT9', 'PHIEU-GIAY', '12-16', 400, [{}])],
    }
    const theoCn: string[] = []
    for (const pv of [{ id: 'B', laChinh: false, ten: null }, { id: 'M', laChinh: true, ten: null }, CA_CUA_HANG]) theoCn.push((await tru(haiCn, '12-01', '12-31', pv)).split('|')[0])
    ca('G18 trừ ở chi nhánh đã BÁN (nhân viên B nhập tay vụ trả đơn sàn ⇒ vẫn chi nhánh chính); không có phiếu bán thì theo phiếu trả', theoCn.join() === '23000,50400,73400', theoCn)
    const nuot: string[] = []
    for (const bang of ['returnOrder', 'inventoryTransaction', 'transaction', 'product']) {
        const hu = csdlTra(thung)
        hu[bang].findMany = async () => { throw new Error('mất kết nối') }
        await hangTraTrongKy(hu, ngay('12-01'), ngay('12-31')).then(() => nuot.push(bang), () => {})
    }
    ca('G19 đọc hỏng bảng nào cũng NÉM LỖI, không lặng lẽ hiện số chưa trừ', nuot.length === 0, nuot)

    // Cả đường GET /reports/financial: phần bán là số bịa trả thẳng từ câu SQL, phần hàng trả chạy thật
    const { default: rTaiChinh } = await import('../src/routes/financialReports')
    const xuLyTc = (rTaiChinh as any).stack.find((l: any) => l.route?.path === '/' && l.route?.methods?.get).route.stack.at(-1).handle
    const truoc = (soNgay: number) => new Date(Date.now() - soNgay * 86400000)
    const lucTra = (code: string, soNgay: number, tien: number) => ({ ...phieuTra(code, 'HD', '12-01', tien, [{ restocked: true }], quay), createdAt: truoc(soNgay) })
    let monGui: any[] = []
    const goiTc = async (period: string) => {
        const gia = {
            ...csdlTra({ tra: [lucTra('T1', 1, 100000), lucTra('T2', 2, 50000), lucTra('T3', 10, 80000)] }), importReceipt: { findMany: async () => [] },
            $queryRawUnsafe: async (sql: string, ...thamSo: any[]) => {
                if (/total_revenue/.test(sql)) return [{ total_revenue: 1000000, total_discount: 0, total_tax: 0, total_orders: 10, total_cogs: 600000 }]
                if (/d\.bucket/.test(sql)) return [{ bucket: ngayVN(truoc(1)), revenue: 1000000, orders: 10, cogs: 600000 }]
                if (/unnest/.test(sql)) monGui = thamSo.slice(3)
                return /AS revenue\s+FROM "Transaction"\s/.test(sql) ? [{ revenue: 480000 }] : []
            },
        }
        const res: any = { status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
        await xuLyTc({ user: { userId: 'u', ...chu, storeSchema: 'thu_tra_hang' }, query: { period }, storePrisma: gia }, res)
        return res.than?.data
    }
    const tuan = await goiTc('week')
    ca('G20 route: doanh thu, giá vốn, lãi gộp trừ hàng trả; số đơn giữ nguyên', tuan?.pnl.revenue === 850000 && tuan.pnl.cogs === 540000 && tuan.pnl.grossProfit === 310000 && tuan.kpis.totalOrders === 10, tuan?.pnl)
    ca('G21 route: từng ngày trừ đúng ngày trả, ngày chỉ có hàng trả ra số âm',
        JSON.stringify(tuan?.dailyData.map((d: any) => [d.date, d.revenue, d.cogs, d.orders])) === JSON.stringify([[ngayVN(truoc(2)), -50000, -30000, 0], [ngayVN(truoc(1)), 900000, 570000, 10]]), tuan?.dailyData)
    ca('G22 route: kỳ trước để so sánh cũng trừ hàng trả (480 − 80 = 400 nghìn ⇒ tăng 112,5%)', tuan?.kpis.revenueGrowth === 112.5, tuan?.kpis)
    ca('G23 route: danh sách mặt hàng nhận hàng trả CỦA KỲ NÀY và trừ trước khi xếp hạng', monGui[0]?.every((m: string) => m === 'AO') && monGui.slice(1).map((a) => a.reduce((x: number, y: number) => x + y, 0)).join() === '150000,2,60000'
        && /UNION ALL[^`]*-tra\.tien, -tra\.sl, -tra\.von[^`]*HAVING[^`]*ORDER BY revenue DESC\s+LIMIT 10/.test(tc), monGui)
    const nam = await goiTc('year')
    ca('G24 route: kỳ dài gom theo tháng ⇒ hàng trả cũng vào ô tháng của ngày trả', nam?.dailyData.filter((d: any) => d.revenue < 0).every((d: any) => /-01$/.test(d.date)) && nam.pnl.revenue === 770000, nam?.dailyData)

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
