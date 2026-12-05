/**
 * Bộ kiểm: TRỪ LẠI TỒN BÁN ĐƯỢC ĐÃ CỘNG NHẦM CHO HÀNG HOÀN KHÔNG NGUYÊN VẸN (05/12/2026).
 * Chạy: npm run check:tru-ton-hoan-hong — sổ giả, không cần DB.
 *   - luật thuần lib/truTonHoanKhongNguyenVen: giờ VN, đọc dòng kho hư, phần còn phải trừ, quyết định vụ, giá vốn ghi lại;
 *   - chạy thử KHÔNG ghi gì; ghi thật đúng thẻ kho + tồn + nhật ký; chạy lại ra 0 việc (hội tụ);
 *   - giá vốn chỉ khi chủ shop chọn, đúng số REV-COGS- đã đảo, chạy lại không trùng, kỳ khoá sổ thì dừng trước khi ghi;
 *   - kho mẹ / đọc hỏng cài đặt ⇒ không trừ; trạm quay vừa ghi trong lúc chạy ⇒ không trừ; hỏng giữa chừng ⇒ không mồ côi;
 *   - lib/hangHoanHu: có thẻ trừ lại ⇒ món đã ra khỏi tồn bán được (không trừ lần hai); mã đơn trần vẫn tra trúng.
 */
import fs from 'fs'
import path from 'path'
import { LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN, hangVeTuGhiChu } from '../src/lib/donHoanTienSan'
import { DAU_NHAN_HOAN, DAU_VAO_KHO_HU } from '../src/lib/nhanHangHoan'
import { mocGioVN, cacLanNhan, docKhoHu, phanConPhaiTru, quyetDinhVu, giaVonGhiLai, TIEN_TO_GIA_VON_HONG, type DauVaoVu } from '../src/lib/truTonHoanKhongNguyenVen'
import { soatTruTonHoanKhongNguyenVen, type KetQuaTruTon } from '../src/services/truTonHoanKhongNguyenVen'
import { conTrongTonBanDuoc } from '../src/lib/hangHoanHu'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}

// ── Sổ giả ───────────────────────────────────────────────────────────────────
type Row = Record<string, any>
function chon(r: Row | undefined | null, select?: Record<string, any>) {
    if (!r) return null
    if (!select) return { ...r }
    const o: Row = {}
    for (const k of Object.keys(select)) if (select[k]) o[k] = r[k]
    return o
}
const khop = (r: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
    if (k === 'NOT') return !khop(r, v)
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        return Object.entries(v).every(([op, x]) => {
            const a = r[k]
            if (op === 'in') return (x as any[]).includes(a)
            if (op === 'startsWith') return String(a ?? '').startsWith(String(x))
            if (op === 'not') return a !== x
            if (op === 'gte') return a != null && new Date(a).getTime() >= new Date(x as any).getTime()
            throw new Error(`sổ giả chưa hiểu toán tử ${op}`)
        })
    }
    return (r[k] ?? null) === (v ?? null)
})

interface Kho {
    hang: Row[]; ws: Row[]; wh: Row[]; the: Row[]; tra: Row[]; don: Row[]; bt: Row[]; tx: Row[]; kiemKe: Row[]; nhatKy: Row[]
    khoa: Row | null; khoMeMa: string | null; caiDatHong: boolean
}
function soGia(db: Kho) {
    const ghi = { the: 0, bt: 0, nhatKy: 0, khoaHang: 0, chinhKho: [] as Array<{ productId: string; branchId: string | null; sl: number; lyDo?: string }> }
    const sp: any = {
        storeSettings: {
            findFirst: async () => { if (db.caiDatHong) throw new Error('mất kết nối'); return { khoMeMa: db.khoMeMa } },
        },
        returnOrder: { findMany: async ({ where, select }: any) => db.tra.filter(r => khop(r, where)).map(r => chon(r, select)) },
        onlineOrder: {
            findMany: async ({ where, select }: any) => db.don.filter(r => khop(r, where)).map(r => chon(r, select)),
            findFirst: async ({ where, select }: any) => chon(db.don.find(r => khop(r, where)), select),
        },
        inventoryTransaction: {
            findMany: async ({ where, select }: any) => db.the.filter(r => khop(r, where)).map(r => chon(r, select)),
            create: async ({ data }: any) => { db.the.push({ ...data, createdAt: new Date('2026-12-05T14:00:00Z') }); ghi.the++; return data },
        },
        product: {
            findMany: async ({ where, select }: any) => db.hang.filter(r => khop(r, where)).map(r => chon(r, select)),
            findUnique: async ({ where, select }: any) => chon(db.hang.find(r => r.id === where.id), select),
        },
        warehouse: { findMany: async ({ where, select }: any) => db.wh.filter(r => khop(r, where)).map(r => chon(r, select)) },
        warehouseStock: { findMany: async ({ where, select }: any) => db.ws.filter(r => khop(r, where)).map(r => chon(r, select)) },
        inventoryCount: {
            findMany: async ({ where, select }: any) => db.kiemKe.filter(r => khop(r, where)).map(r => ({
                code: r.code, finalizedAt: r.finalizedAt,
                items: (r.items || []).filter((i: Row) => khop(i, select.items.where)).map((i: Row) => chon(i, select.items.select)),
            })),
        },
        journalEntry: {
            findMany: async ({ where, select }: any) => db.bt.filter(r => khop(r, where)).map(r => chon(r, select)),
            create: async ({ data }: any) => {
                if (db.bt.some(r => r.reference === data.reference)) throw Object.assign(new Error('trùng'), { code: 'P2002' })
                db.bt.push({ ...data }); ghi.bt++
                return data
            },
        },
        transaction: { findMany: async ({ where, select }: any) => db.tx.filter(r => khop(r, where)).map(r => chon(r, select)) },
        auditLog: { create: async ({ data }: any) => { db.nhatKy.push(data); ghi.nhatKy++; return data } },
        periodLock: { findFirst: async () => db.khoa },
        $queryRawUnsafe: async (sql: string, ...p: any[]) => {
            if (/FROM "Product" WHERE id = \$1 FOR UPDATE/.test(sql)) { ghi.khoaHang++; return [{ id: p[0] }] }
            throw new Error(`sổ giả: SQL lạ ${sql}`)
        },
        // Giao dịch giả: hỏng giữa chừng thì sổ về như trước (như Postgres)
        $transaction: async (fn: any) => {
            const anh = structuredClone({ hang: db.hang, ws: db.ws, the: db.the, nhatKy: db.nhatKy, bt: db.bt })
            try { return await fn(sp) } catch (e) { Object.assign(db, anh); throw e }
        },
    }
    // adjustSellableStock giả: Product.stock và kho chính cùng một lượng
    const chinhKho = async (_c: any, productId: string, branchId: string | null | undefined, delta: number, lyDo?: string) => {
        if (chinhKhoHong.has(productId)) throw new Error('kho chính hỏng')
        ghi.chinhKho.push({ productId, branchId: branchId ?? null, sl: delta, lyDo })
        const h = db.hang.find(r => r.id === productId)
        if (h) h.stock += delta
        const w = db.ws.find(r => r.productId === productId && r.warehouseId === 'WH-MAIN')
        if (w) w.quantity += delta
        else db.ws.push({ productId, warehouseId: 'WH-MAIN', quantity: delta })
    }
    return { sp, ghi, chinhKho, db }
}
const chinhKhoHong = new Set<string>()

// ── Dữ liệu mẫu ──────────────────────────────────────────────────────────────
const NHAN = (gio: string, tinhTrang: string) => `${DAU_NHAN_HOAN} ${gio} — ${tinhTrang} — video https://drive/x — kho@shop.vn`
const HOAN = new Date('2026-11-01T10:00:00Z')
const sau = (d: Date, giay: number) => new Date(d.getTime() + giay * 1000)
const HOM_NAY = '2026-12-05'

function mau(): Kho {
    const hang = [
        { id: 'P1', sku: 'A', name: 'Hàng A', stock: 10, costPrice: 100, mergedIntoId: null },
        { id: 'P2', sku: 'B', name: 'Hàng B', stock: 5, costPrice: 200, mergedIntoId: null },
        { id: 'P3', sku: 'C', name: 'Hàng C', stock: 3, costPrice: 50, mergedIntoId: null },
        { id: 'P4', sku: 'D', name: 'Hàng D', stock: 7, costPrice: 80, mergedIntoId: null },
        { id: 'P5', sku: 'E', name: 'Hàng E', stock: 4, costPrice: 0, mergedIntoId: null },
        { id: 'P6', sku: 'F', name: 'Hàng F', stock: 0, costPrice: 10, mergedIntoId: 'P1' },
    ]
    // P1 lệch sẵn kho chính −1 (lệch cũ, KHÔNG phải việc của công cụ — phải giữ nguyên)
    const ws = hang.map(h => ({ productId: h.id, warehouseId: 'WH-MAIN', quantity: h.stock + (h.id === 'P1' ? 1 : 0) }))
    const db: Kho = {
        hang, ws, wh: [{ id: 'WH-MAIN', type: 'main' }, { id: 'WH-HU', type: 'damaged' }],
        the: [], tra: [], don: [], bt: [], tx: [], kiemKe: [], nhatKy: [], khoa: null, khoMeMa: null, caiDatHong: false,
    }
    const theCong = (ma: string, productId: string, sl: number, luc = sau(HOAN, 5)) => db.the.push({
        type: 'in', productId, productSku: hang.find(h => h.id === productId)!.sku, productName: 'x', quantity: sl,
        reason: LY_DO_HOAN_KHO, note: 'Hoàn tiền TikTok - phiếu x', referenceId: `ONLINE-${ma}`, createdAt: luc,
    })
    const theBan = (ma: string, productId: string, sl: number) => db.the.push({
        type: 'out', productId, productSku: hang.find(h => h.id === productId)!.sku, productName: 'x', quantity: -sl,
        reason: 'Bán hàng online', referenceId: `ONLINE-${ma}`, createdAt: new Date('2026-10-28T03:00:00Z'),
    })
    const giaVon = (ma: string, so: number) => db.bt.push(
        { reference: `COGS-ONLINE-${ma}`, amount: so }, { reference: `REV-COGS-ONLINE-${ma}`, amount: so })
    const phieu = (code: string, goc: string, notes: string, items: Row[], status = 'refunded', hoan: Date | null = HOAN) =>
        db.tra.push({ id: `id-${code}`, code, originalInvoice: goc, status, refundedAt: hoan, notes, items })
    const mon = (productId: string, quantity: number) => ({ productId, sku: hang.find(h => h.id === productId)!.sku, productName: 'x', quantity })

    // V1 — trừ: mã đơn TRẦN trên phiếu trả, đơn đã dọn
    phieu('RTN-TT-101', '101', NHAN('17:00 01/11/2026', 'Vỡ hư hỏng'), [mon('P1', 1)])
    theBan('TIK-101', 'P1', 1); theCong('TIK-101', 'P1', 1); giaVon('TIK-101', 100.5)
    db.tx.push({ receiptNumber: 'ONLINE-TIK-101', status: 'voided' })
    // V2 — nguyên vẹn ⇒ không phải ứng viên
    phieu('RTN-TT-102', '102', NHAN('17:00 01/11/2026', 'Nguyên vẹn'), [mon('P1', 1)]); theCong('TIK-102', 'P1', 1)
    // V3 — trạm quay chưa ghi ⇒ không phải ứng viên
    phieu('RTN-TT-103', '103', '', [mon('P1', 1)]); theCong('TIK-103', 'P1', 1)
    // V4 — đã vào kho hư và ĐÃ trừ tồn bán được lúc đó ⇒ xong
    phieu('RTN-TT-104', '104', `${NHAN('17:00 01/11/2026', 'Vỡ hư hỏng')}\n${DAU_VAO_KHO_HU} 09:15 03/11/2026 — 1×B (trừ tồn bán được) — khiếu nại thắng`, [mon('P2', 1)])
    theCong('TIK-104', 'P2', 1); giaVon('TIK-104', 200)
    // V5 — vào kho hư mẹ TRƯỚC lúc hoàn ('ngoai', không trừ tồn bán được) ⇒ phần cộng lúc hoàn là hàng ma ⇒ trừ
    phieu('RTN-TT-105', 'TIK-105', `${NHAN('09:30 12/11/2026', 'Đã qua sử dụng')}\n${DAU_VAO_KHO_HU} 09:15 03/11/2026 — 1×C → Kho Hư Hỏng ME-01 (kho mẹ) — khiếu nại thắng (TikTok)`, [mon('P3', 1)], 'refunded', new Date('2026-11-11T03:00:00Z'))
    theCong('TIK-105', 'P3', 1, new Date('2026-11-11T03:00:04Z')); giaVon('TIK-105', 50)
    // V6 — đã có thẻ điều chỉnh tồn sau lúc cộng ⇒ bỏ qua
    phieu('RTN-TT-106', '106', NHAN('17:00 01/11/2026', 'Hư vỏ hộp'), [mon('P4', 1)]); theCong('TIK-106', 'P4', 1)
    db.the.push({ type: 'adjustment', productId: 'P4', productSku: 'D', productName: 'x', quantity: -2, reason: 'Kiểm kho tay', referenceId: 'KK-1', createdAt: new Date('2026-11-20T03:00:00Z') })
    // V7 — vụ trả chưa hoàn tiền ⇒ ngoài phạm vi
    phieu('RTN-TT-107', '107', NHAN('17:00 01/11/2026', 'Vỡ hư hỏng'), [mon('P1', 1)], 'approved', null); theCong('TIK-107', 'P1', 1)
    // V8 — đã có thẻ kho theo mã phiếu trả (nhập lại tay) ⇒ bỏ qua
    phieu('RTN-TT-108', '108', NHAN('17:00 01/11/2026', 'Vỡ hư hỏng'), [mon('P1', 1)]); theCong('TIK-108', 'P1', 1)
    db.the.push({ type: 'in', productId: 'P1', productSku: 'A', productName: 'x', quantity: 1, reason: 'Nhập lại kho hàng trả RTN-TT-108 (108)', referenceId: 'RTN-TT-108', createdAt: new Date('2026-11-05T03:00:00Z') })
    // V9 — đơn 2×A + 1×E, phiếu trả 1×A + 1×E: trừ 1 A (1 A cộng vượt — chỉ báo) + 1 E; E giá vốn 0
    phieu('RTN-TT-109', '109', NHAN('17:00 01/11/2026', 'Thiếu phụ kiện'), [mon('P1', 1), mon('P5', 1)])
    theCong('TIK-109', 'P1', 2); theCong('TIK-109', 'P5', 1); giaVon('TIK-109', 200)
    // V10 — chuyển kho hư dở dang ⇒ bỏ qua
    phieu('RTN-TT-110', '110', `${NHAN('17:00 01/11/2026', 'Vỡ hư hỏng')}\n${DAU_VAO_KHO_HU} (đang chuyển)`, [mon('P1', 1)]); theCong('TIK-110', 'P1', 1)
    // V11 — hai phiếu trả cùng đơn, một nguyên vẹn một vỡ ⇒ bỏ qua
    phieu('RTN-TT-111A', '111', NHAN('17:00 01/11/2026', 'Nguyên vẹn'), [mon('P1', 1)])
    phieu('RTN-TT-111B', '111', NHAN('17:05 01/11/2026', 'Vỡ hư hỏng'), [mon('P1', 1)]); theCong('TIK-111', 'P1', 2)
    // V12 — Shopee: không thuộc lượt TikTok
    phieu('RTN-SH-112', '112', NHAN('17:00 01/11/2026', 'Vỡ hư hỏng'), [mon('P1', 1)]); theCong('SPE-112', 'P1', 1); giaVon('SPE-112', 100)
    // V13 — hư mà không có thẻ cộng (đường mới) ⇒ không có gì để trừ
    phieu('RTN-TT-113', '113', NHAN('17:00 01/11/2026', 'Vỡ hư hỏng'), [mon('P1', 1)])
    // V14 — mặt hàng đã gộp ⇒ bỏ qua cả vụ
    phieu('RTN-TT-114', '114', NHAN('17:00 01/11/2026', 'Vỡ hư hỏng'), [mon('P6', 1)]); theCong('TIK-114', 'P6', 1)
    // V15 — dòng nhận nằm ở ghi chú nội bộ của ĐƠN còn trong bảng
    phieu('RTN-TT-115', 'TIK-115', '', [mon('P1', 1)]); theCong('TIK-115', 'P1', 1); giaVon('TIK-115', 100)
    db.don.push({ orderNumber: 'TIK-115', internalNote: `Ghi chú khác\n${NHAN('18:00 01/11/2026', 'Tráo hàng')}` })
    return db
}

const vuCua = (kq: KetQuaTruTon, ma: string) => kq.vu.find(v => v.maDon === ma)
const lech = (db: Kho) => Object.fromEntries(db.hang.map(h => [h.id, h.stock - db.ws.filter(w => w.productId === h.id && w.warehouseId === 'WH-MAIN').reduce((s, w) => s + w.quantity, 0)]))

async function main() {
    console.log('\n[1] Luật thuần')
    ok('giờ trạm quay (giờ VN) ⇒ mốc UTC', mocGioVN('17:00 01/11/2026')?.toISOString() === '2026-11-01T10:00:00.000Z' && mocGioVN('không có giờ') === null)
    const nhan = cacLanNhan([`${NHAN('17:00 01/11/2026', 'Vỡ hư hỏng')}\n${NHAN('17:10 01/11/2026', 'Vỡ hư hỏng')}`, null, NHAN('08:00 02/11/2026', 'Nguyên vẹn')])
    ok('đọc MỌI lần nhận (quét hai lần vẫn thấy cả hai)', nhan.length === 3 && nhan[0].tinhTrang === 'Vỡ hư hỏng' && !nhan[0].nguyenVen && nhan[2].nguyenVen && nhan[1].moc === '2026-11-01T10:10:00.000Z', nhan)
    const k1 = docKhoHu([`x\n${DAU_VAO_KHO_HU} 09:15 03/11/2026 — 1×MA-01 (trừ tồn bán được), 2×AB-1, 3×MA-01 (trừ tồn bán được) — khiếu nại thắng`])
    ok('dòng kho hư: chỉ món "(trừ tồn bán được)" mới là đã trừ tồn bán được', k1.coDong && k1.tuKho.get('MA-01') === 4 && !k1.tuKho.has('AB-1') && !k1.dangDo && !k1.khongRo, [...k1.tuKho])
    const k2 = docKhoHu([`${DAU_VAO_KHO_HU} 09:15 03/11/2026 — 1×MA-01 (trừ tồn bán được) → Kho Hư Hỏng ME-01 (kho mẹ) — khiếu nại thắng (TikTok)`])
    ok('dòng kho hư kho mẹ (có mũi tên) vẫn đọc đúng món', k2.tuKho.get('MA-01') === 1)
    ok('dấu tạm "(đang chuyển…)" ⇒ dở dang', docKhoHu([`${DAU_VAO_KHO_HU} (đang chuyển sang kho mẹ ME-01)`]).dangDo)
    ok('món đã trừ mà không đọc ra số × mã ⇒ không rõ', docKhoHu([`${DAU_VAO_KHO_HU} 09:15 03/11/2026 — vài món (trừ tồn bán được) — x`]).khongRo)
    ok('phần còn phải trừ = min(cộng, phiếu trả) − đã trừ lại − đã trừ lúc vào kho hư',
        phanConPhaiTru({ cong: 1, daTruLai: 0, daTruKhoHu: 0, slTra: 1 }).seTru === 1
        && phanConPhaiTru({ cong: 2, daTruLai: 0, daTruKhoHu: 0, slTra: 1 }).seTru === 1 && phanConPhaiTru({ cong: 2, daTruLai: 0, daTruKhoHu: 0, slTra: 1 }).congVuotPhieuTra === 1
        && phanConPhaiTru({ cong: 1, daTruLai: 1, daTruKhoHu: 0, slTra: 1 }).seTru === 0
        && phanConPhaiTru({ cong: 1, daTruLai: 0, daTruKhoHu: 1, slTra: 1 }).seTru === 0
        && phanConPhaiTru({ cong: 1, daTruLai: 0, daTruKhoHu: 0, slTra: 3 }).seTru === 1
        && phanConPhaiTru({ cong: 2, daTruLai: 0, daTruKhoHu: 0, slTra: null }).seTru === 0 && phanConPhaiTru({ cong: 2, daTruLai: 0, daTruKhoHu: 0, slTra: null }).congVuotPhieuTra === 2)
    const goc: DauVaoVu = { dungKhoMe: false, trangThaiTra: ['refunded'], nguyenVenTheoPhieu: [false], khoHu: { dangDo: false, khongRo: false }, theTheoPhieuTra: [], chinhSauDo: [], dongBoQua: [], tongSeTru: 1 }
    ok('quyết định: đủ điều kiện ⇒ trừ', quyetDinhVu(goc).hanhDong === 'tru')
    ok('quyết định: kho mẹ / chưa hoàn tiền / dở dang / không rõ / lẫn tình trạng / thẻ theo phiếu trả / chỉnh tồn sau / dòng bỏ qua ⇒ bỏ qua',
        [{ dungKhoMe: true }, { trangThaiTra: ['approved'] }, { khoHu: { dangDo: true, khongRo: false } }, { khoHu: { dangDo: false, khongRo: true } },
            { nguyenVenTheoPhieu: [true, false, null] }, { theTheoPhieuTra: ['RTN-TT-1'] }, { chinhSauDo: ['A: kiểm kê KK-1'] }, { dongBoQua: ['F: đã gộp'] }]
            .every(d => quyetDinhVu({ ...goc, ...d } as DauVaoVu).hanhDong === 'bo-qua'))
    ok('quyết định: không còn gì phải trừ ⇒ xong', quyetDinhVu({ ...goc, tongSeTru: 0 }).hanhDong === 'xong')
    ok('giá vốn ghi lại: trừ đủ ⇒ ĐÚNG số đã đảo (cả phần lẻ)', giaVonGhiLai({ revCogs: 100.5, daTru: [{ sl: 1, giaVon: 100 }], daCong: [{ sl: 1, giaVon: 100 }] }) === 100.5)
    ok('giá vốn ghi lại: trừ một phần ⇒ chia theo số lượng × giá vốn (món giá vốn 0 không gánh)',
        giaVonGhiLai({ revCogs: 200, daTru: [{ sl: 1, giaVon: 100 }, { sl: 1, giaVon: 0 }], daCong: [{ sl: 2, giaVon: 100 }, { sl: 1, giaVon: 0 }] }) === 100)
    ok('giá vốn ghi lại: không món nào có giá vốn ⇒ chia theo số lượng', giaVonGhiLai({ revCogs: 90, daTru: [{ sl: 1, giaVon: null }], daCong: [{ sl: 3, giaVon: null }] }) === 30)
    ok('giá vốn ghi lại: chưa từng đảo giá vốn (không REV-COGS-) ⇒ 0', giaVonGhiLai({ revCogs: null, daTru: [{ sl: 1, giaVon: 100 }], daCong: [{ sl: 1, giaVon: 100 }] }) === 0)
    ok('tiền tố bút toán giá vốn KHÔNG mở đầu bằng COGS- (dọn bút toán tự sinh không quét nhầm)', !TIEN_TO_GIA_VON_HONG.startsWith('COGS-') && TIEN_TO_GIA_VON_HONG === 'GVHONG-')
    ok('lý do thẻ trừ lại khác hẳn lý do thẻ cộng', LY_DO_TRU_LAI_HOAN !== LY_DO_HOAN_KHO && !LY_DO_TRU_LAI_HOAN.includes(LY_DO_HOAN_KHO))

    console.log('\n[2] Chạy thử — KHÔNG ghi gì')
    {
        const g = soGia(mau())
        const truoc = JSON.stringify(g.db)
        const kq = await soatTruTonHoanKhongNguyenVen(g.sp, { homNay: HOM_NAY }, { chinhKho: g.chinhKho })
        ok('sổ y nguyên, không thẻ kho / bút toán / nhật ký / khoá hàng / chỉnh kho', JSON.stringify(g.db) === truoc && g.ghi.the === 0 && g.ghi.bt === 0 && g.ghi.nhatKy === 0 && g.ghi.khoaHang === 0 && g.ghi.chinhKho.length === 0)
        ok('chế độ CHẠY THỬ, mặc định TikTok, không ghi giá vốn', kq.cheDo === 'CHẠY THỬ' && kq.san === 'tiktok' && !kq.ghiGiaVon && kq.dungKhoMe === false)
        ok('đếm: 15 phiếu TikTok (vụ 111 có hai phiếu), 12 vụ hư, 1 vụ không có thẻ cộng, 11 vụ đã cộng',
            kq.tong.phieuTraSan === 15 && kq.tong.vuKhongNguyenVen === 12 && kq.tong.vuKhongTheCong === 1 && kq.tong.vuDaCong === 11, kq.tong)
        ok('nguyên vẹn / chưa nhận / Shopee không lọt vào danh sách', !vuCua(kq, 'TIK-102') && !vuCua(kq, 'TIK-103') && !vuCua(kq, 'SPE-112') && !vuCua(kq, 'TIK-113'))
        const hd = Object.fromEntries(kq.vu.map(v => [v.maDon, v.hanhDong]))
        ok('hành động từng vụ', JSON.stringify(hd) === JSON.stringify({
            'TIK-101': 'tru', 'TIK-104': 'xong', 'TIK-105': 'tru', 'TIK-106': 'bo-qua', 'TIK-107': 'bo-qua', 'TIK-108': 'bo-qua',
            'TIK-109': 'tru', 'TIK-110': 'bo-qua', 'TIK-111': 'bo-qua', 'TIK-114': 'bo-qua', 'TIK-115': 'tru',
        }), hd)
        ok('tổng: 4 vụ trừ, 5 cái, 6 bỏ qua, 1 xong', kq.tong.vuSeTru === 4 && kq.tong.caiSeTru === 5 && kq.tong.vuBoQua === 6 && kq.tong.vuXong === 1, kq.tong)
        const v1 = vuCua(kq, 'TIK-101')!
        ok('vụ in đủ: phiếu trả + lúc hoàn tiền, dòng nhận + mốc, thẻ cộng, phiếu bán, tồn hiện tại',
            v1.phieuTra[0].code === 'RTN-TT-101' && v1.phieuTra[0].hoanTienLuc === HOAN.toISOString() && v1.nhanHang.length === 1
            && v1.nhanHang[0].moc === '2026-11-01T10:00:00.000Z' && v1.nhanTruocHoan === true && v1.theCong.length === 1 && v1.theCong[0].sl === 1
            && v1.phieuBan === 'voided' && v1.dong[0].tonHienTai === 10 && v1.dong[0].khoChinh === 11 && v1.dong[0].seTru === 1, v1)
        ok('thẻ xuất lúc bán của đơn được liệt kê (thiếu = lúc bán có thể chưa trừ — báo riêng)', v1.theXuatBan.length === 1 && v1.theXuatBan[0].sl === -1 && v1.theXuatBan[0].lyDo === 'Bán hàng online' && vuCua(kq, 'TIK-105')!.theXuatBan.length === 0)
        ok('nhận hàng SAU lúc hoàn tiền ⇒ nhanTruocHoan = false', vuCua(kq, 'TIK-105')!.nhanTruocHoan === false)
        ok('vào kho hư "ngoai" TRƯỚC lúc hoàn ⇒ vẫn trừ phần cộng lúc hoàn', vuCua(kq, 'TIK-105')!.dong[0].daTruKhoHu === 0 && vuCua(kq, 'TIK-105')!.dong[0].seTru === 1 && vuCua(kq, 'TIK-105')!.khoHu.length === 1)
        ok('vào kho hư đã trừ tồn bán được ⇒ không trừ lần hai', vuCua(kq, 'TIK-104')!.dong[0].daTruKhoHu === 1 && vuCua(kq, 'TIK-104')!.dong[0].seTru === 0)
        const v9 = vuCua(kq, 'TIK-109')!
        ok('phần cộng vượt phiếu trả chỉ báo, không trừ', v9.dong.find(d => d.sku === 'A')!.seTru === 1 && v9.dong.find(d => d.sku === 'A')!.congVuotPhieuTra === 1 && v9.dong.find(d => d.sku === 'E')!.seTru === 1)
        ok('bỏ qua có lý do: chỉnh tồn sau / chưa hoàn tiền / thẻ theo phiếu trả / dở dang / lẫn tình trạng / đã gộp',
            /điều chỉnh|kiểm kê/.test(vuCua(kq, 'TIK-106')!.lyDo) && vuCua(kq, 'TIK-106')!.chinhSauDo.length === 1
            && /chưa hoàn tiền/.test(vuCua(kq, 'TIK-107')!.lyDo) && /RTN-TT-108/.test(vuCua(kq, 'TIK-108')!.lyDo)
            && /đang chuyển/.test(vuCua(kq, 'TIK-110')!.lyDo) && /tình trạng khác nhau/.test(vuCua(kq, 'TIK-111')!.lyDo)
            && /gộp/.test(vuCua(kq, 'TIK-114')!.lyDo) && vuCua(kq, 'TIK-114')!.dong.every(d => d.seTru === 0))
        ok('vụ bỏ qua không tính vào phần sẽ trừ', ['TIK-106', 'TIK-107', 'TIK-108', 'TIK-110', 'TIK-111', 'TIK-114'].every(m => vuCua(kq, m)!.dong.every(d => d.seTru === 0)))
        ok('dòng nhận ở ghi chú nội bộ của đơn cũng được đọc', vuCua(kq, 'TIK-115')!.hanhDong === 'tru' && vuCua(kq, 'TIK-115')!.nhanHang[0].tinhTrang === 'Tráo hàng')
        const p1 = kq.theoMa.find(m => m.sku === 'A')!
        ok('tổng theo mã: A trừ 3, tồn 10 → 7, lệch kho chính cũ (−1) báo đúng', p1.seTru === 3 && p1.tonHienTai === 10 && p1.tonSau === 7 && p1.khoChinh === 11 && p1.lechKhoChinh === -1, p1)
        ok('tổng theo mã chỉ gồm mã sẽ trừ (A, C, E)', kq.theoMa.map(m => m.sku).sort().join() === 'A,C,E')
        ok('giá vốn NẾU ghi: 100,5 + 50 + 100 + 100 = 350,5; vụ đã vào kho hư 0; chạy thử không ghi', kq.tong.giaVonNeuGhi === 350.5 && vuCua(kq, 'TIK-104')!.giaVon.neuGhi === 0 && kq.tong.giaVonSeGhi === 0, kq.tong)
        const kqLoc = await soatTruTonHoanKhongNguyenVen(g.sp, { homNay: HOM_NAY, ma: ['TIK-101'] }, { chinhKho: g.chinhKho })
        const kqLoc2 = await soatTruTonHoanKhongNguyenVen(g.sp, { homNay: HOM_NAY, ma: ['RTN-TT-105'] }, { chinhKho: g.chinhKho })
        ok('lọc theo mã đơn hoặc mã phiếu trả', kqLoc.vu.length === 1 && kqLoc.vu[0].maDon === 'TIK-101' && kqLoc2.vu.length === 1 && kqLoc2.vu[0].maDon === 'TIK-105')
        const kqSh = await soatTruTonHoanKhongNguyenVen(g.sp, { homNay: HOM_NAY, san: 'shopee' }, { chinhKho: g.chinhKho })
        ok('lượt Shopee chỉ thấy vụ Shopee', kqSh.san === 'shopee' && kqSh.vu.length === 1 && kqSh.vu[0].maDon === 'SPE-112' && kqSh.vu[0].hanhDong === 'tru')
    }

    console.log('\n[2b] Phiếu bị từ chối cùng đơn; tổng giá vốn làm tròn')
    {
        const db: Kho = {
            hang: [{ id: 'P7', sku: 'G', name: 'Hàng G', stock: 9, costPrice: 30, mergedIntoId: null }, { id: 'P8', sku: 'H', name: 'Hàng H', stock: 9, costPrice: 30, mergedIntoId: null }],
            ws: [{ productId: 'P7', warehouseId: 'WH-MAIN', quantity: 9 }, { productId: 'P8', warehouseId: 'WH-MAIN', quantity: 9 }], wh: [{ id: 'WH-MAIN', type: 'main' }],
            the: [], tra: [], don: [], bt: [], tx: [], kiemKe: [], nhatKy: [], khoa: null, khoMeMa: null, caiDatHong: false,
        }
        db.tra.push({ id: 'a', code: 'RTN-TT-201', originalInvoice: '201', status: 'rejected', refundedAt: null, notes: NHAN('10:00 02/11/2026', 'Vỡ hư hỏng'), items: [{ productId: 'P7', sku: 'G', productName: 'x', quantity: 1 }] })
        db.tra.push({ id: 'b', code: 'RTN-TT-202', originalInvoice: '201', status: 'refunded', refundedAt: HOAN, notes: '', items: [{ productId: 'P7', sku: 'G', productName: 'x', quantity: 1 }] })
        db.the.push({ type: 'in', productId: 'P7', productSku: 'G', productName: 'x', quantity: 2, reason: LY_DO_HOAN_KHO, referenceId: 'ONLINE-TIK-201', createdAt: sau(HOAN, 3) })
        db.tra.push({ id: 'c', code: 'RTN-TT-203', originalInvoice: '203', status: 'refunded', refundedAt: HOAN, notes: NHAN('10:00 02/11/2026', 'Vỡ hư hỏng'), items: [{ productId: 'P8', sku: 'H', productName: 'x', quantity: 1 }] })
        db.the.push({ type: 'in', productId: 'P8', productSku: 'H', productName: 'x', quantity: 1, reason: LY_DO_HOAN_KHO, referenceId: 'ONLINE-TIK-203', createdAt: sau(HOAN, 3) })
        db.tra.push({ id: 'e', code: 'RTN-TT-205', originalInvoice: '205', status: 'refunded', refundedAt: HOAN, notes: NHAN('10:00 02/11/2026', 'Đã qua sử dụng'), items: [{ productId: 'P8', sku: 'H', productName: 'x', quantity: 1 }] })
        db.the.push({ type: 'in', productId: 'P8', productSku: 'H', productName: 'x', quantity: 1, reason: LY_DO_HOAN_KHO, referenceId: 'ONLINE-TIK-205', createdAt: sau(HOAN, 3) })
        db.bt.push({ reference: 'REV-COGS-ONLINE-TIK-201', amount: 100 }, { reference: 'REV-COGS-ONLINE-TIK-203', amount: 0.2 }, { reference: 'REV-COGS-ONLINE-TIK-205', amount: 0.1 })
        const g = soGia(db)
        const kq = await soatTruTonHoanKhongNguyenVen(g.sp, { homNay: HOM_NAY }, { chinhKho: g.chinhKho })
        const d = kq.vu.find(v => v.maDon === 'TIK-201')?.dong[0]
        ok('phiếu bị từ chối cùng đơn KHÔNG tính là hàng đã về: cộng 2, phiếu đã hoàn 1 ⇒ trừ 1, vượt 1', !!d && d.slTra === 1 && d.seTru === 1 && d.congVuotPhieuTra === 1, d)
        ok('giá vốn: trừ một nửa ⇒ nửa số đã đảo; tổng làm tròn (50 + 0,2 + 0,1 không ra đuôi số thực)', kq.vu.find(v => v.maDon === 'TIK-201')!.giaVon.neuGhi === 50 && kq.tong.giaVonNeuGhi === 50.3, kq.tong.giaVonNeuGhi)
    }

    console.log('\n[3] Ghi thật (không ghi giá vốn) ⇒ chạy lại ra 0 ⇒ ghi giá vốn sau')
    {
        const g = soGia(mau())
        const lechTruoc = lech(g.db)
        const kq = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: false, homNay: HOM_NAY, duyet: 'chủ shop duyệt 05/12' }, { chinhKho: g.chinhKho })
        ok('GHI THẬT: trừ đủ 5 cái, không lỗi', kq.cheDo === 'GHI THẬT' && kq.tong.daTru === 5 && kq.tong.loi === 0, kq.tong)
        const moi = g.db.the.filter(t => t.reason === LY_DO_TRU_LAI_HOAN)
        ok('5 thẻ kho trừ lại: xuất, số âm, cùng ref ONLINE-<mã> với thẻ cộng, referenceType sale, Hệ thống',
            moi.length === 5 && moi.every(t => t.type === 'out' && t.quantity < 0 && t.referenceType === 'sale' && t.userName === 'Hệ thống' && t.transactionDate instanceof Date)
            && moi.filter(t => t.referenceId === 'ONLINE-TIK-101').length === 1 && moi.filter(t => t.referenceId === 'ONLINE-TIK-109').length === 2, moi)
        const t101 = moi.find(t => t.referenceId === 'ONLINE-TIK-101')!
        ok('ghi chú thẻ kho nói phiếu trả, tình trạng, ngày hoàn, người duyệt', /RTN-TT-101/.test(t101.note) && /Vỡ hư hỏng/.test(t101.note) && /2026-11-01/.test(t101.note) && /chủ shop duyệt 05\/12/.test(t101.note), t101.note)
        ok('mỗi dòng khoá hàng (FOR UPDATE) trong giao dịch', g.ghi.khoaHang === 5)
        ok('chỉnh kho qua adjustSellableStock: chi nhánh null (kho chính chi nhánh chính), đúng số âm',
            g.ghi.chinhKho.length === 5 && g.ghi.chinhKho.every(c => c.branchId === null && c.sl === -1))
        ok('tồn bán được: A 10 → 7, C 3 → 2, E 4 → 3; mã khác không đụng', g.db.hang.find(h => h.id === 'P1')!.stock === 7 && g.db.hang.find(h => h.id === 'P3')!.stock === 2
            && g.db.hang.find(h => h.id === 'P5')!.stock === 3 && g.db.hang.find(h => h.id === 'P2')!.stock === 5 && g.db.hang.find(h => h.id === 'P4')!.stock === 7)
        ok('Product.stock − kho chính GIỮ NGUYÊN mọi mã (lệch cũ không đổi, không sinh lệch mới)', JSON.stringify(lech(g.db)) === JSON.stringify(lechTruoc), [lechTruoc, lech(g.db)])
        ok('nhật ký từng dòng: tồn trước / sau, người duyệt', g.db.nhatKy.length === 5 && g.db.nhatKy.every(n => n.action === 'tru-ton-hoan-khong-nguyen-ven' && n.entity === 'Product')
            && JSON.parse(g.db.nhatKy[0].details).tonTruoc === 10 && JSON.parse(g.db.nhatKy[0].details).tonSau === 9 && JSON.parse(g.db.nhatKy[0].details).duyet === 'chủ shop duyệt 05/12')
        ok('không ghi giá vốn khi chủ shop không chọn', g.ghi.bt === 0 && !g.db.bt.some(b => String(b.reference).startsWith(TIEN_TO_GIA_VON_HONG)))
        ok('vụ bỏ qua / xong không bị đụng', !g.db.the.some(t => t.reason === LY_DO_TRU_LAI_HOAN && ['ONLINE-TIK-104', 'ONLINE-TIK-106', 'ONLINE-TIK-107', 'ONLINE-TIK-108', 'ONLINE-TIK-110', 'ONLINE-TIK-111', 'ONLINE-TIK-114'].includes(t.referenceId)))

        const lai = await soatTruTonHoanKhongNguyenVen(g.sp, { homNay: HOM_NAY }, { chinhKho: g.chinhKho })
        ok('HỘI TỤ: chạy thử lại ⇒ 0 vụ trừ, 0 cái; 4 vụ vừa trừ thành xong', lai.tong.vuSeTru === 0 && lai.tong.caiSeTru === 0 && lai.tong.vuXong === 5
            && ['TIK-101', 'TIK-105', 'TIK-109', 'TIK-115'].every(m => vuCua(lai, m)!.hanhDong === 'xong' && vuCua(lai, m)!.dong.some(d => d.daTruLai > 0)), lai.tong)
        ok('thẻ trừ lại KHÔNG bị kể là thẻ xuất lúc bán', vuCua(lai, 'TIK-101')!.theXuatBan.length === 1 && vuCua(lai, 'TIK-105')!.theXuatBan.length === 0)
        const theTruoc = g.db.the.length
        const lai2 = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: false, homNay: HOM_NAY, duyet: 'lần 2' }, { chinhKho: g.chinhKho })
        ok('ghi thật lần hai không trừ thêm', lai2.tong.daTru === 0 && g.db.the.length === theTruoc && g.db.hang.find(h => h.id === 'P1')!.stock === 7)

        const gv = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: true, homNay: HOM_NAY, duyet: 'chủ shop chọn ghi giá vốn' }, { chinhKho: g.chinhKho })
        const bt = g.db.bt.filter(b => String(b.reference).startsWith(TIEN_TO_GIA_VON_HONG))
        ok('giá vốn ghi SAU (vụ đã xong): 4 bút toán Nợ 632 / Có 156, đúng số, ngày hôm nay, referenceType sale',
            gv.tong.daGhiGiaVon === 350.5 && bt.length === 4 && bt.every(b => b.debitAccount === '632' && b.creditAccount === '156' && b.date === HOM_NAY && b.referenceType === 'sale' && b.branchId === null)
            && bt.find(b => b.reference === 'GVHONG-ONLINE-TIK-101')!.amount === 100.5 && bt.find(b => b.reference === 'GVHONG-ONLINE-TIK-109')!.amount === 100
            && !bt.some(b => b.reference === 'GVHONG-ONLINE-TIK-104'), { tong: gv.tong, bt })
        ok('ghi giá vốn không trừ tồn thêm', gv.tong.daTru === 0 && g.db.hang.find(h => h.id === 'P1')!.stock === 7)
        const btTruoc = g.db.bt.length
        const gv2 = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: true, homNay: HOM_NAY, duyet: 'lần 2' }, { chinhKho: g.chinhKho })
        ok('ghi giá vốn lần hai không trùng', g.db.bt.length === btTruoc && gv2.tong.daGhiGiaVon === 0 && gv2.tong.giaVonSeGhi === 0 && gv2.tong.loi === 0)
    }

    console.log('\n[4] Ghi thật một lượt kèm giá vốn; kỳ khoá sổ')
    {
        const g = soGia(mau())
        const kq = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: true, homNay: HOM_NAY, duyet: 'x' }, { chinhKho: g.chinhKho })
        ok('một lượt: trừ 5 + ghi 350,5', kq.tong.daTru === 5 && kq.tong.daGhiGiaVon === 350.5 && kq.tong.loi === 0, kq.tong)
        const k = soGia(mau())
        k.db.khoa = { lockDate: '2026-12-31', isActive: true }
        const truoc = JSON.stringify(k.db)
        let loi = ''
        try { await soatTruTonHoanKhongNguyenVen(k.sp, { apply: true, ghiGiaVon: true, homNay: HOM_NAY, duyet: 'x' }, { chinhKho: k.chinhKho }) } catch (e: any) { loi = e.message }
        ok('kỳ đã khoá sổ + chọn ghi giá vốn ⇒ DỪNG trước khi ghi gì', /khoá sổ tới 2026-12-31/.test(loi) && JSON.stringify(k.db) === truoc && k.ghi.the === 0, loi)
        const kq2 = await soatTruTonHoanKhongNguyenVen(k.sp, { apply: true, ghiGiaVon: false, homNay: HOM_NAY, duyet: 'x' }, { chinhKho: k.chinhKho })
        ok('kỳ khoá sổ mà không ghi giá vốn ⇒ vẫn trừ tồn được', kq2.tong.daTru === 5)
        const h = soGia(mau())
        h.sp.periodLock = { findFirst: async () => { throw new Error('mất kết nối') } }
        let loi2 = ''
        try { await soatTruTonHoanKhongNguyenVen(h.sp, { apply: true, ghiGiaVon: true, homNay: HOM_NAY, duyet: 'x' }, { chinhKho: h.chinhKho }) } catch (e: any) { loi2 = e.message }
        ok('đọc khoá sổ hỏng ⇒ dừng, chưa ghi gì', /không đọc được khoá sổ/.test(loi2) && h.ghi.the === 0, loi2)
    }

    console.log('\n[5] Kho mẹ / đọc hỏng cài đặt')
    {
        const g = soGia(mau()); g.db.khoMeMa = 'ME'
        const kq = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: false, homNay: HOM_NAY, duyet: 'x' }, { chinhKho: g.chinhKho })
        ok('cửa hàng mượn tồn kho mẹ ⇒ mọi vụ bỏ qua, không ghi gì', kq.dungKhoMe === true && kq.vu.every(v => v.hanhDong === 'bo-qua') && g.ghi.the === 0 && g.ghi.chinhKho.length === 0)
        const h = soGia(mau()); h.db.caiDatHong = true
        const thu = await soatTruTonHoanKhongNguyenVen(h.sp, { homNay: HOM_NAY }, { chinhKho: h.chinhKho })
        ok('đọc cài đặt hỏng: chạy thử báo null + bỏ qua hết', thu.dungKhoMe === null && thu.vu.every(v => v.hanhDong === 'bo-qua'))
        let loi = ''
        try { await soatTruTonHoanKhongNguyenVen(h.sp, { apply: true, ghiGiaVon: false, homNay: HOM_NAY, duyet: 'x' }, { chinhKho: h.chinhKho }) } catch (e: any) { loi = e.message }
        ok('đọc cài đặt hỏng: ghi thật DỪNG', /kho mẹ/.test(loi) && h.ghi.the === 0, loi)
    }

    console.log('\n[6] Đổi giữa chừng (giữa chạy thử và giao dịch)')
    {
        const chay = async (sua: (db: Kho) => void, ma = 'TIK-101') => {
            const g = soGia(mau())
            let lan = 0
            const kq = await soatTruTonHoanKhongNguyenVen(g.sp, { apply: true, ghiGiaVon: true, homNay: HOM_NAY, ma: [ma], duyet: 'x' }, {
                chinhKho: g.chinhKho, truocGiaoDich: async () => { if (lan++ === 0) sua(g.db) },
            })
            return { g, kq, moi: g.db.the.filter(t => t.reason === LY_DO_TRU_LAI_HOAN) }
        }
        const a = await chay(db => { const p = db.tra.find(r => r.code === 'RTN-TT-101')!; p.notes += `\n${NHAN('20:00 05/12/2026', 'Nguyên vẹn')}` })
        ok('trạm quay vừa ghi NGUYÊN VẸN ⇒ không trừ, báo lỗi để chạy thử lại', a.moi.length === 0 && a.kq.tong.loi === 1 && /nguyen-ven/.test(a.kq.vu[0].daLam!.loi![0]) && a.g.db.hang[0].stock === 10 && a.kq.tong.daGhiGiaVon === 0, a.kq.vu[0].daLam)
        const b = await chay(db => { db.the.push({ type: 'out', productId: 'P1', productSku: 'A', productName: 'x', quantity: -1, reason: LY_DO_TRU_LAI_HOAN, referenceId: 'ONLINE-TIK-101', createdAt: new Date() }) })
        ok('lượt khác vừa trừ ⇒ đọc lại trong giao dịch, không trừ hai lần', b.moi.length === 1 && b.kq.tong.daTru === 0 && b.kq.tong.loi === 0 && b.g.db.hang[0].stock === 10)
        const c = await chay(db => { const p = db.tra.find(r => r.code === 'RTN-TT-101')!; p.notes += `\n${DAU_VAO_KHO_HU} 21:00 05/12/2026 — 1×A (trừ tồn bán được) — khiếu nại thắng` })
        ok('vừa vào kho hư (đã trừ tồn bán được) ⇒ không trừ', c.moi.length === 0 && c.kq.tong.daTru === 0 && c.g.db.hang[0].stock === 10)
        const e = await chay(db => { db.tra.find(r => r.code === 'RTN-TT-115')!.notes = NHAN('20:00 05/12/2026', 'Nguyên vẹn') }, 'TIK-115')
        ok('phiếu trả vừa ghi NGUYÊN VẸN trong khi đơn ghi hư (lẫn tình trạng) ⇒ không trừ', e.moi.length === 0 && e.kq.tong.loi === 1 && /NGUYÊN VẸN/.test(e.kq.vu[0].daLam!.loi![0]) && e.g.db.hang[0].stock === 10, e.kq.vu[0].daLam)
        chinhKhoHong.add('P1')
        const d = await chay(() => { })
        chinhKhoHong.clear()
        ok('chỉnh kho hỏng giữa chừng ⇒ giao dịch lùi: không thẻ mồ côi, không nhật ký, tồn y nguyên, không ghi giá vốn',
            d.moi.length === 0 && d.g.db.nhatKy.length === 0 && d.g.db.hang[0].stock === 10 && d.kq.tong.loi === 1 && d.kq.tong.daGhiGiaVon === 0
            && /chưa trừ đủ/.test(d.kq.vu[0].giaVon.lyDo || ''), d.kq.vu[0])
    }

    console.log('\n[7] lib/hangHoanHu — món còn trong tồn bán được (khiếu nại thắng không trừ lần hai)')
    {
        const the: Row[] = [{ referenceId: 'ONLINE-TIK-101', productId: 'P1', reason: LY_DO_HOAN_KHO, quantity: 1 }]
        const c: any = { inventoryTransaction: { findMany: async ({ where, select }: any) => the.filter(r => khop(r, where)).map(r => chon(r, select)) } }
        ok('phiếu trả lưu mã đơn TRẦN vẫn tra trúng thẻ cộng ONLINE-TIK-…', await conTrongTonBanDuoc(c, 'RTN-TT-101', '101', 'P1') === true && !the.some(t => t.referenceId === 'ONLINE-101'))
        ok('đơn giao thất bại (mã đơn có tiền tố) tra trúng', await conTrongTonBanDuoc(c, 'TIK-101', 'TIK-101', 'P1') === true)
        ok('mặt hàng khác / không thẻ cộng ⇒ không', await conTrongTonBanDuoc(c, 'RTN-TT-101', '101', 'P2') === false && await conTrongTonBanDuoc(c, 'RTN-TT-9', '9', 'P1') === false)
        the.push({ referenceId: 'ONLINE-TIK-101', productId: 'P1', reason: LY_DO_TRU_LAI_HOAN, quantity: -1 })
        ok('đã có thẻ trừ lại ⇒ món đã ra khỏi tồn bán được (nhập kho hư "ngoai")', await conTrongTonBanDuoc(c, 'RTN-TT-101', '101', 'P1') === false)
        const nguon = fs.readFileSync(path.resolve(__dirname, '../src/lib/hangHoanHu.ts'), 'utf8')
        ok('CẢ HAI đường kho hư (kho riêng trong tx + kho mẹ) đều tra qua conTrongTonBanDuoc',
            /conTrongTonBanDuoc\(tx, maVu, soDon, productId\)/.test(nguon) && /conTrongTonBanDuoc\(prisma, maVu, soDon, productId\)/.test(nguon)
            && !/inventoryTransaction\.findFirst\(\{\s*where: \{ referenceId: `ONLINE-\$\{soDon\}`/.test(nguon))
    }

    console.log('\n[8] Route admin + liên kết')
    {
        const admin = fs.readFileSync(path.resolve(__dirname, '../src/routes/admin.ts'), 'utf8')
        ok('route POST /admin/tru-ton-hoan-khong-nguyen-ven có, mặc định chạy thử', /router\.post\('\/tru-ton-hoan-khong-nguyen-ven'/.test(admin) && /const apply = b\.apply === true/.test(admin))
        ok('ghi thật PHẢI nói ghiGiaVon (chủ shop chọn) và duyet', /if \(apply && typeof b\.ghiGiaVon !== 'boolean'\)/.test(admin) && /if \(apply && !duyet\)/.test(admin))
        ok('vụ trạm quay ghi tình trạng "Khác: …" cũng là hư', hangVeTuGhiChu([NHAN('17:00 01/11/2026', 'Khác: móp góc')]) === 'khac')
    }

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
