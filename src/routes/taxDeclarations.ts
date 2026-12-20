// ─────────────────────────────────────────────────────────────────────────────
//  Tax declarations (Tờ khai thuế) — mounted at /api/tax (alongside tax.ts)
//
//    GET  /api/tax/vat-return         Tờ khai GTGT 01/GTGT (auto từ TK 3331 / 133)
//    GET  /api/tax/vat-purchase-list  Bảng kê mua vào 01-2/GTGT
//    GET  /api/tax/vat-sales-list     Bảng kê bán ra 01-1/GTGT
//    GET  /api/tax/cit-return         Tờ khai TNDN 03/TNDN (cả năm, hoặc một quý nếu có ?quarter=)
//    GET  /api/tax/cit-quarterly      Tạm tính TNDN quý + đủ bốn quý của năm
//    POST /api/tax/export-xml         Xuất XML tờ khai (HTKK/Mtax — QĐ 1450/QĐ-TCT)
//
//  Mounted after tax.ts at the same /api/tax prefix; none of these paths exist
//  in tax.ts so there is no route collision. Figures derive from the JournalEntry
//  ledger plus the Transaction / ImportReceipt source documents.
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Response } from 'express'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { errMsg } from '../lib/errorResponse'
import { pad2, resolvePeriod, sideSum, tinhToKhaiGtgt, type Entry } from '../lib/toKhaiGtgt'
import { bangKeBanRa, bangKeMuaVao } from '../lib/bangKeGtgt'
import { docTndn, docTndnBonQuy } from '../lib/toKhaiTndn'

const router = Router()

/* Quyền (01/12/2026): trước đây 6 route tờ khai chỉ cần đăng nhập. Cùng luật với routes/tax.ts: đọc ⇒ tax.view (khoá menu
 * «Tờ Khai GTGT» / «Thuế TNDN»); POST /export-xml chỉ DỰNG tệp, không ghi gì ⇒ tax.view hoặc quyền lẻ «Xuất XML». */
const XEM_THUE = requirePermission('tax.view')
const XUAT_XML = requirePermission('tax.view', 'tax.export_xml')

// ═════════════════════════════════════════════════════════════════════════════
//  01/GTGT — Tờ khai thuế GTGT
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/tax/vat-return?month=&year=  (or ?quarter=&year=)
router.get('/vat-return', authMiddleware, XEM_THUE, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        // CHUNG hàm với công cụ AI tax_vat_return (lib/toKhaiGtgt)
        res.json({ success: true, data: await tinhToKhaiGtgt(prisma, req.query) })
    } catch (err: any) {
        console.error('GET /tax/vat-return error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  01-2/GTGT — Bảng kê hóa đơn hàng hóa, dịch vụ mua vào
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/tax/vat-purchase-list?month=&year=  (or ?quarter=&year=)
router.get('/vat-purchase-list', authMiddleware, XEM_THUE, async (req: AuthRequest, res: Response) => {
    try {
        res.json({ success: true, data: await bangKeMuaVao(req.storePrisma!, req.query) })
    } catch (err: any) {
        console.error('GET /tax/vat-purchase-list error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  01-1/GTGT — Bảng kê hóa đơn hàng hóa, dịch vụ bán ra
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/tax/vat-sales-list?month=&year=  (or ?quarter=&year=)
router.get('/vat-sales-list', authMiddleware, XEM_THUE, async (req: AuthRequest, res: Response) => {
    try {
        res.json({ success: true, data: await bangKeBanRa(req.storePrisma!, req.query) })
    } catch (err: any) {
        console.error('GET /tax/vat-sales-list error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  03/TNDN — Tờ khai thuế thu nhập doanh nghiệp
// ═════════════════════════════════════════════════════════════════════════════

/* Phép tính nằm ở lib/toKhaiTndn, CHUNG với tab «03/TNDN» (/api/tax/cit-declaration*). Đọc sổ hỏng thì hàm đó NÉM ⇒ 500; bản cũ ở
 * đây nuốt lỗi thành «doanh thu 0đ, thuế 0đ». */

/** ?quarter= gửi lên: không gửi ⇒ null; sai (0, 5, chữ) ⇒ NaN để route trả 400 thay vì lặng lẽ tính cả năm. */
const docQuy = (q: unknown): number | null => {
    if (q === undefined || q === '') return null
    const n = Number(q)
    return Number.isInteger(n) && n >= 1 && n <= 4 ? n : NaN
}
const QUY_SAI = { success: false, error: 'quarter phải từ 1 đến 4' }

// GET /api/tax/cit-return?year=[&quarter=] — không gửi quarter ⇒ cả năm. Trang «Thuế TNDN» gửi quý người dùng chọn.
router.get('/cit-return', authMiddleware, XEM_THUE, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const quarter = docQuy(req.query.quarter)
        if (Number.isNaN(quarter)) return res.status(400).json(QUY_SAI)
        const p = resolvePeriod({ year: req.query.year, quarter: quarter ?? undefined })
        const data = await docTndn(prisma, p.gte, p.lte)
        res.json({
            success: true,
            data: {
                form: '03/TNDN',
                title: quarter
                    ? 'Tạm tính thuế thu nhập doanh nghiệp theo quý'
                    : 'Tờ khai quyết toán thuế thu nhập doanh nghiệp',
                period: p.period,
                year: p.year,
                quarter,
                ...data,
                taxRate: Math.round(data.citRate * 100), // trang web in phần trăm
            },
        })
    } catch (err: any) {
        console.error('GET /tax/cit-return error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/tax/cit-quarterly?quarter=&year= — số của quý được hỏi (mặc định quý này) + `quarters`: đủ bốn quý cho bảng trên web
router.get('/cit-quarterly', authMiddleware, XEM_THUE, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const hoi = docQuy(req.query.quarter)
        if (Number.isNaN(hoi)) return res.status(400).json(QUY_SAI)
        const quarter = hoi ?? Math.floor(new Date().getMonth() / 3) + 1
        const p = resolvePeriod({ quarter, year: req.query.year })
        const quarters = await docTndnBonQuy(prisma, p.year)
        res.json({
            success: true,
            data: {
                form: '03/TNDN (tạm tính)',
                title: 'Tạm tính thuế thu nhập doanh nghiệp theo quý',
                period: p.period,
                year: p.year,
                provisional: true,
                ...quarters[quarter - 1],
                quarters,
            },
        })
    } catch (err: any) {
        console.error('GET /tax/cit-quarterly error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  POST /api/tax/export-xml — Xuất XML tờ khai (QĐ 1450/QĐ-TCT)
// ═════════════════════════════════════════════════════════════════════════════

function escXml(s: any): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}
const num = (v: number) => Math.round(v || 0)

// Shared <TTChung> (thông tin chung) block for every form.
function ttChung(opts: { maTKhai: string; tenTKhai: string; store: any; p: ReturnType<typeof resolvePeriod>; ngayLap: string }): string {
    const { maTKhai, tenTKhai, store, p, ngayLap } = opts
    return `    <TTChung>
      <maTKhai>${escXml(maTKhai)}</maTKhai>
      <tenTKhai>${escXml(tenTKhai)}</tenTKhai>
      <mst>${escXml(store?.taxCode || '')}</mst>
      <tenNNT>${escXml(store?.name || '')}</tenNNT>
      <dchiNNT>${escXml(store?.address || '')}</dchiNNT>
      <kyKKhaiThue>${escXml(p.period)}</kyKKhaiThue>
      <kyKKhaiLoai>${p.periodType === 'month' ? 'M' : p.periodType === 'quarter' ? 'Q' : 'Y'}</kyKKhaiLoai>
      <kyKKhaiNam>${p.year}</kyKKhaiNam>
      ${p.month ? `<kyKKhaiThang>${pad2(p.month)}</kyKKhaiThang>` : ''}
      ${p.quarter ? `<kyKKhaiQuy>${p.quarter}</kyKKhaiQuy>` : ''}
      <ngayLapTKhai>${escXml(ngayLap)}</ngayLapTKhai>
      <soLan>0</soLan>
    </TTChung>`
}

function wrapHoSo(maTKhai: string, ttChungXml: string, ctieuXml: string): string {
    return `<?xml version="1.0" encoding="UTF-8"?>
<HSoThueDTu>
  <HSoKhaiThue>
${ttChungXml}
    <CTieuTKhaiChinh maTKhai="${escXml(maTKhai)}">
${ctieuXml}
    </CTieuTKhaiChinh>
  </HSoKhaiThue>
</HSoThueDTu>`
}

// Số trên XML lấy ĐÚNG hàm của trang tờ khai, đọc hỏng thì để lỗi nổi lên (500): tải về một tệp ghi 0đ vì mất kết nối còn tệ hơn báo lỗi.
// POST /api/tax/export-xml  { type: 'vat'|'cit'|'pit', year, month?, quarter? }
router.post('/export-xml', authMiddleware, XUAT_XML, async (req: AuthRequest, res: Response) => {
    try {
        const prisma: any = req.storePrisma!
        const body = req.body || {}
        const type = String(body.type || req.query.type || '').toLowerCase()
        if (!['vat', 'cit', 'pit'].includes(type)) {
            return res.status(400).json({ success: false, error: "type phải là 'vat', 'cit' hoặc 'pit'" })
        }

        const p = resolvePeriod(body)
        const store = await prisma.storeSettings.findFirst({ select: { name: true, taxCode: true, address: true } })
        const now = new Date()
        const ngayLap = `${pad2(now.getDate())}/${pad2(now.getMonth() + 1)}/${now.getFullYear()}`

        let maTKhai = '', tenTKhai = '', ctieu = ''

        if (type === 'vat') {
            maTKhai = '01/GTGT'
            tenTKhai = 'Tờ khai thuế giá trị gia tăng'
            const f = await tinhToKhaiGtgt(prisma, body)
            ctieu = `      <ct35>${f.outputVat}</ct35>
      <ct25>${f.inputVat}</ct25>
      <ct36>${f.outputVat - f.inputVat}</ct36>
      <ct40>${f.vatPayable}</ct40>
      <ct43>${f.vatCarryForward}</ct43>`
        } else if (type === 'cit') {
            maTKhai = '03/TNDN'
            tenTKhai = 'Tờ khai quyết toán thuế thu nhập doanh nghiệp'
            const c = await docTndn(prisma, p.gte, p.lte)
            ctieu = `      <ctA1>${num(c.revenue)}</ctA1>
      <ctB1>${num(c.deductibleExpenses)}</ctB1>
      <ctC1>${num(c.taxableIncome)}</ctC1>
      <ctC4>${num(Math.max(c.taxableIncome, 0))}</ctC4>
      <ctC7>${num(c.citRate * 100)}</ctC7>
      <ctD1>${num(c.citPayable)}</ctD1>`
        } else {
            maTKhai = '05/KK-TNCN'
            tenTKhai = 'Tờ khai khấu trừ thuế thu nhập cá nhân'
            // PIT withholding (TK 3335) collected in the period.
            const entries: Entry[] = await prisma.journalEntry.findMany({
                where: { date: { gte: p.gte, lte: p.lte } }, select: { debitAccount: true, creditAccount: true, amount: true },
            })
            const pitWithheld = sideSum(entries, '3335', 'credit') - sideSum(entries, '3335', 'debit')
            ctieu = `      <ct21>${num(pitWithheld)}</ct21>
      <ct30>${num(Math.max(pitWithheld, 0))}</ct30>`
        }

        const xml = wrapHoSo(maTKhai, ttChung({ maTKhai, tenTKhai, store, p, ngayLap }), ctieu)
        const filename = `ToKhai_${maTKhai.replace(/\//g, '-')}_${p.period.replace(/\//g, '-')}.xml`

        // Return as JSON (xml string) by default; ?download=true streams the file.
        if (body.download === true || req.query.download === 'true') {
            res.setHeader('Content-Type', 'application/xml; charset=utf-8')
            res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
            return res.send(xml)
        }
        res.json({ success: true, data: { type, form: maTKhai, period: p.period, filename, xml } })
    } catch (err: any) {
        console.error('POST /tax/export-xml error:', err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

export default router
