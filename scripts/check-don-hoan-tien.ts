/**
 * Kiểm ĐẢO PHIẾU BÁN CỦA ĐƠN SÀN ĐÃ HOÀN TIỀN — npx tsx scripts/check-don-hoan-tien.ts
 *
 * Đường GHI vào sổ thật (huỷ phiếu, đảo bút toán, cộng kho). Bộ này canh:
 *   - nhận diện bằng TIỀN: chỉ hoàn TOÀN BỘ mới đảo; sàn bồi thường / hoàn một phần / chưa rõ ⇒ giữ phiếu;
 *   - chế độ 'khi-hang-ve': KHÔNG cộng kho, GIỮ giá vốn; trạm quay nhận nguyên vẹn mới cộng + đảo giá vốn (một lần);
 *   - chế độ 'cong-kho': cộng đúng phần còn âm của thẻ kho, lý do thẻ kho TRÙNG chuỗi lib/hangHoanHu đọc;
 *   - chạy lại không cộng / không đảo thêm; phiếu huỷ bởi đường khác thì không đụng; đơn còn trong bảng thì giành cờ;
 *   - công tắc DAO_PHIEU_HOAN_TIEN tắt ⇒ lượt tự động KHÔNG ghi gì;
 *   - lời việc «Hàng hoàn chưa nhận» (Việc cần làm) nói đúng kho đã / chưa cộng theo công tắc (mục [14]);
 *   - không câu nào ghi vào EInvoice.
 * Số liệu đều là số giả.
 */
import fs from 'fs'
import path from 'path'
import {
    phanLoaiTienHoanShopee, phanLoaiTienHoanTikTok, hangVeTuGhiChu, quyetDinhDaoPhieu, refCanDao, cheDoKhoTuBien, maDonTuPhieuTra,
    laLoiKetNoiCsdl, LY_DO_HOAN_KHO, DAU_DAO_HOAN_TIEN, DAU_CHO_HANG_VE, DAU_DA_CONG_KHO, type DauVaoDao,
} from '../src/lib/donHoanTienSan'
import { daoMotPhieu, congKhoKhiHangVeNguyenVen, soatTienHoanShopeeTheoLich, daoPhieuTikTokDaHoan } from '../src/services/daoPhieuDonHoanTien'
import { DAU_NHAN_HOAN, DAU_VAO_KHO_HU } from '../src/lib/nhanHangHoan'
import { isReversalStatus, laTrangThaiHuyHoan } from '../src/services/onlineOrderReversal'
import { chiTietHangHoanChuaNhan } from '../src/lib/viecVuTra'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}

// ── Sổ giả: mỗi bảng một mảng; mọi lần ghi được đếm ─────────────────────────
type Row = Record<string, any>
function chon(r: Row | undefined | null, select?: Record<string, any>) {
    if (!r) return null
    if (!select) return { ...r }
    const o: Row = {}
    for (const k of Object.keys(select)) if (select[k]) o[k] = r[k]
    return o
}
const khop = (r: Row, where: Row = {}) => Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('in' in v) return (v.in as any[]).includes(r[k])
        if ('startsWith' in v) return String(r[k] ?? '').startsWith(v.startsWith)
        if ('not' in v) return r[k] !== v.not
        return false
    }
    return (r[k] ?? null) === (v ?? null)
})

function soGia(init: Partial<Record<'tx' | 'don' | 'the' | 'hang' | 'bt' | 'tra' | 'traItem', Row[]>> & { khoa?: Row | null } = {}) {
    const db = {
        tx: init.tx || [], don: init.don || [], the: init.the || [], hang: init.hang || [], bt: init.bt || [],
        tra: init.tra || [], traItem: init.traItem || [], tin: [] as Row[],
    }
    const ghi = { tx: 0, don: 0, the: 0, bt: 0, traItem: 0, einvoice: 0, chinhKho: [] as Array<{ productId: string; sl: number }> }
    const sp: any = {
        transaction: {
            findFirst: async ({ where, select }: any) => chon(db.tx.find(r => khop(r, where)), select),
            findMany: async ({ where, select }: any) => db.tx.filter(r => khop(r, where)).map(r => chon(r, select)),
            updateMany: async ({ where, data }: any) => {
                const ds = db.tx.filter(r => khop(r, where))
                for (const r of ds) Object.assign(r, data)
                ghi.tx += ds.length
                return { count: ds.length }
            },
        },
        onlineOrder: {
            findFirst: async ({ where, select }: any) => chon(db.don.find(r => khop(r, where)), select),
            updateMany: async ({ where, data }: any) => {
                const ds = db.don.filter(r => khop(r, where))
                for (const r of ds) Object.assign(r, data)
                ghi.don += ds.length
                return { count: ds.length }
            },
        },
        inventoryTransaction: {
            groupBy: async ({ where }: any) => {
                const m = new Map<string, number>()
                for (const r of db.the.filter(r => khop(r, where))) m.set(r.productId, (m.get(r.productId) || 0) + r.quantity)
                return [...m].map(([productId, q]) => ({ productId, _sum: { quantity: q } }))
            },
            aggregate: async ({ where }: any) => ({ _sum: { quantity: db.the.filter(r => khop(r, where)).reduce((s, r) => s + r.quantity, 0) } }),
            findFirst: async ({ where, select }: any) => chon(db.the.find(r => khop(r, where)), select),
            create: async ({ data }: any) => { db.the.push({ ...data }); ghi.the++; return data },
        },
        product: { findMany: async ({ where, select }: any) => db.hang.filter(r => khop(r, where)).map(r => chon(r, select)) },
        journalEntry: {
            findMany: async ({ where }: any) => db.bt.filter(r => khop(r, where)).map(r => ({ ...r })),
            count: async ({ where }: any) => db.bt.filter(r => khop(r, where)).length,
            create: async ({ data }: any) => {
                if (db.bt.some(r => r.reference === data.reference)) throw Object.assign(new Error('trùng'), { code: 'P2002' })
                db.bt.push({ ...data }); ghi.bt++
                return data
            },
        },
        returnOrder: { findMany: async ({ where, select }: any) => db.tra.filter(r => khop(r, where)).map(r => chon(r, select)) },
        returnItem: {
            updateMany: async ({ where, data }: any) => {
                const ds = db.traItem.filter(r => khop(r, where))
                for (const r of ds) Object.assign(r, data)
                ghi.traItem += ds.length
                return { count: ds.length }
            },
        },
        periodLock: { findFirst: async () => init.khoa ?? null },
        storeSettings: { findFirst: async () => ({ khoMeMa: null }) },
        notification: { create: async ({ data }: any) => { db.tin.push(data); return { id: `n${db.tin.length}` } } },
        // Mọi lời gọi tới EInvoice ngoài ĐỌC đều là lỗi
        eInvoice: new Proxy({}, { get: (_t, k) => (k === 'findMany' || k === 'count') ? async () => (k === 'count' ? 0 : []) : async () => { ghi.einvoice++; return null } }),
        $transaction: async (fn: any) => fn(sp),
        $queryRawUnsafe: async (sql: string, ...p: any[]) => {
            // Ứng viên lượt soát tiền Shopee: vụ trả của gian, approved/refunded/rejected, trong cửa sổ, phiếu còn sống
            if (/FROM "ReturnOrder" r\s+JOIN "Transaction" t/.test(sql)) {
                const tu = new Date(p[1]).getTime()
                const ra: Row[] = []
                for (const r of db.tra) {
                    if (!String(r.code).startsWith('RTN-SH-') || r.channelId !== p[0] || !['approved', 'refunded', 'rejected'].includes(r.status)) continue
                    if (!(new Date(r.createdAt).getTime() > tu)) continue
                    const so = String(r.originalInvoice).startsWith('SPE-') ? `ONLINE-${r.originalInvoice}` : `ONLINE-SPE-${r.originalInvoice}`
                    const t = db.tx.find(x => x.receiptNumber === so && !['voided', 'returned'].includes(x.status))
                    if (!t) continue
                    const duyet = ['approved', 'refunded'].includes(r.status)
                    const co = ra.find(x => x.receiptNumber === so)
                    if (co) co.daDuyet = co.daDuyet || duyet
                    else ra.push({ id: t.id, receiptNumber: so, status: t.status, ngay: t.transactionDate, daDuyet: duyet })
                }
                return ra.sort((a, b) => a.receiptNumber.localeCompare(b.receiptNumber))
            }
            throw new Error(`SQL lạ trong sổ giả: ${sql.slice(0, 80)}`)
        },
    }
    const chinhKho: any = async (_c: any, productId: string, _b: any, sl: number) => { ghi.chinhKho.push({ productId, sl }) }
    return { sp, db, ghi, chinhKho }
}

const bt = (ref: string, no: string, co: string, tien: number) =>
    ({ reference: ref, debitAccount: no, debitAccountName: no, creditAccount: co, creditAccountName: co, amount: tien, referenceType: 'online', branchId: null, date: '2026-08-20' })
const ngay = new Date('2026-08-20T03:00:00Z')
/** Một đơn Shopee đã bán: phiếu 100k, thẻ kho trừ 2 cái p1 + 1 cái p2 (đã GỘP sang mã khác), bút toán đủ bộ. */
function donMau(ma: string, o: { conDon?: boolean; stockDeducted?: boolean; status?: string; notes?: string | null } = {}) {
    const so = `ONLINE-${ma}`
    return {
        tx: [{ id: `t-${ma}`, receiptNumber: so, status: o.status ?? 'completed', notes: o.notes ?? null, total: 100000, transactionDate: ngay, createdAt: ngay }],
        don: o.conDon ? [{ id: `d-${ma}`, orderNumber: ma, channelId: 'g1', internalNote: null, stockDeducted: o.stockDeducted ?? true, status: 'COMPLETED' }] : [],
        the: [
            { referenceId: so, productId: 'p1', quantity: -2, productName: 'Mũi vít', productSku: 'MV', reason: 'Bán hàng online' },
            { referenceId: so, productId: 'p2', quantity: -1, productName: 'Hàng cũ', productSku: 'HC', reason: 'Bán hàng online' },
        ],
        hang: [{ id: 'p1', mergedIntoId: null }, { id: 'p2', mergedIntoId: 'p9' }],
        bt: [
            bt(`SALE-${so}`, '131-SHOPEE', '511', 90000), bt(`VAT-${so}`, '131-SHOPEE', '33311', 10000),
            bt(`COGS-${so}`, '632', '156', 60000),
        ],
    }
}

async function main() {
    console.log('\n[0] Đảo sổ lúc TO_RETURN gắn với công tắc đảo theo tiền (02/12/2026, mục 1f)')
    // null = công tắc tắt (undefined sẽ rơi về process.env — ca riêng bên dưới)
    ok('TO_RETURN + công tắc TẮT ⇒ vẫn đảo như cũ (Shopee không có đường nào khác tới đảo)', isReversalStatus('TO_RETURN', null) === true)
    ok('TO_RETURN + công tắc rỗng / giá trị lạ ⇒ coi là tắt, vẫn đảo', isReversalStatus('TO_RETURN', '') && isReversalStatus('TO_RETURN', 'bat'))
    ok('TO_RETURN + khi-hang-ve ⇒ KHÔNG đảo (đường tiền hoàn lo)', isReversalStatus('TO_RETURN', 'khi-hang-ve') === false)
    ok('TO_RETURN + cong-kho ⇒ KHÔNG đảo', isReversalStatus('TO_RETURN', 'cong-kho') === false)
    ok('CANCELLED / cancelled / returned vẫn đảo dù công tắc bật hay tắt',
        ['CANCELLED', 'cancelled', 'returned'].every(s => isReversalStatus(s, 'cong-kho') && isReversalStatus(s, 'khi-hang-ve') && isReversalStatus(s, null)))
    ok('IN_CANCEL / cancelling / COMPLETED / rỗng ⇒ không đảo',
        !isReversalStatus('IN_CANCEL', null) && !isReversalStatus('cancelling', null) && !isReversalStatus('COMPLETED', 'cong-kho') && !isReversalStatus(null) && !isReversalStatus(''))
    {
        const cu = process.env.DAO_PHIEU_HOAN_TIEN
        try {
            process.env.DAO_PHIEU_HOAN_TIEN = 'khi-hang-ve'
            const batThi = isReversalStatus('TO_RETURN')
            delete process.env.DAO_PHIEU_HOAN_TIEN
            const tatThi = isReversalStatus('TO_RETURN')
            ok('không truyền công tắc ⇒ đọc process.env LÚC GỌI (bật: không đảo, tắt: đảo)', batThi === false && tatThi === true, { batThi, tatThi })
        } finally {
            if (cu === undefined) delete process.env.DAO_PHIEU_HOAN_TIEN
            else process.env.DAO_PHIEU_HOAN_TIEN = cu
        }
    }
    ok('nhận diện huỷ/hoàn (phiếu nhặt hàng) vẫn tính TO_RETURN, không theo công tắc',
        laTrangThaiHuyHoan('TO_RETURN') && laTrangThaiHuyHoan('CANCELLED') && laTrangThaiHuyHoan('returned') && !laTrangThaiHuyHoan('COMPLETED') && !laTrangThaiHuyHoan(null))

    console.log('\n[1] Phân nhóm theo TIỀN — Shopee')
    const A1 = phanLoaiTienHoanShopee({ escrowAmount: -2700, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: -2700, dieuChinh: 0, giaBan: 0, hoanTien: -100000 })
    ok('escrow −2.700, giá bán về 0 ⇒ hoàn toàn bộ', A1.nhom === 'hoan-toan-bo' && A1.thucNhan === -2700, A1)
    const A2 = phanLoaiTienHoanShopee({ escrowAmount: 80000, totalFees: 20000, affiliateFee: 0, escrowSauDieuChinh: -5000, dieuChinh: -85000, giaBan: 0, hoanTien: 0, lyDoDieuChinh: ['Trả hàng/ Hoàn tiền: -85000'] })
    ok('escrow DƯƠNG + điều chỉnh âm lớn hơn, giá bán 0 ⇒ hoàn toàn bộ', A2.nhom === 'hoan-toan-bo' && A2.thucNhan === -5000, A2)
    const B = phanLoaiTienHoanShopee({ escrowAmount: 80000, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: 82000, dieuChinh: 2000, giaBan: 0, hoanTien: 0 })
    ok('giá bán 0 mà thực nhận > 0 ⇒ sàn bồi thường, GIỮ phiếu', B.nhom === 'boi-thuong', B)
    const C = phanLoaiTienHoanShopee({ escrowAmount: 60000, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: 60000, dieuChinh: 0, giaBan: 70000, hoanTien: -30000 })
    ok('giá bán còn > 0, thực nhận > 0 ⇒ hoàn một phần, GIỮ phiếu', C.nhom === 'hoan-mot-phan', C)
    const C0 = phanLoaiTienHoanShopee({ escrowAmount: 60000, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: -1000, dieuChinh: -61000, giaBan: 70000, hoanTien: 0 })
    ok('giá bán còn > 0 mà thực nhận ≤ 0 ⇒ chưa rõ (xem tay), không đảo', C0.nhom === 'chua-ro', C0)
    ok('không có số quyết toán ⇒ chưa rõ', phanLoaiTienHoanShopee(null).nhom === 'chua-ro')
    ok('bản đọc thiếu giá bán ⇒ chưa rõ (không đoán)', phanLoaiTienHoanShopee({ escrowAmount: -2700, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: -2700, dieuChinh: 0, hoanTien: -100000 }).nhom === 'chua-ro')
    const T = phanLoaiTienHoanShopee({ escrowAmount: 85000, totalFees: 15000, affiliateFee: 0, escrowSauDieuChinh: 85000, dieuChinh: 0, giaBan: 100000, hoanTien: 0 })
    ok('đơn thường ⇒ không hoàn', T.nhom === 'khong-hoan', T)

    console.log('\n[2] Phân nhóm theo TIỀN — TikTok')
    ok('vụ trả chưa refunded ⇒ không hoàn', phanLoaiTienHoanTikTok({ trangThaiVuTra: 'approved', tienHoan: 100000, tienPhieu: 100000 }).nhom === 'khong-hoan')
    ok('refunded đủ tiền phiếu ⇒ hoàn toàn bộ', phanLoaiTienHoanTikTok({ trangThaiVuTra: 'refunded', tienHoan: 100500, tienPhieu: 100000 }).nhom === 'hoan-toan-bo')
    ok('refunded lệch dưới 1.000đ vẫn là trọn đơn', phanLoaiTienHoanTikTok({ trangThaiVuTra: 'refunded', tienHoan: 99200, tienPhieu: 100000 }).nhom === 'hoan-toan-bo')
    ok('refunded ít hơn tiền phiếu ⇒ một phần, GIỮ phiếu', phanLoaiTienHoanTikTok({ trangThaiVuTra: 'refunded', tienHoan: 40000, tienPhieu: 100000 }).nhom === 'hoan-mot-phan')
    ok('refunded không ghi tiền ⇒ chưa rõ', phanLoaiTienHoanTikTok({ trangThaiVuTra: 'refunded', tienHoan: null, tienPhieu: 100000 }).nhom === 'chua-ro')

    console.log('\n[3] Hàng về chưa (dòng trạm quay)')
    ok('không dòng nào ⇒ chưa', hangVeTuGhiChu([null, 'ghi chú khác']) === 'chua')
    ok('nhận nguyên vẹn ⇒ nguyen-ven', hangVeTuGhiChu([`${DAU_NHAN_HOAN} 01/12 10:00 — Nguyên vẹn — a@b`]) === 'nguyen-ven')
    ok('nhận vỡ ⇒ khac', hangVeTuGhiChu([`${DAU_NHAN_HOAN} 01/12 10:00 — Vỡ, hư hỏng`]) === 'khac')
    ok('một phiếu nguyên vẹn + một phiếu vỡ ⇒ khac (không cộng tồn bán được)', hangVeTuGhiChu([`${DAU_NHAN_HOAN} x — Nguyên vẹn`, `${DAU_NHAN_HOAN} y — Vỡ, hư hỏng`]) === 'khac')
    ok('đã vào kho hư ⇒ kho-hu', hangVeTuGhiChu([`${DAU_NHAN_HOAN} x — Vỡ, hư hỏng\n${DAU_VAO_KHO_HU} …`]) === 'kho-hu')

    console.log('\n[4] Quyết định')
    const q = (x: Partial<DauVaoDao>) => quyetDinhDaoPhieu({ nhom: 'hoan-toan-bo', lyDoNhom: 'hoàn', trangThaiPhieu: 'completed', ngayPhieu: '2026-08-20', ngayKhoaSo: null, cheDoKho: 'khi-hang-ve', hangVe: 'chua', daCoButToanTraHang: false, ...x })
    let r = q({})
    ok('khi-hang-ve + hàng chưa về ⇒ đảo phiếu, KHÔNG cộng kho', r.hanhDong === 'dao-phieu-cho-hang' && !r.congKho && r.daoDoanhThu, r)
    r = q({ hangVe: 'nguyen-ven' })
    ok('khi-hang-ve + trạm quay nhận nguyên vẹn ⇒ cộng kho', r.hanhDong === 'dao-phieu-cong-kho' && r.congKho, r)
    r = q({ hangVe: 'khac' })
    ok('khi-hang-ve + hàng về vỡ ⇒ không cộng tồn bán được', r.hanhDong === 'dao-phieu-cho-hang' && !r.congKho, r)
    r = q({ cheDoKho: 'cong-kho' })
    ok('cong-kho ⇒ cộng kho ngay', r.hanhDong === 'dao-phieu-cong-kho', r)
    r = q({ cheDoKho: 'cong-kho', hangVe: 'kho-hu' })
    ok('cong-kho nhưng hàng đã vào Kho Hư Hỏng ⇒ KHÔNG cộng tồn bán được', r.hanhDong === 'dao-phieu-cho-hang' && !r.congKho, r)
    ok('phiếu đã huỷ ⇒ bỏ qua', q({ trangThaiPhieu: 'voided' }).hanhDong === 'bo-qua')
    ok('sàn bồi thường ⇒ bỏ qua', q({ nhom: 'boi-thuong' }).hanhDong === 'bo-qua')
    ok('hoàn một phần ⇒ bỏ qua', q({ nhom: 'hoan-mot-phan' }).hanhDong === 'bo-qua')
    ok('kỳ đã khoá sổ (khoá ≥ ngày phiếu) ⇒ bỏ qua', q({ ngayKhoaSo: '2026-08-31' }).hanhDong === 'bo-qua')
    ok('khoá sổ TRƯỚC ngày phiếu ⇒ vẫn đảo', q({ ngayKhoaSo: '2026-07-31' }).hanhDong !== 'bo-qua')
    r = q({ daCoButToanTraHang: true })
    ok('đã có bút toán trả hàng RET- ⇒ KHÔNG đảo doanh thu lần hai', r.hanhDong !== 'bo-qua' && !r.daoDoanhThu, r)

    console.log('\n[5] Bút toán sẽ đảo + công tắc + mã')
    const co = new Set(['SALE-ONLINE-SPE-X', 'VAT-ONLINE-SPE-X', 'COGS-ONLINE-SPE-X', 'DISC-ONLINE-SPE-X', 'REV-DISC-ONLINE-SPE-X'])
    const r1 = refCanDao('ONLINE-SPE-X', co, { daoDoanhThu: true, daoGiaVon: false })
    ok('chờ hàng về: đảo SALE/VAT, GIỮ COGS, bỏ DISC đã đảo', r1.join() === 'SALE-ONLINE-SPE-X,VAT-ONLINE-SPE-X', r1)
    const r2 = refCanDao('ONLINE-SPE-X', co, { daoDoanhThu: true, daoGiaVon: true })
    ok('cộng kho: đảo cả COGS', r2.includes('COGS-ONLINE-SPE-X') && r2.length === 3, r2)
    ok('RET- đã có: chỉ còn COGS (khi cộng kho)', refCanDao('ONLINE-SPE-X', co, { daoDoanhThu: false, daoGiaVon: true }).join() === 'COGS-ONLINE-SPE-X')
    ok('công tắc: rỗng / "1" ⇒ tắt', cheDoKhoTuBien(undefined) === null && cheDoKhoTuBien('') === null && cheDoKhoTuBien('1') === null)
    ok('công tắc: hai giá trị hợp lệ', cheDoKhoTuBien('khi-hang-ve') === 'khi-hang-ve' && cheDoKhoTuBien(' cong-kho ') === 'cong-kho')
    ok('mã đơn từ phiếu trả', maDonTuPhieuTra('RTN-SH-9', 'ABC') === 'SPE-ABC' && maDonTuPhieuTra('RTN-TT-9', '123') === 'TIK-123'
        && maDonTuPhieuTra('RTN-SH-9', 'SPE-ABC') === 'SPE-ABC' && maDonTuPhieuTra('RTN-9', 'X') === null)
    ok('lỗi mất CSDL (P1001 / hết chờ pool) ⇒ có; lỗi dữ liệu / lỗi sàn ⇒ không',
        laLoiKetNoiCsdl("code=P1001 | Can't reach database server at `/cloudsql/x`") && laLoiKetNoiCsdl('code=P2024 | Timed out fetching a new connection from the connection pool')
        && !laLoiKetNoiCsdl('code=P2002 | Unique constraint failed') && !laLoiKetNoiCsdl('Shopee error_auth: token') && !laLoiKetNoiCsdl(null))
    const goc = path.resolve(__dirname, '..')
    const docNguon = (f: string) => fs.readFileSync(path.join(goc, f), 'utf8')
    ok('lý do thẻ kho TRÙNG chuỗi onlineOrderReversal ghi', docNguon('src/services/onlineOrderReversal.ts').includes(`reason: '${LY_DO_HOAN_KHO}'`))
    ok('lý do thẻ kho TRÙNG chuỗi lib/hangHoanHu đọc (món đã nằm trong tồn bán được)', docNguon('src/lib/hangHoanHu.ts').includes(`reason: '${LY_DO_HOAN_KHO}'`))
    ok('returnSync gọi lượt soát tiền Shopee + đường TikTok đơn đã dọn', /soatTienHoanShopeeTheoLich\(/.test(docNguon('src/services/returnSync.ts')) && (docNguon('src/services/returnSync.ts').match(/daoPhieuTikTokDaHoan\(/g) || []).length === 2)
    ok('route admin: ghi thật bắt buộc nói cheDoKho', /if \(apply && !cheDoKho\)/.test(docNguon('src/routes/admin.ts')))
    ok('trạm quay gọi cộng kho khi hàng về nguyên vẹn', /congKhoKhiHangVeNguyenVen\(/.test(docNguon('src/routes/onlineOrders.ts')))

    console.log('\n[6] Đảo một phiếu — chế độ chờ hàng về (đơn đã bị dọn)')
    {
        const s = soGia(donMau('SPE-A'))
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-A', soPhieu: 'ONLINE-SPE-A', congKho: false, daoDoanhThu: true, lyDo: 'hoàn', homNay: '2026-12-01' }, { chinhKho: s.chinhKho })
        const t = s.db.tx[0]!
        ok('phiếu huỷ, ghi dấu đảo + dấu CHỜ', kq.huyPhieu && t.status === 'voided' && t.notes.includes(DAU_DAO_HOAN_TIEN) && t.notes.includes(DAU_CHO_HANG_VE) && !t.notes.includes(DAU_DA_CONG_KHO), { kq, notes: t.notes })
        ok('KHÔNG cộng kho, không thêm thẻ kho', s.ghi.chinhKho.length === 0 && s.ghi.the === 0)
        ok('đảo SALE + VAT, GIỮ COGS', s.db.bt.some(b => b.reference === 'REV-SALE-ONLINE-SPE-A') && s.db.bt.some(b => b.reference === 'REV-VAT-ONLINE-SPE-A') && !s.db.bt.some(b => b.reference === 'REV-COGS-ONLINE-SPE-A'))
        const dao = s.db.bt.find(b => b.reference === 'REV-SALE-ONLINE-SPE-A')!
        ok('bút toán đảo đổi chỗ Nợ/Có, cùng số tiền, ngày hôm nay', dao.debitAccount === '511' && dao.creditAccount === '131-SHOPEE' && dao.amount === 90000 && dao.date === '2026-12-01')
        ok('không ghi EInvoice', s.ghi.einvoice === 0)

        console.log('\n[7] Trạm quay nhận hàng NGUYÊN VẸN sau đó')
        s.db.traItem.push({ returnOrderId: 'r1', restocked: false })
        const k1 = await congKhoKhiHangVeNguyenVen(s.sp, 'SPE-A', { returnOrderId: 'r1', homNay: '2026-12-05' }, { chinhKho: s.chinhKho })
        ok('cộng đúng phần còn âm (2 cái p1), bỏ hàng đã gộp kèm lý do', k1?.congKho === 2 && s.ghi.chinhKho.length === 1 && s.ghi.chinhKho[0]!.sl === 2 && (k1?.boQua || []).some(x => /gộp/.test(x)), k1)
        const dongThe = s.db.the.find(x => x.quantity > 0)
        ok('thẻ kho: lý do chuẩn, tham chiếu ONLINE-, loại in', dongThe?.reason === LY_DO_HOAN_KHO && dongThe?.referenceId === 'ONLINE-SPE-A' && dongThe?.type === 'in', dongThe)
        ok('đảo giá vốn COGS lúc hàng về', s.db.bt.some(b => b.reference === 'REV-COGS-ONLINE-SPE-A'))
        ok('dòng phiếu trả đánh dấu đã nhập kho (nút Trả hàng khỏi cộng lần hai)', s.db.traItem[0]!.restocked === true)
        ok('phiếu mang dấu ĐÃ cộng', String(s.db.tx[0]!.notes).includes(DAU_DA_CONG_KHO))
        const k2 = await congKhoKhiHangVeNguyenVen(s.sp, 'SPE-A', { homNay: '2026-12-06' }, { chinhKho: s.chinhKho })
        ok('quét lần hai ⇒ không làm gì', k2 === null && s.ghi.chinhKho.length === 1)
        const btTruoc = s.db.bt.length
        const lai = await daoMotPhieu(s.sp, { ma: 'SPE-A', soPhieu: 'ONLINE-SPE-A', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('chạy lại đảo phiếu ⇒ làm nốt, không cộng / không đảo thêm', lai.lamNot && lai.congKho === 0 && lai.daoButToan === 0 && s.db.bt.length === btTruoc && s.ghi.chinhKho.length === 1, lai)
    }

    console.log('\n[8] Trạm quay với phiếu KHÔNG mang dấu chờ')
    {
        const s = soGia(donMau('SPE-B', { status: 'voided', notes: 'huỷ tay' }))
        const k = await congKhoKhiHangVeNguyenVen(s.sp, 'SPE-B', {}, { chinhKho: s.chinhKho })
        ok('không đụng gì (tồn đã cộng lúc đảo theo đường cũ)', k === null && s.ghi.chinhKho.length === 0 && s.ghi.tx === 0 && s.ghi.bt === 0)
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-B', soPhieu: 'ONLINE-SPE-B', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('đảo phiếu đã huỷ bởi đường KHÁC ⇒ không đụng', !!kq.loi && /đường khác/.test(kq.loi) && s.ghi.tx === 0 && s.ghi.bt === 0 && s.ghi.chinhKho.length === 0, kq)
    }

    console.log('\n[9] Chế độ cộng kho ngay — đơn còn trong bảng')
    {
        const s = soGia(donMau('SPE-C', { conDon: true, stockDeducted: true }))
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-C', soPhieu: 'ONLINE-SPE-C', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('giành cờ stockDeducted rồi cộng 2 cái p1', kq.congKho === 2 && s.db.don[0]!.stockDeducted === false, kq)
        ok('đảo đủ SALE/VAT/COGS', ['SALE', 'VAT', 'COGS'].every(p => s.db.bt.some(b => b.reference === `REV-${p}-ONLINE-SPE-C`)))
        ok('phiếu mang dấu ĐÃ cộng, không mang dấu chờ', String(s.db.tx[0]!.notes).includes(DAU_DA_CONG_KHO) && !String(s.db.tx[0]!.notes).includes(DAU_CHO_HANG_VE))
        const k = await congKhoKhiHangVeNguyenVen(s.sp, 'SPE-C', {}, { chinhKho: s.chinhKho })
        ok('trạm quay sau đó không cộng thêm', k === null && s.ghi.chinhKho.length === 1)
    }
    {
        const s = soGia(donMau('SPE-D', { conDon: true, stockDeducted: false }))
        s.db.bt.push(bt('REV-COGS-ONLINE-SPE-D', '156', '632', 60000))
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-D', soPhieu: 'ONLINE-SPE-D', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('cờ đã nhả (đường khác đã hoàn kho) ⇒ KHÔNG cộng lần hai, báo lý do', kq.congKho === 0 && s.ghi.chinhKho.length === 0 && kq.khoBoQua.some(x => /stockDeducted/.test(x)), kq)
        ok('COGS đã đảo từ trước ⇒ không đảo thêm', s.db.bt.filter(b => b.reference === 'REV-COGS-ONLINE-SPE-D').length === 1)
    }
    {
        const s = soGia(donMau('SPE-E'))
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-E', soPhieu: 'ONLINE-SPE-E', congKho: false, daoDoanhThu: false, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('đã có RET- ⇒ huỷ phiếu nhưng KHÔNG đảo doanh thu', kq.huyPhieu && kq.daoButToan === 0 && s.ghi.bt === 0, kq)
    }

    console.log('\n[10] Lượt tự động Shopee — công tắc')
    const tao = () => {
        const s = soGia({
            ...donMau('SPE-F'),
            tra: [{ id: 'r-f', code: 'RTN-SH-F1', status: 'approved', refundAmount: 100000, totalRefund: 100000, channelId: 'g1', notes: '[Shopee] Status: ACCEPTED', originalInvoice: 'F', createdAt: new Date('2026-11-25T00:00:00Z') }],
        })
        // phiếu mẫu là SPE-F; vụ trả lưu mã TRẦN 'F' như đơn đã dọn
        return s
    }
    const escrowHoan = async () => ({ escrowAmount: -2700, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: -2700, dieuChinh: 0, giaBan: 0, hoanTien: -100000 })
    const bayGio = new Date('2026-12-01T00:00:00Z').getTime()
    const tinGia: any = async () => null
    {
        const s = tao()
        const r0 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g1', name: 'Gian 1' }, escrowHoan, { cheDo: null, bayGio, guiTin: tinGia })
        ok('công tắc TẮT ⇒ chỉ đếm "sẽ đảo", KHÔNG ghi gì', r0.xet === 1 && r0.seDao === 1 && r0.daDao === 0 && s.ghi.tx === 0 && s.ghi.bt === 0 && s.ghi.chinhKho.length === 0, r0)
        const r1 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g1', name: 'Gian 1' }, escrowHoan, { cheDo: 'khi-hang-ve', bayGio: bayGio + 3600_000, guiTin: tinGia })
        ok('soát lại trong 6 giờ ⇒ bỏ (không hỏi Shopee dồn dập)', r1.xet === 0, r1)
    }
    {
        const s = tao()
        const r = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g1', name: 'Gian 1' }, escrowHoan, { cheDo: 'khi-hang-ve', bayGio: bayGio + 10 * 3600_000, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('công tắc BẬT khi-hang-ve ⇒ đảo phiếu, không cộng kho, giữ COGS', r.daDao === 1 && s.db.tx[0]!.status === 'voided' && s.ghi.chinhKho.length === 0 && !s.db.bt.some(b => b.reference === 'REV-COGS-ONLINE-SPE-F'), r)
        ok('báo tin cho cửa hàng', s.db.tin.length === 1 && /Đã huỷ 1 phiếu bán/.test(s.db.tin[0]!.title))
    }
    {
        const s = tao()
        const r = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g1', name: 'Gian 1' }, async () => ({ escrowAmount: 80000, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: 82000, dieuChinh: 2000, giaBan: 0, hoanTien: 0 }), { cheDo: 'cong-kho', bayGio: bayGio + 20 * 3600_000, guiTin: tinGia })
        ok('sàn bồi thường ⇒ không đảo dù công tắc bật', r.daDao === 0 && s.ghi.tx === 0, r)
    }
    {
        const s = tao()
        const r = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g1', name: 'Gian 1' }, async () => { throw new Error('Shopee error_auth: token') }, { cheDo: 'cong-kho', bayGio: bayGio + 30 * 3600_000, guiTin: tinGia })
        ok('lỗi hỏi Shopee ⇒ đếm lỗi, không ghi', r.loi === 1 && s.ghi.tx === 0, r)
    }

    {
        // Vụ bị từ chối mà Shopee vẫn hoàn tiền: vẫn soát, nhưng soát lại sau 24 giờ thay vì 6
        const s = soGia({
            ...donMau('SPE-H'),
            tra: [{ id: 'r-h', code: 'RTN-SH-H1', status: 'rejected', refundAmount: 100000, totalRefund: 100000, channelId: 'g9', notes: '', originalInvoice: 'H', createdAt: new Date('2026-11-25T00:00:00Z') }],
        })
        const r0 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g9', name: 'Gian 9' }, escrowHoan, { cheDo: null, bayGio, guiTin: tinGia })
        const r1 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g9', name: 'Gian 9' }, escrowHoan, { cheDo: null, bayGio: bayGio + 10 * 3600_000, guiTin: tinGia })
        const r2 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g9', name: 'Gian 9' }, escrowHoan, { cheDo: null, bayGio: bayGio + 25 * 3600_000, guiTin: tinGia })
        ok('vụ trả bị TỪ CHỐI vẫn được soát tiền; soát lại sau 24 giờ (không phải 6)', r0.seDao === 1 && r1.xet === 0 && r2.xet === 1 && s.ghi.tx === 0, { r0, r1, r2 })
    }

    console.log('\n[11] TikTok — vụ trả refunded mà đơn đã bị dọn')
    {
        const s = soGia(donMau('TIK-777'))
        const r0 = await daoPhieuTikTokDaHoan(s.sp, { orderSn: '777', tienHoan: 100000, nhan: 'Gian TT' }, { cheDo: null, guiTin: tinGia })
        ok('công tắc tắt ⇒ sẽ đảo, không ghi', r0 === 'se-dao' && s.ghi.tx === 0)
        const r1 = await daoPhieuTikTokDaHoan(s.sp, { orderSn: '777', tienHoan: 30000, nhan: 'Gian TT' }, { cheDo: 'cong-kho', guiTin: tinGia, chinhKho: s.chinhKho })
        ok('hoàn một phần ⇒ bỏ qua', r1 === 'bo-qua' && s.ghi.tx === 0)
        const r2 = await daoPhieuTikTokDaHoan(s.sp, { orderSn: '777', tienHoan: 100000, nhan: 'Gian TT' }, { cheDo: 'cong-kho', guiTin: tinGia, chinhKho: s.chinhKho })
        ok('hoàn đủ + cộng kho ngay ⇒ huỷ phiếu, cộng 2 cái', r2 === 'da-dao' && s.db.tx[0]!.status === 'voided' && s.ghi.chinhKho.reduce((a, x) => a + x.sl, 0) === 2)
        const r3 = await daoPhieuTikTokDaHoan(s.sp, { orderSn: '777', tienHoan: 100000, nhan: 'Gian TT' }, { cheDo: 'cong-kho', guiTin: tinGia, chinhKho: s.chinhKho })
        ok('gọi lại ⇒ bỏ qua (phiếu đã huỷ)', r3 === 'bo-qua' && s.ghi.chinhKho.length === 1)
    }
    {
        const s = soGia({ ...donMau('SPE-G'), khoa: { lockDate: '2026-08-31', isActive: true } })
        s.db.tra.push({ id: 'r-g', code: 'RTN-SH-G1', status: 'approved', refundAmount: 1, totalRefund: 1, channelId: 'g1', notes: '', originalInvoice: 'G', createdAt: new Date('2026-11-25T00:00:00Z') })
        const r = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g1', name: 'Gian 1' }, escrowHoan, { cheDo: 'cong-kho', bayGio: bayGio + 40 * 3600_000, guiTin: tinGia })
        ok('kỳ đã khoá sổ ⇒ không đảo', r.daDao === 0 && s.ghi.tx === 0, r)
    }

    console.log('\n[12] Kho — món đã «Nhập lại kho» / «Huỷ hàng trả» (thẻ kho theo MÃ PHIẾU TRẢ) không cộng lần hai')
    const traMau = (id: string, code: string, goc: string) => ({ id, code, status: 'approved', channelId: 'g1', notes: '', originalInvoice: goc, createdAt: ngay })
    {
        const s = soGia({ ...donMau('SPE-K'), tra: [traMau('r-k', 'RTN-SH-K1', 'K')] })
        s.db.the.push({ referenceId: 'RTN-SH-K1', productId: 'p1', quantity: 2, type: 'import', reason: 'Nhập lại kho từ đơn trả hàng RTN-SH-K1' })
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-K', soPhieu: 'ONLINE-SPE-K', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('đã nhập tay đủ ⇒ không cộng lần hai (vẫn huỷ phiếu + đảo bút toán)',
            kq.huyPhieu && kq.congKho === 0 && s.ghi.chinhKho.length === 0 && s.db.bt.some(b => b.reference === 'REV-SALE-ONLINE-SPE-K'), kq)
    }
    {
        const s = soGia({ ...donMau('SPE-L'), tra: [traMau('r-l', 'RTN-SH-L1', 'SPE-L')] })
        s.db.the.push({ referenceId: 'RTN-SH-L1', productId: 'p1', quantity: 1, type: 'import', reason: 'Nhập lại kho từ đơn trả hàng RTN-SH-L1' })
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-L', soPhieu: 'ONLINE-SPE-L', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('nhập tay 1/2 (phiếu trả lưu mã có tiền tố) ⇒ chỉ cộng 1 cái còn thiếu', kq.congKho === 1 && s.ghi.chinhKho.length === 1 && s.ghi.chinhKho[0]!.sl === 1, kq)
    }
    {
        const s = soGia({ ...donMau('SPE-N'), tra: [traMau('r-n', 'RTN-SH-N1', 'N')] })
        s.db.the.push({ referenceId: 'RTN-SH-N1', productId: 'p1', quantity: 2, type: 'dispose', reason: 'Huỷ hàng trả không dùng lại được — phiếu RTN-SH-N1' })
        const kq = await daoMotPhieu(s.sp, { ma: 'SPE-N', soPhieu: 'ONLINE-SPE-N', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
        ok('hàng trả đã huỷ ⇒ không cộng vào tồn bán được', kq.congKho === 0 && s.ghi.chinhKho.length === 0, kq)
    }
    {
        const s = soGia({ ...donMau('SPE-Q'), tra: [traMau('r-q', 'RTN-SH-Q1', 'Q')] })
        await daoMotPhieu(s.sp, { ma: 'SPE-Q', soPhieu: 'ONLINE-SPE-Q', congKho: false, daoDoanhThu: true, lyDo: 'hoàn', homNay: '2026-12-01' }, { chinhKho: s.chinhKho })
        s.db.the.push({ referenceId: 'RTN-SH-Q1', productId: 'p1', quantity: 2, type: 'import', reason: 'Nhập lại kho từ đơn trả hàng RTN-SH-Q1' })
        const k = await congKhoKhiHangVeNguyenVen(s.sp, 'SPE-Q', { returnOrderId: 'r-q', homNay: '2026-12-03' }, { chinhKho: s.chinhKho })
        ok('chờ hàng về → nhập tay → trạm quay nguyên vẹn ⇒ không cộng lần hai, vẫn đảo giá vốn',
            k?.congKho === 0 && s.ghi.chinhKho.length === 0 && s.db.bt.some(b => b.reference === 'REV-COGS-ONLINE-SPE-Q'), k)
    }
    ok('nút nhập / huỷ hàng trả + duyệt trả đơn sàn VẪN ghi thẻ kho theo mã phiếu trả (bộ cộng kho dựa vào đó)',
        (docNguon('src/routes/returns.ts').match(/referenceId: (?:returnOrder|r)\.code\b/g) || []).length >= 2 && docNguon('src/routes/onlineOrders.ts').includes('referenceId: returnOrder.code'))

    console.log('\n[13] Lượt tự động — mất CSDL thì dừng; phiếu đã huỷ mà gãy giữa chừng thì lượt sau làm nốt')
    const loiCsdl = () => Object.assign(new Error("Can't reach database server at `/cloudsql/x`"), { code: 'P1001' })
    const vuTra = (id: string, code: string, goc: string, kenh: string) =>
        ({ id, code, status: 'approved', refundAmount: 100000, totalRefund: 100000, channelId: kenh, notes: '', originalInvoice: goc, createdAt: new Date('2026-11-25T00:00:00Z') })
    {
        const m1 = donMau('SPE-M1'), m2 = donMau('SPE-M2')
        const s = soGia({ tx: [...m1.tx, ...m2.tx], the: [...m1.the, ...m2.the], hang: m1.hang, bt: [...m1.bt, ...m2.bt], tra: [vuTra('r-m1', 'RTN-SH-M1', 'M1', 'g5'), vuTra('r-m2', 'RTN-SH-M2', 'M2', 'g5')] })
        let hoi = 0
        const escrowDem = async () => { hoi++; return escrowHoan() }
        const docKhoa = s.sp.periodLock.findFirst
        s.sp.periodLock.findFirst = async () => { throw loiCsdl() }
        const r0 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g5', name: 'Gian 5' }, escrowDem, { cheDo: 'khi-hang-ve', bayGio, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('mất CSDL ⇒ dừng ngay ở đơn đầu (không hỏi Shopee đơn sau), không ghi gì', r0.loi === 1 && r0.xet === 1 && hoi === 1 && s.ghi.tx === 0 && s.ghi.bt === 0, { r0, hoi })
        s.sp.periodLock.findFirst = docKhoa
        const r1 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g5', name: 'Gian 5' }, escrowDem, { cheDo: 'khi-hang-ve', bayGio: bayGio + 60_000, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('lượt sau (chưa tới 6 giờ) xét lại đơn vừa gãy + đơn chưa tới lượt', r1.daDao === 2 && s.db.tx.every(t => t.status === 'voided'), r1)
    }
    {
        const s = soGia({ ...donMau('SPE-P'), tra: [vuTra('r-p', 'RTN-SH-P1', 'P', 'g6')] })
        const taoBt = s.sp.journalEntry.create
        let gay = 1
        s.sp.journalEntry.create = async (x: any) => { if (gay-- > 0) throw loiCsdl(); return taoBt(x) }
        const r0 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g6', name: 'Gian 6' }, escrowHoan, { cheDo: 'khi-hang-ve', bayGio, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('gãy sau khi huỷ phiếu: phiếu đã huỷ, doanh thu chưa đảo, đếm lỗi',
            r0.loi === 1 && s.db.tx[0]!.status === 'voided' && !s.db.bt.some(b => b.reference === 'REV-SALE-ONLINE-SPE-P'), { r0, bt: s.db.bt.map(b => b.reference) })
        const ghiTx = s.ghi.tx
        const r1 = await soatTienHoanShopeeTheoLich(s.sp, { id: 'g6', name: 'Gian 6' }, escrowHoan, { cheDo: 'khi-hang-ve', bayGio: bayGio + 60_000, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('lượt sau làm nốt: đảo SALE + VAT, GIỮ COGS, không huỷ lại phiếu',
            ['SALE', 'VAT'].every(p => s.db.bt.some(b => b.reference === `REV-${p}-ONLINE-SPE-P`)) && !s.db.bt.some(b => b.reference === 'REV-COGS-ONLINE-SPE-P')
            && s.ghi.tx === ghiTx && r1.xet === 0, { r1, bt: s.db.bt.map(b => b.reference) })
        const soBt = s.db.bt.length
        await soatTienHoanShopeeTheoLich(s.sp, { id: 'g6', name: 'Gian 6' }, escrowHoan, { cheDo: 'khi-hang-ve', bayGio: bayGio + 120_000, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('lượt sau nữa không làm gì thêm', s.db.bt.length === soBt)
    }
    {
        // Công tắc tắt: phiếu gãy KHÔNG được làm nốt bằng đường tự động (tắt = không ghi) — còn công cụ admin lamNot
        const s = soGia({ ...donMau('SPE-R'), tra: [vuTra('r-r', 'RTN-SH-R1', 'R', 'g8')] })
        const taoBt = s.sp.journalEntry.create
        let gay = 1
        s.sp.journalEntry.create = async (x: any) => { if (gay-- > 0) throw loiCsdl(); return taoBt(x) }
        await soatTienHoanShopeeTheoLich(s.sp, { id: 'g8', name: 'Gian 8' }, escrowHoan, { cheDo: 'cong-kho', bayGio, guiTin: tinGia, chinhKho: s.chinhKho })
        const soBt = s.db.bt.length, soKho = s.ghi.chinhKho.length
        await soatTienHoanShopeeTheoLich(s.sp, { id: 'g8', name: 'Gian 8' }, escrowHoan, { cheDo: null, bayGio: bayGio + 60_000, guiTin: tinGia, chinhKho: s.chinhKho })
        ok('công tắc tắt sau đó ⇒ không làm nốt (không ghi)', s.db.bt.length === soBt && s.ghi.chinhKho.length === soKho)
    }

    console.log('\n[14] Lời việc «Hàng hoàn chưa nhận» (lib/viecCanLam mục 6c) theo công tắc — chỉ LỜI, không đổi luật đếm')
    {
        // Câu cũ một chế độ: đúng khi công tắc tắt / cong-kho, SAI với hàng khách trả từ khi prod bật khi-hang-ve (02/12/2026)
        const CAU_CU = 'Kho đã được cộng lại lúc sàn hoàn tiền / huỷ đơn'
        const KHV = chiTietHangHoanChuaNhan('khi-hang-ve')
        const CK = chiTietHangHoanChuaNhan('cong-kho')
        const TAT = chiTietHangHoanChuaNhan(null)
        ok('khi-hang-ve: KHÔNG còn câu cũ «kho đã cộng lúc sàn hoàn tiền» cho mọi kiện', !KHV.includes(CAU_CU), KHV)
        ok('khi-hang-ve: giao thất bại + TikTok hoàn tiền lúc đơn còn trong bảng — kho đã cộng ⇒ kiện chưa về là ghi dư',
            KHV.includes('Đơn giao thất bại và vụ TikTok sàn đã hoàn tiền lúc đơn còn trong danh sách đơn online: kho đã cộng lại lúc huỷ / hoàn tiền — kiện chưa về là kho đang ghi dư'), KHV)
        ok('khi-hang-ve: vụ hoàn tiền khác chỉ huỷ phiếu — trạm quay ghi hàng về nguyên vẹn mới cộng kho',
            KHV.includes('Vụ hoàn tiền khác (Shopee, TikTok đơn đã dọn) chỉ huỷ phiếu bán: kho chỉ cộng khi trạm quay ghi hàng về nguyên vẹn'), KHV)
        ok('khi-hang-ve: vụ sàn chưa hoàn tiền — phiếu bán còn nguyên, kho chưa cộng',
            KHV.includes('Vụ sàn chưa hoàn tiền: phiếu bán còn nguyên, kho chưa cộng'), KHV)
        // Lời khi-hang-ve tả ĐÚNG hai đường mã đang chạy — đổi đường nào thì ca dưới đỏ, nhớ sửa lời theo
        ok('lời khớp mã: đơn CANCELLED vẫn đảo + cộng kho khi bật khi-hang-ve (giao thất bại)', isReversalStatus('CANCELLED', 'khi-hang-ve') === true)
        ok('lời khớp mã: returnSync vẫn cộng kho NGAY cho vụ refunded còn đơn trong bảng (2 chỗ gọi «Hoàn tiền …», không xét công tắc)',
            (docNguon('src/services/returnSync.ts').match(/reverseOnlineOrderEffects\(prisma, order, \{ reason: `Hoàn tiền \$\{platformLabel\}/g) || []).length === 2)
        ok('cong-kho: kho đã cộng lúc sàn hoàn tiền / huỷ đơn ⇒ ghi dư; vụ sàn chưa hoàn thì chưa cộng',
            CK.startsWith(CAU_CU) && CK.includes('kiện chưa về là kho đang ghi dư') && CK.includes('sàn chưa hoàn tiền thì kho chưa cộng'), CK)
        ok('tắt: kho đã cộng từ lúc khách yêu cầu trả (TO_RETURN vẫn đảo + cộng kho)',
            TAT.startsWith('Kho đã được cộng lại lúc khách yêu cầu trả / sàn hoàn tiền / huỷ đơn') && !TAT.includes('CHƯA cộng'), TAT)
        ok('giá trị rỗng / lạ ⇒ lời chế độ TẮT; có khoảng trắng hai đầu vẫn nhận (cùng luật cheDoKhoTuBien)',
            chiTietHangHoanChuaNhan('') === TAT && chiTietHangHoanChuaNhan('khi_hang_ve') === TAT && chiTietHangHoanChuaNhan(' khi-hang-ve ') === KHV)
        ok('mọi chế độ giữ phần việc phải làm (trạm quay + chọn tình trạng, HOAN_<mã>, ĐVVC, mã ngắn trên tem)',
            [KHV, CK, TAT].every(s => s.includes('quét ở trạm quay, quay video mở hàng (HOAN_<mã vận đơn>) và chọn tình trạng hàng là tự hết khỏi danh sách')
                && s.includes('hỏi ĐVVC / khiếu nại sàn') && s.includes('(GYY…, JNTMP…)')))
        const cu = process.env.DAO_PHIEU_HOAN_TIEN
        try {
            process.env.DAO_PHIEU_HOAN_TIEN = 'khi-hang-ve'
            const bat = chiTietHangHoanChuaNhan()
            delete process.env.DAO_PHIEU_HOAN_TIEN
            const tat = chiTietHangHoanChuaNhan()
            ok('không truyền công tắc ⇒ đọc process.env LÚC GỌI', bat === KHV && tat === TAT)
        } finally {
            if (cu === undefined) delete process.env.DAO_PHIEU_HOAN_TIEN
            else process.env.DAO_PHIEU_HOAN_TIEN = cu
        }
        // viecCanLam phải lấy lời từ ĐÚNG hàm này và đọc ĐÚNG công tắc — chép cứng lại một câu là đỏ
        const nguonViec = docNguon('src/lib/viecCanLam.ts')
        const dau = nguonViec.indexOf("ma: 'hang-hoan-chua-nhan'")
        const khoi = dau < 0 ? '' : nguonViec.slice(dau, nguonViec.indexOf('danhSach:', dau))
        ok('viecCanLam mục hang-hoan-chua-nhan: chiTiet = chiTietHangHoanChuaNhan(process.env.DAO_PHIEU_HOAN_TIEN)',
            /chiTiet: chiTietHangHoanChuaNhan\(process\.env\.DAO_PHIEU_HOAN_TIEN\),/.test(khoi), khoi.slice(0, 300))
        ok('viecCanLam không còn chép cứng câu cũ', !nguonViec.includes(CAU_CU))
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
