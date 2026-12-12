/**
 * Bộ soát TRẢ TIỀN NCC KHÔNG CHỌN PHIẾU + NỢ THẬT TỪNG PHIẾU (12/12/2026).
 *   npx tsx scripts/check-tra-ncc-chung.ts
 *
 * Chủ shop: «trả tiền ncc đâu nhất thiết phải theo phiếu đâu». KiotViet ghi trả NCC theo TỔNG (không gắn phiếu) ⇒
 * phiếu đồng bộ về cứ «chưa trả» mãi; Supplier.payable âm giữ phần trả chung. Bộ này chạy HANDLER THẬT của:
 *  · POST /import-receipts/tra-theo-ncc — trả theo NCC: một phiếu chi, gạch phiếu còn NỢ THẬT cũ trước, dư trừ nợ
 *    ngoài phiếu, vượt tổng nợ phải xác nhận; chạy thử không ghi; bấm hai lần cùng mã lệnh không ghi hai lần;
 *    gãy giữa chừng (tranh giành / ghi sổ hỏng) thì KHÔNG ghi gì.
 *  · POST /import-receipts/tra-nhom — trả theo nợ thật, không theo số trên phiếu; phiếu đã trả chung trọn bị từ chối.
 *  · GET  /import-receipts/payment-due — phiếu đã trả chung không lên danh sách nhưng được ĐẾM ra.
 * Không DB: prisma giả CÓ TRẠNG THÁI, trả đúng theo `where`/`select`, `$transaction` chụp-khôi phục như rollback.
 * Số liệu là số giả tròn — không dùng mã phiếu/số tiền thật của cửa hàng nào.
 */
import importRouter from '../src/routes/importReceipts'

const TR = 1_000_000
let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const cacBuoc = (method: string, duong: string): Function[] =>
    (importRouter as any).stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

/** where kiểu Prisma tối thiểu: bằng, in, notIn, not, OR/AND */
function khop(o: any, where: any): boolean {
    if (!where) return true
    for (const [k, v] of Object.entries(where)) {
        if (k === 'OR') { if (!(v as any[]).some(x => khop(o, x))) return false; continue }
        if (k === 'AND') { if (!(v as any[]).every(x => khop(o, x))) return false; continue }
        const x = o[k]
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            const c: any = v
            if ('in' in c && !c.in.includes(x)) return false
            if ('notIn' in c && c.notIn.includes(x)) return false
            if ('not' in c && (c.not === null ? x == null : x === c.not)) return false
        } else if (!(x === v || (v === null && x == null))) return false
    }
    return true
}
const chon = (o: any, select?: any) => (o && select ? Object.fromEntries(Object.keys(select).filter(k => select[k] === true).map(k => [k, o[k]])) : o)
const sao = <T>(x: T): T => structuredClone(x)
const apDuLieu = (dich: any, data: any) => { for (const [k, v] of Object.entries(data || {})) dich[k] = v }

const ngay = (s: string) => new Date(`${s}T10:00:00+07:00`)
const phieu = (id: string, ncc: string, d: string, tong: number, daTra = 0, them: any = {}) => ({
    id, code: `PN-${id}`, supplierId: ncc, supplierName: `NCC ${ncc}`, branchId: null, status: 'completed',
    totalCost: tong, paidAmount: daTra, paymentStatus: daTra ? 'partial' : 'unpaid', dueDate: null, paymentTerm: null,
    transactionDate: ngay(d), createdAt: ngay(d), ...them,
})

interface TuyChon { tranhGianh?: boolean; loiSo?: boolean; khoaSo?: string; kv?: boolean }

/* N1: payable −200tr (đã trả chung 200tr không gắn phiếu). Phiếu: A 75, B 70, C 60, D 70 (đã trả 10), E 40 ⇒ Σ trên
 * phiếu 305, nợ thật 105 ⇒ neo mới→cũ: E 40, D 60, C 5, B 0, A 0.
 * N2: payable +30tr (nợ ngoài phiếu). Phiếu X 20 (đã nhập kho), P 15 (đang xử lý — chưa có nợ trên sổ). */
function taoTheGioi(tc: TuyChon = {}) {
    const w = {
        ncc: [
            { id: 'N1', code: 'NCC1', name: 'NCC Một', payable: -200 * TR, paymentTerms: null, paymentTermType: null, paymentTermDays: null, paymentTermDom: null, paymentTermMonthOffset: null, groupId: null, bankBin: null, bankAccountNo: null, bankAccountName: null },
            { id: 'N2', code: 'NCC2', name: 'NCC Hai', payable: 30 * TR, paymentTerms: null, paymentTermType: null, paymentTermDays: null, paymentTermDom: null, paymentTermMonthOffset: null, groupId: null, bankBin: null, bankAccountNo: null, bankAccountName: null },
        ] as any[],
        phieu: [
            phieu('A', 'N1', '2026-05-18', 75 * TR), phieu('B', 'N1', '2026-06-25', 70 * TR), phieu('C', 'N1', '2026-08-12', 60 * TR),
            phieu('D', 'N1', '2026-09-30', 70 * TR, 10 * TR), phieu('E', 'N1', '2026-11-11', 40 * TR),
            phieu('HUY', 'N1', '2026-12-01', 99 * TR, 0, { status: 'cancelled' }),
            phieu('X', 'N2', '2026-10-01', 20 * TR), phieu('P', 'N2', '2026-12-05', 15 * TR, 0, { status: 'processing' }),
        ] as any[],
        chi: [] as any[], so: [] as any[], nhatKy: [] as any[], khoa: [] as string[],
    }
    const mau: Record<string, Record<string, (a?: any) => any>> = {
        importReceipt: {
            findMany: (a: any) => w.phieu.filter(p => khop(p, a?.where)).slice(0, a?.take ?? Infinity).map(p => chon(sao(p), a?.select)),
            findUnique: (a: any) => chon(sao(w.phieu.find(p => p.id === a.where.id) ?? null), a?.select),
            updateMany: (a: any) => {
                if (tc.tranhGianh) return { count: 0 }
                const ds = w.phieu.filter(p => khop(p, a.where))
                ds.forEach(p => apDuLieu(p, a.data))
                return { count: ds.length }
            },
        },
        supplier: {
            findUnique: (a: any) => chon(sao(w.ncc.find(n => n.id === a.where.id) ?? null), a?.select),
            findMany: (a: any) => w.ncc.filter(n => khop(n, a?.where)).map(n => (a?.include ? { ...sao(n), group: null } : chon(sao(n), a?.select))),
            updateMany: (a: any) => {
                const ds = w.ncc.filter(n => khop(n, a.where))
                ds.forEach(n => apDuLieu(n, a.data))
                return { count: ds.length }
            },
        },
        expense: {
            findFirst: (a: any) => chon(sao(w.chi.find(e => khop(e, a?.where)) ?? null), a?.select),
            create: (a: any) => { const e = { id: `e${w.chi.length + 1}`, ...a.data }; w.chi.push(e); return sao(e) },
        },
        journalEntry: {
            create: (a: any) => {
                if (tc.loiSo) throw new Error('mất kết nối')
                if (w.so.some(b => b.reference === a.data.reference)) { const e: any = new Error('Unique constraint failed'); e.code = 'P2002'; throw e }
                w.so.push(a.data); return { id: `je${w.so.length}` }
            },
        },
        periodLock: { findFirst: () => (tc.khoaSo ? { lockDate: tc.khoaSo, periodType: 'month', isActive: true, branchId: null, createdAt: new Date('2026-12-01T00:00:00Z') } : null) },
        bankAccount: { findUnique: (a: any) => (a.where.id === 'B1' ? { id: 'B1' } : null) },
        user: { findUnique: () => ({ id: 'u1', name: 'Kế Toán' }) },
        auditLog: { create: (a: any) => { w.nhatKy.push(a.data); return {} } },
        // Cửa hàng nối KiotViet: cấu hình bật + chỉ N1 có trong bảng nối NCC
        kiotVietConfig: { findUnique: () => (tc.kv ? { enabled: true } : null) },
        kiotVietMap: { findFirst: (a: any) => (tc.kv && a?.where?.entity === 'supplier' && a.where.localId === 'N1' ? { id: 'm1' } : null) },
    }
    const prisma: any = new Proxy({}, {
        get: (_m, model: string) => {
            if (model === '$queryRawUnsafe') return async (sql: string, ...thamSo: any[]) => {
                if (/pg_advisory_xact_lock/.test(sql)) w.khoa.push(String(thamSo[0]))
                return [{ ok: 1 }]
            }
            if (model === '$transaction') return async (fn: any) => {
                // Rollback như Postgres: chụp trạng thái, gãy thì trả lại nguyên
                const chup = sao({ ncc: w.ncc, phieu: w.phieu, chi: w.chi, so: w.so })
                try { return await fn(prisma) } catch (e) { w.ncc = chup.ncc; w.phieu = chup.phieu; w.chi = chup.chi; w.so = chup.so; throw e }
            }
            if (model === 'then') return undefined
            return new Proxy({}, {
                get: (_f, fn: string) => async (a?: any) => {
                    const f = mau[model]?.[fn]
                    if (!f) throw new Error(`prisma giả chưa có ${model}.${fn}`)
                    return f(a)
                },
            })
        },
    })
    return { prisma, w }
}

async function goi(method: 'get' | 'post', duong: string, the: ReturnType<typeof taoTheGioi>, body: any = {}, query: any = {}) {
    const buoc = cacBuoc(method, duong)
    if (!buoc.length) throw new Error(`không thấy tuyến ${method} ${duong}`)
    const req: any = {
        params: {}, body, query, headers: {}, method: method.toUpperCase(), originalUrl: `/api/import-receipts${duong}`,
        storePrisma: the.prisma, user: { userId: 'u1', email: 'kt@vi.du', role: 'admin', storeSchema: 'store_thu' },
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }   // bỏ authMiddleware
    return { ma: res.ma, than: res.than }
}

const p = (t: ReturnType<typeof taoTheGioi>, id: string) => t.w.phieu.find(x => x.id === id)
const nccCua = (t: ReturnType<typeof taoTheGioi>, id: string) => t.w.ncc.find(x => x.id === id)
/** Ảnh chụp phần tiền — để so «không ghi gì» */
const anh = (t: ReturnType<typeof taoTheGioi>) => JSON.stringify({ p: t.w.phieu.map(x => [x.id, x.paidAmount, x.paymentStatus]), n: t.w.ncc.map(x => [x.id, x.payable]), c: t.w.chi.length, s: t.w.so.length })

async function main() {
    console.log('\n▶ POST /tra-theo-ncc — trả theo NCC, không chọn phiếu')
    {
        const t = taoTheGioi(); const truoc = anh(t)
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 50 * TR, thu: true })
        const g = r.than?.data?.gach || []
        dung('T1. chạy thử: gạch C 5tr (nợ thật, không phải 60tr trên phiếu) rồi D 45tr; tổng nợ 105tr',
            r.ma === 200 && g.length === 2 && g[0].code === 'PN-C' && g[0].tra === 5 * TR && g[1].code === 'PN-D' && g[1].tra === 45 * TR && r.than.data.tongNo === 105 * TR && r.than.data.traVuot === 0, r)
        dung('T1b. chạy thử KHÔNG ghi gì (không phiếu chi, không bút toán, phiếu nguyên)', anh(t) === truoc)
    }
    {
        const t = taoTheGioi()
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 50 * TR, paidBy: 'cash', maLenh: 'lenh-1', ghiChu: 'trả tiền mặt' })
        const pc = t.w.chi[0], bt = t.w.so[0]
        dung('T2. ghi thật ⇒ 200, MỘT phiếu chi 50tr loại supplier_payment, có tên NCC + sourceRef theo mã lệnh',
            r.ma === 200 && t.w.chi.length === 1 && pc.amount === 50 * TR && pc.category === 'supplier_payment' && pc.supplierName === 'NCC Một' && pc.sourceRef === 'TRA-NCC-N1-lenh-1' && pc.paidBy === 'cash', { r, pc })
        dung('T2b. bút toán EXP- Nợ 331 / Có 111 đúng 50tr', t.w.so.length === 1 && bt.reference === `EXP-${pc.id}` && bt.debitAccount === '331' && bt.creditAccount === '111' && bt.amount === 50 * TR, t.w.so)
        dung('T2c. C trả 5tr ⇒ partial (KHÔNG đánh «đã trả» vì số trên phiếu còn 55tr); D 10+45 = 55tr partial',
            p(t, 'C').paidAmount === 5 * TR && p(t, 'C').paymentStatus === 'partial' && p(t, 'D').paidAmount === 55 * TR && p(t, 'D').paymentStatus === 'partial', [p(t, 'C'), p(t, 'D')])
        dung('T2d. A, B, E không bị đụng; payable giữ −200tr (không có nợ ngoài phiếu để trừ)',
            p(t, 'A').paidAmount === 0 && p(t, 'B').paidAmount === 0 && p(t, 'E').paidAmount === 0 && nccCua(t, 'N1').payable === -200 * TR)
        dung('T2e. khoá theo NCC đã lấy trong transaction', t.w.khoa.includes('tra-ncc:N1'), t.w.khoa)
        dung('T2f. nhật ký ghi pay_supplier_by_ncc', t.w.nhatKy.some(x => x.action === 'pay_supplier_by_ncc' && x.entityId === 'N1'), t.w.nhatKy)

        const truoc = anh(t)
        const r2 = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 50 * TR, paidBy: 'cash', maLenh: 'lenh-1' })
        dung('T3. bấm lại CÙNG mã lệnh ⇒ trả lại lần đầu (daGhiTruoc), KHÔNG ghi lần hai', r2.ma === 200 && r2.than?.data?.daGhiTruoc === true && r2.than.data.phieuChiId === pc.id && anh(t) === truoc, r2)

        const truoc2 = anh(t)
        const r3 = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 60 * TR, maLenh: 'lenh-2' })
        dung('T4. trả 60tr khi còn nợ 55tr, KHÔNG xác nhận ⇒ 400 TRA_VUOT_NO (dư 5tr), không ghi gì',
            r3.ma === 400 && r3.than?.code === 'TRA_VUOT_NO' && r3.than.traVuot === 5 * TR && r3.than.tongNo === 55 * TR && anh(t) === truoc2, r3)

        const r4 = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 60 * TR, maLenh: 'lenh-3', choTraVuot: true })
        dung('T5. xác nhận trả trước ⇒ gạch D 15tr + E 40tr, payable −200 → −205tr, phiếu chi 60tr',
            r4.ma === 200 && p(t, 'D').paidAmount === 70 * TR && p(t, 'D').paymentStatus === 'paid' && p(t, 'E').paidAmount === 40 * TR && p(t, 'E').paymentStatus === 'paid'
            && nccCua(t, 'N1').payable === -205 * TR && t.w.chi.length === 2 && t.w.chi[1].amount === 60 * TR && r4.than.data.traTruoc === 5 * TR, { r4, D: p(t, 'D'), E: p(t, 'E'), n: nccCua(t, 'N1') })
    }
    {
        const t = taoTheGioi()
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N2', soTien: 45 * TR, maLenh: 'n2' })
        dung('T6. NCC nợ ngoài phiếu (payable +30tr): gạch X 20tr, KHÔNG gạch phiếu đang xử lý P, trừ payable 25tr ⇒ 5tr',
            r.ma === 200 && p(t, 'X').paidAmount === 20 * TR && p(t, 'X').paymentStatus === 'paid' && p(t, 'P').paidAmount === 0 && nccCua(t, 'N2').payable === 5 * TR && r.than.data.truNgoaiPhieu === 25 * TR, { r, n: nccCua(t, 'N2') })
    }
    {
        const t = taoTheGioi({ khoaSo: '2026-11-30' }); const truoc = anh(t)
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 10 * TR, ngayTra: '2026-11-20T09:00:00+07:00' })
        dung('T7. ngày trả trong kỳ đã khoá sổ ⇒ 400, không ghi gì', r.ma === 400 && /khoá sổ/.test(r.than?.error || '') && anh(t) === truoc, r)
    }
    {
        const t = taoTheGioi(); const truoc = anh(t)
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 10 * TR, ngayTra: new Date(Date.now() + 3 * 86_400_000).toISOString() })
        dung('T8. ngày trả ở tương lai ⇒ 400, không ghi gì', r.ma === 400 && /tương lai/.test(r.than?.error || '') && anh(t) === truoc, r)
        const sai = await Promise.all([0, -5, 'abc', null].map(v => goi('post', '/tra-theo-ncc', taoTheGioi(), { supplierId: 'N1', soTien: v })))
        dung('T9. số tiền 0 / âm / chữ / thiếu ⇒ 400', sai.every(x => x.ma === 400), sai.map(x => x.ma))
        const lạ = await goi('post', '/tra-theo-ncc', t, { supplierId: 'KHONG-CO', soTien: 10 * TR })
        dung('T10. NCC không tồn tại ⇒ 404', lạ.ma === 404, lạ)
        const tk = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 10 * TR, paidBy: 'bank', bankAccountId: 'TK-LA' })
        dung('T11. chuyển khoản từ tài khoản không tồn tại ⇒ 400, không ghi gì', tk.ma === 400 && anh(t) === truoc, tk)
    }
    {
        const t = taoTheGioi({ tranhGianh: true }); const truoc = anh(t)
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 50 * TR, maLenh: 'tg' })
        dung('T12. phiếu vừa đổi ở thao tác khác (khoá lạc quan trượt) ⇒ 409, rollback: không phiếu chi, không gạch', r.ma === 409 && anh(t) === truoc, r)
    }
    {
        const t = taoTheGioi({ loiSo: true }); const truoc = anh(t)
        const r = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 50 * TR, maLenh: 'ls' })
        dung('T13. ghi sổ cái hỏng (ghi() nuốt lỗi) ⇒ 500 «CHƯA ghi gì», rollback toàn bộ', r.ma === 500 && /CHƯA ghi gì/.test(r.than?.error || '') && anh(t) === truoc, r)
    }

    {
        const kv = taoTheGioi({ kv: true })
        const a = await goi('post', '/tra-theo-ncc', kv, { supplierId: 'N1', soTien: 10 * TR, thu: true })
        const b = await goi('post', '/tra-theo-ncc', kv, { supplierId: 'N2', soTien: 10 * TR, thu: true })
        const c = await goi('post', '/tra-theo-ncc', taoTheGioi(), { supplierId: 'N1', soTien: 10 * TR, thu: true })
        dung('T14. báo TRƯỚC khi ghi: NCC nối KiotViet (cấu hình bật) ⇒ kvDatLai; NCC không nối / cửa hàng không KV ⇒ không',
            a.than?.data?.kvDatLai === true && b.than?.data?.kvDatLai === false && c.than?.data?.kvDatLai === false, [a.than?.data?.kvDatLai, b.than?.data?.kvDatLai, c.than?.data?.kvDatLai])
        const d = await goi('post', '/tra-theo-ncc', kv, { supplierId: 'N1', soTien: 10 * TR, maLenh: 'kv1' })
        dung('T14b. ghi thật cũng trả kvDatLai', d.ma === 200 && d.than?.data?.kvDatLai === true, d.than)
    }

    {
        // N2: tổng nợ 65 = sổ 30 + X 20 + P 15 (P đang «processing» — chưa nhập kho xong). Trả đúng 65 ⇒ 15 là TRẢ TRƯỚC, báo riêng
        const t = taoTheGioi()
        const a = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N2', soTien: 65 * TR, thu: true })
        const b = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N2', soTien: 65 * TR, maLenh: 'cnk' })
        const c = await goi('post', '/tra-theo-ncc', t, { supplierId: 'N1', soTien: 200 * TR, thu: true })
        dung('T15. trả đúng «Đang nợ» khi có phiếu chưa nhập kho xong: chạy thử báo noChuaNhapKho; lỗi vượt nợ nói rõ phần đó; NCC không có phiếu như thế ⇒ 0',
            a.than?.data?.noChuaNhapKho === 15 * TR && a.than?.data?.traVuot === 15 * TR && b.ma === 400 && b.than?.code === 'TRA_VUOT_NO'
            && b.than?.noChuaNhapKho === 15 * TR && /chưa nhập kho xong/.test(b.than?.error || '') && c.than?.data?.noChuaNhapKho === 0,
            [a.than?.data?.noChuaNhapKho, a.than?.data?.traVuot, b.ma, b.than?.noChuaNhapKho, b.than?.error, c.than?.data?.noChuaNhapKho])
    }

    console.log('\n▶ POST /tra-nhom — trả gộp theo NỢ THẬT')
    {
        const t = taoTheGioi(); const truoc = anh(t)
        const r = await goi('post', '/tra-nhom', t, { receiptIds: ['A'], paidBy: 'cash' })
        dung('G1. phiếu đã trả chung trọn (A) ⇒ 400 «đã được trả chung», không ghi gì', r.ma === 400 && /trả chung/.test(r.than?.error || '') && anh(t) === truoc, r)
    }
    {
        const t = taoTheGioi(); const truoc = anh(t)
        const r = await goi('post', '/tra-nhom', t, { receiptIds: ['D'], paidBy: 'cash', tongTien: 60 * TR + 5 * TR })
        dung('G2. màn hình gửi tổng khác máy tính ⇒ 409 «Số tiền đã đổi», không ghi gì', r.ma === 409 && /đã đổi/.test(r.than?.error || '') && anh(t) === truoc, r)
    }
    {
        const t = taoTheGioi()
        const r = await goi('post', '/tra-nhom', t, { receiptIds: ['C', 'D'], paidBy: 'cash', tongTien: 65 * TR })
        dung('G3. trả gộp C + D = 5tr + 60tr = 65tr (không phải 60 + 60 trên phiếu)', r.ma === 200 && r.than?.data?.tongTien === 65 * TR && t.w.chi.length === 1 && t.w.chi[0].amount === 65 * TR, r)
        dung('G3b. C trả 5tr ⇒ partial; D trả đủ ⇒ paid', p(t, 'C').paidAmount === 5 * TR && p(t, 'C').paymentStatus === 'partial' && p(t, 'D').paidAmount === 70 * TR && p(t, 'D').paymentStatus === 'paid', [p(t, 'C'), p(t, 'D')])
        dung('G3c. lấy cùng khoá NCC với «Trả tiền NCC»', t.w.khoa.includes('tra-ncc:N1'), t.w.khoa)
    }

    console.log('\n▶ GET /payment-due — nợ thật từng phiếu')
    {
        const t = taoTheGioi()
        const r = await goi('get', '/payment-due', t, {}, { supplierId: 'N1' })
        const items: any[] = r.than?.data?.items || []
        const theo = Object.fromEntries(items.map(x => [x.code, x]))
        dung('P1. chỉ E 40tr, D 60tr, C 5tr lên danh sách; A, B (đã trả chung trọn) không lên',
            r.ma === 200 && items.length === 3 && theo['PN-E']?.conLai === 40 * TR && theo['PN-D']?.conLai === 60 * TR && theo['PN-C']?.conLai === 5 * TR && !theo['PN-A'] && !theo['PN-B'], items.map(x => [x.code, x.conLai]))
        dung('P2. C nói rõ: trên phiếu 60tr, đã trả chung 55tr', theo['PN-C']?.conLaiTrenPhieu === 60 * TR && theo['PN-C']?.daTraChung === 55 * TR, theo['PN-C'])
        const tt = r.than?.data?.tomTat || {}
        dung('P3. tổng còn nợ 105tr = nợ thật NCC; đếm đã trả chung 3 phiếu / 200tr, 2 phiếu ẩn',
            tt.tongConLai === 105 * TR && tt.daTraChung?.so === 3 && tt.daTraChung?.tien === 200 * TR && tt.daTraChung?.soAnHan === 2, { tongConLai: tt.tongConLai, daTraChung: tt.daTraChung })
        const dongNcc = (r.than?.data?.theoNcc || []).find((x: any) => x.supplierId === 'N1')
        dung('P4. dòng NCC: công nợ 105tr, Σ trên phiếu 305tr, 3 phiếu đã trả chung, 3 phiếu còn nợ thật (E, D, C)', dongNcc?.congNo === 105 * TR && dongNcc?.phieuChuaTra === 305 * TR && dongNcc?.soPhieuDaTraChung === 3 && dongNcc?.soPhieuConNoThat === 3, dongNcc)
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
