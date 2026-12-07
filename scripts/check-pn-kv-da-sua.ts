/**
 * Kiểm PHIẾU NHẬP KIOTVIET BỊ SỬA SAU KHI ĐỒNG BỘ — đồng bộ tự cập nhật theo KV (services/kiotvietSync.ts → capNhatPhieuNhapTheoKV)
 *   npx tsx scripts/check-pn-kv-da-sua.ts
 *
 * Bệnh (07/12/2026): bản đầu của một phiếu nhập bên KiotViet gõ giá thiếu ba số 0 ⇒ Kengi chép đúng bản đó; KV sửa lại (KV xoá
 * bản cũ, tạo bản mới CÙNG mã) mà nhánh «phiếu đã có» của đồng bộ chỉ BÁO lệch rồi chờ người chạy POST /admin/cap-nhat-pn-da-sua
 * ⇒ Kengi giữ mãi bản sai, nợ NCC hụt theo. Nay đồng bộ cập nhật dòng + tổng + đã trả theo KV và ghi bút toán điều chỉnh phần
 * chênh với SỔ (IMP- ± ADJ-IMP- trước) trong CÙNG transaction.
 *
 * Lượt đêm quét TOÀN BỘ phiếu nhập (07/12/2026) — phiếu CHƯA có chỉ được tạo khi ngày nhập từ mốc `taoMoiPhieuNhapTuNgay`
 * (mục 10): lịch sử trước khi dùng Kengi không được đẻ ra, phiếu lùi ngày sau mốc thì phải vào.
 *
 * Mỗi cổng «phải để nguyên» có ca đối chứng «phải cập nhật» — bộ kiểm không được xanh nhờ chặn tất. Mã giả (PN-TEST…), không DB.
 */
import {
    capNhatPhieuNhapTheoKV, docPhieuNhapKengi, newCounters, syncPurchaseOrders, type SyncCounters,
} from '../src/services/kiotvietSync'
import { refsOfImport, refsDieuChinhNhap } from '../src/lib/autoJournalPurchase'
import { khoiPhucTraNccBiLat } from '../src/services/kiotvietRoiDong'
import * as fs from 'node:fs'
import * as path from 'node:path'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe).slice(0, 700)}` : ''}`) }
}

/* ─── Kho giả ──────────────────────────────────────────────────────────────────────────────────────────────────────────── */
type Kho = { pn: any[]; dong: any[]; bt: any[]; sp: any[]; map: any[]; khoa: any | null; loiGhiSo: boolean; loaiHinh: string; ghi: string[] }
const SP = [
    { id: 'sp-1', name: 'Bàn là thử 1', sku: 'TEST-BL1' },
    { id: 'sp-2', name: 'Bàn là thử 2', sku: 'TEST-BL2' },
    { id: 'sp-3', name: 'Bàn là thử 3', sku: 'TEST-BL3' },
]
let dem = 0
function taoKho(cfg: Partial<Kho> = {}): Kho {
    return { pn: [], dong: [], bt: [], sp: SP.map(s => ({ ...s })), map: [], khoa: null, loiGhiSo: false, loaiHinh: 'household', ghi: [], ...cfg }
}
/** Phiếu Kengi tạo từ bản KV ĐẦU (giá gõ thiếu ba số 0) + bút toán IMP- gốc */
function themPhieu(kho: Kho, p: { id: string; code: string; dong: { sp: string; sku: string; sl: number; gia: number; traNcc?: number }[]; ngay?: string;
    userName?: string; note?: string; daTra?: number; phi?: number; vat?: number; coBt?: boolean; branchId?: string | null }) {
    const tong = p.dong.reduce((s, d) => s + d.sl * d.gia, 0)
    kho.pn.push({
        id: p.id, code: p.code, status: 'completed', totalCost: tong, totalItems: p.dong.reduce((s, d) => s + d.sl, 0),
        paidAmount: p.daTra ?? 0, paymentStatus: (p.daTra ?? 0) >= tong ? 'paid' : (p.daTra ?? 0) > 0 ? 'partial' : 'unpaid',
        userName: p.userName ?? 'KiotViet Sync', note: p.note ?? 'Nhập từ KiotViet', supplierName: 'NCC thử', supplierId: 'ncc-1',
        createdAt: new Date(`${p.ngay ?? '2026-11-18'}T09:27:14Z`), hasVatInvoice: false, branchId: p.branchId ?? null,
        shippingFee: p.phi ?? 0, importTax: 0, otherFees: 0, totalDiscount: 0, vatAmount: p.vat ?? 0,
    })
    for (const d of p.dong) kho.dong.push({ id: `d${++dem}`, receiptId: p.id, productId: d.sp, productName: d.sp, productSku: d.sku,
        quantity: d.sl, returnedQuantity: d.traNcc ?? 0, costPrice: d.gia, discount: 0, total: d.sl * d.gia })
    if (p.coBt !== false) kho.bt.push({ reference: `IMP-${p.code}`, date: p.ngay ?? '2026-11-18', branchId: p.branchId ?? 'cn-chinh',
        debitAccount: '156', creditAccount: '331', amount: tong + (p.phi ?? 0) + (p.vat ?? 0) })
}
/** docPhieuNhapKengi chạy SQL thô — dựng lại đúng các cột nó trả từ kho giả */
function docPhieuGia(kho: Kho, sql: string, ts: any[]): any[] {
    if (!/FROM "ImportReceipt" r LEFT JOIN "ImportReceiptItem" i/.test(sql)) throw new Error('SQL lạ: ' + sql.slice(0, 80))
    const so = (re: RegExp) => { const m = sql.match(re); return m ? ts[Number(m[1]) - 1] : undefined }
    const id = so(/r\.id = \$(\d+)/), ma = so(/r\.code = ANY\(\$(\d+)/), tuNgay = so(/r\."createdAt" >= \$(\d+)/)
    return kho.pn
        .filter(r => r.status !== 'cancelled' && (r.userName === 'KiotViet Sync' || /kiotviet/i.test(r.note || '')))
        .filter(r => (id === undefined || r.id === id) && (ma === undefined || ma.includes(r.code)) && (tuNgay === undefined || r.createdAt >= tuNgay))
        .map(r => {
            const dong = kho.dong.filter(d => d.receiptId === r.id)
            return {
                id: r.id, ma: r.code, ngay: r.createdAt, tong: r.totalCost, coHdVat: r.hasVatInvoice, daTra: r.paidAmount, ncc: r.supplierName,
                note: r.note, branchId: r.branchId, phiKhac: r.shippingFee + r.importTax + r.otherFees - r.totalDiscount, vat: r.vatAmount,
                tongDong: dong.reduce((s, d) => s + d.total, 0), soDong: dong.length, daTraNcc: dong.reduce((s, d) => s + (d.returnedQuantity || 0), 0),
                hang: dong.map(d => d.productId),
            }
        })
}
function gia(kho: Kho): any {
    const sp: any = {
        storeSettings: { findFirst: async () => ({ businessType: kho.loaiHinh }) },
        periodLock: { findFirst: async () => kho.khoa },
        kiotVietMap: {
            findUnique: async () => null,
            upsert: async ({ create }: any) => { kho.map.push(create); return {} },
        },
        product: { findUnique: async ({ where }: any) => kho.sp.find(p => (where.id ? p.id === where.id : p.sku === where.sku)) ?? null },
        importReceipt: {
            findUnique: async ({ where }: any) => { const r = kho.pn.find(x => (where.code !== undefined ? x.code === where.code : x.id === where.id)); return r ? { ...r } : null },
            update: async ({ where, data }: any) => { kho.ghi.push('importReceipt.update'); const r = kho.pn.find(x => x.id === where.id); if (!r) throw new Error('P2025'); Object.assign(r, data); return r },
            create: async () => { throw new Error('ca này không được tạo phiếu mới') },
        },
        importReceiptItem: {
            deleteMany: async ({ where }: any) => { kho.ghi.push('importReceiptItem.deleteMany'); const truoc = kho.dong.length; kho.dong = kho.dong.filter(d => d.receiptId !== where.receiptId); return { count: truoc - kho.dong.length } },
            createMany: async ({ data }: any) => { kho.ghi.push('importReceiptItem.createMany'); for (const d of data) kho.dong.push({ id: `d${++dem}`, returnedQuantity: 0, ...d }); return { count: data.length } },
        },
        journalEntry: {
            findMany: async ({ where }: any) => kho.bt.filter(b => where.reference.in.includes(b.reference)).map(b => ({ ...b })),
            create: async ({ data }: any) => {
                kho.ghi.push('journalEntry.create')
                if (kho.loiGhiSo) throw new Error('ghi sổ hỏng (giả)')
                if (kho.bt.some(b => b.reference === data.reference)) throw Object.assign(new Error('Unique constraint failed on the fields: (`reference`)'), { code: 'P2002' })
                kho.bt.push({ ...data }); return data
            },
        },
        $queryRawUnsafe: async (sql: string, ...ts: any[]) => docPhieuGia(kho, sql, ts),
        /* transaction giả có HOÀN TÁC: hỏng giữa chừng ⇒ kho về như trước (y như Postgres) */
        $transaction: async (fn: any) => {
            const bk = JSON.stringify({ pn: kho.pn, dong: kho.dong, bt: kho.bt })
            try { return await fn(sp) } catch (e) {
                const b = JSON.parse(bk, (k, v) => (k === 'createdAt' && typeof v === 'string' ? new Date(v) : v))
                kho.pn = b.pn; kho.dong = b.dong; kho.bt = b.bt
                throw e
            }
        },
    }
    return sp
}
/** Bản KiotViet hiện tại của phiếu — dòng KV: giá, SL, giảm MỖI CÁI */
const banKV = (code: string, dong: { sku: string; sl: number; gia: number; giam?: number }[], them: any = {}) => {
    const tong = dong.reduce((s, d) => s + d.sl * (d.gia - (d.giam ?? 0)), 0)
    return { id: 1015592425, code, status: 3, total: tong, totalPayment: 0, discount: 0, purchaseDate: '2026-11-18T16:27:14',
        purchaseOrderDetails: dong.map(d => ({ productCode: d.sku, productName: d.sku, quantity: d.sl, price: d.gia, discount: d.giam ?? 0 })), ...them }
}
const OPTS = (apply: boolean): any => ({ apply, systemUserId: 'u-he-thong' })
const tien = (kho: Kho, ma: string) => kho.pn.find(r => r.code === ma)?.totalCost
const btDc = (kho: Kho, ma: string) => kho.bt.filter(b => refsDieuChinhNhap(ma).includes(b.reference))
const vao156 = (kho: Kho, ma: string) => kho.bt.filter(b => [`IMP-${ma}`, ...refsDieuChinhNhap(ma)].includes(b.reference))
    .reduce((s, b) => s + (b.debitAccount === '156' ? 1 : b.creditAccount === '156' ? -1 : 0) * b.amount, 0)
const mot = async (kho: Kho, ma: string) => (await docPhieuNhapKengi(gia(kho), { ma: [ma] }))[0]

/* Ca chính: bản đầu KV gõ 411 / 303 / 346 / 281 (thiếu ba số 0), bản sửa đúng giá */
const MA = 'PN-TEST-0001'
const DONG_CU = [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 8, gia: 411 }, { sp: 'sp-2', sku: 'TEST-BL2', sl: 6, gia: 303 }, { sp: 'sp-3', sku: 'TEST-BL3', sl: 12, gia: 346 }]
const KV_SUA = () => banKV(MA, [{ sku: 'TEST-BL1', sl: 8, gia: 411000 }, { sku: 'TEST-BL2', sl: 6, gia: 303000 }, { sku: 'TEST-BL3', sl: 12, gia: 346000 }])

async function main() {
    console.log('— 1. Khoá bút toán điều chỉnh')
    ok('refsDieuChinhNhap: ADJ-IMP-<mã>, rồi -2 … -9 (9 khoá)', refsDieuChinhNhap('X').length === 9 && refsDieuChinhNhap('X')[0] === 'ADJ-IMP-X' && refsDieuChinhNhap('X')[1] === 'ADJ-IMP-X-2' && refsDieuChinhNhap('X')[8] === 'ADJ-IMP-X-9', refsDieuChinhNhap('X'))
    ok('refsOfImport gồm cả mọi khoá điều chỉnh (huỷ phiếu phải đảo hết)', refsDieuChinhNhap('X').every(r => refsOfImport('X').includes(r)) && refsOfImport('X').includes('IMP-X') && refsOfImport('X').includes('IMPPAY-X'))

    console.log('— 2. Một phiếu: KV sửa giá thiếu ba số 0 (tăng)')
    {
        const kho = taoKho(); themPhieu(kho, { id: 'r1', code: MA, dong: DONG_CU })
        const c = newCounters()
        const kqThu = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(false), await mot(kho, MA), KV_SUA(), c, { tuDong: true })
        ok('chạy thử ⇒ se-cap-nhat / se-ghi, KHÔNG ghi gì', kqThu.viec === 'se-cap-nhat' && kqThu.soSach === 'se-ghi' && kho.ghi.length === 0 && tien(kho, MA) === 8 * 411 + 6 * 303 + 12 * 346, { kqThu, ghi: kho.ghi })
        ok('chạy thử báo trước bút toán sẽ ghi: Nợ 156 · Có 331 đúng phần chênh', kqThu.butToan?.ref === `ADJ-IMP-${MA}` && kqThu.butToan?.no === '156' && kqThu.butToan?.tien === (8 * 411000 + 6 * 303000 + 12 * 346000) - (8 * 411 + 6 * 303 + 12 * 346), kqThu.butToan)
        const kq = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(true), await mot(kho, MA), KV_SUA(), c, { tuDong: true })
        const tongMoi = 8 * 411000 + 6 * 303000 + 12 * 346000
        ok('ghi thật ⇒ da-cap-nhat / da-ghi', kq.viec === 'da-cap-nhat' && kq.soSach === 'da-ghi', kq)
        ok('tổng phiếu = tổng KV mới', tien(kho, MA) === tongMoi, tien(kho, MA))
        const dong = kho.dong.filter(d => d.receiptId === 'r1')
        ok('dòng dựng lại theo KV: đủ 3 dòng, giá 411.000 / 303.000 / 346.000', dong.length === 3 && dong.map(d => d.costPrice).sort().join() === [303000, 346000, 411000].join(), dong)
        const dc = btDc(kho, MA)
        ok('MỘT bút toán điều chỉnh ADJ-IMP-<mã> Nợ 156 · Có 331, CÙNG ngày + chi nhánh bút toán gốc', dc.length === 1 && dc[0].debitAccount === '156' && dc[0].creditAccount === '331' && dc[0].date === '2026-11-18' && dc[0].branchId === 'cn-chinh', dc)
        ok('sổ 156 theo phiếu = tổng mới (IMP- gốc + điều chỉnh)', vao156(kho, MA) === tongMoi, vao156(kho, MA))
        ok('bút toán gốc IMP- KHÔNG bị sửa', kho.bt.find(b => b.reference === `IMP-${MA}`)?.amount === 8 * 411 + 6 * 303 + 12 * 346)
        ok('bộ đếm: updated tăng (chạy thử 1 + ghi thật 1), không failed', c.updated === 2 && c.failed === 0, c)
        // chạy lại cùng bản KV: phiếu đã khớp ⇒ đồng bộ không gọi nữa; gọi thẳng thì sổ đã khớp ⇒ không ghi thêm
        const kq2 = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(true), await mot(kho, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('gọi lại khi sổ đã khớp ⇒ không thêm bút toán (da-co-dieu-chinh)', kq2.soSach === 'da-co-dieu-chinh' && btDc(kho, MA).length === 1, { kq2, dc: btDc(kho, MA) })
    }

    console.log('— 3. KV sửa GIẢM (SL 6.000 → 5.000) và sửa LẦN HAI')
    {
        const kho = taoKho(); themPhieu(kho, { id: 'r2', code: 'PN-TEST-0002', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 6000, gia: 6896 }], ngay: '2026-11-21' })
        const kv1 = banKV('PN-TEST-0002', [{ sku: 'TEST-BL1', sl: 5000, gia: 6896 }])
        const kq = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(true), await mot(kho, 'PN-TEST-0002'), kv1, newCounters(), { tuDong: true })
        const dc = btDc(kho, 'PN-TEST-0002')
        ok('giảm ⇒ điều chỉnh Nợ 331 · Có 156 đúng 6.896.000', kq.viec === 'da-cap-nhat' && dc.length === 1 && dc[0].debitAccount === '331' && dc[0].creditAccount === '156' && dc[0].amount === 6896000, { kq, dc })
        // KV sửa lần nữa (5.000 → 5.500): khoá ADJ-IMP-<mã> đã dùng ⇒ ghi ADJ-IMP-<mã>-2 phần chênh với SỔ
        const kv2 = banKV('PN-TEST-0002', [{ sku: 'TEST-BL1', sl: 5500, gia: 6896 }])
        const kq2 = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(true), await mot(kho, 'PN-TEST-0002'), kv2, newCounters(), { tuDong: true })
        const dc2 = btDc(kho, 'PN-TEST-0002')
        ok('sửa lần hai ⇒ ADJ-IMP-<mã>-2 Nợ 156 · Có 331 đúng 3.448.000', kq2.viec === 'da-cap-nhat' && dc2.length === 2 && dc2[1].reference === 'ADJ-IMP-PN-TEST-0002-2' && dc2[1].debitAccount === '156' && dc2[1].amount === 3448000, { kq2, dc2 })
        ok('sổ 156 theo phiếu = tổng KV lần hai', vao156(kho, 'PN-TEST-0002') === 5500 * 6896 && tien(kho, 'PN-TEST-0002') === 5500 * 6896, vao156(kho, 'PN-TEST-0002'))
    }

    console.log('— 4. Sổ đã lệch từ trước ⇒ điều chỉnh theo phần chênh với SỔ, không theo phần chênh của phiếu')
    {
        const kho = taoKho(); themPhieu(kho, { id: 'r3', code: 'PN-TEST-0003', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 10, gia: 100 }] })
        kho.bt.find(b => b.reference === 'IMP-PN-TEST-0003')!.amount = 900   // sổ ghi 900, phiếu 1.000
        const kq = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(true), await mot(kho, 'PN-TEST-0003'), banKV('PN-TEST-0003', [{ sku: 'TEST-BL1', sl: 10, gia: 100000 }]), newCounters(), { tuDong: true })
        ok('điều chỉnh = 1.000.000 − 900 (sổ), không phải 1.000.000 − 1.000 (phiếu)', kq.butToan?.tien === 1000000 - 900 && vao156(kho, 'PN-TEST-0003') === 1000000, { kq, so: vao156(kho, 'PN-TEST-0003') })
    }

    console.log('— 5. Chi phí cấp phiếu + VAT không khấu trừ: giá trị kho = tổng + phí + VAT (cùng công thức IMP-)')
    {
        const kho = taoKho(); themPhieu(kho, { id: 'r4', code: 'PN-TEST-0004', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 2, gia: 500 }], phi: 30000, vat: 8000 })
        const kq = await capNhatPhieuNhapTheoKV(gia(kho), OPTS(true), await mot(kho, 'PN-TEST-0004'), banKV('PN-TEST-0004', [{ sku: 'TEST-BL1', sl: 2, gia: 500000 }]), newCounters(), { tuDong: true, vatKhauTru: false })
        ok('điều chỉnh đúng phần tổng đổi (999.000), phí + VAT giữ nguyên trong sổ', kq.butToan?.tien === 1000000 - 1000 && vao156(kho, 'PN-TEST-0004') === 1000000 + 30000 + 8000, { kq, so: vao156(kho, 'PN-TEST-0004') })
    }

    console.log('— 6. Cổng: phải ĐỂ NGUYÊN (kèm lý do) — mỗi ca có đối chứng ở mục 2')
    {
        const k1 = taoKho(); themPhieu(k1, { id: 'g1', code: MA, dong: DONG_CU.map((d, i) => (i === 0 ? { ...d, traNcc: 2 } : d)) })
        const a = await capNhatPhieuNhapTheoKV(gia(k1), OPTS(true), await mot(k1, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('đã ghi trả NCC trên dòng ⇒ co-tra-ncc, không ghi gì', a.viec === 'co-tra-ncc' && k1.ghi.length === 0 && !!a.lyDo, { a, ghi: k1.ghi })

        const k2 = taoKho(); themPhieu(k2, { id: 'g2', code: MA, dong: DONG_CU }); k2.sp = k2.sp.filter(s => s.sku !== 'TEST-BL3')
        const b = await capNhatPhieuNhapTheoKV(gia(k2), OPTS(true), await mot(k2, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('thiếu mã (không có creds nên không kéo được) ⇒ thieu-ma, không ghi gì', b.viec === 'thieu-ma' && /TEST-BL3/.test(b.lyDo || '') && k2.ghi.length === 0, { b, ghi: k2.ghi })

        const k3 = taoKho(); themPhieu(k3, { id: 'g3', code: MA, dong: DONG_CU })
        const c3 = await capNhatPhieuNhapTheoKV(gia(k3), OPTS(true), await mot(k3, MA), { ...KV_SUA(), total: 99 }, newCounters(), { tuDong: true })
        ok('Σ dòng KV ≠ tổng KV ⇒ khong-khop, không ghi gì', c3.viec === 'khong-khop' && k3.ghi.length === 0, { c3, ghi: k3.ghi })

        const k4 = taoKho(); themPhieu(k4, { id: 'g4', code: MA, dong: DONG_CU })
        const d4 = await capNhatPhieuNhapTheoKV(gia(k4), OPTS(true), await mot(k4, MA), { ...KV_SUA(), purchaseOrderDetails: [] , total: 0 }, newCounters(), { tuDong: true })
        ok('KV trả 0 dòng ⇒ khong-khop (không xoá sạch dòng phiếu)', d4.viec === 'khong-khop' && k4.dong.length === 3 && k4.ghi.length === 0, { d4, dong: k4.dong.length })

        const k5 = taoKho({ khoa: { lockDate: '2026-11-30', periodType: 'month', isActive: true, createdAt: new Date('2026-12-01') } }); themPhieu(k5, { id: 'g5', code: MA, dong: DONG_CU })
        const e5 = await capNhatPhieuNhapTheoKV(gia(k5), OPTS(true), await mot(k5, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('ĐỒNG BỘ + kỳ đã khoá ⇒ ky-da-khoa, KHÔNG đổi phiếu (phiếu vẫn khớp sổ)', e5.viec === 'ky-da-khoa' && k5.ghi.length === 0 && tien(k5, MA) === 8 * 411 + 6 * 303 + 12 * 346, { e5, ghi: k5.ghi })
        const k6 = taoKho({ khoa: { lockDate: '2026-11-30', periodType: 'month', isActive: true, createdAt: new Date('2026-12-01') } }); themPhieu(k6, { id: 'g6', code: MA, dong: DONG_CU })
        const e6 = await capNhatPhieuNhapTheoKV(gia(k6), OPTS(true), await mot(k6, MA), KV_SUA(), newCounters(), { tuDong: false })
        ok('CÔNG CỤ TAY + kỳ đã khoá ⇒ đổi phiếu, KHÔNG ghi sổ, soSach ky-da-khoa (cách cũ)', e6.viec === 'da-cap-nhat' && e6.soSach === 'ky-da-khoa' && btDc(k6, MA).length === 0 && !k6.ghi.includes('journalEntry.create'), { e6, ghi: k6.ghi })
        const k7 = taoKho({ khoa: { lockDate: '2026-11-10', periodType: 'month', isActive: true, createdAt: new Date('2026-11-11') } }); themPhieu(k7, { id: 'g7', code: MA, dong: DONG_CU })
        const e7 = await capNhatPhieuNhapTheoKV(gia(k7), OPTS(true), await mot(k7, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('đối chứng: khoá TRƯỚC ngày phiếu ⇒ vẫn cập nhật + ghi sổ', e7.viec === 'da-cap-nhat' && e7.soSach === 'da-ghi' && btDc(k7, MA).length === 1, e7)
    }

    console.log('— 7. Chưa vào sổ / hết khoá điều chỉnh / ghi sổ hỏng')
    {
        const k1 = taoKho(); themPhieu(k1, { id: 'h1', code: MA, dong: DONG_CU, coBt: false })
        const a = await capNhatPhieuNhapTheoKV(gia(k1), OPTS(true), await mot(k1, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('chưa có IMP- ⇒ chỉ đổi phiếu (ghi bù sau lấy tổng mới), không đẻ bút toán điều chỉnh', a.viec === 'da-cap-nhat' && a.soSach === 'chua-vao-so' && k1.bt.length === 0 && tien(k1, MA) === 8 * 411000 + 6 * 303000 + 12 * 346000, a)

        const k2 = taoKho(); themPhieu(k2, { id: 'h2', code: MA, dong: DONG_CU })
        for (const ref of refsDieuChinhNhap(MA)) k2.bt.push({ reference: ref, date: '2026-11-18', branchId: null, debitAccount: '156', creditAccount: '331', amount: 0 })
        const b = await capNhatPhieuNhapTheoKV(gia(k2), OPTS(true), await mot(k2, MA), KV_SUA(), newCounters(), { tuDong: true })
        ok('ĐỒNG BỘ + hết 9 khoá điều chỉnh ⇒ không đổi phiếu, báo cần ghi tay', b.viec === 'loi' && b.soSach === 'loi-ghi' && /ghi tay/.test(b.lyDo || '') && !k2.ghi.length, { b, ghi: k2.ghi })

        const k3 = taoKho({ loiGhiSo: true }); themPhieu(k3, { id: 'h3', code: MA, dong: DONG_CU })
        const c3 = await capNhatPhieuNhapTheoKV(gia(k3), OPTS(true), await mot(k3, MA), KV_SUA(), newCounters(), { tuDong: true })
        const dong = k3.dong.filter(d => d.receiptId === 'h3')
        ok('ghi bút toán hỏng GIỮA transaction ⇒ HOÀN TÁC cả phiếu + dòng (không đổi phiếu mà sổ không theo)', c3.viec === 'loi' && c3.soSach === 'loi-ghi' && tien(k3, MA) === 8 * 411 + 6 * 303 + 12 * 346 && dong.length === 3 && dong.every(d => d.costPrice < 1000), { c3, tien: tien(k3, MA), dong })
    }

    console.log('— 8. Đồng bộ (syncPurchaseOrders) tự cập nhật phiếu KV đã sửa')
    {
        const kho = taoKho()
        themPhieu(kho, { id: 's1', code: MA, dong: DONG_CU })
        themPhieu(kho, { id: 's2', code: 'NH-TEST-0002', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 1, gia: 100 }], userName: 'Chủ shop', note: 'nhập tay' })
        themPhieu(kho, { id: 's3', code: 'PN-TEST-0003', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 2, gia: 50000 }] })
        const cThu: SyncCounters = newCounters()
        const ds = () => [
            { id: 1015574553, code: `${MA}_1015574553{DEL}`, status: 4, total: 8 * 411 + 6 * 303 + 12 * 346 },   // bản cũ bị THAY
            KV_SUA(),
            banKV('NH-TEST-0002', [{ sku: 'TEST-BL1', sl: 1, gia: 100000 }]),           // trùng mã nhưng phiếu Kengi nhập tay
            banKV('PN-TEST-0003', [{ sku: 'TEST-BL1', sl: 2, gia: 50000 }], { totalPayment: 100000 }),   // tổng không đổi, chỉ trả tiền
        ]
        await syncPurchaseOrders(gia(kho), ds(), OPTS(false), cThu)
        ok('chạy thử: không ghi gì, mẫu báo «sẽ cập nhật theo bản KiotViet đã sửa»', kho.ghi.length === 0 && cThu.samples.some((s: any) => s.code === MA && /sẽ cập nhật/.test(s.hanhDong)), { ghi: kho.ghi, samples: cThu.samples })
        const c: SyncCounters = newCounters()
        await syncPurchaseOrders(gia(kho), ds(), OPTS(true), c)
        ok('ghi thật: phiếu KV đã sửa ⇒ tổng = KV mới + có ADJ-IMP-', tien(kho, MA) === 8 * 411000 + 6 * 303000 + 12 * 346000 && btDc(kho, MA).length === 1, { tien: tien(kho, MA), bt: kho.bt })
        ok('ghi thật: nối bảng mã KV bản MỚI vào phiếu cũ', kho.map.some(m => m.entity === 'purchaseOrder' && m.kvId === '1015592425' && m.localId === 's1'), kho.map)
        ok('phiếu Kengi NHẬP TAY trùng mã ⇒ không đụng, báo lý do', tien(kho, 'NH-TEST-0002') === 100 && c.errors.some(e => /NH-TEST-0002: KiotViet đã sửa .*không do đồng bộ KiotViet tạo/.test(e)), c.errors)
        ok('phiếu tổng không đổi ⇒ đường cập nhật thanh toán cũ vẫn chạy', kho.pn.find(r => r.code === 'PN-TEST-0003')?.paidAmount === 100000 && kho.pn.find(r => r.code === 'PN-TEST-0003')?.paymentStatus === 'paid')
        ok('bản {DEL} bị thay ⇒ im lặng (không báo «đã xoá»)', !c.errors.some(e => /ĐÃ XOÁ/.test(e)), c.errors)
        ok('updated đếm phiếu sửa + phiếu đổi thanh toán (để runner làm tươi nợ NCC), không failed', c.updated === 2 && c.failed === 0, c)
        const c2: SyncCounters = newCounters()
        await syncPurchaseOrders(gia(kho), ds(), OPTS(true), c2)
        ok('chạy lại lượt hai ⇒ hội tụ: không cập nhật gì, không thêm bút toán', c2.updated === 0 && btDc(kho, MA).length === 1, { c2, dc: btDc(kho, MA) })

        // cổng trong đồng bộ: không qua ⇒ để nguyên + lý do (skipped, không failed)
        const k2 = taoKho(); themPhieu(k2, { id: 't1', code: MA, dong: DONG_CU.map((d, i) => (i === 1 ? { ...d, traNcc: 1 } : d)) })
        const c3: SyncCounters = newCounters()
        await syncPurchaseOrders(gia(k2), [KV_SUA()], OPTS(true), c3)
        ok('đồng bộ + cổng (đã trả NCC) ⇒ để nguyên, báo «CHƯA cập nhật» kèm lý do', k2.ghi.length === 0 && c3.errors.some(e => new RegExp(`${MA}: KiotViet đã sửa .*CHƯA cập nhật: Phiếu đã có 1 cái trả NCC`).test(e)) && c3.failed === 0, c3)
    }

    console.log('— 9. Mã nguồn')
    {
        const src = fs.readFileSync(path.join(__dirname, '../src/services/kiotvietSync.ts'), 'utf8')
        const roi = fs.readFileSync(path.join(__dirname, '../src/services/kiotvietRoiDong.ts'), 'utf8')
        const than = src.slice(src.indexOf('export async function syncPurchaseOrders'), src.indexOf('// ─── TRẢ HÀNG BÁN'))
        ok('nhánh «phiếu đã có» của đồng bộ GỌI capNhatPhieuNhapTheoKV (không còn chỉ báo «Kengi chưa cập nhật»)', /capNhatPhieuNhapTheoKV\(sp, opts, r, kv, c, \{ tuDong: true/.test(than) && !/Kengi chưa cập nhật/.test(than))
        ok('công cụ tay /admin/cap-nhat-pn-da-sua dùng CHUNG hàm (không còn bản chép thứ hai)', /capNhatPhieuNhapTheoKV\(sp, opts, r, po, c, \{ tuDong: false/.test(roi) && !/reference: `ADJ-IMP-\$\{r\.ma\}`/.test(roi))
        const ham = src.slice(src.indexOf('export async function capNhatPhieuNhapTheoKV'), src.indexOf('export async function syncPurchaseOrders'))
        ok('bút toán điều chỉnh ghi TRONG transaction thay dòng', /\$transaction\(async \(tx: any\) => \{[\s\S]*tx\.journalEntry\.create/.test(ham))
        ok('không đụng tồn kho / thẻ kho (tồn KV là ảnh chụp onHand)', !/adjustSellableStock|inventoryTransaction|warehouseStock/.test(ham))
    }

    console.log('— 10. Lượt đêm quét TOÀN BỘ phiếu nhập: chốt tạo mới theo mốc')
    {
        /* kho giả CHO PHÉP tạo phiếu + đếm truy vấn tìm mã (bộ lọc đầu vòng phải đỡ được truy vấn cho cả kho lịch sử) */
        const giaTao = (kho: Kho) => {
            const sp = gia(kho)
            const tim = sp.importReceipt.findUnique
            sp.importReceipt.findUnique = async (a: any) => { kho.ghi.push(`findUnique:${a.where.code ?? a.where.id}`); return tim(a) }
            sp.importReceipt.findMany = async () => kho.pn.map(r => ({ code: r.code }))
            sp.importReceipt.create = async ({ data }: any) => {
                kho.ghi.push(`create:${data.code}`)
                const { items, ...p } = data
                const r = { id: `moi-${data.code}`, shippingFee: 0, importTax: 0, otherFees: 0, totalDiscount: 0, vatAmount: 0, hasVatInvoice: false, branchId: null, ...p }
                kho.pn.push(r)
                for (const d of items?.create ?? []) kho.dong.push({ id: `d${++dem}`, receiptId: r.id, returnedQuantity: 0, ...d })
                return { ...r }
            }
            return sp
        }
        const NGAY = (d: string) => `${d}T10:00:00`
        const TM = { tuNgay: new Date('2026-04-01T03:27:04Z'), cuaSoCu: new Date('2026-10-23T00:00:00Z'), tranCu: 30 }
        const OPTS_DEM = (apply: boolean, tm: any = TM): any => ({ ...OPTS(apply), taoMoiPhieuNhap: tm })
        const kv1 = (code: string, ngay: string | null, them: any = {}) =>
            banKV(code, [{ sku: 'TEST-BL1', sl: 1, gia: 100000 }], { id: 1000 + (++dem), purchaseDate: ngay ? NGAY(ngay) : undefined, ...them })
        const coPhieu = (kho: Kho, ma: string) => kho.pn.some(r => r.code === ma)

        const kho = taoKho()
        themPhieu(kho, { id: 'c1', code: 'PN-TEST-0100', ngay: '2026-05-10', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 1, gia: 100000 }] })
        const ds = [
            kv1('PN-TEST-0011', '2025-12-01'),                                  // lịch sử trước khi dùng Kengi
            kv1('PN-TEST-0012', '2026-03-31'),                                  // sát trước mốc
            kv1('PN-TEST-0013', '2026-10-15'),                                  // LÙI NGÀY: sau mốc, quá cửa sổ 45 ngày cũ
            kv1('PN-TEST-0014', '2026-12-07'),                                  // phiếu mới
            kv1('PN-TEST-0015', null),                                          // KV không trả ngày nhập
            kv1('PN-TEST-0100', '2026-05-10', { totalPayment: 100000 }),        // phiếu cũ ĐÃ có, KV trả tiền muộn
            { id: 2001, code: 'PN-TEST-0016_2001{DEL}', status: 4, total: 1, purchaseDate: NGAY('2025-11-01') },   // bản xoá của lịch sử
        ]
        const cThu = newCounters()
        await syncPurchaseOrders(giaTao(kho), ds, OPTS_DEM(false), cThu)
        ok('chạy thử: không tạo / không ghi gì', !kho.ghi.some(g => /^create:|importReceipt\.update/.test(g)) && kho.pn.length === 1, kho.ghi)
        const c = newCounters()
        await syncPurchaseOrders(giaTao(kho), ds, OPTS_DEM(true), c)
        ok('trước mốc (lịch sử trước khi dùng Kengi) ⇒ KHÔNG tạo', !coPhieu(kho, 'PN-TEST-0011') && !coPhieu(kho, 'PN-TEST-0012'), kho.pn.map(r => r.code))
        ok('…và bỏ ngay ở đầu vòng, không tốn truy vấn tìm mã', !kho.ghi.some(g => /findUnique:PN-TEST-001[126]/.test(g)), kho.ghi)
        ok('phiếu LÙI NGÀY sau mốc (quá cửa sổ 45 ngày cũ) ⇒ TẠO', coPhieu(kho, 'PN-TEST-0013'))
        ok('phiếu mới trong cửa sổ ⇒ TẠO như cũ', coPhieu(kho, 'PN-TEST-0014'))
        ok('thiếu ngày nhập ⇒ không đoán, không tạo, báo lý do', !coPhieu(kho, 'PN-TEST-0015') && c.errors.some(e => /PN-TEST-0015: KiotViet không trả ngày nhập/.test(e)), c.errors)
        ok('phiếu cũ ĐÃ có (ngoài cửa sổ 45 ngày) ⇒ vẫn theo KV: đổi đã trả', kho.pn.find(r => r.code === 'PN-TEST-0100')?.paidAmount === 100000)
        ok('dòng thông tin «2 phiếu … trước mốc đồng bộ 2026-04-01 … không nhập» — không tính lỗi', c.errors.some(e => /Phiếu nhập: 2 phiếu KiotViet có ngày nhập trước mốc đồng bộ 2026-04-01 /.test(e)) && c.failed === 0, c)
        ok('đếm: tạo 2 (lùi ngày + mới), cập nhật 1 (thanh toán)', c.created === 2 && c.updated === 1, c)
        const c2 = newCounters()
        await syncPurchaseOrders(giaTao(kho), ds, OPTS_DEM(true), c2)
        ok('chạy lại ⇒ hội tụ: không tạo, không cập nhật', c2.created === 0 && c2.updated === 0 && kho.pn.length === 3, { c2, pn: kho.pn.map(r => r.code) })

        const k2 = taoKho()
        const c3 = newCounters()
        await syncPurchaseOrders(giaTao(k2), [kv1('PN-TEST-0201', '2026-06-01'), kv1('PN-TEST-0202', '2026-07-01'), kv1('PN-TEST-0203', '2026-12-06')],
            OPTS_DEM(true, { ...TM, tranCu: 1 }), c3)
        ok('phiếu cũ định tạo QUÁ trần/lượt ⇒ giữ CẢ nhóm cũ, phiếu trong cửa sổ cũ vẫn tạo', !coPhieu(k2, 'PN-TEST-0201') && !coPhieu(k2, 'PN-TEST-0202') && coPhieu(k2, 'PN-TEST-0203'), k2.pn.map(r => r.code))
        ok('…và báo ⚠ một dòng (2 phiếu, trần 1)', c3.errors.some(e => /⚠ Phiếu nhập: 2 phiếu KiotViet ngày nhập trước .*quá trần 1 phiếu cũ\/lượt nên KHÔNG tự nhập/.test(e)), c3.errors)
        const c3b = newCounters()
        await syncPurchaseOrders(giaTao(k2), [kv1('PN-TEST-0201', '2026-06-01')], OPTS_DEM(true, { ...TM, tranCu: 1 }), c3b)
        ok('đối chứng: đúng trần (1 phiếu cũ) ⇒ tạo', coPhieu(k2, 'PN-TEST-0201'), k2.pn.map(r => r.code))

        const k3 = taoKho()
        const c4 = newCounters()
        await syncPurchaseOrders(giaTao(k3), [kv1('PN-TEST-0301', '2025-12-01')], OPTS(true), c4)
        ok('đồng bộ TAY (không đặt chốt) ⇒ vẫn tạo phiếu ngày nào cũng được, như cũ', coPhieu(k3, 'PN-TEST-0301') && c4.created === 1, c4)

        const k4 = taoKho()
        themPhieu(k4, { id: 'x1', code: 'PN-TEST-0400', ngay: '2026-03-01', dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 1, gia: 100000 }] })
        const c5 = newCounters()
        await syncPurchaseOrders(giaTao(k4), [{ id: 4001, code: 'PN-TEST-0400_4001{DEL}', status: 4, total: 100000, purchaseDate: NGAY('2026-03-01') }], OPTS_DEM(true), c5)
        ok('phiếu Kengi ĐÃ có dù trước mốc mà KV đã xoá ⇒ vẫn báo «cần huỷ» (bộ lọc đầu vòng không nuốt)', c5.errors.some(e => /PN-TEST-0400: ĐÃ XOÁ bên KiotViet mà Kengi vẫn giữ/.test(e)), c5.errors)

        console.log('— 11. Đã trả: đồng bộ CHỈ KÉO LÊN theo KV, không xoá khoản trả NCC ghi trong Kengi')
        {
            const k5 = taoKho()
            const mot1 = (id: string, code: string, daTra: number, them: any = {}) => themPhieu(k5, { id, code, ngay: '2026-08-16', daTra, dong: [{ sp: 'sp-1', sku: 'TEST-BL1', sl: 1, gia: 100000 }], ...them })
            mot1('p1', 'PN-TEST-0501', 100000)                       // trả đủ TRONG Kengi (/pay), KV không biết ⇒ KV 0
            mot1('p2', 'PN-TEST-0502', 30000)                        // Kengi trả 30k, KV ghi 50k ⇒ kéo lên 50k
            mot1('p3', 'PN-TEST-0503', 50000)                        // Kengi trả 50k, KV ghi 30k ⇒ giữ 50k
            mot1('p4', 'PN-TEST-0504', 0)                            // phiếu cũ: 'paid' mà paidAmount 0 (mặc định model)
            const p4 = k5.pn.find(r => r.code === 'PN-TEST-0504')!; p4.paymentStatus = 'paid'
            const ds5 = [
                kv1('PN-TEST-0501', '2026-08-16', { totalPayment: 0 }),
                kv1('PN-TEST-0502', '2026-08-16', { totalPayment: 50000 }),
                kv1('PN-TEST-0503', '2026-08-16', { totalPayment: 30000 }),
                kv1('PN-TEST-0504', '2026-08-16', { totalPayment: 0 }),
            ]
            const c6 = newCounters()
            await syncPurchaseOrders(giaTao(k5), ds5, OPTS_DEM(true), c6)
            const pn = (ma: string) => k5.pn.find(r => r.code === ma)!
            ok('trả đủ trong Kengi, KV 0 ⇒ GIỮ «đã trả» (không đưa về chưa trả)', pn('PN-TEST-0501').paidAmount === 100000 && pn('PN-TEST-0501').paymentStatus === 'paid', pn('PN-TEST-0501'))
            ok('KV trả NHIỀU hơn ⇒ kéo lên theo KV', pn('PN-TEST-0502').paidAmount === 50000 && pn('PN-TEST-0502').paymentStatus === 'partial', pn('PN-TEST-0502'))
            ok('KV trả ÍT hơn ⇒ giữ số Kengi', pn('PN-TEST-0503').paidAmount === 50000, pn('PN-TEST-0503'))
            ok("'paid' mà paidAmount 0, KV 0 ⇒ vẫn 'paid' (cùng thước /pay: paid = trả đủ tổng)", pn('PN-TEST-0504').paymentStatus === 'paid', pn('PN-TEST-0504'))
            ok('đếm: chỉ 1 cập nhật (kéo lên); báo gộp một dòng «3 phiếu Kengi ghi đã trả nhiều hơn KiotViet … giữ số Kengi»',
                c6.updated === 1 && c6.errors.some(e => /Phiếu nhập: 3 phiếu Kengi ghi đã trả nhiều hơn KiotViet .*giữ số Kengi/.test(e)), c6)
            const c7 = newCounters()
            await syncPurchaseOrders(giaTao(k5), ds5, OPTS_DEM(true), c7)
            ok('chạy lại ⇒ hội tụ (không lật qua lật lại)', c7.updated === 0 && pn('PN-TEST-0501').paymentStatus === 'paid', c7)

            // đường «KV sửa phiếu» cũng không được kéo đã trả xuống
            const k6 = taoKho(); themPhieu(k6, { id: 'q1', code: MA, dong: DONG_CU, daTra: 8 * 411 + 6 * 303 + 12 * 346 })   // 'paid' theo tổng cũ
            const kq6 = await capNhatPhieuNhapTheoKV(gia(k6), OPTS(true), await mot(k6, MA), KV_SUA(), newCounters(), { tuDong: true })
            const q1 = k6.pn.find(r => r.code === MA)!
            ok('KV sửa phiếu (tổng tăng), KV đã trả 0, Kengi đã trả đủ tổng CŨ ⇒ giữ số đã trả cũ (partial), không về 0',
                kq6.viec === 'da-cap-nhat' && q1.paidAmount === 8 * 411 + 6 * 303 + 12 * 346 && q1.paymentStatus === 'partial', { kq6, q1 })
            const k7 = taoKho(); themPhieu(k7, { id: 'q2', code: MA, dong: DONG_CU })
            await capNhatPhieuNhapTheoKV(gia(k7), OPTS(true), await mot(k7, MA), { ...KV_SUA(), totalPayment: 9258000 }, newCounters(), { tuDong: true })
            ok('KV sửa phiếu + KV đã trả đủ tổng mới ⇒ theo KV (paid)', k7.pn[0].paidAmount === 9258000 && k7.pn[0].paymentStatus === 'paid', k7.pn[0])
        }

        console.log('— 12. Khôi phục «đã trả NCC» bị đồng bộ cũ lật (POST /admin/khoi-phuc-tra-ncc-bi-lat)')
        {
            /* Kho giả riêng: CHỈ trả các trường có trong select (prisma thật cũng vậy — đọc trường không select ra undefined). */
            const chon = (x: any, select: any) => select ? Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, x[k]])) : { ...x }
            const khop = (x: any, w: any) => Object.entries(w || {}).every(([k, v]: [string, any]) =>
                v && typeof v === 'object' && !(v instanceof Date)
                    ? ('in' in v ? v.in.includes(x[k]) : 'gte' in v ? new Date(x[k]).getTime() >= new Date(v.gte).getTime() : 'contains' in v ? String(x[k] ?? '').includes(v.contains) : false)
                    : x[k] === v)
            const taoKP = () => {
                const k: any = { nk: [] as any[], pn: [] as any[], chi: [] as any[], log: [] as any[], ghiNk: [] as any[], ghiPn: 0, doiGiua: null as null | (() => void) }
                const sp: any = {
                    auditLog: {
                        findMany: async ({ where, select }: any) => k.nk.filter((x: any) => khop(x, where)).map((x: any) => chon(x, select)),
                        create: async ({ data }: any) => { k.ghiNk.push(data); return data },
                    },
                    importReceipt: {
                        findMany: async ({ where, select }: any) => k.pn.filter((x: any) => khop(x, where)).map((x: any) => chon(x, select)),
                        updateMany: async ({ where, data }: any) => {
                            if (k.doiGiua) { k.doiGiua(); k.doiGiua = null }
                            const r = k.pn.find((x: any) => khop(x, where)); if (!r) return { count: 0 }
                            Object.assign(r, data); k.ghiPn++; return { count: 1 }
                        },
                    },
                    expense: { findMany: async ({ where, select }: any) => k.chi.filter((x: any) => khop(x, where)).map((x: any) => chon(x, select)) },
                    kiotVietSyncLog: { findMany: async ({ where, select }: any) => k.log.filter((x: any) => khop(x, where)).map((x: any) => chon(x, select)) },
                    $transaction: async (fn: any) => fn(sp),
                }
                return { k, sp }
            }
            const { k, sp } = taoKP()
            const pn = (id: string, code: string, tong: number, daTra: number, tt: string, them: any = {}) =>
                k.pn.push({ id, code, supplierName: 'NCC thử', totalCost: tong, paidAmount: daTra, paymentStatus: tt, status: 'completed', ...them })
            const traLe = (luc: string, ma: string, tien: number, conLai: number, chiId: string, chiTT = 'active') => {
                k.nk.push({ action: 'pay_supplier', entity: 'ImportReceipt', entityId: 'id-' + ma, createdAt: new Date(luc), details: JSON.stringify({ code: ma, amount: tien, remaining: conLai }) })
                k.chi.push({ id: chiId, category: 'supplier_payment', description: `Trả tiền NCC NCC thử - phiếu nhập ${ma}`, amount: tien, status: chiTT, createdAt: new Date(luc) })
            }
            const traGop = (luc: string, phieu: { code: string; tra: number }[], chiId: string, chiTT = 'active') => {
                k.nk.push({ action: 'pay_supplier_batch', entity: 'ImportReceipt', entityId: chiId, createdAt: new Date(luc),
                    details: JSON.stringify({ tongTien: phieu.reduce((s, p) => s + p.tra, 0), soPhieu: phieu.length, phieu: phieu.map(p => ({ ...p, supplierName: 'NCC thử' })), phieuChiId: chiId }) })
                k.chi.push({ id: chiId, category: 'supplier_payment', description: `Trả gộp ${phieu.length} phiếu nhập cho NCC thử (${phieu.map(p => p.code).join(', ')})`,
                    amount: phieu.reduce((s, p) => s + p.tra, 0), status: chiTT, createdAt: new Date(luc) })
            }
            const keo = (luc: string, mau: { code: string; cu: number; moi: number }[]) => k.log.push({ startedAt: new Date(luc),
                details: JSON.stringify({ purchaseOrders: { mau: mau.map(m => ({ code: m.code, hanhDong: 'cập nhật thanh toán', daTraCu: m.cu, daTraMoi: m.moi, paymentStatus: 'unpaid' })) } }) })

            // A. trả gộp hai phiếu, đêm sau bị kéo về 0 ⇒ khôi phục đủ (paid)
            pn('a1', 'PN-TEST-0701', 300000, 0, 'unpaid'); pn('a2', 'PN-TEST-0702', 200000, 0, 'unpaid')
            traGop('2026-09-26T03:51:00Z', [{ code: 'PN-TEST-0701', tra: 300000 }, { code: 'PN-TEST-0702', tra: 200000 }], 'chi-a')
            keo('2026-10-18T17:02:00Z', [{ code: 'PN-TEST-0701', cu: 300000, moi: 0 }, { code: 'PN-TEST-0702', cu: 200000, moi: 0 }])
            // B. trả lẻ một phần, bị lật, bấm trả lại cùng số ba ngày liền (mỗi lần «còn lại» như nhau) ⇒ về đúng số sau lần cuối + cờ trùng
            pn('b1', 'PN-TEST-0703', 142000, 0, 'unpaid')
            traLe('2026-12-02T09:30:00Z', 'PN-TEST-0703', 78000, 64000, 'chi-b1'); keo('2026-12-02T19:27:00Z', [{ code: 'PN-TEST-0703', cu: 78000, moi: 0 }])
            traLe('2026-12-03T00:17:00Z', 'PN-TEST-0703', 78000, 64000, 'chi-b2'); keo('2026-12-03T17:02:00Z', [{ code: 'PN-TEST-0703', cu: 78000, moi: 0 }])
            traLe('2026-12-04T01:49:00Z', 'PN-TEST-0703', 78000, 64000, 'chi-b3'); keo('2026-12-04T19:53:00Z', [{ code: 'PN-TEST-0703', cu: 78000, moi: 0 }])
            // C. phiếu chi của lần trả cuối đã HUỶ ⇒ chỉ báo
            pn('c1', 'PN-TEST-0704', 50000, 0, 'unpaid')
            traLe('2026-11-01T02:00:00Z', 'PN-TEST-0704', 50000, 0, 'chi-c', 'cancelled'); keo('2026-11-01T17:00:00Z', [{ code: 'PN-TEST-0704', cu: 50000, moi: 0 }])
            // D. không có mẫu đồng bộ kéo xuống ⇒ chỉ báo (không đoán)
            pn('d1', 'PN-TEST-0705', 40000, 0, 'unpaid'); traLe('2026-11-02T02:00:00Z', 'PN-TEST-0705', 40000, 0, 'chi-d')
            // E. mẫu kéo xuống từ số KHÁC (tổng phiếu đã đổi giữa lúc trả và lúc lật) ⇒ chỉ báo
            pn('e1', 'PN-TEST-0706', 90000, 0, 'unpaid'); traGop('2026-11-03T02:00:00Z', [{ code: 'PN-TEST-0706', tra: 90000 }], 'chi-e')
            keo('2026-11-03T17:00:00Z', [{ code: 'PN-TEST-0706', cu: 70000, moi: 0 }])
            // F. phiếu trả trong Kengi chưa bị lật (lượt đêm mới giữ) ⇒ không cần
            pn('f1', 'PN-TEST-0707', 60000, 60000, 'paid'); traLe('2026-11-04T02:00:00Z', 'PN-TEST-0707', 60000, 0, 'chi-f')
            // G. phiếu đã huỷ ⇒ chỉ báo
            pn('g1', 'PN-TEST-0708', 30000, 0, 'unpaid', { status: 'cancelled' }); traLe('2026-11-05T02:00:00Z', 'PN-TEST-0708', 30000, 0, 'chi-g')
            keo('2026-11-05T17:00:00Z', [{ code: 'PN-TEST-0708', cu: 30000, moi: 0 }])
            // H. mẫu kéo xuống có nhưng TRƯỚC lần trả cuối (lần trả cuối chưa bị lật, phiếu đang hiện thiếu vì lý do khác) ⇒ chỉ báo
            pn('h1', 'PN-TEST-0709', 80000, 0, 'unpaid')
            traLe('2026-11-06T02:00:00Z', 'PN-TEST-0709', 80000, 0, 'chi-h1'); keo('2026-11-06T17:00:00Z', [{ code: 'PN-TEST-0709', cu: 80000, moi: 0 }])
            traLe('2026-11-08T02:00:00Z', 'PN-TEST-0709', 80000, 0, 'chi-h2')

            const thu = await khoiPhucTraNccBiLat(sp, { apply: false })
            const v = (ds: any[], ma: string) => ds.find(x => x.ma === ma)
            ok('chạy thử: KHÔNG ghi gì', k.ghiPn === 0 && k.ghiNk.length === 0, { ghiPn: k.ghiPn })
            ok('trả gộp bị lật ⇒ sẽ khôi phục đủ (paid)', v(thu, 'PN-TEST-0701')?.viec === 'se-khoi-phuc' && v(thu, 'PN-TEST-0701')?.daTraKhoiPhuc === 300000
                && v(thu, 'PN-TEST-0701')?.ttKhoiPhuc === 'paid' && v(thu, 'PN-TEST-0702')?.viec === 'se-khoi-phuc', [v(thu, 'PN-TEST-0701'), v(thu, 'PN-TEST-0702')])
            ok('trả lẻ ba lần bị lật ⇒ về đúng số sau lần cuối (tổng − còn lại, partial) + cờ trả trùng',
                v(thu, 'PN-TEST-0703')?.viec === 'se-khoi-phuc' && v(thu, 'PN-TEST-0703')?.daTraKhoiPhuc === 78000 && v(thu, 'PN-TEST-0703')?.ttKhoiPhuc === 'partial'
                && v(thu, 'PN-TEST-0703')?.traTrung?.soLan === 3 && v(thu, 'PN-TEST-0703')?.traTrung?.thua === 3 * 78000 - 142000, v(thu, 'PN-TEST-0703'))
            ok('phiếu chi lần trả cuối đã huỷ ⇒ chỉ báo', v(thu, 'PN-TEST-0704')?.viec === 'chi-bao' && /HUỶ/.test(v(thu, 'PN-TEST-0704')?.lyDo || ''), v(thu, 'PN-TEST-0704'))
            ok('không có dấu vết đồng bộ kéo xuống ⇒ chỉ báo (không đoán)', v(thu, 'PN-TEST-0705')?.viec === 'chi-bao' && /không đủ bằng chứng/.test(v(thu, 'PN-TEST-0705')?.lyDo || ''), v(thu, 'PN-TEST-0705'))
            ok('kéo xuống từ số khác (tổng đã đổi) ⇒ chỉ báo', v(thu, 'PN-TEST-0706')?.viec === 'chi-bao', v(thu, 'PN-TEST-0706'))
            ok('chưa bị lật ⇒ không cần', v(thu, 'PN-TEST-0707')?.viec === 'khong-can', v(thu, 'PN-TEST-0707'))
            ok('phiếu đã huỷ ⇒ chỉ báo', v(thu, 'PN-TEST-0708')?.viec === 'chi-bao' && v(thu, 'PN-TEST-0708')?.lyDo === 'Phiếu đã huỷ', v(thu, 'PN-TEST-0708'))
            ok('kéo xuống TRƯỚC lần trả cuối ⇒ chỉ báo', v(thu, 'PN-TEST-0709')?.viec === 'chi-bao', v(thu, 'PN-TEST-0709'))

            const motMa = await khoiPhucTraNccBiLat(sp, { apply: true, ma: ['PN-TEST-0701'] })
            const a1 = k.pn.find((x: any) => x.code === 'PN-TEST-0701'), a2 = k.pn.find((x: any) => x.code === 'PN-TEST-0702')
            ok('ghi thật lọc một mã ⇒ CHỈ phiếu đó đổi (paid đủ tổng), phiếu cùng lần gộp để nguyên', motMa.length === 1 && motMa[0].viec === 'da-khoi-phuc'
                && a1.paidAmount === 300000 && a1.paymentStatus === 'paid' && a2.paidAmount === 0 && k.ghiPn === 1, { motMa, a1, a2 })
            const nk1 = k.ghiNk[0] && JSON.parse(k.ghiNk[0].details)
            ok("nhật ký 'khoi_phuc_da_tra_ncc' giữ số CŨ + bằng chứng (đảo lại được)", k.ghiNk[0]?.action === 'khoi_phuc_da_tra_ncc' && k.ghiNk[0]?.entityId === 'a1'
                && nk1?.cu?.paidAmount === 0 && nk1?.cu?.paymentStatus === 'unpaid' && nk1?.moi?.paidAmount === 300000 && nk1?.dongBoKeoXuong?.cu === 300000, k.ghiNk[0])

            k.doiGiua = () => { const b1 = k.pn.find((x: any) => x.code === 'PN-TEST-0703'); b1.paidAmount = 1000; b1.paymentStatus = 'partial' }
            const that = await khoiPhucTraNccBiLat(sp, { apply: true })
            ok('ghi thật: phiếu bị đổi giữa lúc đọc và lúc ghi ⇒ KHÔNG ghi đè (khoá lạc quan), báo lỗi', v(that, 'PN-TEST-0703')?.viec === 'loi'
                && k.pn.find((x: any) => x.code === 'PN-TEST-0703').paidAmount === 1000, v(that, 'PN-TEST-0703'))
            ok('ghi thật: phiếu còn lại cùng lần gộp được khôi phục; phiếu đã khôi phục ⇒ không cần', v(that, 'PN-TEST-0702')?.viec === 'da-khoi-phuc'
                && a2.paidAmount === 200000 && a2.paymentStatus === 'paid' && v(that, 'PN-TEST-0701')?.viec === 'khong-can', [v(that, 'PN-TEST-0701'), v(that, 'PN-TEST-0702')])
            const b1 = k.pn.find((x: any) => x.code === 'PN-TEST-0703'); b1.paidAmount = 0; b1.paymentStatus = 'unpaid'
            const lan3 = await khoiPhucTraNccBiLat(sp, { apply: true })
            ok('chạy lại sau khi trả phiếu về trạng thái bị lật ⇒ khôi phục 78.000 partial', v(lan3, 'PN-TEST-0703')?.viec === 'da-khoi-phuc' && b1.paidAmount === 78000 && b1.paymentStatus === 'partial', v(lan3, 'PN-TEST-0703'))
            const ghiTruoc = k.ghiPn
            const hoiTu = await khoiPhucTraNccBiLat(sp, { apply: true })
            ok('chạy lại lần nữa ⇒ hội tụ: không còn gì để khôi phục, không ghi thêm', hoiTu.every(x => x.viec !== 'da-khoi-phuc' && x.viec !== 'se-khoi-phuc') && k.ghiPn === ghiTruoc, hoiTu.map(x => [x.ma, x.viec]))
            ok('chỉ báo / không cần KHÔNG bao giờ ghi: C, D, E, G, H vẫn 0', ['PN-TEST-0704', 'PN-TEST-0705', 'PN-TEST-0706', 'PN-TEST-0708', 'PN-TEST-0709']
                .every(m => k.pn.find((x: any) => x.code === m).paidAmount === 0))

            const adm = fs.readFileSync(path.join(__dirname, '../src/routes/admin.ts'), 'utf8')
            ok('route /admin/khoi-phuc-tra-ncc-bi-lat: mặc định CHẠY THỬ (apply phải === true)', /router\.post\('\/khoi-phuc-tra-ncc-bi-lat'[\s\S]{0,400}const apply = b\.apply === true/.test(adm))
        }

        const run = fs.readFileSync(path.join(__dirname, '../src/services/kiotvietRunner.ts'), 'utf8')
        const dem2 = fs.readFileSync(path.join(__dirname, '../src/cron/kiotvietNightly.ts'), 'utf8')
        ok('runner: quét toàn bộ CHỈ khi có chốt tạo mới đi kèm', /const quetHetPhieuNhap = !!\(phieuNhap\?\.quetHet && phieuNhap\.taoMoi\)/.test(run)
            && /quetHetPhieuNhap \? \{\}/.test(run) && /baseOpts\.taoMoiPhieuNhap = quetHetPhieuNhap \?/.test(run))
        ok('cron đêm: bật quét toàn bộ, mốc = phiếu đồng bộ KV sớm nhất (hoặc cửa sổ 45 ngày nếu sớm hơn)', /const QUET_HET_PHIEU_NHAP = true/.test(dem2)
            && /userName: 'KiotViet Sync'/.test(dem2) && /tuNgay: mocDau && mocDau < cuaSoCu \? mocDau : cuaSoCu/.test(dem2))
    }

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt · ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
main().catch(e => { console.error('LỖI CHẠY:', e); process.exit(1) })
