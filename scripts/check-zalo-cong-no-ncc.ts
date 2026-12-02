/**
 * Kiểm CÔNG NỢ PHẢI TRẢ NCC THEO NHÓM QUA ZALO — npx tsx scripts/check-zalo-cong-no-ncc.ts
 *
 * Chủ shop 02/12/2026: "Thêm gửi công nợ tổng phải trả hằng ngày theo nhóm ncc vào zalo nha".
 * Lõi ở lib/zaloCongNoNcc.ts, gắn vào «Gửi định kỳ» (lib/zaloLichGui.ts). Sai ở đây là:
 * số NCC lệch số trang Nhà cung cấp (kẹp theo nhóm thay vì từng NCC, quên PO / phiếu), tin bị coi là nhắc nợ KHÁCH nên
 * nhóm nội bộ bị bỏ, nợ NCC lọt vào nhóm KHÁCH HÀNG ("tất cả nhóm đã nối khách"), gửi số cũ khi KiotViet ngừng đối chiếu,
 * đọc hỏng mà vẫn gửi "0đ", bảng dài bị cắt mà không nói — nên mỗi thứ một ca.
 * Theo ĐỢT thanh toán (chiều cùng ngày, "theo đợt như này nè"): đợt = ngày hạn trong 30 ngày tới, CÙNG lịch trang
 * kengi.vn/lich-thanh-toan; phần quá hạn / chưa hẹn / sau kỳ không vào đợt nhưng xem trước phải nói ra (khối 9).
 * Dữ liệu GIẢ hoàn toàn (repo công khai): tên NCC / số tiền bịa, Prisma giả, không gọi Zalo / KiotViet thật.
 */
process.env.MARKETING_VAULT_KEY = process.env.MARKETING_VAULT_KEY || 'ab'.repeat(32)

import fs from 'fs'
import path from 'path'
import {
    dungBienCongNoNcc, docCauHinhCongNoNcc, gopCongNoNcc, soanBangCongNoNcc, bienCongNoNcc, docBangCongNoNcc,
    TOI_DA_NHOM_NHAN, KHOA_BIEN_NCC, type CauHinhCongNoNcc,
    dungBienBangNcc, dungBienDotNcc, gopDotThanhToanNcc, soanBangDotNcc, bienDotNcc, docDotThanhToanNcc, thuCuaNgay, tienDot,
    type DotThanhToanNcc,
} from '../src/lib/zaloCongNoNcc'
import { dungBienCongNo, docDuLieuLich, soanNguoiNhan, chayLich, nhipLichGui, type LichGui } from '../src/lib/zaloLichGui'
import { dienMau } from '../src/lib/zaloGui'
import { dungLichNhom } from '../src/lib/lichThanhToanNcc'
import { dungBienDoanhSo } from '../src/lib/zaloDoanhSo'
import { dungBienHomNay } from '../src/lib/zaloGiaoDichNgay'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe).slice(0, 400)}` : ''}`) }
}
const tien = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`

// ─── Dữ liệu giả ────────────────────────────────────────────────────────────
const NHOM_NCC = [
    { id: 'gA', name: 'Hãng Alpha' },     // 3 NCC: một NCC trả dư (payable âm) — không được trừ vào nợ NCC khác
    { id: 'gB', name: 'Hãng Beta' },      // 1 NCC không nợ ⇒ nhóm 0đ
    { id: 'gC', name: 'Hãng Gamma' },     // không có NCC nào
]
const NCC = [
    { id: 's1', code: 'NCC001', name: 'Alpha Miền Nam', payable: 1_000_000, groupId: 'gA' },
    { id: 's2', code: 'NCC002', name: 'Alpha Miền Bắc', payable: -400_000, groupId: 'gA' },   // dư trả trước 400k, phiếu 100k ⇒ 0
    { id: 's3', code: 'NCC003', name: 'Alpha Kho Lẻ', payable: 0, groupId: 'gA', paymentTermType: 'net', paymentTermDays: 10 },   // chỉ có phiếu + PO; trả sau 10 ngày
    { id: 's4', code: 'NCC004', name: 'Beta Một', payable: 0, groupId: 'gB' },
    { id: 's5', code: 'NCC005', name: 'Lẻ Lớn', payable: 5_000_000, groupId: null },
    { id: 's6', code: 'NCC006', name: 'Lẻ Hết Nợ', payable: 0, groupId: null },
    { id: 's7', code: 'NCC007', name: 'Lẻ Nhóm Đã Xoá', payable: 300_000, groupId: 'gX' },   // trỏ nhóm không còn ⇒ coi như lẻ
]
const PHIEU = [   // phiếu nhập: cùng luật conLaiPhieu (paid = 0 dù paidAmount 0; huỷ / nháp không tính)
    { supplierId: 's1', totalCost: 2_000_000, paidAmount: 500_000, paymentStatus: 'partial', status: 'completed' },   // còn 1,5tr
    { supplierId: 's1', totalCost: 9_000_000, paidAmount: 0, paymentStatus: 'paid', status: 'completed' },          // đã trả
    { supplierId: 's2', totalCost: 100_000, paidAmount: 0, paymentStatus: 'unpaid', status: 'completed' },
    { supplierId: 's3', totalCost: 700_000, paidAmount: 0, paymentStatus: 'unpaid', status: 'completed' },
    { supplierId: 's3', totalCost: 8_888_000, paidAmount: 0, paymentStatus: 'unpaid', status: 'cancelled' },        // huỷ
    { supplierId: 's5', totalCost: 1_000_000, paidAmount: 0, paymentStatus: 'unpaid', status: 'draft' },            // nháp
]
const PO = [
    { supplierId: 's3', totalAmount: 200_000, status: 'pending' },     // chưa nhận ⇒ cộng (như GET /suppliers)
    { supplierId: 's3', totalAmount: 999_000, status: 'received' },    // đã nhận ⇒ không
    { supplierId: 's5', totalAmount: 777_000, status: 'cancelled' },   // huỷ ⇒ không
]
// Đáp án theo công thức trang Nhà cung cấp, kẹp TỪNG NCC:
//   s1 = 1.000.000 + 1.500.000 = 2.500.000 · s2 = max(0, −400.000 + 100.000) = 0 · s3 = 700.000 + 200.000 = 900.000
//   gA = 3.400.000 (KHÔNG phải 3.100.000 nếu kẹp cả nhóm) · gB = 0 · s5 = 5.000.000 · s7 = 300.000 · tổng = 8.700.000
const NO = { s1: 2_500_000, s3: 900_000, gA: 3_400_000, s5: 5_000_000, s7: 300_000, tong: 8_700_000 }

function giaSp(o: { docHong?: boolean; kv?: any; doiChieu?: Date | null; webhook?: Date | null; lich?: any[]; zaloNhom?: any[]; quet?: any[]; khach?: any[]; phieu?: any[] } = {}) {
    const st = { dot: [] as any[], dong: [] as any[], thongBao: [] as any[], lich: (o.lich || []).map(l => ({ ...l })), docNcc: 0, docPo: 0 }
    const DS_PHIEU = o.phieu || PHIEU
    const theoIn = (w: any, v: any) => !w || (w.in ? w.in.includes(v) : w.notIn ? !w.notIn.includes(v) : w.not === null ? v !== null : v === w)
    const sp: any = {
        __schema: `kiem_ncc_${Math.random().toString(36).slice(2, 8)}`,
        supplierGroup: { findMany: async () => { if (o.docHong) throw new Error('mất kết nối giả'); return NHOM_NCC.map(g => ({ ...g })) } },
        supplier: {
            findMany: async ({ where }: any) => {
                st.docNcc++
                return NCC.filter(s => !where?.groupId || theoIn(where.groupId, s.groupId)).map(s => ({ ...s }))
            },
        },
        importReceipt: {
            findMany: async ({ where }: any) => DS_PHIEU.filter((p: any) => theoIn(where.status, p.status) && theoIn(where.supplierId, p.supplierId) && theoIn(where.paymentStatus, p.paymentStatus)).map((p: any) => ({ ...p })),
        },
        purchaseOrder: {
            findMany: async ({ where }: any) => { st.docPo++; return PO.filter(p => theoIn(where.status, p.status) && theoIn(where.supplierId, p.supplierId)).map(p => ({ ...p })) },
        },
        // ─── phần Zalo (cùng nếp scripts/check-zalo-lich-gui.ts) ───
        $executeRawUnsafe: async (sql: string, ...p: any[]) => {
            if (/UPDATE "ZaloLichGui" SET "lanToi" = \$2::timestamp\(3\), "updatedAt" = now\(\) WHERE "id" = \$1 AND "lanToi" = \$3/.test(sql)) {
                const l = st.lich.find(x => x.id === p[0])
                if (l && new Date(l.lanToi + 'Z').toISOString() === new Date(p[2] + 'Z').toISOString()) { l.lanToi = p[1]; return 1 }
                return 0
            }
            if (/UPDATE "ZaloLichGui" SET "lanCuoi"/.test(sql)) {
                const l = st.lich.find(x => x.id === p[0]); if (!l) return 0
                l.lanCuoi = p[1]; l.lanCuoiKetQua = p[2]; if (p[3]) l.lanCuoiDotId = p[3]; return 1
            }
            return 0
        },
        $queryRawUnsafe: async (sql: string) => {
            if (/to_regclass/.test(sql)) return [{ co: true }]
            if (/FROM "ZaloPhien"/.test(sql)) return [{ id: 'default', duLieu: 'x', phienSo: 'p', trangThai: 'song', uid: '1', ten: 'T', anh: null, loiCuoi: null, nguoiDangNhap: null, dangNhapLuc: new Date(), dungLuc: null, giuLuc: null }]
            if (/FROM "ZaloLichGui" WHERE "bat" = true/.test(sql)) {
                const now = Date.now()
                return st.lich.filter(l => l.bat && l.lanToi && Date.parse(l.lanToi + 'Z') <= now).map(l => ({ ...l, lanToi: new Date(l.lanToi + 'Z') }))
            }
            return []
        },
        zaloNhom: { findMany: async ({ where }: any) => (o.zaloNhom || []).filter((n: any) => where.groupId ? where.groupId.in.includes(n.groupId) : n.customerId) },
        zaloNhomQuet: { findMany: async ({ where }: any) => (o.quet || []).filter((q: any) => where.groupId.in.includes(q.groupId)) },
        customer: { findMany: async ({ where }: any) => (o.khach || []).filter((k: any) => where.id.in.includes(k.id)) },
        zaloCauHinh: { findUnique: async () => ({ n8nGuiUrl: null, guiMoiPhut: 4 }) },
        zaloDotGui: { create: async ({ data }: any) => { const d = { id: `dot${st.dot.length + 1}`, ...data }; st.dot.push(d); return d } },
        zaloDotGuiNhom: {
            createMany: async ({ data }: any) => { st.dong.push(...data); return { count: data.length } },
            count: async () => 0,
        },
        kiotVietConfig: { findUnique: async () => o.kv ?? null },
        kiotVietSyncLog: {
            findFirst: async ({ where }: any) => {
                if (where.entity === 'doi-chieu-no') return o.doiChieu ? { startedAt: o.doiChieu } : null
                if (where.mode === 'webhook') return o.webhook ? { startedAt: o.webhook } : null
                return null
            },
        },
        notification: {
            findFirst: async ({ where }: any) => st.thongBao.find(t => String(t.message).includes(where?.message?.contains)) || null,
            create: async ({ data }: any) => { st.thongBao.push(data); return { id: `tb${st.thongBao.length}` } },
        },
    }
    return { sp, st }
}

const TAT_CA: CauHinhCongNoNcc = { phamVi: 'tat_ca', nhomIds: [], chiTiet: true }
const MAU = '[đậm]CÔNG NỢ PHẢI TRẢ NCC[/đậm]\nChốt lúc {ngayChotNcc}\n{bangCongNoNcc}\nTổng: {congNoNcc} ({soNccConNo} NCC)'
/** Mẫu theo đợt — đúng khuôn tin chủ shop gửi ảnh 02/12 */
const MAU_DOT = '📋 THÔNG BÁO CÔNG NỢ\nTổng nợ: {tongDotNcc} ({soDotNcc} đợt thanh toán)\n\n{bangDotNcc}'
/* Phiếu cho khối 9 — mốc "bây giờ" = 07:30 thứ Tư 02/12/2026 giờ VN; 30 ngày tới ⇒ hết 01/01/2027. Số bịa. */
const LUC_DOT = new Date('2026-12-02T00:30:00Z')
const pd = (code: string, supplierId: string, totalCost: number, x: any = {}) => ({
    code, supplierId, totalCost, paidAmount: 0, paymentStatus: 'unpaid', status: 'completed', dueDate: null, paymentTerm: null,
    vatInvoiceNo: null, transactionDate: new Date('2026-11-25T03:00:00Z'), createdAt: new Date('2026-11-25T03:00:00Z'), ...x,
})
const PHIEU_DOT = [
    pd('PN-D01', 's1', 1_000_000, { dueDate: new Date('2026-12-05') }),                                              // T7 05/12
    pd('PN-D02', 's1', 2_000_000, { paidAmount: 500_000, paymentStatus: 'partial', dueDate: new Date('2026-12-05') }), // còn 1,5tr
    pd('PN-D03', 's2', 700_000, { dueDate: new Date('2026-12-06') }),                                                 // CN 06/12
    pd('PN-D12', 's2', 250_000, { dueDate: new Date('2026-12-05T17:00:00Z') }),                                       // = 00:00 06/12 giờ VN
    pd('PN-D04', 's3', 400_000, { transactionDate: new Date('2026-12-01T03:00:00Z'), createdAt: new Date('2026-12-01T03:00:00Z') }),   // hạn SUY: 01/12 + 10 ngày
    pd('PN-D05', 's1', 900_000, { dueDate: new Date('2026-11-20') }),                                                 // QUÁ HẠN
    pd('PN-D06', 's5', 300_000, { dueDate: new Date('2026-12-02') }),                                                 // NCC lẻ, hạn hôm nay
    pd('PN-D07', 's1', 5_000_000, { dueDate: new Date('2027-01-15') }),                                               // sau 30 ngày
    pd('PN-D08', 's4', 600_000),                                                                                     // nhóm Beta, chưa hẹn ngày
    pd('PN-D09', 's1', 800_000, { paymentStatus: 'paid', dueDate: new Date('2026-12-05') }),                          // đã trả
    pd('PN-D10', 's1', 1_200_000, { status: 'cancelled', dueDate: new Date('2026-12-05') }),                          // huỷ
    pd('PN-D11', 's2', 100_000, { paidAmount: 100_000, paymentStatus: 'partial', dueDate: new Date('2026-12-05') }),  // ghi "trả một phần" mà hết nợ
]
const NHOM_A: CauHinhCongNoNcc = { phamVi: 'nhom', nhomIds: ['gA'], chiTiet: true }
const ZNHOM = [{ groupId: '2000000001', customerId: 'k1', tenNhom: 'Nhóm khách giả' }]
const ZQUET = [{ groupId: '2000000009', tenNhom: 'Nhóm kế toán nội bộ giả' }]
const KHACH = [{ id: 'k1', code: 'KH01', name: 'Khách Giả', debt: 123_000 }]
const lichNcc = (x: Partial<LichGui> = {}): LichGui => ({
    id: 'lich-ncc-0001', ten: 'Công nợ NCC hằng ngày', noiDung: MAU, anh: [],
    tuyChon: { mucDo: 0, nhacCaNhom: false, tuXoa: 0, henGio: null },
    doiTuong: { loai: 'chon', groupIds: ['2000000009'], chiKhachCoNo: false, noToiThieu: 0 },
    doanhSo: null, tanSuat: { loai: 'ngay', gio: '17:30' }, congNoNcc: TAT_CA,
    bat: true, lanToi: null, lanCuoi: null, lanCuoiDotId: null, lanCuoiKetQua: null, nguoiTao: null, createdAt: '', updatedAt: '', ...x,
})

async function main() {
    console.log('\n▶ Công nợ phải trả NCC theo nhóm qua Zalo\n')

    /* 1 — Nhận biến: biến NCC KHÔNG được bị coi là nhắc nợ khách (không thì nhóm nội bộ chưa nối khách bị bỏ hết) */
    {
        ok('1a. Nhận đủ 8 biến NCC (cả khi có khoảng trắng)', ['{congNoNcc}', '{ bangCongNoNcc }', '{soNccConNo}', '{ngayChotNcc}', '{bangDotNcc}', '{ tongDotNcc }', '{soDotNcc}', '{quaHanNcc}'].every(dungBienCongNoNcc))
        ok('1b. {congNo} / {ngayChot} của khách KHÔNG phải biến NCC', !dungBienCongNoNcc('{congNo} {ngayChot}'))
        ok('1c. Biến NCC KHÔNG kích hoạt đường nhắc nợ khách (dungBienCongNo)', !dungBienCongNo('{congNoNcc}') && !dungBienCongNo('{ngayChotNcc}') && !dungBienCongNo(MAU))
        ok('1d. Danh sách khoá để giấu đủ 8 biến', KHOA_BIEN_NCC.length === 8 && ['congNoNcc', 'bangCongNoNcc', 'soNccConNo', 'ngayChotNcc', 'bangDotNcc', 'tongDotNcc', 'soDotNcc', 'quaHanNcc'].every(k => (KHOA_BIEN_NCC as readonly string[]).includes(k)))
        const dotVa = ['{bangDotNcc}', '{tongDotNcc}', '{soDotNcc}', '{quaHanNcc}']
        ok('1e. Biến theo đợt KHÔNG kích hoạt đường của khách (nợ / doanh số / hôm nay)', dotVa.every(b => !dungBienCongNo(b) && !dungBienDoanhSo(b) && !dungBienHomNay(b)))
        ok('1f. Tách đúng phần cần đọc: bảng công nợ ↔ đợt', dungBienBangNcc(MAU) && !dungBienDotNcc(MAU) && dungBienDotNcc(MAU_DOT) && !dungBienBangNcc(MAU_DOT) && !dungBienBangNcc('{ngayChotNcc}') && !dungBienDotNcc('{ngayChotNcc}'))
    }

    /* 2 — Đọc cấu hình */
    {
        ok('2a. Không gửi cấu hình ⇒ null', docCauHinhCongNoNcc(undefined) === null)
        ok('2b. Phạm vi lạ ⇒ lỗi', typeof docCauHinhCongNoNcc({ phamVi: 'khac' }) === 'string')
        ok('2c. Chọn nhóm mà không có nhóm nào ⇒ lỗi', typeof docCauHinhCongNoNcc({ phamVi: 'nhom', nhomIds: [] }) === 'string')
        const c = docCauHinhCongNoNcc({ phamVi: 'nhom', nhomIds: ['gA', 'gA', ' gB ', ''] }) as CauHinhCongNoNcc
        ok('2d. Bỏ trùng / rỗng, chi tiết mặc định BẬT', typeof c === 'object' && c.nhomIds.join() === 'gA,gB' && c.chiTiet === true, c)
        const t = docCauHinhCongNoNcc({ phamVi: 'tat_ca', nhomIds: ['gA'], chiTiet: false }) as CauHinhCongNoNcc
        ok('2e. "Tất cả" bỏ danh sách nhóm; tắt chi tiết được', t.phamVi === 'tat_ca' && t.nhomIds.length === 0 && t.chiTiet === false, t)
    }

    /* 3 — Số: CÙNG công thức trang Nhà cung cấp, kẹp TỪNG NCC rồi mới cộng nhóm */
    {
        const { sp } = giaSp()
        const b = await docBangCongNoNcc(sp, TAT_CA)
        const gA = b.nhom.find(g => g.id === 'gA')
        ok('3a. Nhóm Alpha = 3.400.000 (NCC trả dư không bù nợ NCC khác cùng nhóm)', gA?.no === NO.gA, gA)
        ok('3b. NCC có phiếu "đã trả" + phiếu huỷ + PO đã nhận: không cộng; PO chưa nhận: cộng', gA?.ncc.find(x => x.id === 's3')?.no === NO.s3 && gA?.ncc.find(x => x.id === 's1')?.no === NO.s1, gA?.ncc)
        ok('3c. NCC không nợ không có dòng; nhóm vẫn đếm đủ 3 NCC, 2 còn nợ', gA?.soNcc === 3 && gA?.soNccConNo === 2 && !gA?.ncc.some(x => x.id === 's2'), gA)
        ok('3d. "Tất cả": nhóm 0đ (Beta) và nhóm rỗng (Gamma) không hiện', !b.nhom.some(g => g.id === 'gB' || g.id === 'gC'), b.nhom.map(g => g.id))
        ok('3e. NCC lẻ còn nợ có dòng; NCC lẻ hết nợ thì không; phiếu nháp không tính', b.le.map(x => x.id).join() === 's5,s7' && b.le[0].no === NO.s5, b.le)
        ok('3f. NCC trỏ nhóm đã xoá vẫn nằm trong tổng (dòng lẻ)', b.le.some(x => x.id === 's7' && x.no === NO.s7))
        ok('3g. Tổng 8.700.000 · 4 NCC còn nợ', b.tong === NO.tong && b.soNccConNo === 4, { tong: b.tong, so: b.soNccConNo })
        const n = await docBangCongNoNcc(sp, { phamVi: 'nhom', nhomIds: ['gB', 'gA', 'gDaXoa'], chiTiet: true })
        ok('3h. Chọn nhóm: chỉ nhóm đã chọn, KHÔNG có NCC lẻ', n.nhom.map(g => g.id).sort().join() === 'gA,gB' && n.le.length === 0, n)
        ok('3i. Chọn nhóm: nhóm 0đ VẪN hiện (người nhận cần thấy "không nợ")', n.nhom.some(g => g.id === 'gB' && g.no === 0))
        ok('3j. Nhóm đã chọn mà bị xoá ⇒ nêu ra, không lặng lẽ tính thiếu', n.thieuNhom.join() === 'gDaXoa', n.thieuNhom)
        ok('3k. Xếp nợ giảm dần (nhóm và NCC trong nhóm)', n.nhom[0].id === 'gA' && gA!.ncc[0].id === 's1')
        const rong = await docBangCongNoNcc(sp, { phamVi: 'nhom', nhomIds: ['gC'], chiTiet: true })
        ok('3l. Nhóm không có NCC nào ⇒ 0đ, không đọc phiếu thừa', rong.tong === 0 && rong.nhom.length === 1 && rong.nhom[0].no === 0)
    }

    /* 4 — Bảng chữ */
    {
        const { sp } = giaSp()
        const b = await docBangCongNoNcc(sp, TAT_CA)
        const s = soanBangCongNoNcc(b, TAT_CA)
        ok('4a. Dòng nhóm có số NCC + số còn nợ + tiền', s.includes(`▪ Nhóm Hãng Alpha (3 NCC, 2 còn nợ): ${tien(NO.gA)}`), s)
        ok('4b. Chi tiết từng NCC dưới nhóm', s.includes(`   - Alpha Miền Nam: ${tien(NO.s1)}`) && s.includes(`   - Alpha Kho Lẻ: ${tien(NO.s3)}`))
        ok('4c. NCC lẻ một dòng', s.includes(`▪ Lẻ Lớn: ${tien(NO.s5)}`))
        ok('4d. Tắt chi tiết ⇒ không có dòng con', !soanBangCongNoNcc(b, { chiTiet: false }).includes('   - '))
        ok('4e. Không ai nợ ⇒ câu rõ ràng, không bỏ trống', soanBangCongNoNcc({ nhom: [], le: [], tong: 0, soNccConNo: 0, thieuNhom: [] }, TAT_CA) === '(không còn nợ nhà cung cấp nào)')
        // Dài: 60 NCC lẻ tên dài — phải cắt, NÓI RÕ phần bị cắt, và phần hiện + phần cắt = tổng
        const le = Array.from({ length: 60 }, (_, i) => ({ id: `x${i}`, code: null, name: `Nhà cung cấp giả số ${i} tên rất dài để chạm trần`, no: (60 - i) * 1_000_000 }))
        const dai = { nhom: [{ id: 'g', name: 'Nhóm Dài', no: 10_000_000, soNcc: 40, soNccConNo: 40, ncc: Array.from({ length: 40 }, (_, i) => ({ id: `y${i}`, code: null, name: `Thành viên giả ${i}`, no: 250_000 })) }], le, tong: 0, soNccConNo: 100, thieuNhom: [] }
        dai.tong = dai.nhom[0].no + le.reduce((t, x) => t + x.no, 0)
        const cat = soanBangCongNoNcc(dai, TAT_CA, 1500)
        ok('4f. Bảng dài không vượt trần ký tự', cat.length <= 1500, cat.length)
        ok('4g. Dài thì bỏ dòng chi tiết TRƯỚC khi cắt dòng', !cat.includes('Thành viên giả'))
        const m = /… và (\d+) dòng nữa \((\d+) NCC\): ([\d.]+)đ/.exec(cat)
        const hien = cat.split('\n').filter(l => l.startsWith('▪')).map(l => Number(l.split(': ').pop()!.replace(/[^\d]/g, '')))
        ok('4h. Câu cắt nói rõ còn bao nhiêu dòng / NCC / tiền', !!m, cat.slice(-200))
        ok('4i. Phần hiện + phần bị cắt = đúng tổng (không mất tiền khi cắt)', !!m && hien.reduce((t, x) => t + x, 0) + Number(m![3].replace(/\./g, '')) === dai.tong, { hien: hien.length, m: m?.[0] })
        ok('4j. Dòng hiện là các dòng nợ LỚN nhất', cat.split('\n')[0].startsWith('▪ Nhóm Nhóm Dài') || cat.split('\n')[0].includes('số 0 '))
        const bien = bienCongNoNcc(b, TAT_CA, '17:30 02/12/2026')
        ok('4k. Bốn biến dùng chung', bien.congNoNcc === tien(NO.tong) && bien.soNccConNo === '4' && bien.ngayChotNcc === '17:30 02/12/2026' && bien.bangCongNoNcc === s, bien)
        const daDien = dienMau(MAU, { bien })
        ok('4l. Điền mẫu: bảng nhiều dòng vào đúng chỗ, không còn {…}', daDien.includes(`Tổng: ${tien(NO.tong)} (4 NCC)`) && daDien.includes('▪ Nhóm Hãng Alpha') && !/\{\w+\}/.test(daDien), daDien)
        const dacBiet = dienMau('{bangCongNoNcc}', { bien: { bangCongNoNcc: '▪ NCC $& $1 $$: 1đ' } })
        ok('4m. Tên NCC có "$&" / "$1" giữ nguyên chữ (replace dùng hàm)', dacBiet === '▪ NCC $& $1 $$: 1đ', dacBiet)
        const gon = gopCongNoNcc([{ id: 'z', name: '  Hãng  -  Kho\t 2 ', payable: 10, groupId: null }, { id: 'z2', name: '   ', code: 'MA9', payable: 5, groupId: null }], [], new Map(), new Map(), TAT_CA)
        ok('4n. Tên thừa khoảng trắng được gộp; tên trống dùng mã NCC', gon.le.map(x => x.name).join('|') === 'Hãng - Kho 2|MA9', gon.le)
    }

    /* 5 — Kiểm thân request lịch: nợ NCC KHÔNG BAO GIỜ đi "tất cả nhóm đã nối khách" */
    {
        const goc = { ten: 'Nợ NCC', noiDung: MAU, tanSuat: { loai: 'ngay', gio: '17:30' }, congNoNcc: { phamVi: 'tat_ca' } }
        const r1 = docDuLieuLich({ ...goc, doiTuong: { loai: 'tat_ca' } })
        ok('5a. Tin NCC + "tất cả nhóm đã nối khách" ⇒ lỗi', typeof r1 === 'string' && /nội bộ/.test(r1), r1)
        const nhieu = Array.from({ length: TOI_DA_NHOM_NHAN + 1 }, (_, i) => String(3000000000 + i))
        const r2 = docDuLieuLich({ ...goc, doiTuong: { loai: 'chon', groupIds: nhieu } })
        ok(`5b. Tin NCC + hơn ${TOI_DA_NHOM_NHAN} nhóm ⇒ lỗi`, typeof r2 === 'string' && r2.includes(String(TOI_DA_NHOM_NHAN)), r2)
        const r3 = docDuLieuLich({ ...goc, congNoNcc: undefined, doiTuong: { loai: 'chon', groupIds: ['2000000009'] } })
        ok('5c. Tin NCC mà chưa chọn phạm vi ⇒ lỗi', typeof r3 === 'string' && /phạm vi/.test(r3), r3)
        const r4 = docDuLieuLich({ ...goc, doiTuong: { loai: 'chon', groupIds: ['2000000009'] } })
        ok('5d. Hợp lệ ⇒ giữ phạm vi', typeof r4 === 'object' && r4.congNoNcc?.phamVi === 'tat_ca', r4)
        const r5 = docDuLieuLich({ ...goc, noiDung: 'Chào {tenKhach}', doiTuong: { loai: 'tat_ca' } })
        ok('5e. Tin KHÔNG có biến NCC ⇒ không lưu phạm vi NCC (cũng không bị chặn "tất cả")', typeof r5 === 'object' && r5.congNoNcc === null, r5)
        const r6 = docDuLieuLich({ ...goc, congNoNcc: { phamVi: 'nhom', nhomIds: [] }, doiTuong: { loai: 'chon', groupIds: ['2000000009'] } })
        ok('5f. Phạm vi "nhóm" mà không chọn nhóm ⇒ lỗi', typeof r6 === 'string', r6)
    }

    /* 6 — Soạn người nhận: nhóm nội bộ CHƯA nối khách vẫn nhận; mọi nhóm cùng một số */
    {
        const { sp } = giaSp({ zaloNhom: ZNHOM, quet: ZQUET, khach: KHACH })
        const luc = new Date('2026-12-02T10:30:00Z')
        const s = await soanNguoiNhan(sp, { noiDung: MAU, doiTuong: { loai: 'chon', groupIds: ['2000000001', '2000000009'], chiKhachCoNo: false, noToiThieu: 0 }, doanhSo: null, congNoNcc: TAT_CA }, luc)
        ok('6a. Cả hai nhóm đều nhận (nhóm chỉ quét thấy không bị bỏ vì "chưa nối khách")', s.dong.length === 2 && s.boChuaNoi === 0, { n: s.dong.length, bo: s.boChuaNoi })
        ok('6b. Hai nhóm cùng MỘT bảng số (số của cửa hàng, không theo khách)', s.dong.every(d => d.bien?.congNoNcc === tien(NO.tong)) && s.dong[0].bien?.bangCongNoNcc === s.dong[1].bien?.bangCongNoNcc)
        ok('6c. Giờ chốt theo giờ VN', s.dong[0].bien?.ngayChotNcc === '17:30 02/12/2026', s.dong[0].bien)
        ok('6d. Trả kèm bảng số cho xem trước', s.congNoNcc?.tong === NO.tong)
        const { sp: sp2 } = giaSp({ zaloNhom: ZNHOM, quet: ZQUET, khach: KHACH })
        let loi = ''
        try { await soanNguoiNhan(sp2, { noiDung: MAU, doiTuong: { loai: 'chon', groupIds: ['2000000009'], chiKhachCoNo: false, noToiThieu: 0 }, doanhSo: null, congNoNcc: null }, luc) } catch (e: any) { loi = String(e?.message || e) }
        ok('6e. Lịch hỏng (có biến NCC mà mất phạm vi) ⇒ ném lỗi, không đoán "tất cả"', /phạm vi/.test(loi), loi)
    }

    /* 7 — Chạy lượt: cổng số còn mới, lưới thứ hai, đọc hỏng không gửi "0đ" */
    {
        const bay = new Date('2026-12-02T10:30:00Z')
        const cu = new Date('2026-11-29T00:00:00Z')
        // KiotViet chưa đối chiếu 48 giờ ⇒ lượt TỰ ĐỘNG bỏ + báo chuông, chạy tay thì hỏi lại
        const a = giaSp({ quet: ZQUET, kv: { enabled: true }, doiChieu: cu, webhook: bay })
        const kq = await chayLich(a.sp, lichNcc(), { bayGio: bay })
        ok('7a. KiotViet chưa đối chiếu nợ 48 giờ ⇒ bỏ lượt, KHÔNG tạo đợt, có báo chuông', kq.boQua && a.st.dot.length === 0 && a.st.thongBao.length === 1, kq)
        const tay = await chayLich(a.sp, lichNcc(), { bayGio: bay, thuCong: true })
        ok('7b. Chạy tay khi số chưa mới ⇒ hỏi lại (canXacNhan), chưa gửi', tay.canXacNhan === true && a.st.dot.length === 0, tay)
        // Số còn mới ⇒ tạo đợt, bien mỗi nhóm có số NCC; kết quả lượt (ai cũng xem được) KHÔNG lộ số tiền
        const b = giaSp({ quet: ZQUET, kv: { enabled: true }, doiChieu: bay, webhook: bay })
        const kq2 = await chayLich(b.sp, lichNcc(), { bayGio: bay })
        const bien = b.st.dong[0]?.bien ? JSON.parse(b.st.dong[0].bien) : null
        ok('7c. Số còn mới ⇒ một đợt, một nhóm, có bảng NCC', !kq2.boQua && b.st.dot.length === 1 && b.st.dong.length === 1 && bien?.congNoNcc === tien(NO.tong), { kq2, bien })
        ok('7d. Kết quả lượt / tiêu đề đợt không chứa số tiền NCC', !kq2.ketQua.includes(tien(NO.tong)) && !String(b.st.dot[0]?.tieuDe).includes(tien(NO.tong)), { kq: kq2.ketQua, td: b.st.dot[0]?.tieuDe })
        // Cửa hàng không nối KiotViet: Kengi là sổ ⇒ gửi được
        const c = giaSp({ quet: ZQUET })
        const kq3 = await chayLich(c.sp, lichNcc(), { bayGio: bay })
        ok('7e. Không nối KiotViet ⇒ gửi bình thường', !kq3.boQua && c.st.dot.length === 1, kq3)
        // Lưới thứ hai: dòng lịch bị sửa tay thành "tất cả" ⇒ bỏ, không đọc số NCC, không tạo đợt
        const d = giaSp({ zaloNhom: ZNHOM, khach: KHACH })
        const kq4 = await chayLich(d.sp, lichNcc({ doiTuong: { loai: 'tat_ca', groupIds: [], chiKhachCoNo: false, noToiThieu: 0 } }), { bayGio: bay })
        ok('7f. Lịch NCC bị sửa thành "tất cả nhóm" trong DB ⇒ bỏ lượt, không gửi khách', kq4.boQua && d.st.dot.length === 0 && d.st.docNcc === 0, { kq4, doc: d.st.docNcc })
        // Đọc hỏng giữa chừng ⇒ lỗi lên nhịp: ghi "Lỗi khi chạy lịch", báo chuông, KHÔNG gửi "0đ"
        const lanToi = new Date(Date.now() - 60_000).toISOString().replace('Z', '')
        const e = giaSp({ quet: ZQUET, docHong: true, lich: [{ ...lichNcc(), noiDung: MAU, anh: '[]', tuyChon: null, doiTuong: JSON.stringify(lichNcc().doiTuong), doanhSo: null, tanSuat: JSON.stringify({ loai: 'ngay', gio: '17:30' }), congNoNcc: JSON.stringify(TAT_CA), lanToi }] })
        const ra = await nhipLichGui(e.sp, new Date())
        ok('7g. Đọc NCC hỏng ⇒ lượt lỗi, KHÔNG tạo đợt, có báo chuông', /:loi/.test(ra) && e.st.dot.length === 0 && e.st.thongBao.length === 1 && /Lỗi khi chạy lịch/.test(e.st.lich[0].lanCuoiKetQua || ''), { ra, kq: e.st.lich[0].lanCuoiKetQua })
    }

    /* 8 — Soát mã nguồn: quyền + giấu số trong lịch sử */
    {
        const route = fs.readFileSync(path.join(__dirname, '../src/routes/zalo.ts'), 'utf8')
        const khoi = (dau: string) => { const i = route.indexOf(dau); return i < 0 ? '' : route.slice(i, route.indexOf('\n})', i)) }
        for (const [ten, dau] of [
            ['xem trước', "router.post('/lich-gui/xem'"], ['tạo', "router.post('/lich-gui',"], ['sửa', "router.put('/lich-gui/:id'"], ['chạy tay', "router.post('/lich-gui/:id/chay-ngay'"],
        ] as const) ok(`8. ${ten} lịch có biến NCC đòi quyền xem Nhà cung cấp`, /thieuQuyenNcc\(req,/.test(khoi(dau)))
        ok("8e. Quyền kiểm là 'suppliers.view'", /coQuyen\(req, 'suppliers\.view'\)/.test(route))
        ok('8f. Lịch sử đợt (GET /dot-gui/:id) giấu biến NCC với người không có quyền', /KHOA_BIEN_NCC/.test(khoi("router.get('/dot-gui/:id'")) && /coQuyen\(req, 'suppliers\.view'\)/.test(khoi("router.get('/dot-gui/:id'")))
        ok('8g. Xem trước kiểm số còn mới cho tin NCC', /dungBienCongNoNcc\(d\.noiDung\) \? await kiemSoNoTuoi/.test(khoi("router.post('/lich-gui/xem'")))
        ok('8i. Gửi lẻ (POST /dot-gui) từ chối biến NCC — không gửi nguyên chữ "{congNoNcc}"', /if \(dungBienCongNoNcc\(noiDung\)\) \{ res\.status\(400\)/.test(khoi("router.post('/dot-gui'")))
        const lib = fs.readFileSync(path.join(__dirname, '../src/lib/zaloCongNoNcc.ts'), 'utf8')
        ok('8h. Lõi NCC không nuốt lỗi đọc (.catch)', !/\.catch\(/.test(lib))
    }

    /* 9 — THEO ĐỢT THANH TOÁN ("theo đợt như này nè"): đợt = ngày hạn trong 30 ngày tới, cùng lịch trang kengi.vn/lich-thanh-toan */
    {
        const { sp } = giaSp({ phieu: PHIEU_DOT })
        const a = await docDotThanhToanNcc(sp, NHOM_A, LUC_DOT)
        const tom = (d: DotThanhToanNcc) => d.dot.map(x => `${x.ngay}=${x.tien}/${x.soPhieu}`).join(' ')
        ok('9a. Nhóm Alpha: đúng 3 đợt — 05/12 (2,5tr · 2 phiếu), 06/12 (950k · 2), 11/12 (400k · 1)',
            tom(a) === '2026-12-05=2500000/2 2026-12-06=950000/2 2026-12-11=400000/1', tom(a))
        ok('9b. Tổng đợt 3.850.000 · 5 phiếu', a.tong === 3_850_000 && a.soPhieu === 5, { tong: a.tong, so: a.soPhieu })
        ok('9c. Phiếu QUÁ HẠN không vào đợt nào, nhưng con số vẫn được đưa ra', !a.dot.some(x => x.ngay < a.homNay) && a.quaHan.tien === 900_000 && a.quaHan.so === 1, a.quaHan)
        ok('9d. Hạn sau 30 ngày: không vào đợt, đếm riêng (kèm ngày gần nhất)', a.sauKy.tien === 5_000_000 && a.sauKy.so === 1 && a.sauKy.ganNhat === '2027-01-15' && a.denNgay === '2027-01-01', a.sauKy)
        ok('9e. Phiếu đã trả / huỷ / ghi "một phần" mà hết nợ: không tính', a.tong + a.quaHan.tien + a.sauKy.tien + a.chuaHen.tien === 3_850_000 + 900_000 + 5_000_000)
        ok('9f. Hạn SUY từ điều khoản NCC (01/12 + 10 ngày ⇒ 11/12) khi phiếu không tự ghi hạn', a.dot.some(x => x.ngay === '2026-12-11' && x.tien === 400_000))
        ok('9g. Hạn lưu kiểu 17:00 UTC hôm trước ⇒ xếp theo NGÀY VN (06/12)', a.dot.find(x => x.ngay === '2026-12-06')?.tien === 950_000)
        const t = await docDotThanhToanNcc(sp, TAT_CA, LUC_DOT)
        ok('9h. "Tất cả": thêm đợt của NCC lẻ (hôm nay = đợt 1) và phần chưa hẹn ngày của nhóm Beta',
            t.dot[0]?.ngay === '2026-12-02' && t.dot.length === 4 && t.tong === 4_150_000 && t.chuaHen.tien === 600_000 && t.chuaHen.so === 1, { dot: tom(t), ch: t.chuaHen })
        // CÙNG LUẬT với trang NCC: dựng thẳng bằng dungLichNhom từ cùng dữ liệu ⇒ phần "trong kỳ" phải trùng từng đồng
        const nccA = NCC.filter(n => n.groupId === 'gA').map(n => ({ ...n, ten: n.name, ma: n.code }))
        const lich = dungLichNhom(nccA, PHIEU_DOT.filter(x => x.status === 'completed' && ['unpaid', 'partial'].includes(x.paymentStatus)) as any, LUC_DOT)
        ok('9i. Trùng trang lịch thanh toán NCC: Σ đợt = "trong kỳ", quá hạn = "quá hạn"', a.tong === lich.tomTat.trongKy.tien && a.soPhieu === lich.tomTat.trongKy.so && a.quaHan.tien === lich.tomTat.quaHan.tien, { a: a.tong, trang: lich.tomTat })
        const g = gopDotThanhToanNcc(nccA, [], LUC_DOT, ['gX'])
        ok('9j. Không phiếu nào ⇒ 0 đợt; nhóm đã xoá được nêu ra', g.dot.length === 0 && g.tong === 0 && g.thieuNhom.join() === 'gX')
        const b = await docDotThanhToanNcc(sp, { phamVi: 'nhom', nhomIds: ['gA', 'gDaXoa'], chiTiet: true }, LUC_DOT)
        ok('9k. Chọn nhóm đã bị xoá ⇒ thieuNhom, không lặng lẽ tính thiếu', b.thieuNhom.join() === 'gDaXoa' && b.tong === a.tong, b.thieuNhom)
    }

    /* 10 — Chữ của tin theo đợt: đúng khuôn ảnh chủ shop */
    {
        const { sp } = giaSp({ phieu: PHIEU_DOT })
        const a = await docDotThanhToanNcc(sp, NHOM_A, LUC_DOT)
        const bang = soanBangDotNcc(a)
        ok('10a. Mỗi đợt một dòng: "• Đợt k: dd/mm/yyyy (Thứ …) - X đ (N phiếu)"', bang === [
            '• Đợt 1: 05/12/2026 (Thứ Bảy) - 2.500.000 đ (2 phiếu)',
            '• Đợt 2: 06/12/2026 (Chủ Nhật) - 950.000 đ (2 phiếu)',
            '• Đợt 3: 11/12/2026 (Thứ Sáu) - 400.000 đ (1 phiếu)',
        ].join('\n'), bang)
        ok('10b. Thứ trong tuần đúng lịch (02/12/2026 thứ Tư · 07/12 thứ Hai · 31/12 thứ Năm)', thuCuaNgay('2026-12-02') === 'Thứ Tư' && thuCuaNgay('2026-12-07') === 'Thứ Hai' && thuCuaNgay('2026-12-31') === 'Thứ Năm')
        ok('10c. Tiền có dấu cách trước "đ" như ảnh', tienDot(1_234_567_890) === '1.234.567.890 đ', tienDot(1_234_567_890))
        const bien = bienDotNcc(a)
        ok('10d. Bốn biến theo đợt', bien.tongDotNcc === '3.850.000 đ' && bien.soDotNcc === '3' && bien.quaHanNcc === '900.000 đ (1 phiếu)' && bien.bangDotNcc === bang, bien)
        const tin = dienMau(MAU_DOT, { bien })
        ok('10e. Điền mẫu ra đúng khuôn tin của chủ shop', tin === `📋 THÔNG BÁO CÔNG NỢ\nTổng nợ: 3.850.000 đ (3 đợt thanh toán)\n\n${bang}`, tin)
        const rong = bienDotNcc(gopDotThanhToanNcc([], [], LUC_DOT))
        ok('10f. Không có đợt nào ⇒ câu rõ ràng, số 0 — không bỏ trống', rong.bangDotNcc === '(không có đợt thanh toán nào trong 30 ngày tới)' && rong.tongDotNcc === '0 đ' && rong.soDotNcc === '0' && rong.quaHanNcc === '0 đ', rong)
        // 31 ngày hạn liền nhau (hôm nay → hết kỳ) — quá trần ⇒ giữ đợt GẦN nhất, dòng cuối nói rõ phần còn lại
        const nhieu = Array.from({ length: 31 }, (_, i) => pd(`PN-N${i}`, 's1', 1_000_000 + i * 1_000, { dueDate: new Date(Date.parse('2026-12-02') + i * 86_400_000) }))
        const dai = gopDotThanhToanNcc([{ id: 's1', ten: 'Alpha Miền Nam', ma: 'NCC001' }], nhieu as any, LUC_DOT)
        const cat = soanBangDotNcc(dai, 1500)
        const m = /… và (\d+) đợt nữa đến (\d\d\/\d\d\/\d{4}): ([\d.]+) đ \((\d+) phiếu\)$/.exec(cat)
        const hien = cat.split('\n').filter(l => l.startsWith('• Đợt')).map(l => Number((/ - ([\d.]+) đ \(\d+ phiếu\)$/.exec(l)?.[1] || 'NaN').replace(/\./g, '')))
        ok('10g. 31 đợt: đủ cả 31 ngày trong kỳ', dai.dot.length === 31, dai.dot.length)
        ok('10h. Bảng dài không vượt trần, dòng cuối nói rõ số đợt / ngày cuối / tiền / phiếu', cat.length <= 1500 && !!m && m[2] === '01/01/2027', cat.slice(-160))
        ok('10i. Phần hiện + phần cắt = đúng tổng (không mất tiền khi cắt)', !!m && hien.reduce((t, x) => t + x, 0) + Number(m![3].replace(/\./g, '')) === dai.tong && hien.length + Number(m![1]) === 31, { hien: hien.length, m: m?.[0] })
        ok('10j. Giữ các đợt GẦN nhất (đợt 1 = hôm nay)', cat.startsWith('• Đợt 1: 02/12/2026 (Thứ Tư)'))
    }

    /* 11 — Gắn vào «Gửi định kỳ»: chỉ đọc phần mẫu dùng tới, cùng mọi lớp an toàn */
    {
        const chon = (ids: string[]) => ({ loai: 'chon' as const, groupIds: ids, chiKhachCoNo: false, noToiThieu: 0 })
        const a = giaSp({ phieu: PHIEU_DOT, zaloNhom: ZNHOM, quet: ZQUET, khach: KHACH })
        const s = await soanNguoiNhan(a.sp, { noiDung: MAU_DOT, doiTuong: chon(['2000000009']), doanhSo: null, congNoNcc: NHOM_A }, LUC_DOT)
        ok('11a. Tin chỉ có biến đợt: nhóm nội bộ chưa nối khách VẪN nhận', s.dong.length === 1 && s.boChuaNoi === 0, { n: s.dong.length, bo: s.boChuaNoi })
        ok('11b. Có đủ đợt trong biến của nhóm + trả về cho xem trước', s.dong[0]?.bien?.tongDotNcc === '3.850.000 đ' && s.dotNcc?.tong === 3_850_000, s.dong[0]?.bien)
        ok('11c. Tin chỉ có biến đợt KHÔNG đọc bảng công nợ (không đọc PO, congNoNcc = null)', a.st.docPo === 0 && s.congNoNcc == null, { po: a.st.docPo, c: s.congNoNcc })
        const b = giaSp({ phieu: PHIEU_DOT, quet: ZQUET })
        const s2 = await soanNguoiNhan(b.sp, { noiDung: MAU, doiTuong: chon(['2000000009']), doanhSo: null, congNoNcc: TAT_CA }, LUC_DOT)
        ok('11d. Tin chỉ có bảng công nợ KHÔNG dựng đợt (dotNcc = null)', s2.dotNcc == null && s2.congNoNcc != null)
        const c = giaSp({ phieu: PHIEU_DOT, quet: ZQUET })
        const s3 = await soanNguoiNhan(c.sp, { noiDung: `${MAU}\n${MAU_DOT}`, doiTuong: chon(['2000000009']), doanhSo: null, congNoNcc: TAT_CA }, LUC_DOT)
        ok('11e. Mẫu có cả hai ⇒ đủ cả hai, cùng một giờ chốt', !!s3.congNoNcc && !!s3.dotNcc && s3.dong[0]?.bien?.ngayChotNcc === '07:30 02/12/2026', s3.dong[0]?.bien?.ngayChotNcc)
        const r1 = docDuLieuLich({ ten: 'Theo đợt', noiDung: MAU_DOT, tanSuat: { loai: 'ngay', gio: '07:00' }, congNoNcc: { phamVi: 'nhom', nhomIds: ['gA'] }, doiTuong: { loai: 'tat_ca' } })
        ok('11f. Tin theo đợt + "tất cả nhóm đã nối khách" ⇒ lỗi (cùng chốt chặn)', typeof r1 === 'string' && /nội bộ/.test(r1), r1)
        const r2 = docDuLieuLich({ ten: 'Theo đợt', noiDung: MAU_DOT, tanSuat: { loai: 'ngay', gio: '07:00' }, congNoNcc: { phamVi: 'nhom', nhomIds: [] }, doiTuong: chon(['2000000009']) })
        ok('11g. Mẫu "gửi nhóm NCC" mà chưa chọn nhóm NCC ⇒ lỗi, không rơi về "mọi NCC"', typeof r2 === 'string', r2)
        const d = giaSp({ phieu: PHIEU_DOT, quet: ZQUET, docHong: true })
        let loi = ''
        try { await soanNguoiNhan(d.sp, { noiDung: MAU_DOT, doiTuong: chon(['2000000009']), doanhSo: null, congNoNcc: NHOM_A }, LUC_DOT) } catch (e: any) { loi = String(e?.message || e) }
        ok('11h. Đọc hỏng ⇒ ném lỗi (lượt bị bỏ + báo chuông), không gửi "0 đợt"', /mất kết nối/.test(loi), loi)
        const e = giaSp({ phieu: PHIEU_DOT, quet: ZQUET, kv: { enabled: true }, doiChieu: new Date('2026-11-29T00:00:00Z'), webhook: LUC_DOT })
        const kq = await chayLich(e.sp, lichNcc({ noiDung: MAU_DOT, congNoNcc: NHOM_A }), { bayGio: LUC_DOT })
        ok('11i. Tin theo đợt cũng qua cổng "số nợ còn mới" của KiotViet (bỏ lượt + báo chuông)', kq.boQua && e.st.dot.length === 0 && e.st.thongBao.length === 1, kq)
        const f = giaSp({ phieu: PHIEU_DOT, quet: ZQUET })
        const kq2 = await chayLich(f.sp, lichNcc({ noiDung: MAU_DOT, congNoNcc: NHOM_A }), { bayGio: LUC_DOT })
        const bien = f.st.dong[0]?.bien ? JSON.parse(f.st.dong[0].bien) : null
        ok('11j. Chạy lượt: một đợt gửi, biến có bảng đợt; kết quả lượt không lộ số tiền', !kq2.boQua && f.st.dot.length === 1 && /• Đợt 1: 05\/12\/2026/.test(bien?.bangDotNcc || '') && !kq2.ketQua.includes('3.850.000'), { kq2, bien })
        const route = fs.readFileSync(path.join(__dirname, '../src/routes/zalo.ts'), 'utf8')
        ok('11k. Xem trước: cảnh báo "nhóm khách" xét theo BIẾN NCC của mẫu (tin chỉ có đợt cũng được canh)', /const nhomNoiKhach = dungBienCongNoNcc\(d\.noiDung\) \?/.test(route))
        ok('11l. Xem trước trả các đợt + phần quá hạn / chưa hẹn / sau kỳ', /dotNcc: dot \? \{/.test(route) && /quaHan: dot\.quaHan, sauKy: dot\.sauKy, chuaHen: dot\.chuaHen/.test(route))
    }

    console.log(`\n${hong === 0 ? '✅' : '❌'} ${dat} đạt, ${hong} hỏng\n`)
    if (hong > 0) process.exitCode = 1
}

main().catch(e => { console.error('LỖI BỘ KIỂM:', e); process.exitCode = 1 })
