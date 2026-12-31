// ─────────────────────────────────────────────────────────────────────────────
//  ĐỐI CHIẾU SỔ SÁCH — mounted at /api/accounting
//
//    GET  /api/accounting/reconcile?from=&to=   soát sổ, trả danh sách vấn đề
//    POST /api/accounting/reconcile/fix         ghi bù bút toán còn thiếu
//
//  Vì sao cần: bút toán được sinh tự động ở nhiều đường (POS, nhập hàng, chi
//  phí, trả hàng, ghi bù thủ công). Chỉ cần một lần lỗi mạng, một phiếu tạo
//  trước ngày tính năng ra đời, hay một nghiệp vụ chưa được nối vào bút toán là
//  sổ đã lệch — mà Bảng cân đối vẫn "đẹp" vì bút toán kép luôn tự cân. Endpoint
//  này soi CHÉO sổ với dữ liệu nghiệp vụ gốc để chỉ ra chỗ lệch trước khi kế
//  toán mang số đi quyết toán.
//
//  Nguyên tắc: KHÔNG tự sửa gì khi soát (GET chỉ đọc). Sửa là hành động riêng,
//  do người dùng bấm, và chỉ ghi thêm bút toán còn thiếu — không xóa, không sửa
//  bút toán cũ.
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { errMsg } from '../lib/errorResponse'
import { createJournalEntriesForTransaction, type LoiBut } from '../lib/autoJournal'
import { postImportReceiptJournal, postExpenseJournal, traNccDaCoTrenSo, postReturnJournal, postReturnCashOut, postStockAdjustJournal, postSupplierReturnJournal } from '../lib/autoJournalPurchase'
import { docPhieuTraThieuSo, docTruPhieuNhap } from '../lib/traHangNcc'
import { soatSoSach, LOAI_KHO_DA_CO_BUT_TOAN } from '../lib/reconcile'
import { TRANG_THAI_TRA_VAO_SO, boPhieuTraDonSanDaHuy, boTraHetKhongPhieu, canButToanChiTien, cachChiTienCuaPhieuTra, giaVonHangTraLai } from '../lib/traHangPhieu'
import { requirePermission } from '../middleware/permissionMiddleware'
import { ROLE_PERMISSIONS } from '../lib/rolePermissions'
import { ngayVN, mocNgayLoc } from '../lib/vnTime'
import { theoNgayChungTu } from '../lib/soHoKinhDoanh'

const router = Router()

/* KHOÁ QUYỀN (01/12/2026). Trước đó hai route chỉ cần đăng nhập: thu ngân xem được mọi chỗ lệch sổ và bấm GHI BÙ hàng nghìn
 * bút toán, kể cả vào kỳ đã khoá sổ. Trang Đối Chiếu Sổ Sách nằm trong nhóm menu Kế toán, khoá bằng tax.view.
 *  - Soát (GET): tax.view, đúng khoá menu.
 *  - Ghi bù (POST /fix): tax.edit hoặc tax.create_entry, y như mọi route TẠO bút toán ở /api/tax (TAO_BUT_TOAN).
 *  - Ghi bù VÀO KỲ ĐÃ KHOÁ (boQuaKhoaSo): làm đổi số của kỳ đã nộp, ngang quyền MỞ khoá sổ (POST /api/accounting/unlock-period
 *    chỉ cho owner / admin / superadmin) ⇒ cùng tập vai trò đó. Trang web không gửi cờ này; chỉ gọi API mới chọn được.
 * Đo prod 01/12: 120 ngày qua chỉ admin bấm ghi bù, 30 ngày không ai gọi. Bộ soát: scripts/check-quyen-thue.ts (phần D). */
const XEM_SO = requirePermission('tax.view')
const GHI_BU = requirePermission('tax.edit', 'tax.create_entry')
const moKhoaSoDuoc = (req: AuthRequest) => !!ROLE_PERMISSIONS[String(req.user?.role || '').toLowerCase()]?.includes('*')

/**
 * Khoảng ngày: ?from&to (YYYY-MM-DD = NGÀY VIỆT NAM), mặc định từ đầu năm tới hôm nay (giờ VN).
 *
 * `from`/`to` so với JournalEntry.date (ngày VN); `start`/`end` là mốc UTC của 00:00 ngày `from` → 23:59:59.999 ngày
 * `to` THEO GIỜ VN để lọc chứng từ — cùng một thước (04/12/2026). Bản cũ: start = 07:00 sáng VN (rụng phiếu 0–7 giờ
 * ngày đầu kỳ) và end = 23:59 UTC + 7 giờ = 13:59 CHIỀU HÔM SAU giờ VN (ôm thêm nửa ngày của kỳ sau) ⇒ phiếu đầu kỳ
 * bị báo "chưa vào sổ" oan, ghi bù thì ghi luôn phiếu của ngày sau kỳ.
 */
function khoangNgay(q: any) {
    const homNay = ngayVN()
    const f = String(q.from || '')
    const t = String(q.to || '')
    const from = /^\d{4}-\d{2}-\d{2}$/.test(f) ? f : `${homNay.slice(0, 4)}-01-01`
    const to = /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : homNay
    return { from, to, start: mocNgayLoc(from, 'dau'), end: mocNgayLoc(to, 'cuoi') }
}

// ═══════════════════════════════════════════════════════════════════════════
//  GET /reconcile — soát sổ
// ═══════════════════════════════════════════════════════════════════════════
router.get('/reconcile', authMiddleware, XEM_SO, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const data = await soatSoSach(prisma, khoangNgay(req.query))
        res.json({ success: true, data })
    } catch (err) {
        console.error('Đối chiếu sổ sách lỗi:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═══════════════════════════════════════════════════════════════════════════
//  POST /reconcile/fix — ghi bù bút toán còn thiếu
//  Chỉ THÊM bút toán cho nghiệp vụ chưa có; không xóa, không sửa bút toán cũ.
// ═══════════════════════════════════════════════════════════════════════════
router.post('/reconcile/fix', authMiddleware, GHI_BU, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const { from, to, start, end } = khoangNgay(req.body || {})
        const userId = req.user?.userId || null
        const daTao: Array<{ type: string; ref: string; amount: number }> = []

        /* GHI BÙ VÀO KỲ ĐÃ KHOÁ (03/09/2026).
         * Hai bộ sinh bút toán nay chặn chứng từ rơi vào kỳ đã khoá sổ. Ghi bù chỉ
         * hoàn tất phần sổ còn thiếu của chứng từ đã có, nhưng VẪN làm đổi số của
         * kỳ đã khoá — nên phải do người dùng chủ động chọn. Không chọn thì trả
         * 423 kèm hướng dẫn, chứ không âm thầm bỏ sót. */
        const boQuaKhoaSo = req.body?.boQuaKhoaSo === true
        if (boQuaKhoaSo && !moKhoaSoDuoc(req)) {
            res.status(403).json({
                success: false, code: 'CAN_QUYEN_MO_KHOA_SO',
                error: 'Ghi bù vào kỳ đã khoá sổ làm đổi số của kỳ đã nộp — chỉ chủ cửa hàng / admin (người được mở khoá sổ) mới chọn được.',
            })
            return
        }

        /* ── CHẠY THEO LÔ, KHÔNG ÔM HẾT MỘT LƯỢT ────────────────────────────
         *
         * Cloud Run cắt request ở 300 giây. Ghi bù cho một cửa hàng thiếu hàng
         * nghìn bút toán thì chắc chắn vượt: mỗi phiếu bán sinh 3–4 bút toán,
         * ghi tuần tự vì pool Prisma mỗi cửa hàng chỉ vài kết nối. Đo trên HUTI
         * ngày 14/08/2026: sổ mới ghi 1,2% doanh thu, tức còn gần như toàn bộ.
         *
         * Trước bản này, người dùng bấm Ghi bù rồi nhận đúng một dòng "Ghi bù
         * thất bại: timeout" — trong khi máy chủ ĐÃ ghi được hàng trăm bút toán
         * và chạy lại sẽ đi tiếp. Họ kết luận tính năng hỏng và bỏ luôn, đúng
         * cái cửa hàng cần nó nhất.
         *
         * Phép ghi vốn đã idempotent (bỏ qua ref đã có) nên chia lô là an toàn:
         * mỗi lượt xử một phần rồi báo phần còn lại. */
        const MOI_LO = Math.max(50, Math.min(2000, Number((req.body || {}).soChungTuMoiLo) || 400))
        let conLai = 0
        const conNguyen = <T,>(ds: T[], daXong: (x: T) => boolean, dung: number): T[] => {
            const chuaGhi = ds.filter(x => !daXong(x))
            conLai += Math.max(0, chuaGhi.length - dung)
            return chuaGhi.slice(0, dung)
        }
        let quota = MOI_LO

        const cu: Array<{ reference: string | null }> = await prisma.journalEntry.findMany({
            where: { date: { gte: from, lte: to } }, select: { reference: true },
        })
        const refCo = new Set(cu.map(e => e.reference).filter(Boolean) as string[])
        const daDao = new Set(Array.from(refCo).filter(r => r.startsWith('VOID-')).map(r => r.slice(5)))
        const daGhi = (ref: string) => refCo.has(ref) && !daDao.has(ref)

        const _bt = (await prisma.storeSettings.findFirst({ select: { businessType: true } }).catch(() => null))?.businessType || 'company'
        const vatKhauTru = !(_bt === 'household' || _bt === 'individual')

        // Hóa đơn bán — lọc theo NGÀY CHỨNG TỪ, cùng thước với ngày bút toán (autoJournal → ngayChungTuVN)
        const txs = await boTraHetKhongPhieu<any>(prisma, await prisma.transaction.findMany({
            where: { status: { in: ['completed', 'partial', 'returned'] }, AND: [theoNgayChungTu({ gte: start, lte: end })] },
            include: { payments: true, items: { include: { product: { select: { costPrice: true } } } } },
        }))
        const txsLo = conNguyen(txs, (t: any) => daGhi(`SALE-${t.receiptNumber}`), quota)
        quota -= txsLo.length
        /* Phiếu mà hàm ghi sổ TỪ CHỐI ghi (không đọc được sổ, sổ đang ghi nhiều hơn phiếu…) vẫn là phiếu chưa vào sổ: tính vào
         * `conLai`, không thì giao diện báo «Không còn chứng từ nào chưa ghi» trong khi phiếu còn nguyên đó. */
        const khongGhiDuoc: LoiBut[] = []
        for (const t of txsLo) {
            const r = await createJournalEntriesForTransaction(prisma, t as any, { branchId: t.branchId ?? null, userId, skipDupCheck: true, boQuaKhoaSo })
            daTao.push(...r.created)
            if (r.loi.length > 0) { conLai++; khongGhiDuoc.push(...r.loi) }
        }

        // Phiếu nhập
        const imps = await prisma.importReceipt.findMany({
            where: { status: 'completed', AND: [theoNgayChungTu({ gte: start, lte: end })] },   // bút toán nhập mang ngày chứng từ
        })
        const impsLo = conNguyen(imps, (i: any) => daGhi(`IMP-${i.code}`), Math.max(0, quota))
        quota -= impsLo.length
        const truHangTra = await docTruPhieuNhap(prisma)   // paidAmount gồm cả hàng trả NCC — IMPPAY- chỉ ghi TIỀN
        for (const i of impsLo) {
            const phieu = { ...i, paidAmount: Math.max(0, (i.paidAmount || 0) - (truHangTra.get(i.id) || 0)) }
            const r = await postImportReceiptJournal(prisma, phieu as any, { branchId: i.branchId ?? null, userId, vatKhauTru, boQuaKhoaSo })
            daTao.push(...r.created)
        }

        // Chi phí
        const exps = await prisma.expense.findMany({ where: { date: { gte: start, lte: end } } })
        const expsLo = conNguyen(
            exps.filter((e: any) => e.status !== 'cancelled' && e.status !== 'pending' && !traNccDaCoTrenSo(e)),
            (e: any) => daGhi(`EXP-${e.id}`), Math.max(0, quota))
        quota -= expsLo.length
        for (const e of expsLo) {
            const r = await postExpenseJournal(prisma, e as any, { branchId: e.branchId ?? null, userId, vatKhauTru, boQuaKhoaSo })
            daTao.push(...r.created)
        }

        // Phiếu trả hàng (gồm trả ở quầy 'completed'); phiếu vừa trừ nợ vừa chi tiền còn RETCHI- cho phần tiền chi
        const rets = await boPhieuTraDonSanDaHuy<any>(prisma, await prisma.returnOrder.findMany({
            where: { status: { in: TRANG_THAI_TRA_VAO_SO }, createdAt: { gte: start, lte: end } },
            include: { items: true },
        }))
        const thieuChi = (r: any) => canButToanChiTien(r) && !daGhi(`RETCHI-${r.code}`)
        const ghiChi = async (ret: any) => {
            const c = await postReturnCashOut(prisma, {
                code: ret.code, amount: Number(ret.refundAmount) || 0, method: cachChiTienCuaPhieuTra(ret.refundMethod),
                customerName: ret.customerName, originalInvoice: ret.originalInvoice, createdAt: ret.createdAt, branchId: ret.branchId,
            }, { branchId: ret.branchId ?? null, userId, boQuaKhoaSo })
            daTao.push(...c.created)
        }
        const retsLo = conNguyen(rets, (r: any) => daGhi(`RET-${r.code}`) && !thieuChi(r), Math.max(0, quota))
        quota -= retsLo.length
        for (const ret of retsLo) {
            // Đã giảm doanh thu, chỉ thiếu phần tiền chi lại khách
            if (daGhi(`RET-${ret.code}`)) { await ghiChi(ret); continue }
            const giaVon = await giaVonHangTraLai(prisma, ret as any)
            let vatTra = 0
            if (ret.transactionId) {
                const goc = await prisma.transaction.findUnique({ where: { id: ret.transactionId }, select: { tax: true, total: true } })
                if (goc && goc.total > 0 && goc.tax > 0) vatTra = Math.round((ret.totalRefund || 0) * (goc.tax / goc.total))
            }
            const r = await postReturnJournal(prisma, {
                code: ret.code, customerName: ret.customerName, originalInvoice: ret.originalInvoice,
                totalRefund: ret.totalRefund || 0, refundMethod: ret.refundMethod,
                costValue: giaVon, vatAmount: vatTra, branchId: ret.branchId, createdAt: ret.createdAt,
            }, { branchId: ret.branchId ?? null, userId, boQuaKhoaSo })
            daTao.push(...r.created)
            if (thieuChi(ret)) await ghiChi(ret)
        }

        // Phiếu trả hàng nhà cung cấp
        const traNcc = await docPhieuTraThieuSo(prisma, { start, end }, vatKhauTru)
        const traNccLo = conNguyen(traNcc, () => false, Math.max(0, quota))
        quota -= traNccLo.length
        for (const { phieu } of traNccLo) {
            const r = await postSupplierReturnJournal(prisma, phieu, { branchId: phieu.branchId ?? null, userId, vatKhauTru, boQuaKhoaSo })
            daTao.push(...r.created)
        }

        // Điều chỉnh/kiểm kê kho — giá vốn lấy theo giá hiện tại của sản phẩm
        try {
            const dcs = await prisma.inventoryTransaction.findMany({
                where: { type: 'adjustment', createdAt: { gte: start, lte: end } },
            })
            for (const d of dcs) {
                if (daGhi(`ADJ-${d.id}`)) continue
                // Huỷ / sửa phiếu / chuyển sang xe: giá trị kho đã nằm trong bút toán khác (lib/reconcile LOAI_KHO_DA_CO_BUT_TOAN)
                if (LOAI_KHO_DA_CO_BUT_TOAN.includes(String(d.referenceType || ''))) continue
                const sp = d.productId
                    ? await prisma.product.findUnique({ where: { id: d.productId }, select: { costPrice: true } })
                    : null
                const r = await postStockAdjustJournal(prisma, {
                    id: d.id, productName: d.productName, quantity: d.quantity || 0,
                    costPrice: sp?.costPrice ?? d.unitPrice ?? 0,
                    reason: d.reason || d.note || null, date: d.createdAt,
                }, { userId, boQuaKhoaSo })
                daTao.push(...r.created)
            }
        } catch (e) { console.error('Ghi bù điều chỉnh kho lỗi (bỏ qua):', e) }

        res.json({
            success: true,
            data: {
                from, to,
                soButToan: daTao.length,
                tongTien: daTao.reduce((s, e) => s + (e.amount || 0), 0),
                theoLoai: daTao.reduce((m: Record<string, number>, e) => { m[e.type] = (m[e.type] ?? 0) + 1; return m }, {}),
                /* Còn bao nhiêu chứng từ chưa ghi sau lượt này. Giao diện dựa
                 * vào đây để nói "bấm lại để tiếp" thay vì để người dùng tưởng
                 * đã xong hoặc tưởng hỏng. */
                conLai,
                xong: conLai === 0,
                /** Bút toán bán hàng không ghi được trong lượt này, kèm lý do (tối đa 20 dòng; số đủ ở soKhongGhiDuoc) */
                soKhongGhiDuoc: khongGhiDuoc.length,
                khongGhiDuoc: khongGhiDuoc.slice(0, 20),
                soChungTuMoiLo: MOI_LO,
            },
        })
    } catch (err: any) {
        if (err?.code === 'PERIOD_LOCKED') {
            res.status(423).json({
                success: false, code: 'PERIOD_LOCKED', lockDate: err.lockDate,
                error: `Kỳ kế toán đã khoá sổ đến ${err.lockDate}, nên không ghi bù bút toán vào kỳ đó. `
                    + 'Nếu thật sự muốn ghi bù vào kỳ đã khoá (số liệu của kỳ đã nộp sẽ đổi), '
                    + 'gửi lại kèm { "boQuaKhoaSo": true }.',
            })
            return
        }
        console.error('Ghi bù bút toán lỗi:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

export default router
