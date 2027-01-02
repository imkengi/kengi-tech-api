/**
 * HÀNG KHÁCH TRẢ GIẢ cho các bộ kiểm thuế và Dòng Tiền — 31/12/2026.
 *
 * lib/hangTraTrongKy, lib/hangTraVaHoaDon, lib/doanhThuThue, lib/tienHoanKhach đọc nhiều bảng một lúc. Mỗi bộ kiểm tự chế một kho giả thì kho nào cũng
 * thiếu một nhánh, phép trừ hàng trả đọc hỏng, và ca thử «đạt» mà không hề đi qua nó. Bọc kho giả có sẵn bằng `themHangTra`: các câu đọc của bốn thư viện
 * kia được trả lời theo điều kiện như Prisma thật, mọi câu khác vẫn về kho giả cũ.
 */

import { LE_LAM_TRON, tachTu } from '../src/routes/einvoice'

/** Khớp một dòng với `where` của Prisma. Như CSDL thật: so sánh với null thì không khớp, `not` cũng bỏ dòng null. */
export function khopWhere(r: any, w: any): boolean {
    if (!w) return true
    const so = (v: any) => v instanceof Date ? v.getTime() : v
    return Object.entries(w).every(([cot, dk]: [string, any]) => {
        if (cot === 'OR') return dk.some((x: any) => khopWhere(r, x))
        if (cot === 'AND') return (Array.isArray(dk) ? dk : [dk]).every((x: any) => khopWhere(r, x))
        if (cot === 'NOT') return !(Array.isArray(dk) ? dk : [dk]).some((x: any) => khopWhere(r, x))
        const v = r[cot] ?? null
        if (dk === undefined) return true
        if (dk === null || typeof dk !== 'object' || dk instanceof Date) return so(v) === so(dk)
        return Object.entries(dk).every(([p, x]: [string, any]) => {
            if (x === undefined) return true
            if (p === 'mode') return true
            if (p === 'equals') return dk.mode === 'insensitive' && v !== null && x !== null ? String(v).toLowerCase() === String(x).toLowerCase() : so(v) === so(x)
            if (p === 'not' && x === null) return v !== null
            if (v === null) return false
            switch (p) {
                case 'in': return x.map(so).includes(so(v))
                case 'notIn': return !x.map(so).includes(so(v))
                case 'not': return so(v) !== so(x)
                case 'gte': return so(v) >= so(x)
                case 'gt': return so(v) > so(x)
                case 'lte': return so(v) <= so(x)
                case 'lt': return so(v) < so(x)
                case 'startsWith': return String(v).startsWith(x)
                case 'endsWith': return String(v).endsWith(x)
                case 'contains': return String(v).includes(x)
                default: throw new Error(`điều kiện lạ trong kho giả: ${cot}.${p}`)
            }
        })
    })
}

/** Chỉ trả cột được chọn: mã nguồn đọc cột quên select thì ca thử phải đỏ. */
const chon = (r: any, select: any): any => !select ? r : Object.fromEntries(Object.entries(select).filter(([, v]) => v).map(([k, v]: [string, any]) =>
    [k, v?.select && Array.isArray(r[k]) ? r[k].map((x: any) => chon(x, v.select)) : r[k] ?? null]))

export interface HangTraGia {
    /** Bảng ReturnOrder, kèm `items` */
    phieuTra?: any[]
    /** Bảng InventoryTransaction */
    theKho?: any[]
    /** Mọi phiếu bán (cả ngoài kỳ), kèm `items` */
    phieuBan?: any[]
    /** Mọi hoá đơn điện tử (cả ngoài kỳ). undefined = cửa hàng chưa có bảng hoá đơn */
    hoaDon?: any[]
    hang?: any[]
    /** Đọc bảng phiếu trả là hỏng */
    hong?: boolean
    /** Cộng phiếu bán là hỏng */
    hongBan?: boolean
}

/** Phiếu trả ở quầy, hàng vào lại kho: đủ cột mà các thư viện hàng trả đọc. */
export function phieuTraGia(ma: string, ban: any, ngay: Date, tien: number, them: any = {}) {
    return {
        id: `id-${ma}`, code: ma, originalInvoice: ban?.receiptNumber ?? 'KHONG-CO', transactionId: ban?.id ?? null, status: 'completed', reason: null, channelId: null,
        refundMethod: 'cash', totalRefund: tien, refundAmount: tien, refundedAt: ngay, createdAt: ngay, branchId: null, customerName: ban?.customerName ?? null,
        items: [{ productId: 'sp1', sku: 'SP1', quantity: 1, unitPrice: tien, restocked: true }], ...them,
    }
}

const TRANG_THAI_CO_DOANH_THU = ['completed', 'partial', 'returned']
const HOA_DON_CON_HIEU_LUC = ['SENT', 'issued', 'SIGNED']
const DON_SAN = ['ONLINE-', 'SPE-', 'TIK-', 'LZD-']
const laHoaDonBan = (h: any) => HOA_DON_CON_HIEU_LUC.includes(h.status) && !['ADJUSTMENT', 'RETURN'].includes(h.invoiceType)
/** Phiếu TikTok mới duyệt, chưa hoàn tiền: câu SQL có loại ra thì kho giả mới loại. */
const biLoaiChuaHoan = (sql: string, r: any) => sql.includes(`AND NOT (ro.status = 'approved' AND ro.code ~ '^RTN-TT-[0-9]')`) && r.status === 'approved' && /^RTN-TT-[0-9]/.test(r.code)

/** Ba câu SQL của các thư viện hàng trả, trả lời từ những dòng đang có. undefined = câu của nơi khác. `hoaDon` undefined = cửa hàng chưa có bảng hoá đơn. */
export function sqlHangTra(sql: string, ts: any[], o: { phieuBan: any[]; phieuTra: any[]; hoaDon?: any[] }): any[] | undefined {
    if (sql.includes(`to_regclass('"EInvoice"')`)) return [{ co: !!o.hoaDon }]
    // lib/doanhThuThue.tongPhieuBan
    if (sql.includes(' AS san')) {
        if (!sql.includes(`'returned'`) || !sql.includes('t."transactionDate" >= $1')) throw new Error('tổng phiếu bán phải gồm phiếu khách trả hết và cắt kỳ theo ngày bán')
        const ds = o.phieuBan.filter(t => TRANG_THAI_CO_DOANH_THU.includes(t.status) && khopWhere({ luc: t.transactionDate ?? t.createdAt }, { luc: { gte: ts[0], lte: ts[1] } }))
        const tong = (x: any[]) => x.reduce((s, t) => s + (t.total || 0), 0)
        return [{ tien: tong(ds), san: tong(ds.filter(t => DON_SAN.some(p => t.receiptNumber.startsWith(p)))) }]
    }
    // routes/einvoice.hoaDonCanDieuChinh(prisma, các mã phiếu trả): phiếu trả nào chưa có tờ điều chỉnh mang mã của nó (ở cột riêng hoặc trong ghi chú)
    if (sql.includes('ro.code = ANY($1::text[])')) return o.phieuTra.filter(r => ts[0].includes(r.code) && !biLoaiChuaHoan(sql, r)).flatMap(r => {
        const t = o.phieuBan.find(x => x.id === r.transactionId || x.receiptNumber === r.originalInvoice)
        const h = t && (o.hoaDon ?? []).find(x => x.transactionId === t.id && laHoaDonBan(x))
        const cuaPhieu = (x: any) => x.adjustReturnCode === r.code || (!x.adjustReturnCode && tachTu(x.notes).includes(r.code))
        if (!h || o.hoaDon!.some(x => x.transactionId === t.id && x.invoiceType === 'ADJUSTMENT' && cuaPhieu(x))) return []
        return [{ ...h, nguonDong: 'tra', receiptNumber: t.receiptNumber, txTotal: t.total, returnId: r.id, returnCode: r.code, returnStatus: r.status, refundAmount: r.totalRefund, returnDate: r.createdAt, returnRefundMethod: r.refundMethod, daDieuChinh: 0 }]
    })
    // routes/einvoice.hoaDonCanDieuChinh(prisma, undefined, các phiếu bán): mọi phần còn chờ của các phiếu bán đó; phiếu bán đã huỷ thì một dòng cho cả hoá đơn
    if (sql.includes('e."transactionId" = ANY($1::text[])')) return (o.hoaDon ?? []).filter(h => ts[0].includes(h.transactionId) && laHoaDonBan(h) && !h.replacedByInvoiceId).flatMap(h => {
        const t = o.phieuBan.find(x => x.id === h.transactionId), to = o.hoaDon!.filter(x => x.transactionId === h.transactionId && x.invoiceType === 'ADJUSTMENT' && HOA_DON_CON_HIEU_LUC.includes(x.status))
        const daDieuChinh = to.reduce((s, x) => s + Math.abs(x.totalAmount), 0)
        if (!t || (daDieuChinh && h.totalAmount - daDieuChinh <= LE_LAM_TRON)) return []
        const chung = { ...h, receiptNumber: t.receiptNumber, txTotal: t.total, txStatus: t.status, txNotes: t.notes ?? null, daDieuChinh }
        if (t.status === 'voided') return [{ ...chung, nguonDong: 'huy', returnId: null, returnCode: null, refundAmount: t.total }]
        const don = t.receiptNumber.startsWith('ONLINE-') ? t.receiptNumber.slice(7) : null
        // Tờ không nêu phiếu trả nào thì chỉ tính cho phiếu trả có trước nó
        const cuaPhieu = (x: any, r: any) => x.adjustReturnCode ? x.adjustReturnCode === r.code
            : tachTu(x.notes).includes(r.code) || (x.createdAt >= r.createdAt && !o.phieuTra.some(k => tachTu(x.notes).includes(k.code)))
        return o.phieuTra
            .filter(r => ['approved', 'refunded', 'processing', 'completed'].includes(r.status) && (r.transactionId === t.id || r.originalInvoice === t.receiptNumber || (don && (don === r.originalInvoice || don.endsWith(`-${r.originalInvoice}`)))))
            .filter(r => !to.some(x => cuaPhieu(x, r)) && !biLoaiChuaHoan(sql, r))
            .map(r => ({ ...chung, nguonDong: 'tra', returnId: r.id, returnCode: r.code, returnStatus: r.status, refundAmount: r.totalRefund, returnDate: r.createdAt, returnRefundMethod: r.refundMethod }))
    })
    return undefined
}

export function themHangTra<T extends object>(gia: T, o: HangTraGia): T {
    const cu = gia as any
    const phieuBan = () => (o.phieuBan ?? []).map(t => ({
        subtotal: t.total, discount: 0, discountType: 'fixed', tax: 0, transactionDate: null, returnedAt: null, branchId: null, customerName: null, customerId: null, notes: null, items: [], ...t,
    }))
    const doc = (ds: () => any[], hong = false) => ({
        findMany: async (a: any = {}) => {
            if (hong) throw new Error('canceling statement due to statement timeout')
            return ds().filter(r => khopWhere(r, a.where)).map(r => chon(r, a.select))
        },
    })
    /** Những câu tìm phiếu bán GỐC của phiếu trả, phiếu âm RF-, phiếu trả hết — còn lại là câu đọc phiếu bán của chính nơi đang kiểm. */
    const cuaHangTra = (w: any) => w?.status === 'returned' || w?.receiptNumber?.startsWith === 'RF-' || (Array.isArray(w?.OR) && !!w.OR[0]?.id)

    return {
        ...cu,
        returnOrder: doc(() => o.phieuTra ?? [], o.hong),
        inventoryTransaction: doc(() => o.theKho ?? [], o.hong),
        kiotVietMap: doc(() => []),
        transactionItem: doc(() => phieuBan().flatMap(t => t.items.map((d: any) => ({ transactionId: t.id, ...d })))),
        transaction: {
            ...cu.transaction,
            findMany: async (a: any = {}) => !cu.transaction?.findMany || cuaHangTra(a.where) ? doc(phieuBan).findMany(a) : cu.transaction.findMany(a),
        },
        product: { ...cu.product, findMany: async (a: any = {}) => !cu.product?.findMany || (a.where?.id?.in && a.select?.costPrice) ? doc(() => o.hang ?? []).findMany(a) : cu.product.findMany(a) },
        eInvoice: { ...cu.eInvoice, findMany: async (a: any = {}) => a.where?.transactionId?.in ? doc(() => o.hoaDon ?? []).findMany(a) : cu.eInvoice.findMany(a) },
        $queryRawUnsafe: async (sql: string, ...ts: any[]) => {
            if (o.hongBan && sql.includes(' AS san')) throw new Error('The table `Transaction` does not exist')
            const kq = sqlHangTra(sql, ts, { phieuBan: phieuBan(), phieuTra: o.phieuTra ?? [], hoaDon: o.hoaDon })
            if (kq) return kq
            if (!cu.$queryRawUnsafe) throw new Error('SQL lạ trong kho giả: ' + sql.slice(0, 80))
            return cu.$queryRawUnsafe(sql, ...ts)
        },
    }
}
