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
 *   - vụ sàn báo 'refunded' lúc đơn gốc CÒN trong bảng (returnSync ⇒ daoDonSanDaHoanTien) theo công tắc: khi-hang-ve
 *     giữ kho + giá vốn tới trạm quay; phiếu đang chờ thì webhook / đổi trạng thái tay sau đó không cộng kho sớm (mục [15]);
 *   - không câu nào ghi vào EInvoice.
 *   - đổi trạng thái tay (PUT /online-orders/:id/status) trừ kho ⇒ thẻ kho xuất CÙNG giao dịch, hỏng giữa chừng lùi hết;
 *     trạm quay cộng lại đúng số đó (mục [17]).
 * Số liệu đều là số giả.
 */
import fs from 'fs'
import path from 'path'
import {
    phanLoaiTienHoanShopee, phanLoaiTienHoanTikTok, hangVeTuGhiChu, quyetDinhDaoPhieu, refCanDao, cheDoKhoTuBien, maDonTuPhieuTra,
    laLoiKetNoiCsdl, LY_DO_HOAN_KHO, DAU_DAO_HOAN_TIEN, DAU_CHO_HANG_VE, DAU_DA_CONG_KHO, TIEN_TO_BUT_TOAN_PHIEU, type DauVaoDao,
} from '../src/lib/donHoanTienSan'
import { daoMotPhieu, congKhoKhiHangVeNguyenVen, soatTienHoanShopeeTheoLich, daoPhieuTikTokDaHoan, daoDonSanDaHoanTien } from '../src/services/daoPhieuDonHoanTien'
import { DAU_NHAN_HOAN, DAU_VAO_KHO_HU } from '../src/lib/nhanHangHoan'
import { isReversalStatus, laTrangThaiHuyHoan, reverseOnlineOrderEffects, phieuDangChoHangVe } from '../src/services/onlineOrderReversal'
import { truKhoDoiTrangThaiTay, LY_DO_BAN_ONLINE, GHI_THEM_DOI_TAY } from '../src/lib/theKhoXuatDonSan'
import { GHI_CHU_KEO_BU } from '../src/lib/dauKeoBu'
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
const khop = (r: Row, where: Row = {}): boolean => Object.entries(where).every(([k, v]) => {
    if (k === 'NOT') return !khop(r, v)
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        if ('in' in v) return (v.in as any[]).includes(r[k])
        if ('startsWith' in v) return String(r[k] ?? '').startsWith(v.startsWith)
        if ('not' in v) return r[k] !== v.not
        if ('lt' in v) return Number(r[k]) < v.lt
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
            // onlineOrderReversal nạp đơn kèm dòng hàng — dòng hàng nằm sẵn trong hàng đơn giả (trường items)
            findUnique: async ({ where }: any) => { const r = db.don.find(x => khop(x, where)); return r ? { ...r, items: (r.items || []).map((i: Row) => ({ ...i })) } : null },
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
            count: async ({ where }: any) => db.the.filter(r => khop(r, where)).length,
            create: async ({ data }: any) => { db.the.push({ ...data }); ghi.the++; return data },
        },
        product: {
            findMany: async ({ where, select }: any) => db.hang.filter(r => khop(r, where)).map(r => chon(r, select)),
            findFirst: async ({ where, select }: any) => chon(db.hang.find(r => khop(r, where)), select),
        },
        journalEntry: {
            findMany: async ({ where }: any) => db.bt.filter(r => khop(r, where)).map(r => ({ ...r })),
            count: async ({ where }: any) => db.bt.filter(r => khop(r, where)).length,
            create: async ({ data }: any) => {
                if (db.bt.some(r => r.reference === data.reference)) throw Object.assign(new Error('trùng'), { code: 'P2002' })
                db.bt.push({ ...data }); ghi.bt++
                return data
            },
        },
        returnOrder: {
            findMany: async ({ where, select }: any) => db.tra.filter(r => khop(r, where)).map(r => chon(r, select)),
            findFirst: async ({ where, select }: any) => chon(db.tra.find(r => khop(r, where)), select),
        },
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
/** Số dư Nợ − Có của một tài khoản trên sổ giả. */
const duTk = (ds: Row[], tk: string) => ds.reduce((x, b) => x + (b.debitAccount === tk ? b.amount : 0) - (b.creditAccount === tk ? b.amount : 0), 0)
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
    const coThem = new Set([...co, 'ADJ-COGS-ONLINE-SPE-X'])
    ok('giá vốn ghi thêm ADJ-COGS- đi cùng COGS-: chờ hàng thì giữ, cộng kho thì đảo', !refCanDao('ONLINE-SPE-X', coThem, { daoDoanhThu: true, daoGiaVon: false }).some(r => r.includes('COGS'))
        && refCanDao('ONLINE-SPE-X', coThem, { daoDoanhThu: false, daoGiaVon: true }).join() === 'COGS-ONLINE-SPE-X,ADJ-COGS-ONLINE-SPE-X')
    const coDc = new Set([...co, 'ADJ-SALE-ONLINE-SPE-X'])
    ok('doanh thu ghi thêm ADJ-SALE- đi cùng SALE-: đảo doanh thu thì đảo, đã giảm bằng RET- thì giữ',
        refCanDao('ONLINE-SPE-X', coDc, { daoDoanhThu: true, daoGiaVon: false }).join() === 'SALE-ONLINE-SPE-X,VAT-ONLINE-SPE-X,ADJ-SALE-ONLINE-SPE-X'
        && refCanDao('ONLINE-SPE-X', coDc, { daoDoanhThu: false, daoGiaVon: true }).join() === 'COGS-ONLINE-SPE-X')
    {
        // Huỷ phiếu tại quầy có danh sách riêng (kèm COLLECT-<số>-…): hai đường phải biết cùng một bộ tiền tố
        const doan = /export async function reverseJournalEntriesForTransaction[\s\S]*?reference: \{ in: \[([^\]]+)\]/.exec(fs.readFileSync(path.join(__dirname, '..', 'src/lib/autoJournal.ts'), 'utf8'))
        const quay = [...(doan?.[1] || '').matchAll(/`([A-Z-]+-)\$\{receiptNumber\}`/g)].map(m => m[1])
        ok('đơn sàn và huỷ phiếu tại quầy (autoJournal) đảo cùng một bộ tiền tố', quay.length > 0 && [...quay].sort().join() === [...TIEN_TO_BUT_TOAN_PHIEU].sort().join(), { quay, donSan: TIEN_TO_BUT_TOAN_PHIEU })
    }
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
    ok('lib/hangHoanHu đọc ĐÚNG hằng LY_DO_HOAN_KHO + LY_DO_TRU_LAI_HOAN (món còn trong tồn bán được), không gõ tay chuỗi',
        /import \{[^}]*\bLY_DO_HOAN_KHO\b[^}]*\bLY_DO_TRU_LAI_HOAN\b[^}]*\} from '\.\/donHoanTienSan'/.test(docNguon('src/lib/hangHoanHu.ts'))
        && /reason: \{ in: \[LY_DO_HOAN_KHO, LY_DO_TRU_LAI_HOAN\] \}/.test(docNguon('src/lib/hangHoanHu.ts'))
        && !docNguon('src/lib/hangHoanHu.ts').includes(`'${LY_DO_HOAN_KHO}'`))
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

    {
        const s = soGia(donMau('SPE-A2'))
        s.db.bt.push(bt('ADJ-COGS-ONLINE-SPE-A2', '156', '632', 6000))
        const du632 = () => s.db.bt.filter(b => /COGS-ONLINE-SPE-A2$/.test(String(b.reference))).reduce((x, b) => x + (b.debitAccount === '632' ? b.amount : 0) - (b.creditAccount === '632' ? b.amount : 0), 0)
        const truoc = du632()
        await daoMotPhieu(s.sp, { ma: 'SPE-A2', soPhieu: 'ONLINE-SPE-A2', congKho: false, daoDoanhThu: true, lyDo: 'hoàn', homNay: '2026-12-01' }, { chinhKho: s.chinhKho })
        ok('phiếu có giá vốn ghi thêm ADJ-COGS-: chờ hàng về thì giá vốn đứng yên', truoc > 0 && du632() === truoc, { truoc, sau: du632() })
        await congKhoKhiHangVeNguyenVen(s.sp, 'SPE-A2', { homNay: '2026-12-05' }, { chinhKho: s.chinhKho })
        ok('… hàng về nguyên vẹn thì đảo cả hai, 632 của phiếu về 0', du632() === 0 && s.db.bt.some(b => b.reference === 'REV-ADJ-COGS-ONLINE-SPE-A2'), du632())
    }

    for (const congKho of [false, true]) {
        const s = soGia(donMau('TIK-DC'))
        s.db.bt.push(bt('ADJ-SALE-ONLINE-TIK-DC', '131-SHOPEE', '511', 7000))
        await daoMotPhieu(s.sp, { ma: 'TIK-DC', soPhieu: 'ONLINE-TIK-DC', congKho, daoDoanhThu: true, lyDo: 'hoàn', homNay: '2026-12-01' }, { chinhKho: s.chinhKho })
        ok(`phiếu có doanh thu ghi thêm ADJ-SALE-, ${congKho ? 'cộng kho ngay' : 'chờ hàng về'}: huỷ xong 511 và phải thu sàn của phiếu về 0`,
            duTk(s.db.bt, '511') === 0 && duTk(s.db.bt, '131-SHOPEE') === 0 && s.db.bt.some(b => b.reference === 'REV-ADJ-SALE-ONLINE-TIK-DC'), s.db.bt.map(b => b.reference))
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
        // Phiếu huỷ từ trước, sổ cũ còn sót ADJ-SALE-: chỉ công cụ có con số duyệt (services/daoDieuChinhPhieuHuy) mới được đảo
        for (const notes of ['huỷ từ trước', null]) {
            const m = donMau('TIK-778', { status: 'voided', notes })
            const s = soGia({ ...m, bt: [...m.bt, bt('REV-SALE-ONLINE-TIK-778', '511', '131-SHOPEE', 90000), bt('ADJ-SALE-ONLINE-TIK-778', '131-TIKTOK', '511', 7000)] })
            const r = await daoPhieuTikTokDaHoan(s.sp, { orderSn: '778', tienHoan: 100000, nhan: 'Gian TT' }, { cheDo: 'khi-hang-ve', guiTin: tinGia, chinhKho: s.chinhKho })
            const k = await congKhoKhiHangVeNguyenVen(s.sp, 'TIK-778', {}, { chinhKho: s.chinhKho })
            const d = await daoMotPhieu(s.sp, { ma: 'TIK-778', soPhieu: 'ONLINE-TIK-778', congKho: true, daoDoanhThu: true, lyDo: 'hoàn' }, { chinhKho: s.chinhKho })
            ok(`phiếu đã huỷ từ trước (${notes ?? 'ghi chú trống'}) còn sót ADJ-SALE- ⇒ lượt tự động, trạm quay, đảo một phiếu đều KHÔNG ghi vào sổ cũ`,
                r === 'bo-qua' && k === null && !!d.loi && s.ghi.bt === 0 && s.ghi.tx === 0 && s.ghi.chinhKho.length === 0, { r, k, d })
        }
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
        ok('khi-hang-ve: giao thất bại — kho đã cộng lúc huỷ ⇒ kiện chưa về là ghi dư',
            KHV.includes('Đơn giao thất bại: kho đã cộng lại lúc huỷ — kiện chưa về là kho đang ghi dư'), KHV)
        ok('khi-hang-ve: MỌI vụ sàn đã hoàn tiền chỉ huỷ phiếu — trạm quay ghi nguyên vẹn mới cộng (cả TikTok còn đơn trong bảng, từ 05/12/2026)',
            KHV.includes('Vụ sàn đã hoàn tiền: phiếu bán đã huỷ, kho chỉ cộng khi trạm quay ghi hàng về nguyên vẹn')
            && !KHV.includes('vụ TikTok sàn đã hoàn tiền lúc đơn còn') && !KHV.includes('Vụ hoàn tiền khác'), KHV)
        ok('khi-hang-ve: nêu ĐÍCH DANH vụ đã cộng trước lần đổi theo từng sàn + đơn thẻ kho thiếu dòng xuất (kho đã cộng ⇒ chưa về là ghi dư)',
            KHV.includes('Riêng vụ lúc đơn còn trong danh sách đơn online mà TikTok hoàn tiền trước 05/12/2026, Shopee khách yêu cầu trả trước 02/12/2026, hoặc sàn hoàn tiền đơn mà thẻ kho thiếu dòng «Bán hàng online» của đơn: kho đã cộng sẵn — kiện chưa về là kho đang ghi dư'), KHV)
        // Từ 05/12/2026 đổi trạng thái tay ghi thẻ kho xuất (mục [17]) ⇒ vụ hoàn của đơn đó CHỜ trạm quay như mọi đơn — lời
        // không được còn xếp "đổi trạng thái tay" vào nhóm kho đã cộng sẵn
        ok('khi-hang-ve: không còn xếp đơn đổi trạng thái tay vào nhóm "kho đã cộng sẵn" (nay có thẻ xuất, chờ trạm quay)',
            !KHV.includes('đổi trạng thái tay'), KHV)
        // Vụ Shopee hoàn tiền 02/12–05/12 đi đường đảo theo tiền (CHỜ trạm quay) — câu ngoại lệ không được gộp chung "mọi vụ hoàn trước 05/12"
        ok('khi-hang-ve: không gộp mọi vụ hoàn trước 05/12 vào "kho đã cộng" (Shopee từ 02/12 đang chờ trạm quay)',
            !KHV.includes('vụ hoàn tiền trước 05/12/2026'), KHV)
        ok('khi-hang-ve: vụ sàn chưa hoàn tiền — phiếu bán còn nguyên, kho chưa cộng',
            KHV.includes('Vụ sàn chưa hoàn tiền: phiếu bán còn nguyên, kho chưa cộng'), KHV)
        // Lời khi-hang-ve tả ĐÚNG các đường mã đang chạy — đổi đường nào thì ca dưới (và mục [15]) đỏ, nhớ sửa lời theo
        ok('lời khớp mã: đơn CANCELLED vẫn đảo + cộng kho khi bật khi-hang-ve (giao thất bại)', isReversalStatus('CANCELLED', 'khi-hang-ve') === true)
        const nguonTra = docNguon('src/services/returnSync.ts')
        ok('lời khớp mã: returnSync đi daoDonSanDaHoanTien ở CẢ 2 chỗ vụ refunded còn đơn trong bảng, không còn gọi thẳng reverseOnlineOrderEffects',
            (nguonTra.match(/daoDonSanDaHoanTien\(prisma, order, \{ lyDo: `Hoàn tiền \$\{platformLabel\}/g) || []).length === 2 && !/reverseOnlineOrderEffects\(/.test(nguonTra))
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

    console.log('\n[15] Vụ sàn báo refunded lúc đơn gốc CÒN trong bảng (returnSync ⇒ daoDonSanDaHoanTien) — kho theo công tắc')
    {
        /** Đơn còn trong bảng: phiếu + thẻ kho xuất + bút toán như donMau; đơn mang dòng hàng (đường cũ cộng THEO DÒNG HÀNG). */
        const donCon = (ma: string, o: { status?: string; notes?: string | null; note?: string | null; khongTheXuat?: boolean; tra?: Row[] } = {}) => {
            const m = donMau(ma, { conDon: true, stockDeducted: true, status: o.status, notes: o.notes })
            return soGia({
                tx: m.tx, the: o.khongTheXuat ? [] : m.the, hang: m.hang, bt: m.bt, tra: o.tra || [],
                don: [{
                    ...m.don[0], platform: 'tiktok', note: o.note ?? null,
                    items: [{ productId: 'p1', productName: 'Mũi vít', sku: 'MV', quantity: 2 }, { productId: 'p2', productName: 'Hàng cũ', sku: 'HC', quantity: 1 }],
                }],
            })
        }
        const vuTT = (id: string, goc: string, notes: string) =>
            ({ id, code: `RTN-TT-${goc.replace(/^TIK-/, '')}`, status: 'refunded', refundAmount: 80000, totalRefund: 80000, channelId: 'g1', notes, originalInvoice: goc, createdAt: ngay })
        const dem = (s: ReturnType<typeof soGia>, ref: string) => s.db.bt.filter(b => b.reference === ref).length
        const coDau = (s: ReturnType<typeof soGia>, dau: string) => String(s.db.tx[0]!.notes ?? '').includes(dau)
        // Dịch vụ in log từng bước — tắt tiếng trong lúc gọi để kết quả kiểm dễ đọc
        const im = async <T>(fn: () => Promise<T>): Promise<T> => {
            const [l, w] = [console.log, console.warn]
            console.log = () => {}; console.warn = () => {}
            try { return await fn() } finally { console.log = l; console.warn = w }
        }
        const LY = 'Hoàn tiền TikTok - phiếu 9001'
        const hoan = (s: ReturnType<typeof soGia>, ma: string, o: { cheDo?: 'khi-hang-ve' | 'cong-kho' | null; maPhieuTra?: string } = { cheDo: 'khi-hang-ve' }) =>
            im(() => daoDonSanDaHoanTien(s.sp, { id: `d-${ma}`, orderNumber: ma }, { lyDo: LY, ...o }, { chinhKho: s.chinhKho }))
        const daoTiep = (s: ReturnType<typeof soGia>, ma: string) =>
            im(() => reverseOnlineOrderEffects(s.sp, { id: `d-${ma}`, orderNumber: ma }, { reason: `Đơn ${ma} hủy/hoàn` }, { chinhKho: s.chinhKho }))

        {
            const s = donCon('TIK-H1')
            const kq = await hoan(s, 'TIK-H1')
            const t = s.db.tx[0]!
            ok('khi-hang-ve, hàng chưa về: huỷ phiếu KÈM dấu đảo + dấu CHỜ (cùng dấu đường đảo theo tiền), ghi lý do',
                kq.cach === 'cho-hang' && t.status === 'voided' && coDau(s, DAU_DAO_HOAN_TIEN) && coDau(s, DAU_CHO_HANG_VE) && !coDau(s, DAU_DA_CONG_KHO) && coDau(s, LY),
                { cach: kq.cach, viSao: kq.viSao, notes: t.notes })
            ok('… KHÔNG cộng kho, không thẻ kho mới, cờ stockDeducted GIỮ true (trạm quay còn giành được)',
                s.ghi.chinhKho.length === 0 && s.ghi.the === 0 && s.db.don[0]!.stockDeducted === true, s.ghi.chinhKho)
            ok('… đảo SALE + VAT như cũ (cả đơn), GIỮ COGS; không ghi EInvoice',
                dem(s, 'REV-SALE-ONLINE-TIK-H1') === 1 && dem(s, 'REV-VAT-ONLINE-TIK-H1') === 1 && dem(s, 'REV-COGS-ONLINE-TIK-H1') === 0 && s.ghi.einvoice === 0,
                s.db.bt.map(b => b.reference))
            ok('… phieuDangChoHangVe nhận ra phiếu', phieuDangChoHangVe(t.notes) && !phieuDangChoHangVe(`${t.notes} ${DAU_DA_CONG_KHO}`) && !phieuDangChoHangVe(null))

            const soBt = s.db.bt.length, soTx = s.ghi.tx
            const lai = await hoan(s, 'TIK-H1')
            ok('chạy lại: không ghi thêm gì, không gắn dấu hai lần',
                lai.cach === 'cho-hang' && s.db.bt.length === soBt && s.ghi.tx === soTx && s.ghi.chinhKho.length === 0 && String(t.notes).split(DAU_DAO_HOAN_TIEN).length === 2,
                { cach: lai.cach, notes: t.notes })

            const r = await daoTiep(s, 'TIK-H1')
            ok('webhook / đổi trạng thái tay tới SAU: phiếu đang chờ ⇒ KHÔNG cộng kho sớm, KHÔNG đảo COGS, cờ giữ nguyên',
                r.giuKhoChoHangVe === true && !r.stockRestored && s.ghi.chinhKho.length === 0 && s.ghi.the === 0
                && dem(s, 'REV-COGS-ONLINE-TIK-H1') === 0 && s.db.don[0]!.stockDeducted === true && s.db.bt.length === soBt, r)

            s.db.traItem.push({ returnOrderId: 'r-h1', restocked: false })
            const k = await im(() => congKhoKhiHangVeNguyenVen(s.sp, 'TIK-H1', { returnOrderId: 'r-h1', homNay: '2026-12-06' }, { chinhKho: s.chinhKho }))
            ok('trạm quay ghi nguyên vẹn: cộng phần còn âm theo thẻ kho (2 cái p1, bỏ hàng đã gộp) + đảo COGS + nhả cờ, một lần',
                k?.congKho === 2 && s.ghi.chinhKho.length === 1 && dem(s, 'REV-COGS-ONLINE-TIK-H1') === 1 && s.db.don[0]!.stockDeducted === false
                && s.db.traItem[0]!.restocked === true && coDau(s, DAU_DA_CONG_KHO), k)
            const soBt2 = s.db.bt.length
            const r2 = await daoTiep(s, 'TIK-H1')
            ok('đảo lần nữa sau khi trạm quay đã cộng ⇒ không cộng / không đảo thêm',
                !r2.giuKhoChoHangVe && !r2.stockRestored && s.ghi.chinhKho.length === 1 && s.db.bt.length === soBt2, r2)
        }
        {
            const s = donCon('TIK-HD')
            s.db.bt.push(bt('ADJ-SALE-ONLINE-TIK-HD', '131-SHOPEE', '511', 7000), bt('ADJ-COGS-ONLINE-TIK-HD', '632', '156', 3000))
            await hoan(s, 'TIK-HD')
            const cho = { dt: duTk(s.db.bt, '511'), gv: duTk(s.db.bt, '632') }
            await im(() => congKhoKhiHangVeNguyenVen(s.sp, 'TIK-HD', {}, { chinhKho: s.chinhKho }))
            ok('phiếu có ADJ-SALE- + ADJ-COGS-, chờ hàng về: doanh thu về 0 ngay, giá vốn (cả phần ghi thêm) đứng yên tới khi trạm quay ghi nguyên vẹn',
                cho.dt === 0 && cho.gv === 63000 && duTk(s.db.bt, '632') === 0 && dem(s, 'REV-ADJ-COGS-ONLINE-TIK-HD') === 1, { cho, refs: s.db.bt.map(b => b.reference) })
        }
        {
            const s = donCon('TIK-HE')
            s.db.bt.push(bt('ADJ-SALE-ONLINE-TIK-HE', '131-SHOPEE', '511', 7000), bt('ADJ-COGS-ONLINE-TIK-HE', '632', '156', 3000))
            await daoTiep(s, 'TIK-HE')
            ok('đơn huỷ thường: đảo đủ cả ADJ-SALE- + ADJ-COGS-, mọi tài khoản của phiếu về 0',
                ['511', '632', '156', '131-SHOPEE', '33311'].every(tk => duTk(s.db.bt, tk) === 0), s.db.bt.map(b => b.reference))
        }
        {
            const s = donCon('TIK-H2', { tra: [vuTT('r-h2', 'TIK-H2', `[TikTok] Status: x\n${DAU_NHAN_HOAN} 03/12 10:00 — Nguyên vẹn — a@b`)] })
            s.db.traItem.push({ returnOrderId: 'r-h2', restocked: false })
            const kq = await hoan(s, 'TIK-H2', { cheDo: 'khi-hang-ve', maPhieuTra: 'RTN-TT-H2' })
            ok('hàng đã về NGUYÊN VẸN trước lúc hoàn ⇒ cộng ngay theo thẻ kho + đảo COGS, dòng phiếu trả đánh dấu đã nhập (tra theo mã phiếu trả)',
                kq.cach === 'hang-da-ve' && kq.congKho === 2 && s.ghi.chinhKho.length === 1 && dem(s, 'REV-COGS-ONLINE-TIK-H2') === 1
                && coDau(s, DAU_DA_CONG_KHO) && s.db.traItem[0]!.restocked === true, { cach: kq.cach, congKho: kq.congKho })
        }
        for (const [ma, ghiNhan, ten] of [
            ['TIK-H3', `${DAU_NHAN_HOAN} 03/12 10:00 — Vỡ, hư hỏng`, 'về KHÔNG nguyên vẹn'],
            ['TIK-H4', `${DAU_NHAN_HOAN} 03/12 10:00 — Vỡ, hư hỏng\n${DAU_VAO_KHO_HU} 04/12`, 'đã vào Kho Hư Hỏng'],
        ] as const) {
            const s = donCon(ma, { tra: [vuTT(`r-${ma}`, ma, ghiNhan)] })
            const kq = await hoan(s, ma)
            ok(`hàng ${ten} trước lúc hoàn ⇒ KHÔNG cộng tồn bán được, giữ COGS (trước 05/12 bị cộng vào tồn bán được)`,
                kq.cach === 'cho-hang' && s.ghi.chinhKho.length === 0 && s.ghi.the === 0 && dem(s, `REV-COGS-ONLINE-${ma}`) === 0 && coDau(s, DAU_CHO_HANG_VE),
                { cach: kq.cach, viSao: kq.viSao })
        }
        for (const cheDo of [null, 'cong-kho'] as const) {
            const s = donCon('TIK-H5')
            const kq = await hoan(s, 'TIK-H5', { cheDo })
            ok(`${cheDo ?? 'công tắc tắt'}: như cũ — cộng kho NGAY theo dòng hàng, nhả cờ, huỷ phiếu không dấu chờ, đảo đủ SALE/VAT/COGS`,
                kq.cach === 'cu' && s.ghi.chinhKho.length === 2 && s.db.don[0]!.stockDeducted === false && s.db.tx[0]!.status === 'voided'
                && !coDau(s, DAU_CHO_HANG_VE) && ['SALE', 'VAT', 'COGS'].every(p => dem(s, `REV-${p}-ONLINE-TIK-H5`) === 1),
                { cach: kq.cach, kho: s.ghi.chinhKho })
        }
        {
            // Đường khác sửa ghi chú phiếu ĐÚNG lúc này: lần ghi đầu trượt (chốt ghi chú cũ) ⇒ đọc lại, gắn dấu trên ghi chú MỚI
            const s = donCon('TIK-HC', { notes: 'ghi chú cũ' })
            const ghiThat = s.sp.transaction.updateMany
            let chen = 1
            s.sp.transaction.updateMany = async (x: any) => {
                if (chen-- > 0) s.db.tx[0]!.notes = 'ghi chú cũ | NV sửa ngang'
                return ghiThat(x)
            }
            const kq = await hoan(s, 'TIK-HC')
            const n = String(s.db.tx[0]!.notes)
            ok('phiếu bị sửa ngang lúc gắn dấu ⇒ đọc lại, giữ phần người khác vừa ghi, dấu chờ gắn đúng một lần',
                kq.cach === 'cho-hang' && n.startsWith('ghi chú cũ | NV sửa ngang | ') && n.split(DAU_CHO_HANG_VE).length === 2 && s.ghi.chinhKho.length === 0, n)
        }
        {
            const s = donCon('TIK-H6', { status: 'voided', notes: 'huỷ tay' })
            const kq = await hoan(s, 'TIK-H6')
            ok('phiếu đã huỷ bởi đường KHÁC (không dấu) ⇒ không gắn dấu chờ, không sửa ghi chú, đi đường cũ',
                kq.cach === 'cu' && s.db.tx[0]!.notes === 'huỷ tay' && !kq.dao.giuKhoChoHangVe, { cach: kq.cach, notes: s.db.tx[0]!.notes })
        }
        {
            const s = donCon('TIK-H7', { khongTheXuat: true })
            const kq = await hoan(s, 'TIK-H7')
            ok('đơn mang cờ đã trừ mà KHÔNG có thẻ kho xuất (lập phiếu hỏng giữa chừng) ⇒ như cũ: cộng ngay theo dòng hàng (trạm quay cộng theo thẻ kho sẽ cộng 0)',
                kq.cach === 'cu' && s.ghi.chinhKho.length === 2 && s.db.don[0]!.stockDeducted === false && !coDau(s, DAU_CHO_HANG_VE),
                { cach: kq.cach, viSao: kq.viSao })
        }
        {
            const s = donCon('TIK-H8', { khongTheXuat: true, note: GHI_CHU_KEO_BU })
            const kq = await hoan(s, 'TIK-H8')
            ok('đơn kéo bù (cờ bật mà CHƯA từng trừ kho, không thẻ xuất) ⇒ vẫn chờ, KHÔNG cộng theo dòng hàng (cộng là thừa)',
                kq.cach === 'cho-hang' && s.ghi.chinhKho.length === 0 && coDau(s, DAU_CHO_HANG_VE), { cach: kq.cach, viSao: kq.viSao })
            const k = await im(() => congKhoKhiHangVeNguyenVen(s.sp, 'TIK-H8', {}, { chinhKho: s.chinhKho }))
            ok('… trạm quay ghi nguyên vẹn sau đó cộng 0 (không có thẻ kho xuất)', k?.congKho === 0 && s.ghi.chinhKho.length === 0, k)
        }
        {
            // Phiếu đảo theo tiền (Shopee, đơn còn trong bảng, chế độ chờ) rồi webhook CANCELLED / đổi tay — trước 05/12 cộng kho sớm
            const s = donCon('SPE-H9')
            await im(() => daoMotPhieu(s.sp, { ma: 'SPE-H9', soPhieu: 'ONLINE-SPE-H9', congKho: false, daoDoanhThu: true, lyDo: 'hoàn', homNay: '2026-12-05' }, { chinhKho: s.chinhKho }))
            const r = await daoTiep(s, 'SPE-H9')
            ok('phiếu đã đảo theo tiền đang chờ + webhook / đổi trạng thái tay sau đó ⇒ không cộng kho sớm, giữ COGS',
                r.giuKhoChoHangVe === true && s.ghi.chinhKho.length === 0 && s.db.don[0]!.stockDeducted === true && dem(s, 'REV-COGS-ONLINE-SPE-H9') === 0, r)
        }
        {
            const cu = process.env.DAO_PHIEU_HOAN_TIEN
            try {
                process.env.DAO_PHIEU_HOAN_TIEN = 'khi-hang-ve'
                const s1 = donCon('TIK-HA')
                const k1 = await hoan(s1, 'TIK-HA', {})
                delete process.env.DAO_PHIEU_HOAN_TIEN
                const s2 = donCon('TIK-HB')
                const k2 = await hoan(s2, 'TIK-HB', {})
                ok('không truyền cheDo ⇒ đọc công tắc process.env LÚC GỌI', k1.cach === 'cho-hang' && k2.cach === 'cu', [k1.cach, k2.cach])
            } finally {
                if (cu === undefined) delete process.env.DAO_PHIEU_HOAN_TIEN
                else process.env.DAO_PHIEU_HOAN_TIEN = cu
            }
        }
    }

    console.log('\n[17] Đổi trạng thái tay (PUT /online-orders/:id/status) trừ kho ⇒ thẻ kho xuất CÙNG giao dịch; trạm quay cộng lại đúng số đó')
    {
        const im = async <T>(fn: () => Promise<T>): Promise<T> => {
            const [l, w, e] = [console.log, console.warn, console.error]
            console.log = () => {}; console.warn = () => {}; console.error = () => {}
            try { return await fn() } finally { console.log = l; console.warn = w; console.error = e }
        }
        const ngayDat = new Date('2026-12-01T02:00:00Z')
        const nguoiDung: Row[] = [{ id: 'u1', name: 'NV Kho' }]
        /** Đơn còn trong bảng, CHƯA trừ kho (cờ false), có phiếu + bút toán như donMau nhưng chưa có thẻ kho nào. Sổ giả có
         *  GIAO DỊCH THẬT: lỗi giữa chừng ⇒ đơn / thẻ kho / tồn trở về như trước giao dịch; gọi `sp` (không qua `tx`) lúc giao
         *  dịch đang mở ⇒ ném — pool prod 1 kết nối mỗi cửa hàng, gọi `sp` lúc đó là treo tới hết giờ. */
        const soTay = (ma: string, items: Row[]) => {
            const m = donMau(ma)
            const s = soGia({
                tx: m.tx, bt: m.bt, the: [],
                hang: [{ id: 'p1', name: 'Mũi vít', sku: 'MV', mergedIntoId: null }, { id: 'p3', name: 'Đinh tán', sku: 'DT', mergedIntoId: null }],
                don: [{ id: `d-${ma}`, orderNumber: ma, channelId: 'g1', platform: 'tiktok', note: null, internalNote: null, status: 'AWAITING_SHIPMENT', stockDeducted: false, createdAt: ngayDat, items }],
            })
            const spThat = s.sp
            spThat.product.findUnique = async ({ where, select }: any) => chon(s.db.hang.find(r => khop(r, where)), select)
            spThat.user = { findUnique: async ({ where, select }: any) => chon(nguoiDung.find(r => khop(r, where)), select) }
            let dangMo = false
            const ngoai: any = {}
            for (const [bang, v] of Object.entries(spThat)) {
                ngoai[bang] = v && typeof v === 'object'
                    ? new Proxy(v as any, {
                        get: (t, f) => typeof t[f] !== 'function' ? t[f] : (...a: any[]) => {
                            if (dangMo) throw new Error(`gọi sp.${bang}.${String(f)} lúc giao dịch đang mở — trong giao dịch chỉ dùng tx`)
                            return t[f](...a)
                        },
                    })
                    : v
            }
            ngoai.$transaction = async (fn: any) => {
                if (dangMo) throw new Error('giao dịch lồng nhau')
                const chup = structuredClone({ don: s.db.don, the: s.db.the, kho: s.ghi.chinhKho })
                dangMo = true
                try { return await fn(spThat) } catch (e) {
                    s.db.don.splice(0, s.db.don.length, ...chup.don)
                    s.db.the.splice(0, s.db.the.length, ...chup.the)
                    s.ghi.chinhKho.splice(0, s.ghi.chinhKho.length, ...chup.kho)
                    throw e
                } finally { dangMo = false }
            }
            const lanChinh: Array<{ trongGiaoDich: boolean; quaTx: boolean }> = []
            const chinhKho: any = async (c: any, productId: string, _b: any, sl: number) => {
                if (dangMo && c !== spThat) throw new Error('chỉnh kho bằng sp lúc giao dịch đang mở')
                lanChinh.push({ trongGiaoDich: dangMo, quaTx: c === spThat })
                s.ghi.chinhKho.push({ productId, sl })
            }
            const don = () => s.db.don[0]!
            const theXuat = () => s.db.the.filter(t => t.referenceId === `ONLINE-${ma}` && t.quantity < 0)
            const rong = (pid: string) => s.db.the.filter(t => t.referenceId === `ONLINE-${ma}` && t.productId === pid).reduce((a, t) => a + t.quantity, 0)
            // Ném (lỗi CSDL giả, hoặc mã gọi sp lúc giao dịch đang mở) ⇒ trả về kèm `loi` để báo thành ca đỏ có lời, ca sau vẫn chạy
            const tru = (nguoi: { userId?: string | null; email?: string | null } = { userId: 'u1', email: 'nv@vd.vn' }) =>
                im(() => truKhoDoiTrangThaiTay(ngoai, { id: `d-${ma}`, orderNumber: ma, platform: 'tiktok', createdAt: ngayDat, items: items as any }, nguoi, { chinhKho }))
                    .catch((e: any) => ({ soDong: -1, boQua: [] as string[], lyDo: `NÉM: ${e?.message || e}`, loi: e }))
            return { s, spThat, ngoai, chinhKho, lanChinh, don, theXuat, rong, tru }
        }
        const xep = (ds: Array<{ productId: string; sl: number }>) => JSON.stringify([...ds].sort((a, b) => a.productId.localeCompare(b.productId)))

        {
            const k = soTay('TIK-T1', [
                { productId: 'p1', productName: 'Mũi vít', sku: 'MV', quantity: 2 },
                { productId: null, productName: 'Đinh', sku: 'DT', quantity: 1 },            // khớp theo SKU
                { productId: null, productName: 'Hàng lạ', sku: 'KHONG-CO', quantity: 4 },   // không khớp hàng kho
            ])
            const kq = await k.tru()
            const the = k.theXuat()
            ok('đổi tay sang đã xác nhận: giành cờ + trừ tồn đúng dòng khớp (theo productId và theo SKU), dòng không khớp báo bỏ qua',
                kq.soDong === 2 && k.don().stockDeducted === true && xep(k.s.ghi.chinhKho) === xep([{ productId: 'p1', sl: -2 }, { productId: 'p3', sl: -1 }])
                && kq.boQua.length === 1 && kq.boQua[0] === 'KHONG-CO ×4', { kq, kho: k.s.ghi.chinhKho })
            ok('… mỗi dòng đã trừ có thẻ kho xuất ĐÚNG khuôn đường lập phiếu: out · số âm · «Bán hàng online» · ONLINE-<mã> · sale · ngày đặt đơn',
                the.length === 2 && the.every(t => t.type === 'out' && t.reason === LY_DO_BAN_ONLINE && t.referenceType === 'sale' && t.transactionDate?.getTime?.() === ngayDat.getTime())
                && the.some(t => t.productId === 'p1' && t.quantity === -2 && t.productSku === 'MV')
                && the.some(t => t.productId === 'p3' && t.quantity === -1 && t.productSku === 'DT' && t.productName === 'Đinh tán'), the)
            ok('… thẻ nói đường nào trừ + ai làm (tên tra từ bảng User — token không mang tên)',
                the.every(t => t.note === `Đơn TIK-T1 (tiktok) — ${GHI_THEM_DOI_TAY}` && t.userId === 'u1' && t.userName === 'NV Kho'), the.map(t => [t.note, t.userId, t.userName]))
            ok('… trừ tồn nằm TRONG giao dịch, chỉnh kho qua tx', k.lanChinh.length === 2 && k.lanChinh.every(l => l.trongGiaoDich && l.quaTx), k.lanChinh)

            const lai = await k.tru()
            ok('gọi lại (đổi trạng thái lần nữa / đường lập phiếu tới sau) ⇒ cờ đã bật, không trừ lần hai, không thẻ mới',
                lai.soDong === 0 && /đã trừ kho trước đó/.test(String(lai.lyDo)) && k.s.ghi.chinhKho.length === 2 && k.theXuat().length === 2, lai)

            // Sàn hoàn tiền lúc đơn còn trong bảng: có thẻ xuất ⇒ CHỜ trạm quay như mọi đơn — không còn đi cách cũ (mục [15] TIK-H7)
            const h = await im(() => daoDonSanDaHoanTien(k.ngoai, { id: 'd-TIK-T1', orderNumber: 'TIK-T1' }, { lyDo: 'Hoàn tiền TikTok - phiếu 9017', cheDo: 'khi-hang-ve' }, { chinhKho: k.chinhKho }))
            ok('sàn hoàn tiền (khi-hang-ve) ⇒ chờ trạm quay: huỷ phiếu kèm dấu chờ, KHÔNG cộng kho, cờ giữ true',
                h.cach === 'cho-hang' && k.s.ghi.chinhKho.length === 2 && k.don().stockDeducted === true && String(k.s.db.tx[0]!.notes).includes(DAU_CHO_HANG_VE),
                { cach: h.cach, viSao: h.viSao })
            const c = await im(() => congKhoKhiHangVeNguyenVen(k.ngoai, 'TIK-T1', { homNay: '2026-12-06' }, { chinhKho: k.chinhKho }))
            ok('trạm quay ghi nguyên vẹn ⇒ cộng lại ĐÚNG số đổi tay đã trừ (2 p1 + 1 p3), nhả cờ, thẻ kho từng hàng về 0',
                c?.congKho === 3 && k.don().stockDeducted === false && k.rong('p1') === 0 && k.rong('p3') === 0
                && xep(k.s.ghi.chinhKho.slice(2)) === xep([{ productId: 'p1', sl: 2 }, { productId: 'p3', sl: 1 }]), { c, kho: k.s.ghi.chinhKho })
        }
        {
            // Đổi tay sang đã xác nhận rồi sang CANCELLED (route gọi reverseOnlineOrderEffects): dòng khớp theo SKU cũng phải có
            // thẻ 'in' — bản cũ chỉ ghi thẻ cho dòng có sẵn productId ⇒ thẻ kho hàng đó lệch đúng số đã cộng
            const k = soTay('TIK-T2', [{ productId: 'p1', productName: 'Mũi vít', sku: 'MV', quantity: 1 }, { productId: null, productName: 'Đinh', sku: 'DT', quantity: 2 }])
            await k.tru()
            const r = await im(() => reverseOnlineOrderEffects(k.ngoai, { id: 'd-TIK-T2', orderNumber: 'TIK-T2' }, { userId: 'u1' }, { chinhKho: k.chinhKho }))
            const vao = k.s.db.the.filter(t => t.referenceId === 'ONLINE-TIK-T2' && t.quantity > 0)
            ok("đổi tay sang CANCELLED ⇒ cộng lại cả dòng khớp theo SKU, MỖI dòng đã cộng có thẻ 'in', thẻ kho từng hàng về 0",
                r.stockRestored && k.don().stockDeducted === false && vao.length === 2 && vao.every(t => t.type === 'in' && t.reason === LY_DO_HOAN_KHO)
                && k.rong('p1') === 0 && k.rong('p3') === 0, { r, the: k.s.db.the })
        }
        {
            const k = soTay('TIK-T3', [{ productId: null, productName: 'Hàng lạ', sku: 'KHONG-CO', quantity: 3 }, { productId: 'p-da-xoa', productName: 'Hàng đã xoá', sku: 'XX', quantity: 1 }])
            const kq = await k.tru()
            ok('không dòng nào khớp hàng kho (SKU lạ / hàng đã xoá) ⇒ KHÔNG giành cờ (lượt lập phiếu còn trừ theo quy đổi), không thẻ, không chỉnh kho',
                kq.soDong === 0 && /chưa giành cờ/.test(String(kq.lyDo)) && k.don().stockDeducted === false && k.s.db.the.length === 0
                && k.s.ghi.chinhKho.length === 0 && kq.boQua.length === 2, kq)
        }
        {
            const k = soTay('TIK-T4', [{ productId: 'p1', productName: 'Mũi vít', sku: 'MV', quantity: 2 }, { productId: 'p3', productName: 'Đinh tán', sku: 'DT', quantity: 1 }])
            const ghiThe = k.spThat.inventoryTransaction.create
            let lan = 0
            k.spThat.inventoryTransaction.create = async (x: any) => {
                if (++lan === 2) throw Object.assign(new Error("Can't reach database server"), { code: 'P1001' })
                return ghiThe(x)
            }
            const nem: any = ((await k.tru()) as any).loi
            ok('CSDL rớt giữa chừng (thẻ thứ hai) ⇒ ném cho route bắt, LÙI cả cờ / tồn / thẻ — không còn ca "cờ bật mà trừ thiếu"',
                nem?.code === 'P1001' && k.don().stockDeducted === false && k.s.db.the.length === 0 && k.s.ghi.chinhKho.length === 0,
                { nem: String(nem), co: k.don().stockDeducted, the: k.s.db.the.length, kho: k.s.ghi.chinhKho })
            k.spThat.inventoryTransaction.create = ghiThe
            const lai = await k.tru()
            ok('… lần sau trừ đủ từ đầu', lai.soDong === 2 && k.theXuat().length === 2 && k.s.ghi.chinhKho.length === 2 && k.don().stockDeducted === true, lai)
        }
        {
            const k = soTay('TIK-T5', [{ productId: 'p1', productName: 'Mũi vít', sku: 'MV', quantity: 1 }])
            await k.tru({ userId: 'u-khong-co', email: 'nv@vd.vn' })
            const t = k.theXuat()[0]
            ok('userId không có trong bảng User ⇒ thẻ không mang userId (khoá ngoại hỏng là lùi cả lần trừ), tên lấy email',
                t?.userId === null && t?.userName === 'nv@vd.vn', t)
        }
        const nguonRoute = docNguon('src/routes/onlineOrders.ts')
        ok('route PUT /online-orders/:id/status trừ kho qua truKhoDoiTrangThaiTay — không còn vòng trừ tồn không thẻ',
            /truKhoDoiTrangThaiTay\(prisma, order, \{ userId: req\.user\?\.userId, email: req\.user\?\.email \}\)/.test(nguonRoute)
            && !nguonRoute.includes('adjustSellableStock(prisma, productId, null, -item.quantity)'))
        const nguonSync = docNguon('src/services/orderSync.ts')
        ok('đường lập phiếu (orderSync) ghi thẻ xuất bằng CÙNG khuôn theKhoXuatDonSan — không tự chép chuỗi lý do',
            /data: theKhoXuatDonSan\(\{/.test(nguonSync) && !nguonSync.includes(`reason: '${LY_DO_BAN_ONLINE}'`))
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
