// ─────────────────────────────────────────────────────────────────────────────
//  Hóa đơn điện tử (E-invoice) — Phase 3 — mounted at /api/einvoice
//
//  Lifecycle per Thông tư 78/2021/TT-BTC + Nghị định 123/2020:
//    DRAFT ──sign──▶ SIGNED ──send──▶ SENT ──cancel──▶ CANCELLED ──replace──▶ REPLACED
//
//  Phase-3 routes (rich model):
//    GET    /                 list (status, dateFrom, dateTo, buyerTaxCode, invoiceNumber)
//    POST   /                 create DRAFT from transaction data
//    POST   /from-sale/:id    auto-create DRAFT from a Transaction
//    GET    /:id              single invoice + items
//    PUT    /:id              update DRAFT
//    DELETE /:id              delete DRAFT
//    POST   /:id/sign         sign → SIGNED, generate TT78 XML, assign number
//    POST   /:id/send         send to tax authority (provider STUB) → SENT
//    POST   /:id/cancel       cancel a sent invoice → CANCELLED
//    POST   /:id/replace      create replacement DRAFT, original → REPLACED
//    GET    /:id/pdf          HTML/PDF preview
//    GET    /:id/xml          signed XML
//
//  Config:
//    GET    /config           current config (secrets masked)
//    PUT    /config           update provider + company + numbering config
//    POST   /config/test      test connection (STUB)
//
//  Legacy provider-issuance routes (kept for backward compatibility):
//    GET    /providers, POST /issue/:transactionId, GET /history,
//    POST   /test-connection, POST /cancel/:invoiceId
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Response, NextFunction } from 'express'
import { errMsg } from '../lib/errorResponse'
import { authMiddleware, AuthRequest, getBranchFilter } from '../middleware/auth'
import { requireRole } from '../middleware/roleMiddleware'
/* QUYỀN ĐỌC (10/12/2026, soát vận hành A1): 24 tuyến chỉ cần đăng nhập — danh sách / chi tiết / XML / PDF hoá đơn (tên, MST,
 * địa chỉ người mua), hàng đợi xuất, tồn kho thuế, cấu hình. Nay đọc = einvoice.view (tồn kho thuế, cấu hình: hoặc tax.view —
 * trang Hoá đơn thuế gọi), tải tệp = einvoice.view|download_pdf, gỡ lỗi VNPT = einvoice.config. Thông tin người mua THEO ĐƠN
 * SÀN: chi tiết đơn ở trang Đơn online TỰ gọi mỗi lần mở ⇒ đọc thêm online_orders.view, ghi thêm online_orders.update_status
 * (người xử lý đơn nhập MST khách đòi hoá đơn). Lối x-admin-key: shim đặt role admin ⇒ qua như cũ. */
import { requirePermission } from '../middleware/permissionMiddleware'
import { getProvider, PROVIDERS } from '../services/einvoice'
import { VnptProvider, fkeyCuaBanGhi, CACH_GO_TO_CHUA_XONG } from '../services/einvoice/vnpt'
import { COT_SOAT, TO_TREO, hoiLaiTo, laVnpt, soatNhieu } from '../services/einvoice/soatTo'
import type { EInvoiceProviderConfig, EInvoiceData } from '../services/einvoice'
import { moTaLoi } from '../lib/gomLoi'
import { lienQuanHoaDon } from '../lib/chungTuPhieuTra'
import { hoaDonCuaKhach, mstHopLe } from '../lib/hoaDonKhach'
import { traMst } from '../lib/traMst'
import { docDauHuy, soPhieuSuaThanh } from '../lib/nguonPhieu'
import { dongSauGiam, laPhieuGiamGia, nguonPhieuTra, phanGiamKhiTra, PHIEU_TRA_KHONG_TINH, sqlTiktokChuaHoan, tiktokChuaHoan } from '../lib/traHangPhieu'
import { coTenTrenHoaDon, daGiamTruoc, dongDieuChinh, dongGiamGia, tenSoSanh, type MonTra } from '../lib/dongDieuChinh'
import { tienGiamGiaPhieu } from '../lib/autoJournal'
import { DAU_DAO_HOAN_TIEN, laLoiKetNoiCsdl } from '../lib/donHoanTienSan'
import { laPhieuMii, NEN_TANG_MII, snTuPhieuMii } from '../lib/miiShopee'
import { coNguoiMuaTay, mocTuXuatMii, phieuTheoGiaKhach, sqlKhachTra, type GiaKhachTra } from '../lib/hoaDonMii'
import { sqlTienDoiSoat } from '../lib/doiSoatMii'
import { coBangMiiLuoi, docHoaDonMii } from '../services/giaKhachMii'
import {
    CO_CHO_DUYET, TRAN_GOI_NCC_MOI_DEM, TRAN_QUET_MOI_DEM, mocQuetDem, laDongMii, locPhieuXuatDem, chayLuotDem, moTaChamTran,
    khoaMa, khoaMaCuaDong, thieuTonThue, gomMaChan, demKetQua,
} from '../lib/maChanHoaDon'
import type { TonThue, PhieuMoPhong, KetQuaPhieu, MaChan, ThieuMotMa } from '../lib/maChanHoaDon'
import { loiKyHieuSaiNam, namVN, nhacKyHieu, xetDaiKyHieu } from '../lib/kyHieuHoaDon'
import { ngayVN } from '../lib/vnTime'

const router = Router()

// Vận hành nội bộ: x-admin-key + x-store-code (giống /api/mcp, /api/flash-sales)
// để debug/xem hàng đợi. authMiddleware phía sau vẫn xử lý mọi request thường.
router.use(async (req: AuthRequest, res: Response, next) => {
    const adminKey = req.headers['x-admin-key'] as string
    if (adminKey && process.env.ADMIN_KEY && adminKey === process.env.ADMIN_KEY) {
        const code = String(req.headers['x-store-code'] || '').trim()
        if (code) {
            const { registryPrisma, getStorePrisma } = await import('../lib/prisma')
            const store = await registryPrisma.store.findFirst({ where: { code: { equals: code, mode: 'insensitive' } } })
            if (store) {
                req.storePrisma = getStorePrisma(store.schema)
                req.user = { role: 'admin', storeSchema: store.schema, branchSchema: store.schema } as any
                ;(req as any).__viaAdminKey = true
                next()
                return
            }
        }
        res.status(400).json({ success: false, error: 'x-admin-key cần kèm x-store-code hợp lệ' })
        return
    }
    next()
})

// Auth cho route: đã qua admin-key shim thì cho thẳng, còn lại authMiddleware như cũ.
const einvoiceAuth = (req: AuthRequest, res: Response, next: NextFunction) =>
    (req as any).__viaAdminKey ? next() : authMiddleware(req, res, next)
// requireRole đọc req.user.role='admin' do shim set nên pass tự nhiên.

// ─── Table provisioning (per-schema, cached once per process) ────────────────
// Boot migration handles existing schemas; this covers schemas provisioned at
// runtime. All statements are idempotent.
const ensuredSchemas = new Set<string>()
async function ensureTables(req: AuthRequest): Promise<void> {
    const prisma = req.storePrisma! as any
    const key = req.user?.branchSchema || req.user?.storeSchema || 'default'
    return ensureEInvoiceTablesFor(prisma, key)
}

/** Bản không cần req — cron hàng đợi xuất HĐ gọi trực tiếp với store client. */
export async function ensureEInvoiceTablesFor(prisma: any, key: string): Promise<void> {
    if (ensuredSchemas.has(key)) return
    try {
        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "EInvoice" (
                "id" TEXT NOT NULL, "transactionId" TEXT, "provider" TEXT,
                "lookupCode" TEXT, "xmlData" TEXT, "errorMessage" TEXT,
                "invoiceNumber" TEXT, "invoiceSymbol" TEXT, "invoiceDate" TEXT,
                "invoiceType" TEXT NOT NULL DEFAULT 'SALE',
                "status" TEXT NOT NULL DEFAULT 'DRAFT',
                "sellerName" TEXT, "sellerTaxCode" TEXT, "sellerAddress" TEXT,
                "buyerName" TEXT, "buyerTaxCode" TEXT, "buyerAddress" TEXT,
                "totalBeforeVat" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "vatAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "totalAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "currency" TEXT NOT NULL DEFAULT 'VND', "paymentMethod" TEXT,
                "xmlContent" TEXT, "pdfUrl" TEXT, "providerInvoiceId" TEXT,
                "providerResponse" TEXT, "replacesInvoiceId" TEXT, "replacedByInvoiceId" TEXT,
                "cancelReason" TEXT, "notes" TEXT, "branchId" TEXT,
                "createdBy" TEXT, "createdByName" TEXT,
                "issuedAt" TIMESTAMP(3), "signedAt" TIMESTAMP(3), "sentAt" TIMESTAMP(3),
                "cancelledAt" TIMESTAMP(3),
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "EInvoice_pkey" PRIMARY KEY ("id")
            )
        `)
        // Upgrade legacy EInvoice tables that predate Phase 3.
        const eiCols: Array<[string, string]> = [
            ['transactionId', 'TEXT'], ['provider', 'TEXT'], ['lookupCode', 'TEXT'],
            ['xmlData', 'TEXT'], ['errorMessage', 'TEXT'], ['invoiceNumber', 'TEXT'],
            ['invoiceSymbol', 'TEXT'], ['invoiceDate', 'TEXT'],
            ['invoiceType', `TEXT NOT NULL DEFAULT 'SALE'`], ['status', `TEXT NOT NULL DEFAULT 'DRAFT'`],
            ['sellerName', 'TEXT'], ['sellerTaxCode', 'TEXT'], ['sellerAddress', 'TEXT'],
            ['buyerName', 'TEXT'], ['buyerTaxCode', 'TEXT'], ['buyerAddress', 'TEXT'],
            ['totalBeforeVat', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
            ['vatAmount', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
            ['totalAmount', 'DOUBLE PRECISION NOT NULL DEFAULT 0'],
            ['currency', `TEXT NOT NULL DEFAULT 'VND'`], ['paymentMethod', 'TEXT'],
            ['xmlContent', 'TEXT'], ['pdfUrl', 'TEXT'], ['providerInvoiceId', 'TEXT'],
            ['providerResponse', 'TEXT'], ['replacesInvoiceId', 'TEXT'], ['replacedByInvoiceId', 'TEXT'],
            // Điều chỉnh ≠ thay thế: HĐ gốc vẫn hiệu lực nên KHÔNG dùng chung
            // replacedByInvoiceId (cờ đó nghĩa là "gốc đã bị vô hiệu").
            ['adjustsInvoiceId', 'TEXT'], ['adjustedByInvoiceId', 'TEXT'],
            // Mã phiếu trả đã dùng để lập bản điều chỉnh — khoá nối ĐÍCH DANH khi
            // hoàn tồn kho thuế. Một đơn sàn có thể có NHIỀU phiếu trả; nối lỏng
            // qua mã đơn sẽ cộng lại cả phiếu chưa điều chỉnh → thừa tồn thuế.
            ['adjustReturnCode', 'TEXT'],
            ['cancelReason', 'TEXT'], ['notes', 'TEXT'], ['branchId', 'TEXT'],
            ['createdBy', 'TEXT'], ['createdByName', 'TEXT'],
            ['issuedAt', 'TIMESTAMP(3)'], ['signedAt', 'TIMESTAMP(3)'], ['sentAt', 'TIMESTAMP(3)'],
            ['cancelledAt', 'TIMESTAMP(3)'],
            ['updatedAt', 'TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP'],
        ]
        for (const [col, type] of eiCols) {
            await prisma.$executeRawUnsafe(`ALTER TABLE "EInvoice" ADD COLUMN IF NOT EXISTS "${col}" ${type};`).catch(() => {})
        }
        for (const col of ['transactionId', 'provider']) {
            await prisma.$executeRawUnsafe(`ALTER TABLE "EInvoice" ALTER COLUMN "${col}" DROP NOT NULL;`).catch(() => {})
        }
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "EInvoice_status_idx" ON "EInvoice"("status")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "EInvoice_invoiceNumber_idx" ON "EInvoice"("invoiceNumber")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "EInvoice_invoiceDate_idx" ON "EInvoice"("invoiceDate")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "EInvoice_buyerTaxCode_idx" ON "EInvoice"("buyerTaxCode")`).catch(() => {})
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "EInvoice_branchId_idx" ON "EInvoice"("branchId")`).catch(() => {})
        // Thông tin xuất HĐ khách yêu cầu trên phiếu — tự vá ở đây để mọi đường
        // (route + cron) chạy được ngay cả khi store chưa qua /admin/migrate.
        await prisma.$executeRawUnsafe(`ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "vatBuyerInfo" TEXT`).catch(() => {})

        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "EInvoiceItem" (
                "id" TEXT NOT NULL, "eInvoiceId" TEXT NOT NULL,
                "itemNumber" INTEGER NOT NULL DEFAULT 0, "itemName" TEXT NOT NULL,
                "unitName" TEXT, "quantity" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "unitPrice" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "vatRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "vatAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
                "amount" DOUBLE PRECISION NOT NULL DEFAULT 0, "notes" TEXT,
                CONSTRAINT "EInvoiceItem_pkey" PRIMARY KEY ("id")
            )
        `)
        await prisma.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "EInvoiceItem_eInvoiceId_idx" ON "EInvoiceItem"("eInvoiceId")`).catch(() => {})

        await prisma.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "EInvoiceConfig" (
                "id" TEXT NOT NULL, "provider" TEXT NOT NULL DEFAULT 'CUSTOM',
                "apiUrl" TEXT, "apiKey" TEXT, "apiSecret" TEXT, "taxCode" TEXT,
                "templateId" TEXT, "serialNo" TEXT, "extra" TEXT,
                "apiUsername" TEXT, "apiPassword" TEXT, "companyName" TEXT, "companyAddress" TEXT,
                "invoicePattern" TEXT, "invoiceSerial" TEXT, "certificateSerial" TEXT,
                "active" BOOLEAN NOT NULL DEFAULT true, "isActive" BOOLEAN NOT NULL DEFAULT true,
                "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
                CONSTRAINT "EInvoiceConfig_pkey" PRIMARY KEY ("id")
            )
        `)
        const cfgCols: Array<[string, string]> = [
            ['apiUrl', 'TEXT'], ['apiKey', 'TEXT'], ['apiSecret', 'TEXT'], ['taxCode', 'TEXT'],
            ['templateId', 'TEXT'], ['serialNo', 'TEXT'], ['extra', 'TEXT'],
            ['apiUsername', 'TEXT'], ['apiPassword', 'TEXT'], ['companyName', 'TEXT'],
            ['companyAddress', 'TEXT'], ['invoicePattern', 'TEXT'], ['invoiceSerial', 'TEXT'],
            ['certificateSerial', 'TEXT'], ['isActive', 'BOOLEAN NOT NULL DEFAULT true'],
        ]
        for (const [col, type] of cfgCols) {
            await prisma.$executeRawUnsafe(`ALTER TABLE "EInvoiceConfig" ADD COLUMN IF NOT EXISTS "${col}" ${type};`).catch(() => {})
        }
        for (const col of ['apiUrl', 'apiKey', 'apiSecret', 'taxCode']) {
            await prisma.$executeRawUnsafe(`ALTER TABLE "EInvoiceConfig" ALTER COLUMN "${col}" DROP NOT NULL;`).catch(() => {})
        }
        ensuredSchemas.add(key)
    } catch (e: any) {
        console.error('ensureTables(einvoice) error:', e?.message || e)
    }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

const pad = (n: number, w: number) => String(n).padStart(w, '0')
const num = (v: any) => Math.round(Number(v) || 0)
const VALID_VAT = [0, 5, 8, 10]

function escXml(s: any): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function escHtml(s: any): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

const fmtMoney = (v: any) => new Intl.NumberFormat('vi-VN').format(num(v))

// Đọc số tiền bằng chữ (tiếng Việt) — for the TgTTTBChu element / PDF preview.
function docTienBangChu(amount: number): string {
    amount = Math.round(amount || 0)
    if (amount === 0) return 'Không đồng'
    const ones = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín']
    const readTriple = (n: number, full: boolean): string => {
        const tram = Math.floor(n / 100)
        const chuc = Math.floor((n % 100) / 10)
        const donvi = n % 10
        let s = ''
        if (full || tram > 0) s += ones[tram] + ' trăm'
        if (chuc === 0) {
            if (donvi > 0) s += (s ? ' lẻ ' : '') + ones[donvi]
        } else if (chuc === 1) {
            s += (s ? ' ' : '') + 'mười'
            if (donvi === 5) s += ' lăm'
            else if (donvi > 0) s += ' ' + ones[donvi]
        } else {
            s += (s ? ' ' : '') + ones[chuc] + ' mươi'
            if (donvi === 1) s += ' mốt'
            else if (donvi === 5) s += ' lăm'
            else if (donvi > 0) s += ' ' + ones[donvi]
        }
        return s.trim()
    }
    const units = ['', ' nghìn', ' triệu', ' tỷ']
    const groups: number[] = []
    let n = amount
    while (n > 0) { groups.push(n % 1000); n = Math.floor(n / 1000) }
    let out = ''
    for (let i = groups.length - 1; i >= 0; i--) {
        if (groups[i] === 0) continue
        out += readTriple(groups[i], i !== groups.length - 1 && out !== '') + units[i] + ' '
    }
    out = out.trim()
    out = out.charAt(0).toUpperCase() + out.slice(1)
    return out + ' đồng'
}

// Merge config row (Phase-3 + legacy fields) into a normalized object.
function normalizeConfig(c: any) {
    if (!c) return null
    let ex: any = {}
    try { ex = c.extra ? JSON.parse(c.extra) : {} } catch { /* extra hỏng */ }
    const uname = c.apiUsername || c.apiKey || ''
    const tmpl = c.invoicePattern || c.templateId || ''
    const serial = c.invoiceSerial || c.serialNo || ''
    return {
        id: c.id,
        provider: c.provider || 'CUSTOM',
        apiUrl: c.apiUrl || '',
        apiUsername: uname,
        // apiPassword/apiSecret masked by callers
        taxCode: c.taxCode || '',
        companyName: c.companyName || '',
        companyAddress: c.companyAddress || '',
        invoicePattern: tmpl || '1',
        invoiceSerial: serial,
        certificateSerial: c.certificateSerial || '',
        isActive: c.isActive ?? c.active ?? true,
        templateId: c.templateId || null,
        serialNo: c.serialNo || null,
        extra: c.extra || null,
        // Alias theo TÊN TRƯỜNG form FE (EInvoiceConfigView) để form tự nạp lại
        // đúng giá trị đã lưu sau khi reload.
        username: uname,
        templateCode: tmpl,
        serial,
        // Việc phải làm với ký hiệu (sắp sang năm, hoặc đang lệch năm nên hoá đơn bị giữ lại); null = không có gì phải làm
        nhacKyHieu: nhacKyHieu(c.serialNo || serial, new Date(), c.provider),
        sellerName: c.companyName || '',
        sellerAddress: c.companyAddress || '',
        sellerEmail: ex.sellerEmail || '',
        sellerPhone: ex.sellerPhone || '',
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
    }
}

export async function getActiveConfig(prisma: any, opts: { nemLoi?: boolean } = {}) {
    /* nemLoi: đọc hỏng thì NÉM, không coi là "chưa cấu hình" — cho màn chỉ-đọc cần phân biệt
     * "không có cấu hình" với "không đọc được" (thà báo lỗi còn hơn báo sai). Mặc định giữ
     * nguyên cách cũ vì hàng chục nơi đang dựa vào null. */
    if (opts.nemLoi) {
        const active = await prisma.eInvoiceConfig.findFirst({ where: { active: true } })
        if (active) return active
        return prisma.eInvoiceConfig.findFirst()
    }
    const active = await prisma.eInvoiceConfig.findFirst({ where: { active: true } }).catch(() => null)
    if (active) return active
    return prisma.eInvoiceConfig.findFirst().catch(() => null)
}

// Seller info: prefer EInvoiceConfig, fall back to StoreSettings.
async function resolveSeller(prisma: any, config: any) {
    const store = await prisma.storeSettings.findFirst().catch(() => null)
    return {
        sellerName: config?.companyName || store?.name || '',
        sellerTaxCode: config?.taxCode || store?.taxCode || '',
        sellerAddress: config?.companyAddress || store?.address || '',
    }
}

// Build the ký hiệu mẫu (e.g. "1C26TAA") from config pattern + serial.
function buildSymbol(config: any): string {
    const pattern = (config?.invoicePattern || config?.templateId || '1').toString().trim()
    const serial = (config?.invoiceSerial || config?.serialNo || 'C26TAA').toString().trim()
    return `${pattern}${serial}`
}

// Next sequential số hóa đơn for a given symbol (8-digit, zero-padded).
async function nextInvoiceNumber(prisma: any, symbol: string): Promise<string> {
    /* KHÔNG được nuốt lỗi ở đây (20/08/2026): đếm hỏng → 0 → hàm trả "00000001", tức là cấp lại
     * một SỐ HOÁ ĐƠN ĐÃ DÙNG. Trùng số hoá đơn là sai phạm ở phía cơ quan thuế, không phải một ô
     * hiển thị lệch. Đọc không được thì dừng, đừng đoán. */
    const count = await prisma.eInvoice.count({
        where: { invoiceSymbol: symbol, invoiceNumber: { not: null } },
    })
    return pad(count + 1, 8)
}

// Recompute item VAT/amount + invoice totals from a raw items array.
function computeItems(rawItems: any[]) {
    let totalBeforeVat = 0
    let vatAmount = 0
    const items = (rawItems || []).map((it: any, i: number) => {
        const quantity = Number(it.quantity) || 0
        const unitPrice = Number(it.unitPrice ?? it.price) || 0
        let vatRate = Number(it.vatRate)
        if (!VALID_VAT.includes(vatRate)) vatRate = 10
        const amount = it.amount != null ? Number(it.amount) : quantity * unitPrice
        const itemVat = it.vatAmount != null ? Number(it.vatAmount) : Math.round(amount * vatRate / 100)
        totalBeforeVat += amount
        vatAmount += itemVat
        return {
            itemNumber: it.itemNumber != null ? Number(it.itemNumber) : i + 1,
            itemName: String(it.itemName ?? it.name ?? 'Sản phẩm'),
            unitName: it.unitName ?? it.unit ?? null,
            quantity, unitPrice, vatRate,
            vatAmount: Math.round(itemVat),
            amount: Math.round(amount),
            notes: it.notes ?? null,
        }
    })
    return {
        items,
        totalBeforeVat: Math.round(totalBeforeVat),
        vatAmount: Math.round(vatAmount),
        totalAmount: Math.round(totalBeforeVat + vatAmount),
    }
}

// ─── TT78/2021 XML generation ────────────────────────────────────────────────
// Tên khách do SÀN che ("T******g", "H*******h") KHÔNG phải tên người thật —
// đưa vào hoá đơn thuế là vô nghĩa, CQT không chấp nhận. Coi như không có tên →
// "Bán cho người tiêu dùng" (đúng nghiệp vụ khách không lấy hoá đơn).
/**
 * Mã đơn hàng để ghi kèm tên người mua trên hoá đơn bán lẻ.
 * receiptNumber đơn sàn có dạng "ONLINE-TIK-585573796595926789" — bỏ tiền tố kỹ thuật,
 * chỉ giữ mã đơn thật để tra ngược được bên sàn. Đơn bán trực tiếp (HD030373) giữ nguyên.
 * (Ghép lại từ bản đang chạy trên prod, 21/08.)
 */
export function maDonTuReceipt(receiptNumber: any): string {
    return String(receiptNumber || '')
        .trim()
        .replace(/^ONLINE-/i, '')
        .replace(/^(TIK|SPE|LZD|MII|SHOPEE|TIKTOK|LAZADA)-/i, '')
        .trim()
}

/**
 * Tên người mua ghi lên hoá đơn THẬT.
 *
 * Khách sàn không cho tên thật: sàn che bằng dấu * ("D******n"), hoặc mình tự điền tên
 * thay thế lúc đồng bộ ("Khách TikTok"). CẢ HAI đều không phải tên người — đưa lên chứng
 * từ thuế là sai; đã ra tới 37 hoá đơn ĐÃ KÝ của KENGISTORE (15–19/08/2026) ghi
 * "Khách TikTok" trước khi phát hiện.
 *
 * Ghi kèm MÃ ĐƠN để đối chiếu ngược được đơn nào ra hoá đơn nào.
 * Có MST = khách CHỦ ĐỘNG lấy hoá đơn ⇒ giữ nguyên tên họ khai.
 */
export function tenNguoiMuaHD(name: any, taxCode: any, receiptNumber?: any): string {
    const t = String(name || '').trim()
    const mst = String(taxCode || '').trim()
    if (mst) return t || 'Bán cho người tiêu dùng'
    const voDanh = !t || t.includes('*') || /^kh[áa]ch\s/i.test(t)
    if (!voDanh) return t
    const maDon = maDonTuReceipt(receiptNumber)
    return maDon ? `Bán cho người tiêu dùng (${maDon})` : 'Bán cho người tiêu dùng'
}

function tenNguoiMua(name: any, taxCode: any): string {
    // MỘT luật duy nhất cho mọi đường — xem tenNguoiMuaHD ở trên. Ở đây không có
    // receiptNumber (chỉ render lại từ bản ghi EInvoice đã lưu), nên tên đã kèm mã đơn
    // từ lúc phát hành sẽ đi qua nguyên vẹn.
    return tenNguoiMuaHD(name, taxCode)
}

function generateInvoiceXml(inv: any, items: any[]): string {
    const symbol = inv.invoiceSymbol || ''
    // Mẫu số (KHMSHDon) là TRƯỜNG RIÊNG trong cấu hình — không được cắt ký tự đầu
    // của ký hiệu ra làm mẫu số ("C26MNH" từng bị băm thành C + 26MNH, VNPT từ
    // chối vì "C" không phải mẫu số). Chỉ khi ký hiệu bắt đầu bằng CHỮ SỐ (dạng
    // gộp "1C26MNH") mới tách; còn lại giữ nguyên ký hiệu, mẫu số đọc từ config.
    const tplRaw = String(inv._config?.templateId || inv._config?.templateCode || '').trim()
    const batDauBangSo = /^[0-9]/.test(symbol)
    // File mẫu MTT chính thức: <KHMSHDon>2</KHMSHDon> — chỉ phần TRƯỚC dấu "/"
    // của mẫu tích hợp ("2/001" → "2")
    const khmshdon = (tplRaw ? tplRaw.split('/')[0] : '') || (batDauBangSo ? symbol.slice(0, 1) : '')
    const khhdon = batDauBangSo && !tplRaw ? symbol.slice(1) : symbol
    const itemsXml = items.map((it) => `        <HHDVu>
          <TChat>1</TChat>
          <STT>${num(it.itemNumber)}</STT>
          <Ten>${escXml(it.itemName)}</Ten>
          <DVTinh>${escXml(it.unitName || '')}</DVTinh>
          <SLuong>${Number(it.quantity) || 0}</SLuong>
          <DGia>${num(it.unitPrice)}</DGia>
          <TLSuat>${num(it.vatRate)}%</TLSuat>
          <ThTien>${num(it.amount)}</ThTien>
          <TThue>${num(it.vatAmount)}</TThue>
        </HHDVu>`).join('\n')

    // Id của DLHDon là ĐỊNH DANH DỮ LIỆU ĐỂ KÝ SỐ — phải có nghĩa với hoá đơn, không
    // phải mã bản ghi nội bộ (cuid "cms2qm88…" vừa vô nghĩa với CQT vừa không tra
    // được khi đối chiếu chữ ký). Ghép mẫu số + ký hiệu + số hoá đơn; chưa có số thì
    // dùng số phiếu bán. Tiền tố "HD-" vì Id trong XML KHÔNG được bắt đầu bằng chữ số.
    const dinhDanh = 'HD-' + String(
        (symbol && inv.invoiceNumber) ? `${symbol}-${inv.invoiceNumber}`
            : (inv.receiptNumber || inv.transactionId || inv.id)
    ).replace(/[^A-Za-z0-9._-]/g, '')

    // Khung theo ĐÚNG file XML mẫu chính thức của hệ MTT (tải từ "Xem mẫu"):
    // PBan 2.1.0, có THDon, NMua dùng HVTNMHang, dòng hàng dùng THHDVu +
    // STCKhau/TLCKhau, TToan chỉ có tổng số + bằng chữ (HĐ bán hàng MTT không
    // tách thuế). Đừng đổi tên thẻ nếu không đối chiếu lại file mẫu.
    return `<?xml version="1.0" encoding="UTF-8"?>
<HDon>
  <DLHDon Id="${escXml(dinhDanh)}">
    <TTChung>
      <DVTTe>${escXml(inv.currency || 'VND')}</DVTTe>
      <TGia>1</TGia>
      <HTTToan>${escXml(inv.paymentMethod || 'TM/CK')}</HTTToan>
      <PBan>2.1.0</PBan>
      <THDon>Hóa đơn bán hàng</THDon>
      <KHMSHDon>${escXml(khmshdon)}</KHMSHDon>
      <KHHDon>${escXml(khhdon)}</KHHDon>
      <SHDon>${escXml(inv.invoiceNumber || '0')}</SHDon>
      <NLap>${escXml(inv.invoiceDate || '')}</NLap>
    </TTChung>
    <NDHDon>
      <NBan>
        <Ten>${escXml(inv.sellerName || inv._config?.companyName || '')}</Ten>
        <MST>${escXml(inv.sellerTaxCode || inv._config?.taxCode || '')}</MST>
        <DChi>${escXml(inv.sellerAddress || inv._config?.companyAddress || '')}</DChi>
        <SDThoai>${escXml(inv._config?.sellerPhone || '')}</SDThoai>
      </NBan>
      <NMua>
        <DChi>${escXml(inv.buyerAddress || '')}</DChi>
        <HVTNMHang>${escXml(tenNguoiMua(inv.buyerName, inv.buyerTaxCode))}</HVTNMHang>
${inv.buyerIdNo ? `        <CCCDan>${escXml(inv.buyerIdNo)}</CCCDan>
` : ''}      </NMua>
      <DSHHDVu>
${items.map((it: any) => `        <HHDVu>
          <TChat>1</TChat>
          <STT>${num(it.itemNumber)}</STT>
          <THHDVu>${escXml(it.itemName)}</THHDVu>
          <DVTinh>${escXml(it.unitName || '')}</DVTinh>
          <SLuong>${Number(it.quantity) || 0}</SLuong>
          <DGia>${num(it.unitPrice)}</DGia>
          <STCKhau>0</STCKhau>
          <TLCKhau>0</TLCKhau>
          <ThTien>${num(it.amount)}</ThTien>
        </HHDVu>`).join('\n')}
      </DSHHDVu>
      <TToan>
        <TgTTTBSo>${num(inv.totalAmount)}</TgTTTBSo>
        <TgTTTBChu>${escXml(docTienBangChu(num(inv.totalAmount)))}</TgTTTBChu>
      </TToan>
    </NDHDon>
  </DLHDon>
  <DLQRCode/>
</HDon>`
}

function todayISO(): string {
    const d = new Date()
    return `${d.getFullYear()}-${pad(d.getMonth() + 1, 2)}-${pad(d.getDate(), 2)}`
}

// Fetch an invoice + items, scoped to the caller's branch.
async function getInvoiceWithItems(prisma: any, id: string) {
    /* Không nuốt lỗi đọc ở hàm này (20/08/2026): dòng hàng rỗng sẽ kéo xuống nhánh "dựng lại từ
     * phiếu bán", nhánh đó hỏng nữa thì ra hoá đơn KHÔNG CÓ HÀNG HOÁ — mà chính ghi chú dưới đây
     * đã cảnh báo là gửi đi được. Lỗi đọc phải nổi lên, đừng để nó hoá thành "hoá đơn trống". */
    const inv = await prisma.eInvoice.findUnique({ where: { id } })
    if (!inv) return null
    let items = await prisma.eInvoiceItem.findMany({
        where: { eInvoiceId: id }, orderBy: { itemNumber: 'asc' },
    })

    // Bản ghi NHÁP / bản ghi cũ không có dòng hàng riêng → dựng từ phiếu bán.
    // Thiếu bước này thì XML ra <DSHHDVu> RỖNG dù màn chi tiết vẫn hiện hàng —
    // gửi đi là hoá đơn không có hàng hoá.
    if (items.length === 0 && inv.transactionId) {
        const tx = await prisma.transaction.findUnique({
            where: { id: inv.transactionId },
            include: { items: { include: { product: true } } },
        })
        const txItems = tx?.items || []
        const lineAmt = (i: any) => Math.round(
            Number(i.lineTotal) > 0 ? Number(i.lineTotal) : (i.quantity || 1) * (i.unitPrice ?? 0))
        const tong = txItems.reduce((a: number, i: any) => a + lineAmt(i), 0)
        const thue = Number(tx?.tax) || 0
        items = txItems.map((i: any, idx: number) => {
            const amount = lineAmt(i)
            return {
                itemNumber: idx + 1,
                itemName: i.product?.name || i.productName || 'Sản phẩm',
                unitName: i.product?.invoiceUnit || i.product?.baseUnit || 'Cái',
                quantity: i.quantity || 1,
                unitPrice: (i.quantity || 1) > 0 ? Math.round(amount / (i.quantity || 1)) : amount,
                vatRate: thue > 0 && tong > 0 ? Math.round(thue * 100 / tong) : 0,
                vatAmount: thue > 0 && tong > 0 ? Math.round(thue * amount / tong) : 0,
                amount,
            }
        })
    }

    // Số phiếu bán cho ĐỊNH DANH DLHDon: hoá đơn chưa có số (nháp/lỗi) thì Id
    // rơi về receiptNumber — bản ghi HĐ không lưu sẵn nên phải hỏi phiếu bán.
    /* Bản ghi EInvoice không có cột `receiptNumber` (đúng như chú thích trên), nên vế
     * `!inv.receiptNumber` LUÔN đúng — bỏ đi cho khỏi hiểu nhầm là có kiểm tra gì. */
    if (inv.transactionId) {
        const tx0 = await prisma.transaction.findUnique({
            where: { id: inv.transactionId }, select: { receiptNumber: true },
        }).catch(() => null)
        if (tx0?.receiptNumber) (inv as any).receiptNumber = tx0.receiptNumber
    }

    // Thông tin NGƯỜI BÁN: bản ghi cũ không lưu nên XML ra <NBan> rỗng cả MST.
    // Lấy từ cấu hình HĐĐT đang hoạt động làm nguồn dự phòng.
    // Luôn nạp config: cần cho người bán LẪN mẫu số (KHMSHDon) trong XML
    const _config: any = await getActiveConfig(prisma).catch(() => null)
    return { ...inv, items, _config }
}

// ═════════════════════════════════════════════════════════════════════════════
//  Config routes (literal paths — registered before /:id)
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/einvoice/config
router.get('/config', einvoiceAuth, requirePermission('einvoice.view', 'einvoice.config', 'tax.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const raw = await getActiveConfig(prisma)
        const config = normalizeConfig(raw)
        if (config) {
            // Mask credentials
            ;(config as any).apiPassword = raw?.apiPassword || raw?.apiSecret ? '********' : ''
        }
        res.json({ success: true, data: config })
    } catch (err: any) {
        console.error('GET /einvoice/config error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// PUT /api/einvoice/config
router.put('/config', einvoiceAuth, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        const provider = (b.provider || 'CUSTOM').toString().toUpperCase()

        // Chấp nhận NHIỀU tên trường: form FE gửi username/password/templateCode/
        // serial/sellerName…, script/legacy gửi apiUsername/apiKey/invoicePattern…
        // — nếu chỉ nhận 1 bộ tên thì form UI lưu hụt (username/mật khẩu/mẫu số mất).
        const existing = await prisma.eInvoiceConfig.findFirst({ where: { provider } }).catch(() => null)
        const uname = b.apiUsername ?? b.apiKey ?? b.username ?? null
        const tmpl = b.invoicePattern ?? b.templateId ?? b.templateCode ?? null
        const serial = b.invoiceSerial ?? b.serialNo ?? b.serial ?? null

        // Gộp email/SĐT bên bán vào extra để provider (VNPT biên lai) điền TCTPhi.
        let extraObj: any = {}
        try { extraObj = existing?.extra ? JSON.parse(existing.extra) : {} } catch { /* extra hỏng → bỏ */ }
        if (b.extra) { try { extraObj = { ...extraObj, ...JSON.parse(b.extra) } } catch { /* ignore */ } }
        if (b.sellerEmail) extraObj.sellerEmail = b.sellerEmail
        if (b.sellerPhone) extraObj.sellerPhone = b.sellerPhone

        const data: any = {
            provider,
            apiUrl: b.apiUrl ?? null,
            apiUsername: uname,
            apiKey: uname, // keep legacy column in sync
            taxCode: b.taxCode ?? null,
            companyName: b.companyName ?? b.sellerName ?? null,
            companyAddress: b.companyAddress ?? b.sellerAddress ?? null,
            invoicePattern: tmpl,
            invoiceSerial: serial,
            templateId: tmpl,
            serialNo: serial,
            certificateSerial: b.certificateSerial ?? null,
            extra: Object.keys(extraObj).length ? JSON.stringify(extraObj) : (b.extra ?? null),
            active: true, isActive: true,
        }
        // Only overwrite the password when a real (non-masked) value is supplied.
        const pwd = b.apiPassword ?? b.apiSecret ?? b.password
        if (pwd && pwd !== '********') {
            data.apiPassword = pwd
            data.apiSecret = pwd // keep legacy column in sync
        }

        // Deactivate previous configs, then upsert the one for this provider.
        await prisma.eInvoiceConfig.updateMany({ where: {}, data: { active: false, isActive: false } }).catch(() => {})

        let config
        if (existing) {
            config = await prisma.eInvoiceConfig.update({ where: { id: existing.id }, data })
        } else {
            config = await prisma.eInvoiceConfig.create({ data })
        }
        const out: any = normalizeConfig(config)
        out.apiPassword = config.apiPassword || config.apiSecret ? '********' : ''
        res.json({ success: true, data: out })
    } catch (err: any) {
        console.error('PUT /einvoice/config error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/config/test — test connection (STUB)
router.post('/config/test', einvoiceAuth, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const raw = await getActiveConfig(prisma)
        if (!raw) return res.status(400).json({ success: false, error: 'Chưa cấu hình nhà cung cấp hóa đơn' })

        // Gọi THẬT nếu NCC có service (vnpt/misa...); NCC chưa implement thì mô phỏng.
        const provider = getProvider((raw.provider || '').toLowerCase())
        if (!provider) {
            console.log(`[einvoice][STUB] test-connection provider=${raw.provider} url=${raw.apiUrl || '(none)'}`)
            return res.json({
                success: true,
                data: { connected: true, provider: raw.provider, message: `Kết nối tới ${raw.provider} thành công (mô phỏng)`, testedAt: new Date().toISOString() },
            })
        }
        const result = await provider.testConnection(raw as EInvoiceProviderConfig)
        res.json({
            success: result.success,
            data: {
                connected: result.success,
                provider: raw.provider,
                message: result.message,
                providerInfo: result.providerInfo,
                // Dải ký hiệu đã mở, để biết nhà cung cấp mở dải năm sau chưa. Bỏ trống = nhà cung cấp này không liệt kê
                daiKyHieu: result.daiKyHieu,
                xetDai: result.daiKyHieu === undefined ? undefined : xetDaiKyHieu(result.daiKyHieu, raw.serialNo, new Date(), raw.provider, result.daiChuaHet),
                testedAt: new Date().toISOString(),
            },
        })
    } catch (err: any) {
        console.error('POST /einvoice/config/test error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  Legacy provider-issuance routes (kept for backward compatibility)
// ═════════════════════════════════════════════════════════════════════════════

// GET /api/einvoice/providers
router.get('/providers', einvoiceAuth, requirePermission('einvoice.view', 'einvoice.config'), (_req: AuthRequest, res: Response) => {
    res.json({ success: true, data: PROVIDERS })
})

// POST /api/einvoice/test-connection (legacy)
router.post('/test-connection', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const config = await getActiveConfig(prisma)
        if (!config) return res.status(400).json({ success: false, error: 'Chưa cấu hình NCC hóa đơn' })
        const provider = getProvider((config.provider || '').toLowerCase())
        if (!provider) {
            // Fall back to STUB when the provider has no service implementation.
            return res.json({ success: true, data: { connected: true, provider: config.provider, message: 'Mô phỏng kết nối thành công' } })
        }
        const result = await provider.testConnection(config as EInvoiceProviderConfig)
        res.json({ success: true, data: result })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/einvoice/history (legacy list — all statuses)
router.get('/history', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const invoices = await prisma.eInvoice.findMany({ orderBy: { createdAt: 'desc' }, take: 200 })
        const txIds = [...new Set(invoices.map((i: any) => i.transactionId).filter(Boolean))]
        const transactions = txIds.length > 0
            ? await prisma.transaction.findMany({
                where: { id: { in: txIds } },
                select: { id: true, receiptNumber: true, customerName: true, total: true, transactionDate: true },
            }).catch(() => [])
            : []
        const txMap = new Map(transactions.map((t: any) => [t.id, t]))
        const data = invoices.map((inv: any) => {
            const tx: any = txMap.get(inv.transactionId)
            return {
                ...inv,
                receiptNumber: tx?.receiptNumber || '',
                customerName: tx?.customerName || inv.buyerName || '',
                transactionTotal: tx?.total || inv.totalAmount || 0,
                transactionDate: tx?.transactionDate || null,
            }
        })
        res.json({ success: true, data })
    } catch (err: any) {
        console.error('GET /einvoice/history error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/issue/:transactionId (legacy — issue via provider service)
/**
 * Core xuất hoá đơn cho 1 giao dịch — dùng chung bởi route /issue (tay) và cron
 * hàng đợi xuất theo ngày (tự động khi khách NHẬN HÀNG thành công — yêu cầu CQT).
 * Idempotent: đã có HĐ issued/SENT thì trả skipped.
 */
/** Bản ghi HĐ ở các trạng thái này mà ĐÃ CÓ SỐ ⇒ phiếu đã có hoá đơn thật, không xuất nữa
 *  (chốt chống trùng của issueInvoiceForTransaction; màn «Mã đang chặn hoá đơn» đọc cùng danh sách). */
const TRANG_THAI_HD_DA_CO_SO = ['ISSUING', 'issued', 'SIGNED', 'SENT']

/** SHOPEE MII — KHÔNG XUẤT HĐĐT TỪ GIÁ TRÊN PHIẾU (chủ shop 11/12/2026 chưa cho xuất; 18/12/2026 chốt cách xuất).
 *  Phiếu MII ghi theo GIÁ S-RETAIL MUA, khách SRETAIL; hoá đơn phải theo GIÁ KHÁCH TRẢ, đứng tên NGƯỜI MUA CUỐI ⇒ xuất thẳng
 *  từ phiếu Kengi là sai cả số tiền lẫn người mua. issueInvoiceForTransaction tự đổi sang giá khách trả — cột «Giá bán» của bảng
 *  đối soát S-Retail (services/giaKhachMii) —
 *  cho MỌI đường xuất — nút ở từng phiếu, lô tick chọn, lượt đêm, /admin/xuat-hd-mii; chưa đủ điều kiện thì trả chanMii + lý do.
 *  Riêng nháp /from-sale/:id chép thẳng dòng phiếu nên vẫn bị chặn hẳn (LOI_CHAN_HD_MII).
 *  Nhận theo HAI dấu: số phiếu ONLINE-MII- (lib/miiShopee) HOẶC đơn online nối được (receiptNumber = 'ONLINE-' + orderNumber,
 *  như queueFrom) có platform 'mii'.
 *  Đọc đơn HỎNG ⇒ NÉM, không coi là «không phải MII» rồi xuất hoá đơn thật — hoá đơn đã lên cơ quan thuế không rút lại được.
 *  Bộ soát: check:ma-chan-hoa-don (nhóm G). */
export const LOI_CHAN_HD_MII = 'Đơn Shopee MII: phiếu ghi giá S-Retail mua, không lập hoá đơn nháp từ giá này — xuất ở Hoá đơn điện tử › Hàng đợi'
export async function phieuThuocDonMii(prisma: any, receiptNumber: unknown): Promise<boolean> {
    const so = String(receiptNumber ?? '').trim()
    if (laPhieuMii(so)) return true
    if (!so.startsWith('ONLINE-') || so.length <= 'ONLINE-'.length) return false   // phiếu quầy: không có đơn online để nối
    const don = await prisma.onlineOrder.findUnique({ where: { orderNumber: so.slice('ONLINE-'.length) }, select: { platform: true } })
    return String(don?.platform ?? '').trim().toLowerCase() === NEN_TANG_MII
}

/** LƯU TỜ NHÀ CUNG CẤP ĐÃ PHÁT HÀNH (20/12/2026). Lớp prisma chỉ thử lại trong 0,75 giây; lượt đêm 20/12 mất kết nối lâu hơn thế
 *  đúng lúc lưu, nên có tờ lên cơ quan thuế mà Kengi không biết, tồn kho thuế cũng không trừ. Ở đây chờ tiếp tới khoảng 2 phút, chỉ
 *  với lỗi mất kết nối. Từ lần hai phải TÌM trước khi ghi: kết nối có thể rớt sau khi máy chủ đã ghi xong. */
const CHO_LUU_LAI_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 40_000]
export async function luuHoaDonDaPhatHanh(prisma: any, data: any, cho = (ms: number) => new Promise<void>(r => setTimeout(r, ms))): Promise<any> {
    for (let lan = 0; ; lan++) {
        try {
            const daCo = lan > 0 && await prisma.eInvoice.findFirst({
                where: { transactionId: data.transactionId, invoiceNumber: data.invoiceNumber, status: { in: TRANG_THAI_HD_DA_CO_SO } },
            })
            return daCo || await prisma.eInvoice.create({ data })
        } catch (e) {
            const loi = moTaLoi(e)
            if (lan >= CHO_LUU_LAI_MS.length || !laLoiKetNoiCsdl(loi)) {
                throw new Error(`Đã xuất hoá đơn số ${data.invoiceNumber} nhưng chưa lưu được vào Kengi: ${loi}`)
            }
            console.warn(`[einvoice] hoá đơn số ${data.invoiceNumber} đã xuất, lưu hỏng lần ${lan + 1} vì mất kết nối — ${CHO_LUU_LAI_MS[lan] / 1000}s nữa thử lại`)
            await cho(CHO_LUU_LAI_MS[lan])
        }
    }
}

/** Một hoá đơn bán hàng vừa phát hành xong: tin trong app (phiếu xuất lẻ), email cho khách. Hỏng ở đây KHÔNG làm hỏng việc phát hành. */
async function baoDaXuatHoaDon(
    prisma: any, config: any, record: any, v: { phieu: string; nguoiMua: string; tien: number; email: string },
    o: { thongBaoLe?: boolean; buoc: (ten: string) => void },
): Promise<void> {
    // Thông báo trong app (web + Android đọc chung GET /notifications) — chỉ cho
    // phiếu xuất LẺ; lô/cron tự tổng kết (xem opts.thongBaoLe).
    const notifTitle = `🧾 Đã xuất hoá đơn số ${record.invoiceNumber || '?'}`
    const notifMessage = `Phiếu ${v.phieu} — ${v.nguoiMua} — ${Math.round(v.tien).toLocaleString('vi-VN')}₫`
        + (v.email ? ` (gửi email tới ${v.email})` : '')
    if (o.thongBaoLe !== false) {
        await prisma.notification.create({
            data: { type: 'einvoice', title: notifTitle, message: notifMessage },
        }).catch(() => { })
    }
    // Web KHÔNG cần đẩy riêng: bản ghi Notification ở trên là nguồn duy nhất,
    // hook poll của FE (15 giây) tự toast tin mới. SSE đã gỡ 02/09/2026 vì
    // giữ instance Cloud Run sống 24/7 — xem routes/notifications.ts.
    // KHÔNG push FCM từng hoá đơn (06/10/2026): cron đêm từng dội hàng chục–trăm push
    // "Đã xuất hoá đơn số …" lên điện thoại; người xuất lẻ đang nhìn màn hình rồi.
    // Tin tổng kết đêm (cron/einvoiceQueue.ts) mới push.
    // Khách có email → nhờ VNPT gửi hoá đơn. Lỗi email chỉ ghi log + đánh dấu vào notes của bản ghi.
    if (v.email && laVnpt(config.provider)) {
        o.buoc('gửi email')
        try {
            const { VnptProvider, vnptFkey } = await import('../services/einvoice/vnpt')
            const mail = await new VnptProvider().sendInvoiceEmail(config, vnptFkey(record.transactionId), v.email)
            await prisma.eInvoice.update({
                where: { id: record.id },
                data: { notes: mail.success ? `Đã gửi email HĐ tới ${v.email}` : `Gửi email HĐ tới ${v.email} LỖI: ${mail.errorMessage || ''}`.slice(0, 300) },
            }).catch(() => { })
            if (!mail.success) console.warn(`[einvoice] email HĐ ${record.invoiceNumber} → ${v.email} lỗi: ${mail.errorMessage}`)
        } catch (e: any) {
            console.warn(`[einvoice] email HĐ lỗi: ${moTaLoi(e)}`)
        }
    }
}

/** Email nhận hoá đơn của một phiếu, cùng thứ tự với lúc xuất: gõ tay, khách khai trên phiếu, hồ sơ khách (phiếu Shopee MII đứng tên S-Retail nên bỏ nguồn này). */
async function emailCuaPhieu(prisma: any, phieu: any, body: any): Promise<string> {
    let khai: any = null
    try { khai = phieu?.vatBuyerInfo ? JSON.parse(phieu.vatBuyerInfo) : null } catch { /* chuỗi hỏng = coi như chưa khai */ }
    const email = String(body.buyerEmail || khai?.email || (await phieuThuocDonMii(prisma, phieu?.receiptNumber) ? '' : hoaDonCuaKhach(phieu?.customer).email) || '').trim()
    return email.includes('*') ? '' : email
}

export async function issueInvoiceForTransaction(
    prisma: any,
    txId: string,
    body: any = {},
    // Khoá SSE (storeSchema) — có là bắn sự kiện 'einvoice_issued' đẩy toast
    // realtime cho web đang mở (kênh /notifications/stream).
    sseKey?: string,
    // thongBaoLe=false: KHÔNG tạo tin "Đã xuất hoá đơn số …" cho từng phiếu — xuất theo
    // LÔ / cron đêm tự tạo MỘT tin tổng kết (06/10/2026: một đêm hàng chục–trăm tin lẻ
    // chôn mất tin quan trọng trên web lẫn app Android).
    // buoc/conCan: lượt đêm theo dõi (18/12/2026) — `buoc` được gọi TRƯỚC mỗi bước chờ để khi treo còn biết treo ở đâu;
    // `conCan` hỏi ngay trước khi gọi nhà cung cấp: phiếu đã bị lượt đêm bỏ vì quá hạn mà tỉnh lại thì dừng, không xuất nữa.
    // mii: số tiền người mua trả, khi người gọi đã soát đơn (services/hoaDonMii). Bỏ trống thì phiếu MII tự soát ở đây.
    // chapNhanChuaDoiSoat: người dùng đã gật xuất MỘT đơn MII chưa lên bảng đối soát, theo số người mua trả ghi ở đơn.
    // xemThu: đi hết mọi chốt rồi trả nội dung sẽ gửi ở `xemThu`, KHÔNG gọi nhà cung cấp, KHÔNG ghi gì.
    opts: { thongBaoLe?: boolean; buoc?: (ten: string) => void; conCan?: () => boolean; mii?: GiaKhachTra; chapNhanChuaDoiSoat?: boolean; xemThu?: boolean } = {},
): Promise<{
    success: boolean; skipped?: boolean; stockShort?: boolean; chanMii?: boolean; error?: string; invoiceNumber?: string; record?: any
    /** stockShort: ĐỦ danh sách mã thiếu (câu `error` chỉ nêu 3 mã đầu) — cron gom theo mã từ đây, không tách chữ. */
    thieu?: ThieuMotMa[]
    /** chanMii: riêng phần lý do, không kèm câu mở đầu của `error` — lô xuất liệt kê theo từng phiếu. */
    lyDo?: string
    /** chanMii mà vướng DUY NHẤT là đơn chưa lên bảng đối soát: số tiền sẽ xuất nếu người dùng gật (chapNhanChuaDoiSoat). */
    chuaDoiSoat?: { khachTra: number }
    /** Đã gọi nhà cung cấp HĐĐT (thành công hay hỏng) — lượt đêm tính trần theo cờ này. */
    goiNcc?: boolean
    /** Hỏng vì nhà cung cấp không trả lời trong hạn (IssueResult.quaHan). */
    quaHan?: boolean
    /** Năm trong ký hiệu đang cấu hình khác năm nay ⇒ chưa gửi, chưa ghi gì. Phiếu nào cũng vậy: lô xuất gặp là dừng cả lô, không tính thành phiếu lỗi. */
    kyHieuSaiNam?: boolean
    /** opts.xemThu: nội dung hoá đơn sẽ gửi nhà cung cấp — chưa gửi. */
    xemThu?: EInvoiceData
}> {
    const buoc = opts.buoc || (() => { })
    buoc('đọc cấu hình')
    const config = await getActiveConfig(prisma)
    if (!config) return { success: false, error: 'Chưa cấu hình NCC hóa đơn' }
    const provider = getProvider((config.provider || '').toLowerCase())
    if (!provider) return { success: false, error: `NCC ${config.provider} không hỗ trợ qua API trực tiếp` }

    /* Chốt chặn xuất trùng hóa đơn cho cùng một giao dịch.
     *
     * Danh sách cũ là ['ISSUING','issued','SENT'] — hai giá trị đầu KHÔNG có nơi
     * nào trong hệ thống ghi ra, còn 'SIGNED' thì bị thiếu. Ký xong mà bước gửi
     * lỗi là bản ghi nằm ở SIGNED; lần xuất sau không thấy nó và cấp tiếp một số
     * hóa đơn thứ hai cho cùng một giao dịch — lỗi rất khó gỡ vì hóa đơn đã lên
     * cơ quan thuế thì phải lập biên bản hủy.
     *
     * Chỉ chặn khi bản ghi ĐÃ CÓ SỐ: có số nghĩa là hóa đơn đã tồn tại thật.
     * Bản ghi dở dang chưa có số thì cho xuất lại, vì đó mới là lúc cần thử lại. */
    /* CHỐT CHỐNG TRÙNG của đường CRON (hàng đợi xuất HĐ chạy mỗi tối). Nuốt lỗi thành null ⇒
     * tưởng chưa có ⇒ xuất thêm một hoá đơn nữa cho cùng phiếu bán. Cron bọc try/catch từng phiếu
     * nên ném ở đây chỉ hoãn 1 phiếu sang lượt sau — rẻ hơn nhiều so với hoá đơn trùng (20/08/2026). */
    buoc('chốt chống trùng')
    const existing = await prisma.eInvoice.findFirst({
        where: {
            transactionId: txId,
            status: { in: TRANG_THAI_HD_DA_CO_SO },
            invoiceNumber: { not: null },
        },
    })
    if (existing) return { success: true, skipped: true, invoiceNumber: existing.invoiceNumber, error: `Đã xuất HĐ số ${existing.invoiceNumber}` }

    /* TỜ TREO (02/01/2027): lần trước VNPT đã cấp số mà chưa phát hành xong (services/einvoice/soatTo). Nội dung tờ đã nằm bên VNPT nên chỉ hỏi lại đúng
     * tờ đó: không qua các chốt ký hiệu, hàng, tồn bên dưới, không gửi tờ khác. */
    const treo = laVnpt(config.provider) && !opts.xemThu
        ? await prisma.eInvoice.findFirst({ where: { transactionId: txId, invoiceType: 'SALE', ...TO_TREO }, orderBy: { createdAt: 'desc' } }) : null
    if (treo && laVnpt(treo.provider)) {
        buoc('hỏi lại tờ chưa phát hành xong')
        const s = await hoiLaiTo(prisma, config as EInvoiceProviderConfig, treo)
        if (s.doi === 'thanh-xong') {
            buoc('báo tờ vừa phát hành xong')
            try {
                const p = await prisma.transaction.findUnique({ where: { id: txId }, include: { customer: true } })
                await baoDaXuatHoaDon(prisma, config, s.banGhi, { phieu: p?.receiptNumber || txId, nguoiMua: s.banGhi.buyerName || '', tien: Number(s.banGhi.totalAmount) || 0, email: await emailCuaPhieu(prisma, p, body) },
                    { thongBaoLe: opts.thongBaoLe, buoc })
            } catch (e) { console.warn(`[einvoice] hoá đơn số ${s.banGhi.invoiceNumber} đã xong, chưa báo được: ${moTaLoi(e)}`) }
        }
        return { success: s.ketQua === 'xong', error: s.cau || undefined, invoiceNumber: s.banGhi.invoiceNumber || undefined, record: s.banGhi, goiNcc: true, quaHan: s.to.quaHan }
    }

    // Ký hiệu sai năm: dừng TRƯỚC mọi bước đọc, gọi, ghi. Nhà cung cấp VNPT còn soát lại lần cuối ngay trước khi gửi
    const saiNam = loiKyHieuSaiNam(config.serialNo, new Date(), config.provider)
    if (saiNam) return { success: false, kyHieuSaiNam: true, error: saiNam }

    buoc('đọc phiếu')
    let tx = await prisma.transaction.findUnique({
        where: { id: txId },
        // unitConversions: cần để quy đổi ĐVT khi hoá đơn ghi theo vỉ/thùng
        include: { items: { include: { product: { include: { unitConversions: true } } } }, customer: true },
    })
    if (!tx) return { success: false, error: 'Không tìm thấy giao dịch' }

    // SHOPEE MII: không xuất từ giá trên phiếu (xem phieuThuocDonMii). Chưa đủ điều kiện (chưa giao, đang khiếu nại trả hàng, chưa
    // biết khách trả bao nhiêu…) ⇒ trả lý do TRƯỚC mọi bước gọi NCC / ghi: KHÔNG tạo bản ghi EInvoice ERROR (không thành «xuất
    // lỗi» ở Việc Cần Làm — lib/demHoaDonDienTu). chanMii: lô xuất CHỪA phiếu này lại (như stockShort), không đếm là lỗi.
    buoc('soát đơn MII')
    if (await phieuThuocDonMii(prisma, tx.receiptNumber)) {
        const chua = (lyDo = 'chưa tính được giá khách trả') => ({ success: false, chanMii: true, lyDo, error: `Đơn Shopee MII chưa xuất được hoá đơn: ${lyDo}` })
        let gia: GiaKhachTra | null | undefined = opts.mii
        if (!gia) {
            buoc('đọc giá người mua trả (đơn MII)')
            const doc = await docHoaDonMii(prisma, snTuPhieuMii(tx.receiptNumber), tx, { chapNhanChuaDoiSoat: opts.chapNhanChuaDoiSoat, nguoiMuaTay: coNguoiMuaTay(body) })
            if (doc.loi.length || !doc.gia) return { ...chua(doc.loi.join('; ') || undefined), ...(doc.chuaDoiSoat && doc.gia ? { chuaDoiSoat: { khachTra: doc.gia.tong } } : {}) }
            gia = doc.gia
        }
        // Từ đây `tx` là bản sao theo giá người mua trả, không còn khách S-Retail ⇒ tiền dòng, tổng, bằng chữ, người mua, thông
        // báo đều theo nó. Phiếu trong CSDL giữ nguyên.
        const doi = phieuTheoGiaKhach<any>(tx, gia)
        if (!doi.phieu) return chua(doi.loi)
        tx = doi.phieu
    } else if (opts.mii) {
        return { success: false, error: 'Phiếu này không phải đơn Shopee MII — không xuất theo giá người mua trả' }
    }

    // BUNG COMBO TRƯỚC MỌI THỨ: hoá đơn phải ghi từng THÀNH PHẦN (mã combo là mã
    // ảo, không có chứng từ đầu vào) và chốt tồn kho thuế cũng phải kiểm theo
    // thành phần. Phiếu đồng bộ mới đã bung sẵn ở orderSync; đây là đường cứu
    // cho phiếu CŨ tạo trước khi có tính năng combo.
    buoc('bung combo')
    const txItems = await expandComboItems(prisma, tx.items || [])

    // ĐỦ TỒN KHO THUẾ mới được xuất hoá đơn (yêu cầu chủ shop 2026-07-23): hàng
    // bán ra phải có đầu vào chứng từ (phiếu nhập) đủ số lượng — âm kho thuế là
    // rủi ro CQT. Thiếu → KHÔNG tạo bản ghi lỗi, phiếu nằm lại hàng đợi; nhập
    // chứng từ đầu vào xong xuất lại là qua. Bỏ qua chốt bằng body.ignoreTaxStock.
    if (!body.ignoreTaxStock) {
        buoc('chốt tồn kho thuế')
        const shortages = await taxStockShortages(prisma, txItems)
        if (shortages.length > 0) {
            const detail = shortages.slice(0, 3).map(s => `${s.sku} thiếu ${s.thieu}`).join(', ')
                + (shortages.length > 3 ? ` +${shortages.length - 3} mã khác` : '')
            // stockShort: lô xuất đếm riêng nhóm này là "chừa lại", không phải lỗi.
            // thieu: danh sách CÓ CẤU TRÚC, đủ mọi mã — cron gom theo mã từ đây. Tách mã từ câu chữ từng
            // cắt mã có dấu cách («AB12 Pro» còn «Pro» ⇒ nhiều mã cùng chữ cuối dồn một dòng — 17/12/2026).
            return {
                success: false, stockShort: true, thieu: shortages,
                error: `Thiếu TỒN KHO THUẾ (${detail}) — nhập phiếu nhập/chứng từ đầu vào đủ số lượng rồi xuất lại`,
            }
        }
    }

    // Thông tin người mua NHẬP TAY lúc xuất (body) ĐƯỢC ƯU TIÊN (override) — dùng
    // cho nút "Cập nhật thông tin người mua". Không nhập gì + phiếu không gắn khách
    // → mặc định "Người mua không lấy hóa đơn" (bán hàng cho người tiêu dùng, HĐ MTT).
    const bStr = (v: any) => (v === undefined || v === null ? '' : String(v).trim())
    // Tiền của 1 dòng = lineTotal (đã trừ chiết khấu dòng); bản ghi cũ thiếu
    // lineTotal thì mới rơi về SL × đơn giá.
    const _lineAmount = (i: any) => Math.round(
        Number(i.lineTotal) > 0 ? Number(i.lineTotal) : (i.quantity || 1) * (i.unitPrice ?? i.price ?? 0))

    // ─── ĐVT ghi trên HOÁ ĐƠN ──────────────────────────────────────────────
    // Hàng nhập theo vỉ/thùng (chứng từ đầu vào ghi vỉ) thì HĐ đầu ra cũng phải
    // ghi theo vỉ mới đối chiếu được với CQT, trong khi kho + sàn (Shopee/TikTok)
    // vẫn chạy theo đơn vị gốc là cái. Product.invoiceUnit = ĐVT ghi trên HĐ,
    // tỷ lệ lấy từ bảng đơn vị quy đổi của chính sản phẩm.
    // TIỀN KHÔNG ĐỔI: chỉ đổi cách ghi số lượng; đơn giá suy NGƯỢC từ thành tiền
    // để không lệch một đồng nào vì làm tròn.
    const _invUnit = (item: any): { unit: string; qty: number; price: number } => {
        const pr = item.product
        const baseQty = Number(item.baseQuantity) > 0 ? Number(item.baseQuantity) : (item.quantity || 1)
        const amount = _lineAmount(item)
        const baseUnit = pr?.baseUnit || 'Cái'
        const target = String(pr?.invoiceUnit || '').trim()
        const asBase = () => ({ unit: baseUnit, qty: baseQty, price: baseQty > 0 ? amount / baseQty : amount })
        if (!target || target.toLowerCase() === String(baseUnit).toLowerCase()) return asBase()
        // rate = số đơn vị GỐC trong 1 đơn vị hoá đơn (1 vỉ = 10 cái)
        const conv = (pr?.unitConversions || []).find((c: any) =>
            String(c.toUnit || '').toLowerCase() === target.toLowerCase() ||
            String(c.fromUnit || '').toLowerCase() === target.toLowerCase())
        if (!conv || !Number(conv.conversionRate)) return asBase()
        const rate = String(conv.toUnit || '').toLowerCase() === target.toLowerCase()
            ? Number(conv.conversionRate) : 1 / Number(conv.conversionRate)
        if (!Number.isFinite(rate) || rate <= 0) return asBase()
        const qty = baseQty / rate                       // 3 cái → 0,3 vỉ
        return { unit: target, qty, price: qty > 0 ? amount / qty : amount }
    }
    const _txItemsTotal = txItems.reduce((s: number, i: any) => s + _lineAmount(i), 0)
    const _txTax = Number(tx.tax) || 0
    const _txVatRate = _txTax > 0 && _txItemsTotal > 0
        ? Math.round(_txTax * 100 / _txItemsTotal) : 0
    // Thông tin xuất HĐ khách YÊU CẦU gắn trên phiếu (vatBuyerInfo JSON) — ưu
    // tiên sau body (gọi tay) nhưng TRƯỚC dữ liệu customer của sàn (bị che dấu).
    let _vbi: any = {}
    try { _vbi = tx.vatBuyerInfo ? JSON.parse(tx.vatBuyerInfo) : {} } catch { }
    // Tên/SĐT/địa chỉ khách đơn sàn bị che dấu * (vd "D******n") — truyền nguyên
    // lên hoá đơn THẬT là sai (đã dính HĐ số 1). Khách che + không MST = bán lẻ
    // cho người tiêu dùng; trường nào dính dấu * thì bỏ, không gửi nửa vời.
    // Thông tin xuất HĐ LƯU TRÊN HỒ SƠ KHÁCH (09/10/2026, lib/hoaDonKhach): trường hoá đơn
    // riêng trước, liên hệ chung sau. Trước đây đọc customer.taxCode — cột chưa từng tồn tại.
    const _kh = hoaDonCuaKhach(tx.customer)
    const _rawBuyerName = bStr(body.buyerName) || bStr(_vbi.name) || _kh.ten || tx.customerName || ''
    const _rawBuyerTax = bStr(body.buyerTaxCode) || bStr(_vbi.taxCode) || _kh.mst || ''
    // Tên ĐƠN VỊ của khách chỉ đi kèm khi MST cũng là của khách — gọi tay / phiếu đưa MST khác thì không trộn
    const _tenDonVi = !bStr(body.buyerTaxCode) && !bStr(_vbi.taxCode) && _kh.mst ? _kh.tenDonVi : ''
    const _masked = (s: string) => s.includes('*')
    const _clean = (s: string) => (_masked(s) ? '' : s)
    const _diaChiCo = _clean(bStr(body.buyerAddress) || bStr(_vbi.address) || _kh.diaChi || '')
    /* TỰ LẤY TỪ MST lúc xuất (09/10/2026): có MST mà thiếu tên đơn vị hoặc địa chỉ thì hỏi Cục
     * Thuế (bộ nhớ 24h, chờ tối đa 4s) — VNPT ghi `Ten` = tên ĐĂNG KÝ thay vì tên người / "khách
     * lẻ". Chỉ điền chỗ TRỐNG; tra hỏng thì xuất y như trước. */
    let _theoMst: { ten: string; diaChi: string } | null = null
    const _mstSach = _clean(_rawBuyerTax).replace(/\s+/g, '')
    if (mstHopLe(_mstSach) && (!_tenDonVi || !_diaChiCo)) {
        buoc('tra MST')
        try { const k = await traMst(_mstSach, { timeoutMs: 4000 }); _theoMst = { ten: k.ten, diaChi: k.diaChi } } catch { /* xuất như cũ */ }
    }
    const invoiceData: EInvoiceData = {
            sellerTaxCode: config.taxCode || '',
            sellerName: config.companyName || '',
            // MỘT luật cho mọi đường (xem tenNguoiMuaHD). Bản trước ở ĐÂY chỉ chặn dấu '*',
            // nên tên tự đặt lúc đồng bộ ("Khách TikTok") lọt thẳng lên hoá đơn ĐÃ KÝ —
            // 37 hoá đơn KENGISTORE 15–19/08/2026 dính đúng chỗ này. Kèm mã đơn để truy ngược.
            buyerName: tenNguoiMuaHD(_rawBuyerName, _rawBuyerTax, tx.receiptNumber),
            buyerTaxCode: _clean(_rawBuyerTax),
            buyerCompanyName: _clean(_tenDonVi) || _theoMst?.ten || undefined,
            buyerAddress: _diaChiCo || _theoMst?.diaChi || '',
            buyerPhone: _clean(bStr(body.buyerPhone) || _kh.sdt || ''),
            buyerEmail: _clean(bStr(body.buyerEmail) || bStr(_vbi.email) || _kh.email || ''),
            // CCCD người mua cho HĐ cá nhân — Shopee VN trả `national_id` (từ 28/07/2026),
            // đổ vào vatBuyerInfo.nationalId qua /shopee-buyer-info; người dùng gõ tay cũng được
            buyerIdNo: _clean(bStr(body.buyerIdNo) || bStr(_vbi.nationalId) || _kh.cccd || ''),
            templateId: config.templateId || undefined,
            serialNo: config.serialNo || undefined,
            /* `Transaction` KHÔNG có cột `paymentMethod` (cột đó thuộc OnlineOrder/EInvoice),
             * nên vế đầu luôn undefined ⇒ giá trị gửi đi VẪN LUÔN là 'TM/CK'. Giữ nguyên kết
             * quả, chỉ bỏ phần đọc cột ma cho khỏi tưởng là có lấy phương thức thật.
             * 'TM/CK' (tiền mặt/chuyển khoản) là giá trị hợp lệ theo mẫu HĐĐT. Muốn ghi đúng
             * phương thức thì phải nạp thêm quan hệ `payments` — CỐ Ý KHÔNG đổi ở đây vì đây là
             * đường phát hành hoá đơn cho cơ quan thuế. (21/08/2026) */
            paymentMethod: 'TM/CK',
            items: txItems.map((item: any) => ({
                name: item.product?.name || item.productName || 'Sản phẩm',
                unit: _invUnit(item).unit,
                quantity: _invUnit(item).qty,
                unitPrice: _invUnit(item).price,
                // lineTotal = tiền dòng ĐÃ trừ chiết khấu. Dùng SL×đơn giá thì tổng
                // các dòng gửi NCC > số tiền thanh toán của phiếu có giảm giá.
                amount: _lineAmount(item),
                // Thuế suất theo THUẾ THẬT của phiếu (đơn sàn thường 0), không cứng
                // 10% — cứng 10% làm payload gửi CQT lệch hẳn tổng VAT của hoá đơn.
                vatRate: _txVatRate,
                vatAmount: _txTax > 0 && _txItemsTotal > 0
                    ? Math.round(_txTax * _lineAmount(item) / _txItemsTotal) : 0,
                discount: item.discount || 0,
            })),
            subtotal: tx.subtotal || tx.total || 0,
            vatRate: _txVatRate,
            vatAmount: tx.tax || 0,
            total: tx.total || 0,
            // VNPT BẮT BUỘC số tiền bằng chữ (VBChu) — để trống là err_code 2.
            totalInWords: docTienBangChu(Math.round(tx.total || 0)),
            transactionId: tx.id,
            receiptNumber: tx.receiptNumber || '',
            coTuLuc: tx.createdAt,
        }

    if (opts.xemThu) return { success: true, xemThu: invoiceData }

    // Chốt cuối của lượt đêm: phiếu này đã bị bỏ vì quá hạn (lượt đi tiếp từ lâu) ⇒ dừng TRƯỚC khi xuất. Qua chỗ này rồi thì
    // chạy cho hết — hoá đơn đã phát hành phải được ghi vào sổ, dù lượt không còn chờ.
    if (opts.conCan && !opts.conCan()) throw new Error('Lượt đêm đã bỏ phiếu này vì quá hạn — dừng trước khi gọi nhà cung cấp')
    buoc('gọi nhà cung cấp')
    const result = await provider.issueInvoice(config as EInvoiceProviderConfig, invoiceData)
    if (result.kyHieuSaiNam) return { success: false, kyHieuSaiNam: true, error: result.errorMessage }   // qua giao thừa giữa chừng: chưa gửi gì nên không ghi gì
    // Dòng hàng lưu kèm bản ghi HĐ — trước đây KHÔNG tạo EInvoiceItem nên màn chi
    // tiết hiện "Không có dòng hàng". Thuế phân bổ theo tx.tax thật (đơn online
    // thường 0), KHÔNG áp 10% cứng để tổng dòng khớp tổng HĐ.
    const itemRows = txItems.map((item: any, idx: number) => {
        const amount = _lineAmount(item)
        return {
            itemNumber: idx + 1,
            itemName: item.product?.name || item.productName || 'Sản phẩm',
            unitName: _invUnit(item).unit,
            quantity: _invUnit(item).qty,
            unitPrice: _invUnit(item).price,
            vatRate: _txVatRate,
            vatAmount: _txTax > 0 && _txItemsTotal > 0 ? Math.round(_txTax * amount / _txItemsTotal) : 0,
            amount,
        }
    })
    buoc('lưu hoá đơn')
    const banGhi = {
        transactionId: txId,
        // Thiếu 2 trường này thì HĐ xuất qua hàng đợi KHÔNG hiện ở màn Danh sách
        // HĐĐT (lọc theo chi nhánh) và biến mất khi lọc theo khoảng ngày.
        branchId: tx.branchId || null,
        invoiceDate: new Date().toISOString().slice(0, 10),
        provider: config.provider,
        invoiceNumber: result.invoiceNumber || null,
        // Ký hiệu ĐÃ GỬI (tờ tra lại được thì ký hiệu của chính tờ đó); nhà cung cấp không báo thì theo cấu hình
        invoiceSymbol: result.invoiceSymbol || config.serialNo || config.invoiceSerial || null,
        lookupCode: result.lookupCode || null,
        pdfUrl: result.pdfUrl || null,
        xmlData: result.xmlData || null,
        status: result.success ? 'SENT' : 'ERROR',
        errorMessage: result.errorMessage || null,
        issuedAt: result.success ? new Date() : null,
        sentAt: result.success ? new Date() : null,
        buyerName: invoiceData.buyerName,
        buyerTaxCode: invoiceData.buyerTaxCode,
        buyerAddress: invoiceData.buyerAddress,
        totalAmount: invoiceData.total,
        vatAmount: invoiceData.vatAmount,
        totalBeforeVat: (invoiceData.total || 0) - (invoiceData.vatAmount || 0),
        paymentMethod: invoiceData.paymentMethod,
        items: { create: itemRows },
    }
    const record = result.success ? await luuHoaDonDaPhatHanh(prisma, banGhi) : await prisma.eInvoice.create({ data: banGhi })
    if (result.success) {
        buoc('ghi số lên phiếu')
        await prisma.transaction.update({
            where: { id: txId },
            data: { vatStatus: 'issued', vatInvoiceNumber: result.invoiceNumber, vatIssuedAt: new Date() },
        }).catch(() => { })
        await baoDaXuatHoaDon(prisma, config, record, { phieu: tx.receiptNumber || txId, nguoiMua: invoiceData.buyerName, tien: tx.total || 0, email: invoiceData.buyerEmail || '' },
            { thongBaoLe: opts.thongBaoLe, buoc })
    }
    return { success: result.success, error: result.errorMessage || undefined, invoiceNumber: result.invoiceNumber, record, goiNcc: true, quaHan: result.quaHan }
}

router.post('/issue/:transactionId', einvoiceAuth, requireRole('admin', 'manager', 'owner'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const r = await issueInvoiceForTransaction(prisma, String(req.params.transactionId), req.body || {},
            (req as any).storeId || req.user?.branchSchema || req.user?.storeSchema,
            { chapNhanChuaDoiSoat: req.body?.chapNhanChuaDoiSoat === true })
        if (!r.success || r.skipped) {
            if (r.skipped) return res.status(400).json({ success: false, error: r.error })
            // Đơn Shopee MII chưa đủ điều kiện xuất — cờ riêng để web nói đúng lý do (không phải lỗi NCC); chuaDoiSoat ⇒ web hỏi lại
            if (r.chanMii) return res.status(400).json({ success: false, chanMii: true, chuaDoiSoat: r.chuaDoiSoat, error: r.error })
            if (!r.record) return res.status(400).json({ success: false, error: r.error })
        }
        res.json({ success: r.success, data: r.record, ...(r.success ? {} : { error: r.error || 'Chưa xuất được hoá đơn' }) })
    } catch (err: any) {
        console.error('Issue e-invoice error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ─── HÀNG ĐỢI XUẤT HOÁ ĐƠN THEO NGÀY ─────────────────────────────────────────
// Yêu cầu CQT: chỉ xuất HĐ khi khách NHẬN HÀNG thành công. Đơn online chuyển
// thành phiếu ngay lúc chốt/gửi hàng, nên KHÔNG xuất HĐ lúc đó — hàng đợi =
// phiếu online mà đơn gốc đã giao xong (delivered/completed) và chưa có HĐ.
// Cron einvoiceQueue chạy mỗi tối gom xuất; cờ bật/tắt lưu trong config.extra
// (JSON — tránh thêm cột phải migration).

export function parseConfigExtra(config: any): any {
    try { return JSON.parse(config?.extra || '{}') || {} } catch { return {} }
}

const DELIVERED_STATUSES = ['delivered', 'DELIVERED', 'completed', 'COMPLETED']

const RETURN_STATUSES = ['TO_RETURN', 'RETURN', 'returned', 'RETURNED', 'refunded', 'REFUNDED', 'refund', 'cancelled', 'CANCELLED']

// Đơn có PHIẾU TRẢ ĐANG MỞ trên sàn (đã đồng bộ về bảng ReturnOrder). Shopee chỉ
// đổi trạng thái đơn khi ĐÃ HOÀN TIỀN; phiếu mới ở mức "chờ duyệt/đã duyệt" thì
// đơn vẫn 'completed' → trước đây lọt vào hàng đợi và bị auto-xuất HĐ dù khách
// đang trả hàng. 'rejected' KHÔNG tính (sàn từ chối trả, đơn vẫn có hiệu lực).
const OPEN_RETURN_EXISTS = `EXISTS (
               SELECT 1 FROM "ReturnOrder" ro
               WHERE ro."originalInvoice" = o."orderNumber"
                 AND LOWER(ro.status) IN ('pending','approved','processing','refunded')
           )`
const HAS_RETURN_EXPR = `(o.status = ANY($4) OR t.status = 'returned' OR ${OPEN_RETURN_EXISTS})`

/** Đơn Shopee MII — cùng hai dấu với phieuThuocDonMii. */
const LA_MII = `(LOWER(TRIM(COALESCE(o.platform, ''))) = 'mii' OR t."receiptNumber" LIKE 'ONLINE-MII-%')`
/**
 * Các biểu thức của hàng đợi đọc bảng MII tạo lười — bảng chưa có mà nhắc tới là cả câu hỏng.
 *  - traHang: đơn có trả hàng / hoàn tiền;
 *  - doiSoat: tiền theo «Giá bán» ở bảng đối soát S-Retail, NULL = đơn chưa có đơn giá chắc chắn;
 *  - tien: tiền sẽ ghi trên hoá đơn. Đơn MII là giá đối soát, chưa có thì tạm hiện số người mua trả (NULL = chưa biết); không bao giờ
 *    là giá trên phiếu;
 *  - choDuyet: khách xin hoá đơn mang tên mình mà chưa ai duyệt thông tin — cờ trên phiếu, hoặc đơn MII còn trong danh sách khách xin
 *    hoá đơn mà phiếu chưa có thông tin (services/khachXinHoaDonMii);
 *  - tuXuatMii: điều kiện để đơn MII được TỰ xuất — đã có giá đối soát và không thuộc danh sách vừa nói;
 *  - noiDon: cách nối phiếu với đơn sàn (`o`), gồm cả đơn đã bị dọn (noiDonCaDaDon).
 */
async function bieuThucHangDoi(prisma: any): Promise<{ traHang: string; doiSoat: string; tien: string; choDuyet: string; tuXuatMii: string; noiDon: string }> {
    const sn = 'SUBSTRING(o."orderNumber" FROM 5)'
    const coDoiSoat = await coBangMiiLuoi(prisma, 'MiiDoiSoat')
    const doiSoat = coDoiSoat ? sqlTienDoiSoat(sn) : 'NULL::float8'
    const coCo = `POSITION('${CO_CHO_DUYET}' IN COALESCE(t."vatBuyerInfo", '')) > 0`
    const chuaDien = coDoiSoat && await coBangMiiLuoi(prisma, 'MiiXinHoaDon')
        ? `(t."vatBuyerInfo" IS NULL AND EXISTS (SELECT 1 FROM "MiiXinHoaDon" x WHERE x."sn" = ${sn} AND x."xong" IS NULL))` : null
    return {
        traHang: await bieuThucTraHang(prisma), doiSoat,
        tien: `(CASE WHEN ${LA_MII} THEN COALESCE(${doiSoat}, ${sqlKhachTra('o.note')}) ELSE t.total END)`,
        choDuyet: chuaDien ? `(${coCo} OR (${LA_MII} AND ${chuaDien}))` : `(${coCo})`,
        tuXuatMii: `${doiSoat} IS NOT NULL${chuaDien ? ` AND NOT ${chuaDien}` : ''}`,
        noiDon: await coBangMiiLuoi(prisma, 'PhiSanDon')
            ? noiDonCaDaDon(mocTuXuat(parseConfigExtra(await getActiveConfig(prisma, { nemLoi: true })))) : NOI_DON,
    }
}

/** Mốc bật tự xuất của đơn sàn (đơn MII có mốc riêng: mocTuXuatMii). null = chưa từng bật, hoặc mốc hỏng. */
function mocTuXuat(extra: any): Date | null {
    const d = extra?.autoIssueSince ? new Date(extra.autoIssueSince) : null
    return d && !Number.isNaN(d.getTime()) ? d : null
}

/** Nối phiếu với đơn sàn còn trong bảng. */
const NOI_DON = `JOIN "OnlineOrder" o ON ('ONLINE-' || o."orderNumber") = t."receiptNumber"`
/**
 * Như NOI_DON, thêm phiếu mà ĐƠN ĐÃ BỊ DỌN (25/12/2026). Máy dọn (cron/autoSync runCleanup) xoá đơn kết thúc quá 18 ngày; trước đó nó
 * không hỏi phiếu đã có hoá đơn chưa, mà hàng đợi chỉ nối đơn còn trong bảng ⇒ phiếu rớt khỏi hàng đợi, không bao giờ được xuất, không
 * ai báo. Nay máy dọn giữ đơn còn chờ hoá đơn (phieuDangChoHoaDon). Phiếu đã rớt thì dựng lại dòng đơn từ PhiSanDon (tiền sàn trả shop,
 * chép ra khi xoá đơn — lib/phiSanGiuLai):
 *  - chỉ khi sàn ĐÃ TRẢ TIỀN cho shop (netRevenue > 0). Chưa có số, bằng 0 hay âm (đã hoàn tiền) ⇒ không chắc khách có nhận hàng ⇒ để
 *    ngoài: hoá đơn đã lên cơ quan thuế không rút lại được;
 *  - chỉ phiếu bán từ mốc bật tự xuất: đơn trước mốc không xuất bù (chủ shop 11/11/2026);
 *  - chỉ đơn bị dọn trước DON_ROT_TRUOC: từ đó đơn bị dọn mà phiếu chưa có hoá đơn là đơn trả hàng, hoặc hoá đơn đã bị huỷ ⇒ không tự
 *    quay lại (PhiSanDon không nhớ trạng thái đơn, dựng lại là coi như đã hoàn tất).
 * Ngày giao mất theo đơn ⇒ dùng ngày bán. Vụ trả hàng dò theo mã đơn (OPEN_RETURN_EXISTS) nên vẫn bị chặn như đơn thường.
 */
const DON_ROT_TRUOC = '2026-12-26T17:00:00.000Z'
const noiDonCaDaDon = (tuMoc: Date | null) => `LEFT JOIN "OnlineOrder" oo ON ('ONLINE-' || oo."orderNumber") = t."receiptNumber"
         LEFT JOIN "PhiSanDon" f ON oo.id IS NULL AND ('ONLINE-' || f."orderNumber") = t."receiptNumber" AND f."netRevenue" > 0
              AND f."createdAt" < '${DON_ROT_TRUOC}'::timestamp${tuMoc
        ? ` AND COALESCE(t."transactionDate", t."createdAt") >= '${tuMoc.toISOString()}'::timestamp` : ''}
         JOIN LATERAL (
             SELECT COALESCE(oo."orderNumber", f."orderNumber") AS "orderNumber", COALESCE(oo.status, 'completed') AS status,
                    COALESCE(oo.platform, f.platform) AS platform, COALESCE(oo."createdAt", t."transactionDate", t."createdAt") AS "createdAt",
                    oo."deliveredAt", oo.note
         ) o ON o."orderNumber" IS NOT NULL`

// Điều kiện chung của hàng đợi (dùng cho cả list, stats, group theo ngày).
// NGÀY dùng để lọc/gom = COALESCE(deliveredAt, createdAt) — deliveredAt (ngày giao
// thật) nếu có, KHÔNG rơi về updatedAt. updatedAt bị mọi lần sync/backfill "chạm"
// bump lên ngày sync → cả kho đơn cũ (chưa có deliveredAt) dồn hết vào 1 ngày sync
// (vd 5903 đơn nhảy vào 15/07). createdAt = ngày ĐẶT trên sàn, ổn định, không bị
// sync dịch, nên gom trải đúng theo ngày phát sinh + neo anchor cron mới vững.
// dieuKienMii: phiếu MII vào hàng theo mốc tự xuất còn phải qua điều kiện này (bieuThucHangDoi().tuXuatMii); null ⇒ không đòi (chỉ để đếm).
// noiDon: bieuThucHangDoi().noiDon; NOI_DON ⇒ chỉ đơn còn trong bảng.
const queueFrom = (miiTu: Date | null, dieuKienMii: string | null, noiDon: string) => `FROM "Transaction" t
         ${noiDon}
         LEFT JOIN "Customer" c ON c.id = t."customerId"
         WHERE t.channel = 'online' AND t.status IN ('completed', 'partial', 'returned')
           -- Shopee MII (18/12/2026): chỉ phiếu khách đã gửi thông tin HĐ, và phiếu giao từ mốc tự xuất MII (công tắc riêng) đã có
           -- đơn giá ở bảng đối soát S-Retail (19/12/2026)
           AND (NOT ${LA_MII} OR t."vatBuyerInfo" IS NOT NULL${miiTu
        ? ` OR (COALESCE(o."deliveredAt", o."createdAt") >= '${miiTu.toISOString()}'::timestamp${dieuKienMii ? ` AND ${dieuKienMii}` : ''})` : ''})
           AND (o.status = ANY($1) OR o."deliveredAt" IS NOT NULL)
           AND COALESCE(o."deliveredAt", o."createdAt") >= $2
           AND COALESCE(o."deliveredAt", o."createdAt") <= $3
           AND NOT EXISTS (
               SELECT 1 FROM "EInvoice" e
               WHERE e."transactionId" = t.id AND e.status IN ('issued', 'SENT')
           )`

/**
 * Số phiếu (ONLINE-…) đang nằm trong hàng đợi — máy dọn đơn cũ (cron/autoSync runCleanup) phải GIỮ đơn của chúng. Hỏi bằng đúng câu của
 * hàng đợi để hai bên không lệch nhau. Chưa từng bật tự xuất ⇒ 90 ngày, bằng khoảng dài nhất trang hàng đợi xem được. Cửa hàng không dùng
 * hoá đơn điện tử ⇒ rỗng. Đọc hỏng ⇒ NÉM, không coi là «không phiếu nào chờ».
 */
export async function phieuDangChoHoaDon(prisma: any, now: Date = new Date()): Promise<Set<string>> {
    const cfg = await getActiveConfig(prisma, { nemLoi: true })
    if (!cfg) return new Set()
    const ds: any[] = await prisma.$queryRawUnsafe(`SELECT t."receiptNumber" AS so ${queueFrom(null, null, NOI_DON)}`,
        DELIVERED_STATUSES, mocTuXuat(parseConfigExtra(cfg)) ?? new Date(now.getTime() - 90 * 86400_000), now)
    return new Set(ds.map(x => String(x.so)))
}

/** Đơn đang trả hàng: khiếu nại của đơn MII nằm ở bảng MiiTraHang (tạo lười ⇒ chưa có bảng thì không được nhắc tới trong SQL). */
async function bieuThucTraHang(prisma: any): Promise<string> {
    if (!(await coBangMiiLuoi(prisma, 'MiiTraHang'))) return HAS_RETURN_EXPR
    return `(${HAS_RETURN_EXPR} OR (${LA_MII} AND EXISTS (
               SELECT 1 FROM "MiiTraHang" mt WHERE mt.sn = SUBSTRING(o."orderNumber" FROM 5) AND mt."trangThai" <> 'DA_HUY')))`
}

/**
 * TỒN KHO THUẾ theo từng SKU = tổng NHẬP có hoá đơn VAT (hasVatInvoice)
 * − tổng ĐÃ XUẤT HOÁ ĐƠN (chỉ phiếu bán ĐÃ có EInvoice issued/SENT — bán chưa
 * xuất HĐ thì CHƯA trừ, yêu cầu chủ shop 2026-07-24 "khi xuất hoá đơn mới trừ").
 * Phiếu đang định xuất: cần tồn khả dụng ≥ số lượng của chính phiếu này.
 */
/**
 * BUNG COMBO thành các thành phần cho khâu xuất hoá đơn.
 *
 * Đơn ĐỒNG BỘ MỚI đã được orderSync bung sẵn, nhưng phiếu CŨ (tạo trước khi có
 * tính năng combo) vẫn giữ nguyên dòng combo — xuất thẳng thì hoá đơn ghi "Combo
 * lỗi 1+2+3" (mã ảo, không có chứng từ đầu vào) và chốt tồn kho thuế luôn báo
 * thiếu vì mã combo không bao giờ được nhập kho.
 *
 * Tiền được chia theo TRỌNG SỐ giá gốc từng thành phần, phần lẻ dồn vào dòng
 * lớn nhất để TỔNG TIỀN KHÔNG ĐỔI dù chỉ một đồng.
 */
async function expandComboItems(prisma: any, items: any[]): Promise<any[]> {
    const out: any[] = []
    for (const it of items) {
        const bundleId = it.product?.bundleId
        if (!bundleId) { out.push(it); continue }
        /* Combo phải bung thành từng mặt hàng TRÊN HOÁ ĐƠN. Nuốt lỗi đọc ⇒ comps rỗng ⇒ hoá đơn
         * ghi nguyên dòng "combo", sai mặt hàng so với thực tế giao (20/08/2026). */
        const bundle = await prisma.bundle.findUnique({ where: { id: String(bundleId) } })
        let comps: any[] = []
        try { comps = JSON.parse(bundle?.items || '[]') } catch { comps = [] }
        const resolved: { p: any; qty: number; weight: number }[] = []
        for (const c of comps) {
            const cp = c.productId
                ? await prisma.product.findUnique({
                    where: { id: c.productId },
                    include: { unitConversions: true },
                }).catch(() => null)
                : (c.sku ? await prisma.product.findFirst({
                    where: { sku: c.sku },
                    include: { unitConversions: true },
                }).catch(() => null) : null)
            if (!cp) continue
            const qty = (Number(c.quantity) || 1) * (Number(it.quantity) || 1)
            resolved.push({ p: cp, qty, weight: (Number(c.originalPrice) || cp.sellingPrice || 1) * (Number(c.quantity) || 1) })
        }
        // Không bung được (combo chưa định nghĩa/thiếu thành phần) → giữ nguyên
        // dòng cũ, KHÔNG được im lặng làm mất dòng hàng.
        if (resolved.length === 0) { out.push(it); continue }

        const total = Math.round(Number(it.lineTotal) > 0
            ? Number(it.lineTotal)
            : (Number(it.quantity) || 1) * (Number(it.unitPrice) || 0))
        const sumW = resolved.reduce((a, r) => a + r.weight, 0) || 1
        const parts = resolved.map(r => Math.round(total * r.weight / sumW))
        const diff = total - parts.reduce((a, n) => a + n, 0)
        if (diff !== 0) {
            let bi = 0
            parts.forEach((v, i) => { if ((v || 0) > (parts[bi] || 0)) bi = i })
            parts[bi] = (parts[bi] || 0) + diff
        }
        resolved.forEach((r, i) => {
            const lt = parts[i] || 0
            out.push({
                ...it,
                productId: r.p.id,
                productName: r.p.name,
                sku: r.p.sku,
                quantity: r.qty,
                baseQuantity: r.qty,
                unitPrice: r.qty > 0 ? lt / r.qty : lt,
                lineTotal: lt,
                discount: 0,
                product: r.p, // để _invUnit đọc invoiceUnit/unitConversions của thành phần
                _tuCombo: it.product?.name || it.productName,
            })
        })
    }
    return out
}

/**
 * HÀNG TRẢ LẠI ĐÃ ĐIỀU CHỈNH HOÁ ĐƠN → CỘNG LẠI TỒN KHO THUẾ.
 * Bán 1 cái + xuất HĐ = trừ 1 khỏi tồn thuế. Khách trả cái đó về, mình đã lập
 * HĐ điều chỉnh giảm (hoặc thay thế) gửi thuế → doanh thu đã hoàn, nên phần
 * hàng ấy phải quay lại tồn kho thuế; không cộng lại thì mã đó "hết tồn thuế"
 * oan và lần bán sau bị chặn xuất hoá đơn.
 * CHỈ cộng khi ĐÃ có hoá đơn điều chỉnh/thay thế phát hành — trả hàng suông mà
 * chưa điều chỉnh HĐ thì thuế vẫn ghi nhận doanh thu, chưa được cộng.
 * ($1 = mảng SKU chữ thường; bỏ điều kiện đó khi quét toàn bộ.)
 */
/* ĐÃ THAY BẰNG CÁCH ĐỌC THẲNG DÒNG HÀNG TRÊN HOÁ ĐƠN ĐIỀU CHỈNH (bên dưới).
   Giữ lại để đối chiếu lịch sử: bản cũ đi từ ReturnItem rồi phải dò ngược ra
   hoá đơn điều chỉnh qua notes — mà notes do người lập gõ tay, hai hoá đơn thực
   tế đã bị cắt mất mã phiếu nên cộng hụt (đo 06/08/2026: 1/3 mã được cộng).
const TRA_LAI_CU = `
    SELECT LOWER(TRIM(COALESCE(
               NULLIF(TRIM(pm.sku), ''),
               NULLIF(TRIM(p.sku), ''),
               NULLIF(TRIM(ti.sku), ''),
               ri.sku
           ))) AS k,
           -- QUY VỀ ĐƠN VỊ GỐC: nhánh bán trừ theo baseQuantity (1 vỉ = 10 cái),
           -- nên trả lại cũng phải nhân đúng tỉ lệ đó, không thì mỗi lần trả hàng
           -- đóng gói là tồn kho thuế hụt phần lẻ và mã đó bị chặn xuất HĐ oan.
           COALESCE(SUM(ri.quantity * CASE
               WHEN ti.quantity IS NOT NULL AND ti.quantity > 0
                   THEN COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity)::float8 / ti.quantity
               ELSE 1 END), 0)::float8 AS q,
           MIN(ri."productName") AS any_name
    FROM "ReturnItem" ri
    JOIN "ReturnOrder" ro ON ro.id = ri."returnOrderId"
    LEFT JOIN "Product" p ON p.id = ri."productId"
    LEFT JOIN "Product" pm ON pm.id = p."mergedIntoId"
    -- Dòng bán tương ứng trên HĐ GỐC: lấy tỉ lệ quy đổi + mã kho chuẩn.
    -- LATERAL + LIMIT 1 để KHÔNG nhân bản dòng trả khi khớp nhiều dòng bán.
    LEFT JOIN LATERAL (
        SELECT ti2.sku, ti2.quantity, ti2."baseQuantity"
        FROM "TransactionItem" ti2
        JOIN "EInvoice" g2 ON g2."transactionId" = ti2."transactionId"
        JOIN "EInvoice" a2 ON a2."adjustsInvoiceId" = g2.id
             AND a2.status IN ('issued','SENT')
             AND (a2."adjustReturnCode" = ro.code
                  OR (a2."adjustReturnCode" IS NULL AND a2.notes LIKE '%' || ro.code || '%'))
        WHERE (ti2."productId" IS NOT NULL AND ti2."productId" = ri."productId")
           OR LOWER(TRIM(ti2.sku)) = LOWER(TRIM(COALESCE(p.sku, ri.sku, '')))
        LIMIT 1
    ) ti ON TRUE
    WHERE ro.status IN ('approved','refunded','exchanged','processing','completed')
      -- Còn mã nào dùng được là tính (mã kho / mã dòng bán / mã trên phiếu)
      AND NULLIF(TRIM(COALESCE(pm.sku, p.sku, ti.sku, ri.sku, '')), '') IS NOT NULL
      AND EXISTS (
          -- Nối ĐÍCH DANH phiếu trả ↔ bản điều chỉnh đã phát hành.
          -- KHÔNG nối qua mã đơn sàn: một đơn có thể có nhiều phiếu trả, nối lỏng
          -- sẽ cộng lại cả phiếu CHƯA điều chỉnh hoá đơn → thừa tồn kho thuế
          -- (đã dính: mã SHD1364 cộng nhầm phiếu RTN-SH-26072108EHX2B9D).
          --   • HĐ mới: cột adjustReturnCode lưu thẳng mã phiếu.
          --   • HĐ cũ (trước 06/08/2026): dò mã phiếu trong notes — chuỗi mặc định
          --     là "…Khách trả hàng/hoàn tiền — phiếu RTN-…".
          SELECT 1 FROM "EInvoice" adj
          WHERE adj.status IN ('issued','SENT')
            AND adj."adjustsInvoiceId" IS NOT NULL
            AND (
                adj."adjustReturnCode" = ro.code
                OR (adj."adjustReturnCode" IS NULL AND adj.notes LIKE '%' || ro.code || '%')
            )
      )`
*/

// ═══════════════════════════════════════════════════════════════════════════════
//  HOÀN TỒN KHO THUẾ = ĐỌC THẲNG DÒNG HÀNG TRÊN HOÁ ĐƠN ĐIỀU CHỈNH
//  Đây là nguồn sự thật duy nhất: hoá đơn điều chỉnh giảm đã ghi rõ MẶT HÀNG và
//  SỐ LƯỢNG được giảm trừ, và nó là thứ đã gửi cơ quan thuế. Không phải dò phiếu
//  trả, không phụ thuộc notes người lập gõ tay, không phụ thuộc transactionId của
//  phiếu trả (đơn sàn luôn null) — ba thứ từng làm cộng hụt/cộng nhầm.
//
//  Quy đổi về ĐƠN VỊ GỐC (nhánh "đã bán" trừ theo đơn vị gốc). Dòng điều chỉnh ghi
//  theo đơn vị của HOÁ ĐƠN GỐC ⇒ hệ số = số gốc của dòng bán / số trên dòng hoá đơn
//  gốc. Trước 29/12/2026 lấy số gốc / số ĐÃ BÁN của dòng bán đầu tiên cùng tên:
//  bán 1 Thùng 6 cái, hoá đơn ghi 6 Cái, giảm cả 6 thì cộng lại 36.
//   · Ghép dòng bán với dòng hoá đơn gốc cùng tên theo thứ tự thành tiền rồi số
//     lượng. Hai bên khác số dòng (hoặc hoá đơn cũ không lưu dòng) thì không ghép,
//     dùng đơn giá theo đơn vị đã bán.
//   · Nhiều dòng cùng tên (1 Thùng + 2 Cái): lấy dòng có đơn giá đúng bằng đơn giá
//     trên dòng điều chỉnh.
//   · Người lập sửa tay thành đơn giá theo đơn vị đã bán thì số lượng cũng theo đơn
//     vị đó ⇒ đơn giá đã bán đứng sau, chỉ dùng khi khớp đúng đồng.
//   · Vẫn hoà (hoá đơn cũ không lưu dòng, Thùng bán cùng giá với Cái) thì lấy hệ số
//     nhỏ: thà cộng thiếu còn hơn cho xuất quá số hàng có hoá đơn đầu vào.
//  Làm tròn 6 số lẻ: 0,1667 Thùng × 6 phải ra đúng 1, thiếu 1 phần tỷ là chốt tồn
//  kho thuế chặn oan.
//
//  BA CHỐT CHỐNG CỘNG THỪA (29/12/2026):
//   · Mỗi phiếu, mỗi mã cộng lại không quá số ĐÃ BÁN của chính phiếu đó. Dòng bán
//     không có mã thì vế «đã bán» cũng không trừ ⇒ ở đây không cộng.
//   · Bản ghi lặp cùng số chỉ tính một lần (xem LA_BAN_GHI_LAP).
//   · Hoá đơn gốc phải còn hiệu lực. Gốc đã bị thay thế thì bản thay thế ghi lại đủ
//     hàng, tờ điều chỉnh cũ không còn gì để giảm.
// ═══════════════════════════════════════════════════════════════════════════════

/** Tờ điều chỉnh `b` là BẢN GHI LẶP: bản cũ gửi mọi lần điều chỉnh cùng một khoá, nên bấm lập lần hai thì nhà cung cấp báo trùng,
 *  máy tra ra tờ lần đầu rồi ghi thêm một bản ghi mang cùng số. Bên thuế chỉ có một tờ ⇒ chỉ bản ghi đầu được tính. */
const LA_BAN_GHI_LAP = (b: string) => `EXISTS (
          SELECT 1 FROM "EInvoice" cu
          WHERE cu."transactionId" = ${b}."transactionId" AND cu."invoiceNumber" = ${b}."invoiceNumber"
            AND cu."invoiceType" = 'ADJUSTMENT' AND cu.status IN ('issued','SENT')
            AND (cu."createdAt", cu.id) < (${b}."createdAt", ${b}.id))`

/** Từng dòng của các tờ điều chỉnh còn hiệu lực, đã tra ra mã hàng và quy về đơn vị gốc. */
const DONG_DIEU_CHINH_SQL = `
    SELECT goc."transactionId" AS tx,
           LOWER(TRIM(COALESCE(NULLIF(TRIM(ti.sku), ''), NULLIF(TRIM(p.sku), ''), ''))) AS k,
           ABS(ai.quantity) * ti.he_so AS q,
           ai."itemName" AS any_name
    FROM "EInvoice" adj
    JOIN "EInvoiceItem" ai ON ai."eInvoiceId" = adj.id
    JOIN "EInvoice" goc ON goc.id = adj."adjustsInvoiceId"
    LEFT JOIN LATERAL (
        WITH ban AS (
            SELECT b.*, ROW_NUMBER() OVER (ORDER BY b.tien, b.sl_goc, b.id) AS stt, COUNT(*) OVER () AS so_dong
            FROM (
                SELECT ti2.id, ti2.sku, ti2."productId", ti2.quantity::float8 AS sl_ban,
                       COALESCE(NULLIF(ti2."baseQuantity", 0), ti2.quantity)::float8 AS sl_goc,
                       CASE WHEN ti2."lineTotal" > 0 THEN ti2."lineTotal" ELSE ti2.quantity * ti2."unitPrice" END AS tien
                FROM "TransactionItem" ti2
                LEFT JOIN "Product" p2 ON p2.id = ti2."productId"
                WHERE ti2."transactionId" = goc."transactionId" AND ti2.quantity > 0
                  AND LOWER(TRIM(ai."itemName")) IN (LOWER(TRIM(ti2."productName")), LOWER(TRIM(p2.name)))
            ) b
        ), hd AS (
            SELECT ABS(g.quantity) AS sl, ABS(g."unitPrice") AS gia,
                   ROW_NUMBER() OVER (ORDER BY ABS(g.amount), ABS(g.quantity), g.id) AS stt, COUNT(*) OVER () AS so_dong
            FROM "EInvoiceItem" g
            WHERE g."eInvoiceId" = goc.id AND ABS(g.quantity) > 0
              AND LOWER(TRIM(g."itemName")) = LOWER(TRIM(ai."itemName"))
        )
        SELECT x.sku, x."productId", x.he_so
        FROM (
            SELECT ban.sku, ban."productId", ban.sl_goc / hd.sl AS he_so, hd.gia, 0 AS thu_tu
            FROM ban JOIN hd ON hd.stt = ban.stt AND hd.so_dong = ban.so_dong
            UNION ALL
            SELECT ban.sku, ban."productId", ban.sl_goc / ban.sl_ban, ban.tien / ban.sl_ban, 1 FROM ban
        ) x
        ORDER BY (ABS(x.gia - ABS(ai."unitPrice")) > 1), x.thu_tu, ABS(x.gia - ABS(ai."unitPrice")), x.he_so
        LIMIT 1
    ) ti ON TRUE
    LEFT JOIN "Product" p ON p.id = ti."productId"
    WHERE adj."invoiceType" = 'ADJUSTMENT'
      AND adj.status IN ('issued','SENT')
      AND adj."adjustsInvoiceId" IS NOT NULL
      AND goc.status IN ('issued','SENT')
      AND NOT ${LA_BAN_GHI_LAP('adj')}
      AND NULLIF(TRIM(COALESCE(ti.sku, p.sku, '')), '') IS NOT NULL`

/** Vế «trả lại» theo mã (dùng kèm GROUP BY 1). */
const TRA_LAI_SELECT = `
    SELECT r.k, ROUND(SUM(LEAST(r.tra, r.ban))::numeric, 6)::float8 AS q, MIN(r.any_name) AS any_name
    FROM (
        SELECT d.tx, d.k, SUM(d.q) AS tra, MIN(d.any_name) AS any_name,
               GREATEST(COALESCE((
                   SELECT SUM(COALESCE(NULLIF(b."baseQuantity", 0), b.quantity)) FROM "TransactionItem" b
                   WHERE b."transactionId" = d.tx AND LOWER(TRIM(b.sku)) = d.k), 0), 0)::float8 AS ban
        FROM ( ${DONG_DIEU_CHINH_SQL} ) d
        GROUP BY d.tx, d.k
    ) r`

const TRA_LAI_SQL = `${TRA_LAI_SELECT}
    WHERE r.k = ANY($1::text[])
    GROUP BY 1`

/**
 * VẾ «ĐÃ BÁN»: hàng trên phiếu bán có hoá đơn CÒN HIỆU LỰC, kể cả khi phiếu đã huỷ. Mọi nơi tính tồn kho thuế dùng chung câu này.
 *
 * Trước 29/12/2026 chỉ tính phiếu completed/partial/returned. Bán 3 cái có hoá đơn rồi huỷ phiếu: hàng rời khỏi vế này ngay lúc huỷ
 * dù hoá đơn vẫn nằm bên cơ quan thuế, tới khi lập điều chỉnh giảm thì vế trả lại cộng thêm lần nữa ⇒ tồn thuế dư 3.
 * Nay hoá đơn gốc giữ vế trừ, tờ điều chỉnh là vế cộng DUY NHẤT: huỷ mà chưa điều chỉnh thì vẫn −3, điều chỉnh đủ thì về 0.
 *
 * EXISTS (không JOIN) để phiếu có vài bản ghi hoá đơn không bị đếm nhiều lần. Tờ điều chỉnh mang cùng mã phiếu nhưng không phải hoá đơn bán.
 *
 * `giuCho` (chỉ chốt tồn lúc xuất dùng): tính cả tờ VNPT đã cấp số mà chưa phát hành xong, kẻo phiếu sau lấy mất hàng của nó, tới lúc nó phát hành lại thì âm.
 */
const daBanCoHoaDonSql = (loc = `NULLIF(TRIM(ti.sku),'') IS NOT NULL`, giuCho = false) => `
    SELECT LOWER(TRIM(ti.sku)) AS k,
           SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity))::float8 AS q,
           MIN(ti."productName") AS any_name
    FROM "TransactionItem" ti
    WHERE (EXISTS (
        SELECT 1 FROM "EInvoice" e
        WHERE e."transactionId" = ti."transactionId" AND e.status IN ('issued','SENT') AND e."invoiceType" <> 'ADJUSTMENT')${giuCho ? `
        OR EXISTS (SELECT 1 FROM "EInvoice" e WHERE e."transactionId" = ti."transactionId" AND e.status = 'ERROR' AND e."invoiceNumber" IS NOT NULL AND e."invoiceType" = 'SALE')` : ''})
      AND ${loc}
    GROUP BY 1`

async function taxStockShortages(
    prisma: any,
    items: { sku?: string | null; productName?: string | null; quantity?: number | null }[]
): Promise<{ sku: string; name: string; thieu: number }[]> {
    const skus = khoaMaCuaDong(items)
    if (skus.length === 0) return []
    // Luật so tồn nằm ở lib/maChanHoaDon (thieuTonThue) — màn «Mã đang chặn hoá đơn» gọi
    // CÙNG hàm đó, nên màn hình và lượt xuất đêm không thể bất đồng.
    return thieuTonThue(items, await docTonKhoThue(prisma, skus))
}

/** Đọc tồn kho thuế của các mã (khoá chữ thường) — ba vế nhập / đã xuất HĐ / trả lại đã điều chỉnh. */
async function docTonKhoThue(prisma: any, skus: string[]): Promise<TonThue> {
    if (skus.length === 0) return { imp: {}, out: {}, back: {} }
    // TUẦN TỰ, không Promise.all: pool mỗi cửa hàng rất nhỏ, và hàm này chạy cho TỪNG phiếu đêm xuất.
    const inRows = await prisma.$queryRawUnsafe(
        // CHỈ tính phiếu nhập CÓ HOÁ ĐƠN VAT (hasVatInvoice=true) — nhập trôi
        // nổi không hoá đơn KHÔNG được tính vào tồn kho thuế.
        `SELECT LOWER(TRIM(ii."productSku")) AS k, COALESCE(SUM(ii.quantity - COALESCE(ii."returnedQuantity",0)),0)::float8 AS q
         FROM "ImportReceiptItem" ii JOIN "ImportReceipt" r ON r.id = ii."receiptId"
         WHERE r."hasVatInvoice" = true AND r.status = 'completed'
           AND LOWER(TRIM(ii."productSku")) = ANY($1::text[]) GROUP BY 1`, skus)
    const outRows = await prisma.$queryRawUnsafe(daBanCoHoaDonSql('LOWER(TRIM(ti.sku)) = ANY($1::text[])', true), skus)
    const backRows = await prisma.$queryRawUnsafe(TRA_LAI_SQL, skus)
    const imp: Record<string, number> = Object.fromEntries((inRows as any[]).map((r: any) => [r.k, Number(r.q)]))
    const out: Record<string, number> = Object.fromEntries((outRows as any[]).map((r: any) => [r.k, Number(r.q)]))
    const back: Record<string, number> = Object.fromEntries((backRows as any[]).map((r: any) => [r.k, Number(r.q)]))
    return { imp, out, back }
}

// GET /einvoice/tax-stock-debug?sku=… — MỔ XẺ tồn kho thuế của MỘT mã: từng
// thành phần nhập/xuất/trả và LÝ DO một phiếu trả không được cộng lại (thiếu
// transactionId, sku rỗng, chưa có HĐ điều chỉnh…). Chỉ đọc.
router.get('/tax-stock-debug', einvoiceAuth, requirePermission('einvoice.config'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const sku = String(req.query.sku || '').trim().toLowerCase()
        if (!sku) return res.status(400).json({ success: false, error: 'Thiếu sku' })

        // Ba vế lấy từ CHÍNH hàm chốt tồn — trang mổ xẻ mà tự viết câu riêng thì có ngày nói khác chỗ chặn
        const { imp, out, back } = await docTonKhoThue(prisma, [sku])
        const nhapVat = imp[sku] || 0, daXuat = out[sku] || 0, traLai = back[sku] || 0
        // MỌI dòng trả của mã này + vì sao được/không được cộng
        const phieuTra = await prisma.$queryRawUnsafe(
                `SELECT ro.code, ro.status, ro."transactionId", ri.sku, ri.quantity,
                        EXISTS (
                            SELECT 1 FROM "EInvoice" adj
                            WHERE adj.status IN ('issued','SENT') AND adj."adjustsInvoiceId" IS NOT NULL
                              AND (adj."adjustReturnCode" = ro.code
                                   OR (adj."adjustReturnCode" IS NULL AND adj.notes LIKE '%' || ro.code || '%'))
                        ) AS "coHDDieuChinh",
                        EXISTS (
                            SELECT 1 FROM "EInvoice" e
                            JOIN "Transaction" t2 ON t2.id = e."transactionId"
                            LEFT JOIN "OnlineOrder" o2 ON ('ONLINE-' || o2."orderNumber") = t2."receiptNumber"
                            WHERE e.status IN ('issued','SENT')
                              AND ((ro."transactionId" IS NOT NULL AND ro."transactionId" = e."transactionId")
                                   OR (o2."orderNumber" IS NOT NULL AND (ro."originalInvoice" = o2."orderNumber" OR o2."orderNumber" LIKE '%-' || ro."originalInvoice")))
                        ) AS "gocDaXuatHD"
                 FROM "ReturnItem" ri JOIN "ReturnOrder" ro ON ro.id = ri."returnOrderId"
                 WHERE LOWER(TRIM(ri.sku)) = $1 OR LOWER(TRIM(COALESCE(ri."productName",''))) LIKE '%' || $1 || '%'
                 ORDER BY ro."createdAt" DESC LIMIT 20`, sku)
        res.json({
            success: true,
            data: {
                sku,
                nhapVat, daXuat, traLai,
                ton: nhapVat - daXuat + traLai,
                /* Bốn con số trần trụi rất dễ đọc nhầm — chính tôi đã đọc nhầm
                 * `daXuat` thành "tổng đã bán" rồi kết luận nhầm là dữ liệu lệch
                 * mã (16/08/2026). Nói thẳng ý nghĩa ngay trong câu trả lời. */
                ghiChu: {
                    congThuc: 'ton = nhapVat − daXuat + traLai',
                    nhapVat: 'Số đã nhập, CHỈ tính phiếu nhập có hoá đơn GTGT (hasVatInvoice) và đã hoàn thành',
                    daXuat: 'CHỈ tính hàng ĐÃ XUẤT HOÁ ĐƠN (EInvoice issued/SENT), kể cả tờ VNPT đã cấp số mà chưa phát hành xong — KHÔNG phải mọi hàng đã bán. Phiếu đã huỷ mà hoá đơn còn hiệu lực VẪN tính, tới khi lập hoá đơn điều chỉnh',
                    traLai: 'Hàng đã giảm trên hoá đơn điều chỉnh (khách trả, hoặc phiếu bán đã huỷ), được cộng lại vào tồn',
                    canhBao: 'nhapVat=0 và daXuat=0 nghĩa là chưa có chứng từ VAT và chưa xuất HĐ nào cho mã này — KHÔNG phải dấu hiệu lệch mã',
                },
                dongTraLien: phieuTra,
            },
        })
    } catch (err: any) {
        console.error('[tax-stock-debug]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /einvoice/tax-stock?q=&limit= — bảng TỒN KHO THUẾ theo từng SKU, tính Y HỆT
// công thức chặn xuất HĐ: nhập có hoá đơn VAT (hasVatInvoice) − đã bán có hoá đơn
// còn hiệu lực + đã giảm trên HĐ điều chỉnh. ton < 0 = đang thiếu, mã đó không xuất được HĐ.
router.get('/tax-stock', einvoiceAuth, requirePermission('einvoice.view', 'tax.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        // CHUNG hàm với công cụ AI tax_stock (routes/mcpTaxTools)
        res.json({ success: true, data: await tonKhoThue(prisma, { q: String(req.query.q || ''), limit: Number(req.query.limit) || 300 }) })
    } catch (err: any) {
        console.error('[tax-stock]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

/** TỒN KHO THUẾ theo mã: nhập có HĐ VAT − đã bán & đã xuất HĐ + hàng trả lại đã điều chỉnh HĐ.
 *  Âm ⇒ bán (xuất HĐ) nhiều hơn số đã nhập có hoá đơn — trang Tồn Kho Thuế + AI dùng chung. */
export async function tonKhoThue(prisma: any, opts: { q?: string; limit?: number } = {}): Promise<{ rows: any[]; tongThieu: number }> {
    const q = String(opts.q || '').trim().toLowerCase()
    const limit = Math.min(Math.max(1, Number(opts.limit) || 300), 1000)
    const qFilter = q ? `WHERE x.sku LIKE '%' || $1 || '%' OR LOWER(COALESCE(p.name,'')) LIKE '%' || $1 || '%'` : ''
    const params: any[] = q ? [q] : []
    // Gộp 3 nguồn bằng UNION ALL (thay FULL OUTER JOIN 2 nhánh): nhập có HĐ
    // VAT (+), đã bán & đã xuất HĐ (−), HÀNG TRẢ LẠI đã điều chỉnh HĐ (+).
    // Thiếu nhánh trả lại thì mã từng bị trả hàng sẽ báo hết tồn thuế oan và
    // chặn xuất hoá đơn lần bán sau.
    const rows = await prisma.$queryRawUnsafe(`
        SELECT x.sku, COALESCE(p.name, x.any_name, '') AS name,
               x.nhap::float8 AS "nhapVat", x.xuat::float8 AS xuat,
               x.tra::float8 AS "traLai",
               (x.nhap - x.xuat + x.tra)::float8 AS ton
        FROM (
            SELECT sku,
                   SUM(nhap) AS nhap, SUM(xuat) AS xuat, SUM(tra) AS tra,
                   MIN(any_name) AS any_name
            FROM (
                SELECT LOWER(TRIM(ii."productSku")) AS sku,
                       SUM(ii.quantity - COALESCE(ii."returnedQuantity",0)) AS nhap,
                       0 AS xuat, 0 AS tra, MIN(ii."productName") AS any_name
                FROM "ImportReceiptItem" ii JOIN "ImportReceipt" r ON r.id = ii."receiptId"
                WHERE r."hasVatInvoice" = true AND r.status = 'completed'
                  AND NULLIF(TRIM(ii."productSku"),'') IS NOT NULL
                GROUP BY 1

                UNION ALL
                -- CHỈ trừ phần ĐÃ XUẤT HOÁ ĐƠN (khớp công thức chặn — bán chưa
                -- xuất HĐ thì chưa trừ tồn kho thuế)
                SELECT k AS sku, 0 AS nhap, q AS xuat, 0 AS tra, any_name
                FROM ( ${daBanCoHoaDonSql()} ) ban

                UNION ALL
                -- HÀNG TRẢ LẠI đã lập HĐ điều chỉnh/thay thế → hoàn tồn kho thuế
                SELECT k AS sku, 0 AS nhap, 0 AS xuat, q AS tra, any_name
                FROM ( ${TRA_LAI_SELECT} GROUP BY 1 ) tl
            ) u
            GROUP BY sku
        ) x
        LEFT JOIN "Product" p ON LOWER(TRIM(p.sku)) = x.sku
        ${qFilter}
        ORDER BY (x.nhap - x.xuat + x.tra) ASC, x.xuat DESC
        LIMIT ${limit}
    `, ...params)
    const tongThieu = (rows as any[]).filter((r: any) => r.ton < 0).length
    return { rows: rows as any[], tongThieu }
}

// GET /einvoice/tax-stock-gap?from=YYYY-MM-DD&to=&platform=&onlyShort=1
// ĐỐI CHIẾU hàng đợi xuất HĐ ⇄ TỒN KHO THUẾ: gom nhu cầu theo SKU của toàn bộ phiếu
// đang chờ xuất (từ MỐC NGÀY người dùng chọn), so với tồn kho thuế khả dụng
// (nhập có HĐ VAT − đã xuất HĐ) → ra danh sách CẦN NHẬP THÊM bao nhiêu mỗi mã.
// Đơn đã trả hàng/hoàn tiền bị loại (không xuất HĐ nữa nên không tính nhu cầu).
router.get('/tax-stock-gap', einvoiceAuth, requirePermission('einvoice.view', 'tax.view'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        // Ngày phải PARSE ĐƯỢC — ô ngày để trống ở FE gửi lên "T00:00:00" → Invalid
        // Date → query nổ 500. Không hợp lệ thì rơi về mặc định thay vì lỗi.
        const parseDate = (v: any, fallback: Date): Date => {
            if (!v) return fallback
            const d = new Date(String(v))
            return isNaN(d.getTime()) ? fallback : d
        }
        let to = parseDate(req.query.to, new Date())
        let from = parseDate(req.query.from, new Date(Date.now() - 30 * 86400_000))
        if (from > to) [from, to] = [to, from]
        const platform = req.query.platform ? String(req.query.platform).toLowerCase() : ''
        const onlyShort = String(req.query.onlyShort || '') === '1'

        const params: any[] = [DELIVERED_STATUSES, from, to, RETURN_STATUSES]
        let platFilter = ''
        if (platform) {
            params.push(platform)
            platFilter = ` AND LOWER(COALESCE(o.platform,'')) = $${params.length}`
        }
        // Phiếu chờ xuất trong khoảng, BỎ đơn trả hàng/hoàn tiền
        const miiTu = mocTuXuatMii(parseConfigExtra(await getActiveConfig(prisma)))
        const bt = await bieuThucHangDoi(prisma)
        const queueCte = `SELECT t.id ${queueFrom(miiTu, bt.tuXuatMii, bt.noiDon)}
             AND NOT ${bt.traHang}${platFilter}`

        const rows = await prisma.$queryRawUnsafe(`
            WITH q AS (${queueCte}),
            need AS (
                SELECT LOWER(TRIM(ti.sku)) AS k, SUM(COALESCE(NULLIF(ti."baseQuantity",0), ti.quantity))::float8 AS q,
                       MIN(ti."productName") AS any_name,
                       COUNT(DISTINCT ti."transactionId")::int AS orders
                FROM "TransactionItem" ti JOIN q ON q.id = ti."transactionId"
                WHERE NULLIF(TRIM(ti.sku),'') IS NOT NULL
                GROUP BY 1
            ),
            imp AS (
                SELECT LOWER(TRIM(ii."productSku")) AS k,
                       SUM(ii.quantity - COALESCE(ii."returnedQuantity",0))::float8 AS q
                FROM "ImportReceiptItem" ii JOIN "ImportReceipt" r ON r.id = ii."receiptId"
                WHERE r."hasVatInvoice" = true AND r.status = 'completed'
                  AND NULLIF(TRIM(ii."productSku"),'') IS NOT NULL
                GROUP BY 1
            ),
            sold AS ( ${daBanCoHoaDonSql()} ),
            -- HÀNG TRẢ LẠI đã lập HĐ điều chỉnh/thay thế → cộng lại tồn kho thuế
            -- (phải khớp công thức của /tax-stock và hàm chặn xuất HĐ)
            back AS ( ${TRA_LAI_SELECT} GROUP BY 1 )
            SELECT n.k AS sku, COALESCE(p.name, n.any_name, '') AS name,
                   n.q AS "canXuat", n.orders,
                   COALESCE(i.q,0) AS "nhapVat", COALESCE(s.q,0) AS "daXuat",
                   COALESCE(b.q,0) AS "traLai",
                   (COALESCE(i.q,0) - COALESCE(s.q,0) + COALESCE(b.q,0)) AS ton,
                   (n.q - (COALESCE(i.q,0) - COALESCE(s.q,0) + COALESCE(b.q,0))) AS thieu,
                   COALESCE(p."costPrice",0)::float8 AS "costPrice",
                   COALESCE(p.stock,0)::int AS "tonThuc"
            FROM need n
            LEFT JOIN imp i ON i.k = n.k
            LEFT JOIN sold s ON s.k = n.k
            LEFT JOIN back b ON b.k = n.k
            LEFT JOIN "Product" p ON LOWER(TRIM(p.sku)) = n.k
            ${onlyShort ? 'WHERE (n.q - (COALESCE(i.q,0) - COALESCE(s.q,0) + COALESCE(b.q,0))) > 0' : ''}
            ORDER BY (n.q - (COALESCE(i.q,0) - COALESCE(s.q,0) + COALESCE(b.q,0))) DESC, n.q DESC
            LIMIT 2000
        `, ...params)

        // Hàng trong hàng đợi KHÔNG có SKU → không đối chiếu được tồn kho thuế
        const noSkuRow = await prisma.$queryRawUnsafe(`
            WITH q AS (${queueCte})
            SELECT COALESCE(SUM(ti.quantity),0)::float8 AS qty,
                   COUNT(DISTINCT ti."transactionId")::int AS orders
            FROM "TransactionItem" ti JOIN q ON q.id = ti."transactionId"
            WHERE NULLIF(TRIM(ti.sku),'') IS NULL
        `, ...params)

        let list = rows as any[]
        let fullCount = list.length

        // ── CHUẨN HOÁ VỀ MÃ KHO THẬT ───────────────────────────────────────
        // (1) COMBO không có chứng từ đầu vào cho chính nó → bung thành THÀNH PHẦN.
        // (2) Mã ĐÃ GỘP → dồn về mã đích, quy đổi số lượng theo hệ số.
        // Không làm thì báo cáo đòi "nhập thêm combo" (vô nghĩa) và tách đôi nhu
        // cầu của cùng một món thành 2 mã.
        try {
            const skus = list.map(r => String(r.sku))
            const prods = skus.length ? await prisma.$queryRawUnsafe(
                `SELECT LOWER(TRIM(sku)) AS k, id, "bundleId", "mergedIntoId", "mergedRate" FROM "Product"
                 WHERE LOWER(TRIM(sku)) = ANY($1::text[])`, skus) : []
            const meta = new Map((prods as any[]).map((p: any) => [p.k, p]))

            /**
             * NẠP TRƯỚC combo + mã đích THEO LÔ — trước đây vòng lặp dưới gọi
             * findUnique CHO TỪNG DÒNG, mỗi lượt một vòng đi-về DB. Pool của
             * mỗi cửa hàng chỉ có 1 kết nối (PRISMA_POOL_SIZE=1) nên chúng xếp
             * hàng tuần tự: 117 mã ≈ 5s, cửa hàng nhiều mã ≈ 90–100s. Suốt thời
             * gian đó MỌI request khác của cửa hàng đó phải chờ, tới 30s là
             * pool_timeout → 500 hàng loạt (đo 18/08/2026: tab Tồn kho thuế và
             * Đối chiếu cần nhập cùng chết). Gom lại còn ĐÚNG 2 truy vấn.
             */
            const bundleIds = [...new Set((prods as any[]).map((p: any) => p.bundleId).filter(Boolean))]
            const mergedIds = [...new Set((prods as any[]).map((p: any) => p.mergedIntoId).filter(Boolean))]
            const [bundleRows, mergedRows] = await Promise.all([
                bundleIds.length
                    ? prisma.bundle.findMany({ where: { id: { in: bundleIds } } }).catch(() => [])
                    : Promise.resolve([]),
                mergedIds.length
                    ? prisma.product.findMany({ where: { id: { in: mergedIds } }, select: { id: true, sku: true, name: true } }).catch(() => [])
                    : Promise.resolve([]),
            ])
            const bundleById = new Map((bundleRows as any[]).map((b: any) => [b.id, b]))
            const mergedById = new Map((mergedRows as any[]).map((p: any) => [p.id, p]))

            // gom nhu cầu theo mã hiệu lực
            const need = new Map<string, { canXuat: number; orders: number; name: string }>()
            const addNeed = (sku: string, qty: number, orders: number, name: string) => {
                const k = sku.toLowerCase().trim()
                const cur = need.get(k) || { canXuat: 0, orders: 0, name }
                cur.canXuat += qty; cur.orders = Math.max(cur.orders, orders)
                if (!cur.name) cur.name = name
                need.set(k, cur)
            }
            for (const r of list) {
                const m: any = meta.get(String(r.sku))
                if (m?.bundleId) {
                    const b = bundleById.get(m.bundleId) || null
                    let comps: any[] = []
                    try { comps = JSON.parse((b as any)?.items || '[]') } catch { comps = [] }
                    if (comps.length > 0) {
                        for (const c of comps) {
                            if (!c.sku) continue
                            addNeed(String(c.sku), Number(r.canXuat) * (Number(c.quantity) || 1), r.orders, c.name || '')
                        }
                        continue
                    }
                }
                if (m?.mergedIntoId) {
                    const tgt: any = mergedById.get(m.mergedIntoId) || null
                    if (tgt?.sku) { addNeed(tgt.sku, Number(r.canXuat) * (Number(m.mergedRate) || 1), r.orders, tgt.name); continue }
                }
                addNeed(String(r.sku), Number(r.canXuat), r.orders, r.name)
            }

            // tính lại tồn kho thuế cho ĐÚNG tập mã hiệu lực
            const keys = [...need.keys()]
            const stockRows = keys.length ? await prisma.$queryRawUnsafe(`
                SELECT k, COALESCE(i.q,0) - COALESCE(s.q,0) + COALESCE(b.q,0) AS ton,
                       COALESCE(i.q,0) AS nhap, COALESCE(s.q,0) AS xuat, COALESCE(b.q,0) AS tra,
                       COALESCE(p.name,'') AS name, COALESCE(p."costPrice",0)::float8 AS cost, COALESCE(p.stock,0)::int AS tonthuc
                FROM unnest($1::text[]) AS k
                LEFT JOIN (
                    SELECT LOWER(TRIM(ii."productSku")) AS kk,
                           SUM(ii.quantity - COALESCE(ii."returnedQuantity",0))::float8 AS q
                    FROM "ImportReceiptItem" ii JOIN "ImportReceipt" r ON r.id = ii."receiptId"
                    WHERE r."hasVatInvoice" = true AND r.status = 'completed' GROUP BY 1
                ) i ON i.kk = k
                LEFT JOIN (
                    SELECT k AS kk, q FROM ( ${daBanCoHoaDonSql()} ) ban
                ) s ON s.kk = k
                LEFT JOIN (
                    -- hàng trả lại đã điều chỉnh HĐ → hoàn tồn kho thuế
                    SELECT k AS kk, q FROM ( ${TRA_LAI_SELECT} GROUP BY 1 ) tl
                ) b ON b.kk = k
                LEFT JOIN "Product" p ON LOWER(TRIM(p.sku)) = k`, keys) : []
            const stockMap = new Map((stockRows as any[]).map((r: any) => [r.k, r]))

            list = keys.map(k => {
                const n = need.get(k)!
                const st: any = stockMap.get(k) || {}
                const ton = Number(st.ton) || 0
                return {
                    sku: k, name: st.name || n.name || '',
                    canXuat: n.canXuat, orders: n.orders,
                    nhapVat: Number(st.nhap) || 0, daXuat: Number(st.xuat) || 0,
                    traLai: Number(st.tra) || 0,
                    ton, thieu: n.canXuat - ton,
                    costPrice: Number(st.cost) || 0, tonThuc: Number(st.tonthuc) || 0,
                }
            }).sort((a, b) => b.thieu - a.thieu || b.canXuat - a.canXuat)

            // ── QUY VỀ ĐVT CHÍNH (đơn vị kê thuế) ──────────────────────────
            // Mua hàng theo VỈ thì bảng kê thiếu phải nói "thiếu 2 vỉ", không phải
            // "20 cái" — người đi đặt hàng NCC đọc theo vỉ. invoiceUnit đặt lúc gộp.
            const unitRows = keys.length ? await prisma.$queryRawUnsafe(`
                SELECT LOWER(TRIM(p.sku)) AS k, p."invoiceUnit" AS dv, p."baseUnit" AS dvgoc,
                       uc."conversionRate" AS rate
                FROM "Product" p
                LEFT JOIN "UnitConversion" uc
                  ON uc."productId" = p.id AND LOWER(uc."toUnit") = LOWER(p."invoiceUnit")
                WHERE LOWER(TRIM(p.sku)) = ANY($1::text[]) AND NULLIF(TRIM(p."invoiceUnit"),'') IS NOT NULL
            `, keys) : []
            const unitMap = new Map((unitRows as any[]).map((r: any) => [r.k, r]))

            // Mã hiển thị phải là MÃ CỦA ĐƠN VỊ ĐANG GHI: kê "0,2 Vỉ" thì phải kèm
            // mã vỉ (EDH-CBZ006-E2) chứ không phải mã cái (SP000195) — người đi đặt
            // hàng NCC đọc theo mã vỉ. Lấy từ mã đã gộp có ĐVT gốc trùng ĐVT chính.
            // Khớp theo HỆ SỐ, không khớp theo tên đơn vị: mã vỉ thường được tạo với
            // ĐVT mặc định "Cái" nên so tên là trượt. Hệ số gộp = hệ số quy đổi của
            // ĐVT chính thì đúng là mã của đơn vị đó.
            const aliasRows = keys.length ? await prisma.$queryRawUnsafe(`
                SELECT LOWER(TRIM(t.sku)) AS k, m.sku AS "maDonVi", m."mergedRate" AS rate
                FROM "Product" m
                JOIN "Product" t ON t.id = m."mergedIntoId"
                WHERE LOWER(TRIM(t.sku)) = ANY($1::text[])
                  AND NULLIF(TRIM(t."invoiceUnit"),'') IS NOT NULL`, keys) : []
            const aliasByKey = new Map<string, any[]>()
            for (const a of aliasRows as any[]) {
                (aliasByKey.get(a.k) || aliasByKey.set(a.k, []).get(a.k)!).push(a)
            }
            list = list.map(r => {
                const u: any = unitMap.get(r.sku)
                const rt = Number(u?.rate) || 0
                if (!u || rt <= 0) return { ...r, donVi: (u?.dvgoc || ''), heSo: 1 }
                const q = (v: number) => Math.round((v / rt) * 100) / 100
                return {
                    ...r,
                    // mã đặt hàng theo đơn vị chính; giữ mã kho để tra cứu
                    sku: (aliasByKey.get(r.sku) || []).find((a: any) => Math.abs((Number(a.rate) || 0) - rt) < 0.001)?.maDonVi || r.sku,
                    skuKho: r.sku,
                    donVi: u.dv, heSo: rt, donViGoc: u.dvgoc,
                    canXuat: q(r.canXuat), ton: q(r.ton), thieu: q(r.thieu),
                    nhapVat: q(r.nhapVat), daXuat: q(r.daXuat),
                    // giá vốn theo ĐVT chính để "ước tiền" vẫn đúng
                    costPrice: Math.round((r.costPrice || 0) * rt),
                }
            })
            // Giữ TOÀN BỘ danh sách để tính tổng; onlyShort chỉ cắt phần TRẢ VỀ,
            // nếu không thẻ "mã hàng chờ xuất HĐ" sẽ hiện đúng bằng số mã thiếu.
            fullCount = list.length
            if (onlyShort) list = list.filter(r => r.thieu > 0)
        } catch (e: any) {
            console.warn('[tax-stock-gap] chuẩn hoá combo/gộp lỗi:', e?.message || e)
        }

        const short = list.filter(r => Number(r.thieu) > 0)
        const summary = {
            skus: fullCount,
            canXuatQty: list.reduce((s, r) => s + Number(r.canXuat || 0), 0),
            shortSkus: short.length,
            shortQty: short.reduce((s, r) => s + Number(r.thieu), 0),
            // Ước tính tiền hàng cần nhập thêm (theo giá vốn hiện tại)
            estCost: short.reduce((s, r) => s + Number(r.thieu) * Number(r.costPrice || 0), 0),
            noSku: (noSkuRow as any[])[0] || { qty: 0, orders: 0 },
        }
        res.json({
            success: true,
            data: { rows: list, summary, from: from.toISOString(), to: to.toISOString() },
        })
    } catch (err: any) {
        console.error('[tax-stock-gap]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) || 'Lỗi truy vấn đối chiếu tồn kho thuế' })
    }
})

/** Phiếu online đủ điều kiện xuất HĐ (đã giao, chưa có HĐ) trong khoảng ngày giao. */
export async function findInvoiceQueue(
    prisma: any,
    // miiTu: phiếu Shopee MII giao từ mốc này và đã có đơn giá ở bảng đối soát mới vào hàng (mocTuXuatMii). Bỏ trống ⇒ chỉ phiếu MII
    // khách đã gửi thông tin HĐ.
    // chiPhieu: chỉ hỏi MỘT phiếu (viSaoChuaHoaDon). Phiếu MII chưa đủ điều kiện tự xuất vẫn trả về, vì cột choDoiSoat / choDuyet của nó là lý do.
    opts: { from?: Date; to?: Date; limit?: number; offset?: number; day?: string; platform?: string; miiTu?: Date | null; chiPhieu?: string } = {}
): Promise<any[]> {
    const from = opts.from || new Date(Date.now() - 30 * 86400_000)
    const to = opts.to || new Date()
    const limit = Math.min(opts.limit ?? 300, 1000)
    const offset = Math.max(0, opts.offset ?? 0)
    // hasReturn: đơn ĐÃ giao nhưng sau đó trả hàng/hoàn tiền/hủy — vẫn hiện trong
    // bảng (badge đỏ) nhưng KHÔNG auto-xuất (cron/lô lọc).
    // Lọc NGÀY/SÀN chạy ở SQL (không lọc client trên trang hiện tại) — trước đây
    // lọc client làm chọn TikTok chỉ ra 1 phiếu dù cả khoảng có hàng trăm.
    // Chỉ số tham số tính theo params.length để không lệch $n.
    const params: any[] = [DELIVERED_STATUSES, from, to, RETURN_STATUSES]
    let dayFilter = ''
    if (opts.day) {
        params.push(opts.day)
        dayFilter = `AND (COALESCE(o."deliveredAt", o."createdAt") AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $${params.length}::date`
    }
    if (opts.platform) {
        params.push(opts.platform.toLowerCase())
        dayFilter += ` AND LOWER(COALESCE(o.platform,'')) = $${params.length}`
    }
    if (opts.chiPhieu) {
        params.push(opts.chiPhieu)
        dayFilter += ` AND t.id = $${params.length}`
    }
    const bt = await bieuThucHangDoi(prisma)
    // Khách của phiếu MII là S-Retail, không phải người mua ⇒ không đưa tên / địa chỉ đó ra hàng đợi hoá đơn
    return prisma.$queryRawUnsafe(
        `SELECT t.id, t."receiptNumber", CASE WHEN ${LA_MII} THEN NULL ELSE t."customerName" END AS "customerName",
                t."customerPhone", ${bt.tien} AS total,
                NULL::text AS "buyerTaxCode", CASE WHEN ${LA_MII} THEN NULL ELSE c.address END AS "buyerAddress",
                o."createdAt" AS "orderDate",
                COALESCE(o."deliveredAt", o."createdAt") AS "deliveredAt", o.status AS "orderStatus", o.platform,
                ${bt.traHang} AS "hasReturn",
                (t."vatBuyerInfo" IS NOT NULL) AS "hasBuyerInfo", ${bt.choDuyet} AS "choDuyet",
                (${LA_MII} AND ${bt.doiSoat} IS NULL) AS "choDoiSoat"
         ${queueFrom(opts.miiTu ?? null, opts.chiPhieu ? null : bt.tuXuatMii, bt.noiDon)}
         ${dayFilter}
         -- t.id phá hoà: hai phiếu cùng giờ giao mà không có thứ tự xác định thì phân trang OFFSET (lượt đêm
         -- đọc nhiều trang, bảng hàng đợi trên web) có thể lặp một phiếu và sót phiếu kia.
         ORDER BY COALESCE(o."deliveredAt", o."createdAt") ASC, t.id ASC
         LIMIT ${limit} OFFSET ${offset}`,
        ...params
    )
}

/** Phiếu (trong danh sách id) mang cờ thông tin HĐ CHỜ DUYỆT. ĐỌC HỎNG THÌ NÉM: cron bắt lỗi và để
 *  lại mọi phiếu có thông tin người mua; màn chỉ-đọc thì báo lỗi chứ không đoán. */
export async function docPhieuChoDuyet(prisma: any, ids: string[]): Promise<Set<string>> {
    if (!ids.length) return new Set()
    const ds: any[] = await prisma.transaction.findMany({
        where: { id: { in: ids }, vatBuyerInfo: { contains: CO_CHO_DUYET } }, select: { id: true },
    })
    return new Set(ds.map((x: any) => String(x.id)))
}

/** Đúng các trường đường xuất HĐ đọc từ dòng hàng khi BUNG COMBO (expandComboItems) và CHỐT TỒN
 *  (thieuTonThue) — đọc thiếu trường là mô phỏng lệch đêm thật. */
const CHON_DONG_HANG_CHOT_TON = {
    transactionId: true, sku: true, productName: true, quantity: true, baseQuantity: true,
    lineTotal: true, unitPrice: true,
    product: { select: { bundleId: true, name: true } },
}

/**
 * DỮ LIỆU CHỐT TỒN của một lượt đêm (bước 3 của chayLuotDem) — CHUNG cho cron 20:30 và màn «Mã đang
 * chặn hoá đơn»: phiếu đã có số HĐ (chốt chống trùng của issueInvoiceForTransaction), dòng hàng gốc + đã
 * bung combo (đúng hàm đường xuất dùng), và tồn kho thuế ĐẦU LƯỢT cho mọi mã các phiếu cần.
 * CHỈ ĐỌC, tuần tự (pool mỗi cửa hàng rất nhỏ). Đọc hỏng ⇒ NÉM.
 */
export async function docChotTonDem(
    prisma: any, rows: { id: string; receiptNumber?: string | null }[],
    // Lượt đêm: gọi mỗi phiếu để báo «vẫn đang tiến» — bung combo hàng nghìn phiếu trên máy bị cắt CPU có thể rất lâu
    nhipTho: () => void = () => { },
): Promise<{ phieu: Map<string, PhieuMoPhong>; ton: TonThue }> {
    const ids = [...new Set(rows.map(r => String(r.id)))]
    const daCoSo = new Set<string>(), giuSo = new Set<string>()
    const dongTheoPhieu = new Map<string, any[]>()
    if (ids.length) {
        const hd: any[] = await prisma.eInvoice.findMany({
            where: { transactionId: { in: ids }, status: { in: [...TRANG_THAI_HD_DA_CO_SO, 'ERROR'] }, invoiceNumber: { not: null } },
            select: { transactionId: true, status: true, invoiceType: true },
        })
        for (const h of hd) {
            if (h.status !== 'ERROR') daCoSo.add(String(h.transactionId))
            else if (h.invoiceType === 'SALE') giuSo.add(String(h.transactionId))
        }
        const canDong = ids.filter(id => !daCoSo.has(id))
        if (canDong.length) {
            const dong: any[] = await prisma.transactionItem.findMany({
                where: { transactionId: { in: canDong } }, select: CHON_DONG_HANG_CHOT_TON,
            })
            for (const d of dong) {
                const k = String(d.transactionId)
                const ds = dongTheoPhieu.get(k)
                if (ds) ds.push(d)
                else dongTheoPhieu.set(k, [d])
            }
        }
    }
    const phieu = new Map<string, PhieuMoPhong>()
    for (const r of rows) {
        nhipTho()
        const id = String(r.id)
        if (phieu.has(id)) continue
        const coSo = daCoSo.has(id)
        const itemsGoc = dongTheoPhieu.get(id) || []
        // Bung combo MỖI phiếu một lần — đúng hàm đường xuất dùng (phiếu đã có số thì đường xuất dừng
        // trước bước này, ở đây cũng vậy).
        const itemsXuat = coSo ? [] : await expandComboItems(prisma, itemsGoc)
        phieu.set(id, { id, receiptNumber: r.receiptNumber ?? null, daCoSo: coSo, giuSo: giuSo.has(id), itemsGoc, itemsXuat })
    }
    const ton = await docTonKhoThue(prisma, khoaMaCuaDong([...phieu.values()].flatMap(p => p.itemsXuat)))
    return { phieu, ton }
}

export type MaLyDoHoaDon =
    | 'khong_dung' | 'phieu_huy' | 'lap_tay' | 'chua_giao' | 'don_huy' | 'co_tra' | 'da_don' | 'cho_doi_soat' | 'cho_duyet'
    | 'ngoai_tu_xuat' | 'thieu_dau_vao' | 'ky_hieu' | 'loi' | 'cho_luot'
/** `thieu`: các mã chưa đủ hoá đơn nhập, chỉ có ở 'thieu_dau_vao'. */
export interface LyDoChuaHoaDon { ma: MaLyDoHoaDon; cau: string; thieu: ThieuMotMa[] }

/**
 * VÌ SAO MỘT PHIẾU BÁN CHƯA CÓ HOÁ ĐƠN (01/01/2027) — cho chi tiết phiếu bán. Hỏi bằng đúng câu của hàng đợi, đúng bộ lọc và chốt tồn của lượt
 * 20:30, để phiếu bán không nói khác trang Hàng đợi. Chỉ xét riêng phiếu này: còn «Chờ lượt» mà phiếu trước nó lấy hết hàng thì sau lượt mới thành
 * thiếu. CHỈ ĐỌC, không gọi ra ngoài; đọc hỏng thì NÉM.
 * Người gọi đã biết phiếu không có tờ nào còn hiệu lực. `don` = đơn sàn của phiếu, null = không còn trong bảng (đã dọn).
 */
export async function viSaoChuaHoaDon(
    prisma: any, t: { id: string; receiptNumber: string; status: string }, don: { status: string; deliveredAt: Date | null } | null, now: Date = new Date(),
): Promise<LyDoChuaHoaDon> {
    const ly = (ma: MaLyDoHoaDon, cau: string, thieu: ThieuMotMa[] = []): LyDoChuaHoaDon => ({ ma, cau, thieu })
    const config = await getActiveConfig(prisma, { nemLoi: true })
    if (!config) return ly('khong_dung', 'Cửa hàng này không xuất hoá đơn điện tử từ Kengi')
    if (t.status === 'voided') return ly('phieu_huy', 'Phiếu đã huỷ, không xuất hoá đơn')
    const treo = await prisma.eInvoice.findFirst({ where: { transactionId: t.id, ...TO_TREO }, select: { errorMessage: true }, orderBy: { createdAt: 'desc' } })
    if (treo) return ly('loi', String(treo.errorMessage || 'VNPT đã cấp số nhưng chưa phát hành xong'))
    if (!t.receiptNumber.startsWith('ONLINE-')) return ly('lap_tay', 'Lượt tự xuất chỉ lấy đơn hàng online, phiếu này phải lập tay')

    const [dong] = await findInvoiceQueue(prisma, { from: new Date(0), to: now, miiTu: new Date(0), chiPhieu: t.id, limit: 1 })
    if (don && /^cancelled$/i.test(don.status)) return ly('don_huy', 'Đơn đã huỷ bên sàn, không xuất hoá đơn')
    if (dong?.hasReturn || (don && RETURN_STATUSES.includes(don.status))) return ly('co_tra', 'Đơn có trả hàng hoặc hoàn tiền, máy không tự xuất')
    if (!dong) {
        return don && !don.deliveredAt && !DELIVERED_STATUSES.includes(don.status)
            ? ly('chua_giao', 'Đơn chưa giao xong, giao xong mới xuất')
            : ly('da_don', 'Đơn đã dọn khỏi danh sách đơn sàn, máy không tự xuất')
    }
    if (dong.choDoiSoat) return ly('cho_doi_soat', 'Chờ giá bán ở bảng đối soát S-Retail')
    if (dong.choDuyet) return ly('cho_duyet', 'Khách xin hoá đơn mang tên mình, thông tin chờ duyệt ở Hàng đợi')

    const { autoFrom, autoFromMii, sweepFrom } = mocQuetDem(parseConfigExtra(config), now)
    if (new Date(dong.deliveredAt || dong.orderDate) < sweepFrom || !locPhieuXuatDem([dong], { autoFrom, autoFromMii, choDuyet: new Set(), docCoHong: false }).length) {
        const mii = laDongMii(dong), moc = mii ? autoFromMii : autoFrom
        return ly('ngoai_tu_xuat', moc ? `Đơn giao trước ngày bật tự xuất (${ngayVN(moc).split('-').reverse().join('/')}), máy không xuất bù` : `Tự xuất ${mii ? 'đơn Shopee MII ' : ''}đang tắt`)
    }
    const { phieu, ton } = await docChotTonDem(prisma, [dong])
    const thieu = thieuTonThue(phieu.get(t.id)?.itemsXuat ?? [], ton)
    if (thieu.length) return ly('thieu_dau_vao', 'Hàng chưa đủ hoá đơn nhập', thieu)
    if (loiKyHieuSaiNam(config.serialNo, now, config.provider)) {
        return ly('ky_hieu', `Ký hiệu ${String(config.serialNo).trim()} không phải của năm ${namVN(now)}, đổi ở Hoá đơn điện tử › Cấu hình thì máy mới xuất tiếp`)
    }
    const loi = await prisma.eInvoice.findFirst({ where: { transactionId: t.id, status: 'ERROR' }, select: { errorMessage: true }, orderBy: { createdAt: 'desc' } })
    return loi ? ly('loi', `Lần xuất gần nhất bị lỗi: ${String(loi.errorMessage || 'không rõ lý do').slice(0, 200)}`) : ly('cho_luot', 'Chờ lượt tự xuất 20:30')
}

export interface KetQuaMaChanHoaDon {
    /** ok | chưa cấu hình NCC (đêm không chạy) | NCC không hỗ trợ xuất qua API (mọi phiếu hỏng trước khi tới chốt tồn) */
    trangThai: 'ok' | 'chua-cau-hinh' | 'ncc-khong-ho-tro'
    nhaCungCap: string | null
    /** Tự xuất toàn cục đang bật (có mốc bật) — tắt thì đêm chỉ xuất phiếu khách yêu cầu HĐ. */
    tuXuatBat: boolean
    tuXuatTu: string | null
    quetTu: string | null
    luc: string
    /** Trần số LẦN GỌI nhà cung cấp HĐĐT mỗi đêm (17/12/2026 — trước đó là trần số phiếu đầu hàng đợi).
     *  Phiếu bị chặn vì thiếu tồn kho thuế, có trả hàng, chờ duyệt, đã có số KHÔNG tính vào trần. */
    tran: number
    /** Trần số phiếu hàng đợi lượt đêm đọc. */
    tranQuet: number
    /** Lượt đêm (và màn này) KHÔNG xét hết hàng đợi = chamTranGoiNcc || chamTranQuet. Lý do ở hai cờ
     *  dưới và `moTaTran` — đừng hứa "đêm sau sẽ xét". */
    chamTran: boolean
    /** Đủ `tran` lần gọi nhà cung cấp mà còn phiếu chưa tới lượt (soPhieuChuaToiLuot). */
    chamTranGoiNcc: boolean
    /** Hàng đợi dài hơn `tranQuet` phiếu — phần giao sau chưa được đọc. */
    chamTranQuet: boolean
    /** Câu tiếng Việt nói rõ chạm trần nào (web hiện nguyên văn); null = không chạm trần.
     *  Web đặt câu này DƯỚI bảng mã ⇒ đừng chỉ vị trí («dưới đây», «ở trên»…). */
    moTaTran: string | null
    /** Số phiếu hàng đợi lượt đêm đã đọc (≤ tranQuet). */
    soPhieuHangDoi: number
    soPhieuCoTraHang: number
    soPhieuChoDuyet: number
    /** Không đủ điều kiện tự xuất đêm nay (tự xuất tắt / giao trước mốc bật, không có thông tin người mua). */
    soPhieuNgoaiDieuKien: number
    /** Chưa được xét vì lượt đã đủ trần gọi nhà cung cấp. */
    soPhieuChuaToiLuot: number
    soPhieuKiem: number
    soPhieuBiChan: number
    soPhieuDu: number
    soPhieuDaCoHoaDon: number
    ma: MaChan[]
    /** Kết quả từng phiếu theo thứ tự lượt đêm — cho bộ soát; route KHÔNG trả ra. */
    phieu: KetQuaPhieu[]
}

/** Lượt đêm TRÊN GIẤY theo cấu hình HĐĐT `extra`, CHỈ ĐỌC. `dong` = dòng hàng đợi đã đọc theo id phiếu (số tiền nằm ở đó). */
async function luotDemTrenGiay(prisma: any, extra: any, now: Date) {
    const moc = mocQuetDem(extra, now)
    const { autoFrom, autoFromMii, sweepFrom } = moc
    const dong = new Map<string, any>()
    const luot = await chayLuotDem<any>({
        docTrang: async (offset, limit) => {
            const trang = await findInvoiceQueue(prisma, { from: sweepFrom, to: now, limit, offset, miiTu: autoFromMii })
            for (const r of trang) dong.set(String(r.id), r)
            return trang
        },
        docChotTon: ds => docChotTonDem(prisma, ds),
        docChoDuyet: ids => docPhieuChoDuyet(prisma, ids),
        khiChoDuyetHong: 'nem',
        // Không truocKhiLoc (hỏi Shopee sẽ phải GHI lên phiếu), không xuat ⇒ mô phỏng: qua chốt = NCC phát hành được.
    }, { autoFrom, autoFromMii })
    return { ...moc, luot, dong }
}

/**
 * MÃ ĐANG CHẶN HOÁ ĐƠN — chạy lại lượt tự xuất 20:30 TRÊN GIẤY, CHỈ ĐỌC.
 *
 * CHÍNH trình tự lượt đêm (lib/maChanHoaDon → chayLuotDem, cron/einvoiceQueue.ts gọi cùng hàm): cùng
 * hàng đợi theo trang + trần quét, cùng bộ lọc (bỏ phiếu có trả hàng, để lại phiếu chờ duyệt, chỉ phiếu
 * đủ điều kiện), cùng chốt chống trùng, cùng bung combo và cùng luật tồn (docChotTonDem + thieuTonThue),
 * cùng trần gọi nhà cung cấp; phiếu qua chốt thì trừ tồn cho phiếu sau như đêm thật.
 *
 * KHÔNG: xuất hoá đơn, ghi bất cứ gì, gọi ensureEInvoiceTablesFor (CREATE/ALTER), hỏi Shopee.
 * Đọc hỏng ở bất kỳ bước nào ⇒ NÉM — thà báo lỗi còn hơn trả "0 mã" giả.
 */
export async function maChanHoaDon(prisma: any, opts: { now?: Date } = {}): Promise<KetQuaMaChanHoaDon> {
    const now = opts.now || new Date()
    const rong: KetQuaMaChanHoaDon = {
        trangThai: 'ok', nhaCungCap: null, tuXuatBat: false, tuXuatTu: null, quetTu: null,
        luc: now.toISOString(), tran: TRAN_GOI_NCC_MOI_DEM, tranQuet: TRAN_QUET_MOI_DEM,
        chamTran: false, chamTranGoiNcc: false, chamTranQuet: false, moTaTran: null,
        soPhieuHangDoi: 0, soPhieuCoTraHang: 0, soPhieuChoDuyet: 0, soPhieuNgoaiDieuKien: 0, soPhieuChuaToiLuot: 0,
        soPhieuKiem: 0, soPhieuBiChan: 0, soPhieuDu: 0, soPhieuDaCoHoaDon: 0, ma: [], phieu: [],
    }
    const config = await getActiveConfig(prisma, { nemLoi: true })
    // Đêm: không cấu hình ⇒ cron bỏ cửa hàng; NCC lạ ⇒ mọi phiếu hỏng ở bước NCC, chưa tới chốt tồn.
    if (!config) return { ...rong, trangThai: 'chua-cau-hinh' }
    const nhaCungCap = config.provider ? String(config.provider) : null
    if (!getProvider(String(config.provider || '').toLowerCase())) return { ...rong, trangThai: 'ncc-khong-ho-tro', nhaCungCap }

    const { autoFrom, sweepFrom, luot } = await luotDemTrenGiay(prisma, parseConfigExtra(config), now)
    const tuXuatBat = !!autoFrom && !Number.isNaN(autoFrom.getTime())
    const dem = demKetQua(luot.ketQua)
    const cauTran = moTaChamTran(luot)
    return {
        ...rong,
        nhaCungCap,
        tuXuatBat,
        tuXuatTu: tuXuatBat ? autoFrom!.toISOString() : null,
        quetTu: sweepFrom.toISOString(),
        chamTran: luot.chamTranGoiNcc || luot.chamTranQuet,
        chamTranGoiNcc: luot.chamTranGoiNcc,
        chamTranQuet: luot.chamTranQuet,
        moTaTran: cauTran ? `${cauTran} Danh sách mã này cũng chỉ tính các phiếu đã xét.` : null,
        soPhieuHangDoi: luot.soQuet,
        soPhieuCoTraHang: luot.soCoTraHang,
        soPhieuChoDuyet: luot.soChoDuyet,
        soPhieuNgoaiDieuKien: luot.soNgoaiDieuKien,
        soPhieuChuaToiLuot: luot.soChuaToiLuot,
        soPhieuKiem: dem.kiem,
        soPhieuBiChan: dem.chan,
        soPhieuDu: dem.du,
        soPhieuDaCoHoaDon: dem.daCoSo,
        ma: gomMaChan(luot.ketQua, luot.phieu, luot.tonSau),
        phieu: luot.ketQua,
    }
}

/** Thống kê hàng đợi: tổng, theo sàn, theo NGÀY giao (cho chế độ "Gom theo ngày"). */
export async function invoiceQueueStats(prisma: any, from: Date, to: Date, platform?: string, day?: string, miiTu: Date | null = null) {
    // totals + byDay theo BỘ LỌC SÀN (để tổng/phân trang khớp danh sách đang xem);
    // byPlatform CỐ TÌNH không lọc sàn — thẻ "THEO SÀN" + dropdown vẫn liệt kê đủ sàn.
    const params: any[] = [DELIVERED_STATUSES, from, to, RETURN_STATUSES]
    let platFilter = ''
    if (platform) {
        params.push(platform.toLowerCase())
        platFilter = ` AND LOWER(COALESCE(o.platform,'')) = $${params.length}`
    }
    // Lọc 1 NGÀY cũng phải áp vào thống kê, nếu không "tổng chờ xuất" là của cả
    // khoảng → FE hiện thừa trang, trang 2 trở đi rỗng.
    if (day) {
        params.push(day)
        platFilter += ` AND (COALESCE(o."deliveredAt", o."createdAt") AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Ho_Chi_Minh')::date = $${params.length}::date`
    }
    // TUẦN TỰ, không Promise.all: mỗi truy vấn ôm 1 kết nối, chạy song song là
    // MỘT lần tải trang ngốn 3-4 kết nối — pool per-store nhỏ, đụng cron dọn dẹp
    // là cạn pool → 500 (đã sập thật 29/07). Tuần tự chỉ chậm thêm ~200ms.
    const bt = await bieuThucHangDoi(prisma)
    const tu = queueFrom(miiTu, bt.tuXuatMii, bt.noiDon)
    const totals = await prisma.$queryRawUnsafe(
        `SELECT COUNT(*)::int AS n, COALESCE(SUM(${bt.tien}),0)::float8 AS amount,
                COUNT(*) FILTER (WHERE ${bt.traHang})::int AS returns
         ${tu}${platFilter}`, ...params)
    // LƯU Ý: query này không dùng $4 — truyền thừa tham số là Postgres từ chối
    const byPlatform = await prisma.$queryRawUnsafe(
        `SELECT COALESCE(o.platform,'?') AS platform, COUNT(*)::int AS n, COALESCE(SUM(${bt.tien}),0)::float8 AS amount
         ${tu} GROUP BY 1 ORDER BY 2 DESC`, DELIVERED_STATUSES, from, to)
    const byDay = await prisma.$queryRawUnsafe(
        `SELECT to_char((COALESCE(o."deliveredAt", o."createdAt") AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS day,
                COUNT(*)::int AS n, COALESCE(SUM(${bt.tien}),0)::float8 AS amount,
                COUNT(*) FILTER (WHERE ${bt.traHang})::int AS returns
         ${tu}${platFilter} GROUP BY 1 ORDER BY 1 DESC`, ...params)
    return { totals: (totals as any[])[0] || { n: 0, amount: 0, returns: 0 }, byPlatform, byDay }
}

export interface NgayMiiChoXuat {
    ngay: string
    /** Đơn chưa có hoá đơn, không vướng trả hàng, không chờ duyệt — gồm cả đơn chưa lên bảng đối soát. */
    phieu: number
    tien: number
    /** Trong `phieu`: đơn ĐÃ có đơn giá ở bảng đối soát — phần này mới tự xuất được. */
    doiSoat: number
    tienDoiSoat: number
    chuaBietTien: number
    /** Khách xin hoá đơn mang tên mình, chờ người duyệt thông tin — không tự xuất, KHÔNG nằm trong `phieu`. */
    choDuyet: number
    traHang: number
}

/** Đơn Shopee MII đã giao mà chưa có hoá đơn, gom theo NGÀY GIAO (giờ VN), tiền theo số sẽ ghi trên hoá đơn — để chủ shop chọn mốc bật
 *  tự xuất và biết trước sẽ ra bao nhiêu tờ. Đếm MỌI đơn, kể cả khi công tắc đang tắt và đơn chưa lên bảng đối soát. Chỉ đọc. */
export async function miiChoXuatTheoNgay(prisma: any, den: Date = new Date()): Promise<NgayMiiChoXuat[]> {
    const tu = new Date(0)
    const bt = await bieuThucHangDoi(prisma)
    const tinh = `NOT ${bt.traHang} AND NOT ${bt.choDuyet}`
    return prisma.$queryRawUnsafe(
        `SELECT to_char((COALESCE(o."deliveredAt", o."createdAt") AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD') AS ngay,
                COUNT(*) FILTER (WHERE ${tinh})::int AS phieu,
                COALESCE(SUM(${bt.tien}) FILTER (WHERE ${tinh}),0)::float8 AS tien,
                COUNT(*) FILTER (WHERE ${tinh} AND ${bt.doiSoat} IS NOT NULL)::int AS "doiSoat",
                COALESCE(SUM(${bt.doiSoat}) FILTER (WHERE ${tinh}),0)::float8 AS "tienDoiSoat",
                COUNT(*) FILTER (WHERE ${bt.tien} IS NULL)::int AS "chuaBietTien",
                COUNT(*) FILTER (WHERE NOT ${bt.traHang} AND ${bt.choDuyet})::int AS "choDuyet",
                COUNT(*) FILTER (WHERE ${bt.traHang})::int AS "traHang"
         ${queueFrom(tu, null, NOI_DON)} AND ${LA_MII} GROUP BY 1 ORDER BY 1`, DELIVERED_STATUSES, tu, den, RETURN_STATUSES)
}

/** Cộng các ngày giao từ `tu` ('YYYY-MM-DD') trở đi — cùng phép cộng với khung «Tự xuất cho đơn Shopee MII» trên web. */
export function congNgayMii(ds: NgayMiiChoXuat[], tu: string) {
    const cong = ds.filter(d => d.ngay >= tu).reduce((s, d) => ({
        soDon: s.soDon + Number(d.doiSoat), tongTien: s.tongTien + Number(d.tienDoiSoat),
        chuaCoGia: s.chuaCoGia + Number(d.phieu) - Number(d.doiSoat), choDuyet: s.choDuyet + Number(d.choDuyet), traHang: s.traHang + Number(d.traHang),
    }), { soDon: 0, tongTien: 0, chuaCoGia: 0, choDuyet: 0, traHang: 0 })
    // Số đem đi hỏi chủ shop và so lại lúc bật là SỐ ĐỒNG — phần lẻ do cộng số thực không được làm con số đã gật thành «khác»
    return { ...cong, tongTien: Math.round(cong.tongTien) }
}

/** Công tắc tự xuất của đơn MII + đơn chờ hoá đơn theo ngày giao + bảng đối soát (nguồn đơn giá). Chỉ đọc. */
export async function tinhTrangTuXuatMii(prisma: any) {
    const moc = mocTuXuatMii(parseConfigExtra(await getActiveConfig(prisma, { nemLoi: true })))
    const ngay = await miiChoXuatTheoNgay(prisma)
    const { tomTatDoiSoat } = await import('../services/doiSoatMii')
    return { bat: !!moc, tu: moc ? moc.toISOString() : null, ngay, doiSoat: await tomTatDoiSoat(prisma) }
}

/** 0h giờ VN của ngày bắt đầu tự xuất ('YYYY-MM-DD'); sai khuôn hoặc chưa tới ⇒ null. */
export function mocTuNgayVN(ngay: string): Date | null {
    const d = /^\d{4}-\d{2}-\d{2}$/.test(ngay) ? new Date(`${ngay}T00:00:00+07:00`) : null
    return d && !Number.isNaN(d.getTime()) && d.getTime() <= Date.now() ? d : null
}

/** Bật (từ mốc giao hàng `moc`) hoặc tắt (null) tự xuất của đơn MII. Công tắc RIÊNG, không đụng công tắc của đơn sàn khác. */
export async function datTuXuatMii(prisma: any, moc: Date | null): Promise<{ autoIssueMii: boolean; autoIssueMiiSince: string | null } | null> {
    const config = await getActiveConfig(prisma, { nemLoi: true })
    if (!config) return null
    const extra = parseConfigExtra(config)
    extra.autoIssueMii = !!moc
    if (moc) extra.autoIssueMiiSince = moc.toISOString()
    await prisma.eInvoiceConfig.update({ where: { id: config.id }, data: { extra: JSON.stringify(extra) } })
    return { autoIssueMii: !!moc, autoIssueMiiSince: moc ? moc.toISOString() : null }
}

/** Nếu tự xuất của đơn MII bật từ `moc` thì LƯỢT ĐÊM KẾ TIẾP ra những tờ nào — lượt đêm trên giấy, CHỈ ĐỌC. Đơn sàn khác đứng chung
 *  hàng và trừ chung tồn kho thuế, nên đơn MII đủ tồn khi đứng một mình vẫn có thể phải chờ. null = chưa cấu hình nhà cung cấp. */
export async function xemTruocTuXuatMii(prisma: any, moc: Date, now: Date = new Date()) {
    const config = await getActiveConfig(prisma, { nemLoi: true })
    if (!config) return null
    const { luot, dong } = await luotDemTrenGiay(prisma, { ...parseConfigExtra(config), autoIssueMii: true, autoIssueMiiSince: moc.toISOString() }, now)
    // Phiếu khách đã gửi thông tin mà CHƯA lên bảng đối soát đứng sẵn trong hàng, nhưng đường xuất sẽ chừa lại — không tính là ra hoá đơn
    const mii = luot.ketQua.filter(k => laPhieuMii(k.receiptNumber) && !dong.get(k.id)?.choDoiSoat)
    const gop = (loai: string) => {
        const ds = mii.filter(k => k.ketQua === loai)
        return { soDon: ds.length, tien: ds.reduce((s, k) => s + (Number(dong.get(k.id)?.total) || 0), 0) }
    }
    return {
        raHoaDon: gop('qua'),
        thieuChungTu: { ...gop('chan'), ma: gomMaChan(mii, luot.phieu, luot.tonSau).map(m => ({ sku: m.sku, soDon: m.soPhieu })) },
        /** Đơn sàn khác cùng ra lượt đó. */
        sanKhac: luot.ketQua.filter(k => k.ketQua === 'qua' && !laPhieuMii(k.receiptNumber)).length,
        /** Phiếu mọi sàn chưa được xét vì lượt đủ trần gọi nhà cung cấp — đêm sau tiếp. */
        chuaToiLuot: luot.soChuaToiLuot,
    }
}

// GET /einvoice/queue — hàng đợi + thống kê (tổng/theo sàn/theo ngày) + phân trang.
// ?days=30&page=1&pageSize=50&day=YYYY-MM-DD (lọc 1 ngày — chế độ Gom theo ngày)
router.get('/queue', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const days = Math.min(Number(req.query.days) || 30, 90)
        const page = Math.max(1, Number(req.query.page) || 1)
        const pageSize = Math.min(Math.max(1, Number(req.query.pageSize) || 50), 100)
        const day = req.query.day ? String(req.query.day) : undefined
        const month = req.query.month ? String(req.query.month) : undefined // "YYYY-MM"
        const config = await getActiveConfig(prisma)
        const extra = parseConfigExtra(config)
        // Có mốc neo (thời điểm bật auto) → chỉ tính đơn giao TỪ mốc đó; hoá đơn
        // quá khứ trước khi bật bị bỏ qua theo yêu cầu.
        const anchor = extra.autoIssueSince ? new Date(extra.autoIssueSince) : null
        let from: Date, to: Date
        const monthOk = !!month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)
        if (monthOk) {
            // Lọc theo THÁNG (giờ VN): bỏ qua neo/days để soi/​xuất bù cả tháng.
            const [y, m] = String(month).split('-').map(Number)
            const nextM = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`
            from = new Date(`${month}-01T00:00:00+07:00`)
            to = new Date(new Date(`${nextM}-01T00:00:00+07:00`).getTime() - 1)
        } else {
            from = anchor || new Date(Date.now() - days * 86400_000)
            to = new Date()
        }
        const platform = req.query.platform ? String(req.query.platform).toLowerCase() : undefined
        // Đơn Shopee MII: công tắc tắt ⇒ chỉ phiếu khách đã gửi thông tin HĐ. Lọc theo THÁNG bỏ qua mốc, như đơn sàn khác.
        const mocMii = mocTuXuatMii(extra)
        const miiTu = mocMii && monthOk ? from : mocMii
        // Tuần tự (xem ghi chú trong invoiceQueueStats): giảm số kết nối một trang
        // ngốn từ ~4 xuống 1
        const rows = await findInvoiceQueue(prisma, { from, to, limit: pageSize, offset: (page - 1) * pageSize, day, platform, miiTu })
        const stats = await invoiceQueueStats(prisma, from, to, platform, day, miiTu)
        res.json({
            success: true,
            data: {
                autoIssueOnDelivery: !!extra.autoIssueOnDelivery,
                autoIssueSince: extra.autoIssueSince || null,
                autoIssueMii: !!mocMii,
                autoIssueMiiSince: mocMii ? mocMii.toISOString() : null,
                providerConfigured: !!config,
                pending: stats.totals.n,
                page, pageSize,
                stats,
                items: rows,
            },
        })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /einvoice/ma-chan-hoa-don — «MÃ ĐANG CHẶN HOÁ ĐƠN»: mã hàng còn thiếu chứng từ đầu vào khiến
// lượt tự xuất 20:30 chặn phiếu, xem được bất cứ lúc nào (maChanHoaDon — cùng luật với cron).
// CHỈ ĐỌC: không xuất, không ghi, KHÔNG gọi ensureTables (CREATE TABLE/ALTER). Quyền y như
// GET /queue (einvoiceAuth). Đọc hỏng ⇒ 500, không bao giờ trả "0 mã" giả.
router.get('/ma-chan-hoa-don', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        const kq = await maChanHoaDon(req.storePrisma! as any)
        // Kết quả từng phiếu chỉ để bộ soát đối chiếu — không gửi xuống trình duyệt.
        const data: Partial<KetQuaMaChanHoaDon> = { ...kq }
        delete data.phieu
        res.json({ success: true, data })
    } catch (err: any) {
        console.error('[ma-chan-hoa-don]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err, 'Không đọc được dữ liệu để xét mã đang chặn hoá đơn') })
    }
})

// GET /einvoice/queue/receipt/:txId — chi tiết phiếu trước khi xuất HĐ:
// dòng hàng + thông tin người mua + CẢNH BÁO thiếu MST/địa chỉ.
router.get('/queue/receipt/:txId', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const phieu = await prisma.transaction.findUnique({
            where: { id: String(req.params.txId) },
            // bundleId + unitConversions: cần để BUNG COMBO đúng như lúc xuất HĐ
            include: { items: { include: { product: { include: { unitConversions: true } } } }, customer: true },
        })
        if (!phieu) { res.status(404).json({ success: false, error: 'Không tìm thấy phiếu' }); return }
        const warnings: string[] = []
        /* ĐƠN SHOPEE MII: hiện đúng nội dung sẽ lên hoá đơn — giá khách trả, KHÔNG khách S-Retail (màn này điền sẵn ô người mua từ
         * đây, để nguyên là xuất hoá đơn cho S-Retail). Chưa xuất được thì nói lý do và không đưa số tiền trên phiếu ra. */
        let tx: any = phieu
        // mii: web dựa vào đây để ghi «giá theo bảng đối soát» và hỏi lại trước khi xuất đơn chưa lên bảng
        let mii: { nguonGia: string | null; chuaDoiSoat: boolean } | null = null
        if (await phieuThuocDonMii(prisma, phieu.receiptNumber)) {
            const doc = await docHoaDonMii(prisma, snTuPhieuMii(phieu.receiptNumber), phieu)
            mii = { nguonGia: doc.nguonGia, chuaDoiSoat: doc.chuaDoiSoat && !!doc.gia }
            const doi = doc.gia ? phieuTheoGiaKhach<any>(phieu, doc.gia) : null
            for (const l of doi?.loi ? [...doc.loi, doi.loi] : doc.loi) warnings.push(`Đơn Shopee MII chưa xuất được hoá đơn: ${l}`)
            if (doc.lechVoiDon !== null) {
                warnings.push(`Bảng đối soát ghi ${doc.khachTra?.toLocaleString('vi-VN')}đ, đơn ghi người mua trả ${doc.lechVoiDon.toLocaleString('vi-VN')}đ — hoá đơn theo bảng đối soát`)
            }
            tx = doi?.phieu ?? {
                ...phieu, customer: null, customerName: '', customerPhone: null, total: doc.khachTra, subtotal: doc.khachTra, discount: 0,
                items: (phieu.items || []).map((i: any) => ({ ...i, unitPrice: null, lineTotal: null })),
            }
        }
        // Xem trước phải khớp HOÁ ĐƠN THẬT: bung combo rồi mới kiểm tồn kho thuế
        // và liệt kê dòng hàng, nếu không drawer báo "thiếu CB3L" (mã combo ảo)
        // trong khi thực tế cần kiểm các thành phần.
        const items = await expandComboItems(prisma, tx.items || [])
        const khHd = hoaDonCuaKhach(tx.customer)   // trường xuất HĐ của khách trước, liên hệ chung sau
        // Cùng thứ tự với lúc xuất (issueInvoiceForTransaction): thông tin khách khai trên phiếu trước, hồ sơ khách sau
        let vbi: any = null
        try { vbi = tx.vatBuyerInfo ? JSON.parse(tx.vatBuyerInfo) : null } catch { }
        const diaChi = vbi?.address || khHd.diaChi
        if (!vbi?.taxCode && !khHd.mst) warnings.push('Người mua chưa có MÃ SỐ THUẾ — hoá đơn sẽ xuất dạng khách lẻ (không khấu trừ được)')
        if (!diaChi && !tx.customerPhone) warnings.push('Thiếu địa chỉ & SĐT người mua')
        else if (!diaChi) warnings.push('Thiếu địa chỉ người mua')
        // Phiếu đang có tờ VNPT chưa phát hành xong: nói tờ đó. Bấm xuất chỉ là hỏi lại nó, không xét tồn
        const treo = await prisma.eInvoice.findFirst({ where: { transactionId: phieu.id, invoiceType: 'SALE', ...TO_TREO }, orderBy: { createdAt: 'desc' } })
        if (treo) warnings.unshift(String(treo.errorMessage || `Hoá đơn số ${treo.invoiceNumber} chưa phát hành xong ở VNPT`))
        // Đủ tồn kho thuế mới xuất được HĐ — báo trước ngay trong drawer
        try {
            const shortages = treo ? [] : await taxStockShortages(prisma, items)
            for (const s of shortages.slice(0, 5)) {
                warnings.push(`THIẾU TỒN KHO THUẾ: ${s.sku} thiếu ${s.thieu} — nhập chứng từ đầu vào trước, nếu không sẽ KHÔNG xuất được HĐ`)
            }
        } catch { /* bảng chưa có ở schema cũ — bỏ qua cảnh báo */ }
        res.json({
            success: true,
            data: {
                receiptNumber: tx.receiptNumber,
                customerName: khHd.ten || tx.customerName || 'Khách lẻ',
                customerPhone: tx.customerPhone || khHd.sdt || '',
                buyerTaxCode: khHd.mst,
                buyerAddress: khHd.diaChi,
                buyerCompanyName: khHd.tenDonVi || null,
                buyerEmail: khHd.email || null,
                buyerIdNo: khHd.cccd || null,
                total: tx.total, subtotal: tx.subtotal, discount: tx.discount,
                transactionDate: tx.transactionDate || tx.createdAt,
                vatBuyerInfo: vbi, // {name,taxCode,address,email} khách yêu cầu HĐ
                vatStatus: tx.vatStatus, vatInvoiceNumber: tx.vatInvoiceNumber,
                items: items.map((i: any) => ({
                    name: i.product?.name || i.productName, sku: i.sku,
                    unit: i.product?.baseUnit || 'cái',
                    quantity: i.quantity, unitPrice: i.unitPrice, lineTotal: i.lineTotal,
                    tuCombo: i._tuCombo || null, // hiện "(từ combo X)" cho dễ hiểu
                })),
                warnings,
                mii,
            },
        })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// PUT /einvoice/queue/receipt/:txId/buyer — gắn thông tin xuất HĐ khách yêu cầu
// (MST/tên/địa chỉ/email). Có thông tin này thì cron 20:30 TỰ XUẤT khi đơn giao
// xong (kể cả khi auto toàn cục tắt) + tự gửi email hoá đơn cho khách.
// Gửi body toàn trường rỗng = gỡ yêu cầu.
router.put('/queue/receipt/:txId/buyer', einvoiceAuth, requirePermission('einvoice.create', 'einvoice.issue'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const txId = String(req.params.txId)
        const b = req.body || {}
        const s = (v: any) => (v === undefined || v === null ? '' : String(v).trim())
        // nationalId: CCCD người mua cho HĐ cá nhân (Shopee national_id hoặc gõ tay)
        const info = { name: s(b.name), taxCode: s(b.taxCode), address: s(b.address), email: s(b.email), nationalId: s(b.nationalId) }
        if (info.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(info.email)) {
            res.status(400).json({ success: false, error: 'Email không hợp lệ' }); return
        }
        const has = info.name || info.taxCode || info.address || info.email || info.nationalId
        const tx = await prisma.transaction.update({
            where: { id: txId },
            data: { vatBuyerInfo: has ? JSON.stringify(info) : null },
            select: { id: true, vatBuyerInfo: true },
        })
        res.json({ success: true, data: { id: tx.id, vatBuyerInfo: has ? info : null } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ─── Thông tin xuất HĐ theo MÃ ĐƠN SÀN ──────────────────────────────────────
// Khách nhắn xin hoá đơn thì nhân viên đang đứng ở trang ĐƠN HÀNG ONLINE, tay
// cầm mã đơn — không phải tab hàng đợi xuất HĐ với txId. Cho đọc/ghi thẳng theo
// orderNumber; Transaction của đơn sàn có receiptNumber = 'ONLINE-' + orderNumber.
router.get('/buyer/by-order/:orderNumber', einvoiceAuth, requirePermission('einvoice.view', 'online_orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const tx = await timTxTheoMaDon(prisma, String(req.params.orderNumber))
        if (!tx) {
            res.status(404).json({ success: false, error: 'Đơn chưa có phiếu bán trong hệ thống (chưa đồng bộ xong)' })
            return
        }
        // Phiếu của đơn Shopee MII ghi giá S-Retail mua ⇒ trả số khách trả (số sẽ lên hoá đơn); chưa biết ⇒ null
        const total = await phieuThuocDonMii(prisma, tx.receiptNumber)
            ? (await docHoaDonMii(prisma, snTuPhieuMii(tx.receiptNumber), null)).khachTra : tx.total
        let info: any = null
        try { info = tx.vatBuyerInfo ? JSON.parse(tx.vatBuyerInfo) : null } catch { }
        // Đã có hoá đơn phát hành chưa — có rồi thì thông tin mới chỉ dùng được
        // cho hoá đơn THAY THẾ, phải nói rõ để nhân viên khỏi chờ auto vô ích.
        const issued = await prisma.eInvoice.findFirst({
            where: { transactionId: tx.id, status: { in: ['ISSUING', 'issued', 'SIGNED', 'SENT'] } },
            select: { id: true, invoiceNumber: true, invoiceSymbol: true, status: true },
            orderBy: { createdAt: 'desc' },
        }).catch(() => null)
        res.json({
            success: true,
            data: { txId: tx.id, receiptNumber: tx.receiptNumber, total, vatBuyerInfo: info, issuedInvoice: issued },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// Cùng luật ghi với PUT /queue/receipt/:txId/buyer (email hợp lệ, toàn trường
// rỗng = gỡ yêu cầu) — chỉ khác cách tìm phiếu.
router.put('/buyer/by-order/:orderNumber', einvoiceAuth, requirePermission('einvoice.create', 'einvoice.issue', 'online_orders.update_status'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const tx = await timTxTheoMaDon(prisma, String(req.params.orderNumber))
        if (!tx) {
            res.status(404).json({ success: false, error: 'Đơn chưa có phiếu bán trong hệ thống (chưa đồng bộ xong)' })
            return
        }
        const b = req.body || {}
        const sv = (v: any) => (v === undefined || v === null ? '' : String(v).trim())
        const info = { name: sv(b.name), taxCode: sv(b.taxCode), address: sv(b.address), email: sv(b.email), nationalId: sv(b.nationalId) }
        if (info.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(info.email)) {
            res.status(400).json({ success: false, error: 'Email không hợp lệ' })
            return
        }
        if (info.nationalId && !/^\d{9,12}$/.test(info.nationalId)) {
            res.status(400).json({ success: false, error: 'CCCD phải là 9–12 chữ số' })
            return
        }
        const has = info.name || info.taxCode || info.address || info.email || info.nationalId
        const saved = await prisma.transaction.update({
            where: { id: tx.id },
            data: { vatBuyerInfo: has ? JSON.stringify(info) : null },
            select: { id: true, vatBuyerInfo: true },
        })
        res.json({ success: true, data: { txId: saved.id, vatBuyerInfo: has ? info : null } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

/** Phiếu trả TÍNH là đã trả thật: sàn 'approved'/'refunded' (+ 'processing' cũ), trả ở quầy 'completed'
 *  (transactions /:id/return), nhập tay + KiotViet 'refunded'. 'pending' (chờ sàn duyệt) / 'rejected' / 'cancelled' thì chưa.
 *  TikTok 'approved' cũng chưa (sqlTiktokChuaHoan): sàn mới nhận yêu cầu, khách chưa được hoàn đồng nào. */
const TRANG_THAI_PHIEU_TRA_DA_TRA = `'approved','refunded','processing','completed'`

/** Hoá đơn còn không quá chừng này (đồng) thì coi như đã giảm hết: phần lẻ do làm tròn từng dòng, từng tờ. */
export const LE_LAM_TRON = 1_000

/** Tách ghi chú, lý do thành từng từ để tìm đúng mã phiếu trả (RT-1 không được khớp RT-10). Viết kiểu chạy được cả ở Postgres lẫn JavaScript. */
const TACH_TU = '[\\s,;:()"]+|[.]+(?=\\s|$)'

/** "HH:mm dd/MM/yyyy" giờ VN (dấu huỷ trên ghi chú phiếu — lib/nguonPhieu docDauHuy) → Date. Hỏng ⇒ null. */
function lucTuDauHuy(s: string | null | undefined): Date | null {
    const m = /^(\d{2}):(\d{2}) (\d{2})\/(\d{2})\/(\d{4})$/.exec(String(s || '').trim())
    if (!m) return null
    const d = new Date(Date.UTC(+m[5], +m[4] - 1, +m[3], +m[1] - 7, +m[2]))
    return isNaN(d.getTime()) ? null : d
}

/** VÌ SAO phiếu bán bị huỷ — đọc dấu các đường huỷ để lại trên ghi chú phiếu:
 *  PUT /transactions/:id/void `[Huỷ HH:mm dd/MM/yyyy — Tên: lý do]` · sửa phiếu `[Cập nhật] → <số mới>` ·
 *  services/daoPhieuDonHoanTien `[Đảo do sàn hoàn tiền] yyyy-MM-dd: …` · S-Retail (miiShopee) · onlineOrderReversal /
 *  KiotViet huỷ thì KHÔNG để dấu ⇒ chỉ phân được đơn sàn (số ONLINE-) với phần còn lại. */
function nguyenNhanPhieuHuy(notes: string | null | undefined, soPhieu: string) {
    const ghiChu = String(notes || '')
    const dau = docDauHuy(ghiChu)
    if (dau) {
        return { cach: 'huy_tay', luc: lucTuDauHuy(dau.luc), nguoi: dau.nguoi || null, lyDo: dau.lyDo || null, suaThanh: null as string | null,
            nhan: `Phiếu bán đã huỷ${dau.lyDo ? ` (${dau.lyDo})` : ''}` }
    }
    const sua = soPhieuSuaThanh(ghiChu)
    if (sua) return { cach: 'sua_phieu', luc: null as Date | null, nguoi: null, lyDo: null, suaThanh: sua, nhan: `Phiếu đã sửa thành ${sua}` }
    const viTri = ghiChu.lastIndexOf(DAU_DAO_HOAN_TIEN)
    if (viTri >= 0) {
        const ngay = /^\s*(\d{4}-\d{2}-\d{2})/.exec(ghiChu.slice(viTri + DAU_DAO_HOAN_TIEN.length))
        const luc = ngay ? new Date(`${ngay[1]}T00:00:00+07:00`) : null
        return { cach: 'san_hoan_tien', luc: luc && !isNaN(luc.getTime()) ? luc : null, nguoi: null, lyDo: null, suaThanh: null,
            nhan: 'Sàn đã hoàn tiền toàn bộ — phiếu bán đã đảo' }
    }
    if (ghiChu.includes('S-Retail')) return { cach: 'san_huy', luc: null, nguoi: null, lyDo: null, suaThanh: null, nhan: 'S-Retail báo đơn đã huỷ' }
    if (String(soPhieu || '').startsWith('ONLINE-')) {
        return { cach: 'san_huy', luc: null, nguoi: null, lyDo: null, suaThanh: null, nhan: 'Đơn sàn huỷ / hoàn sau khi đã xuất HĐ — phiếu bán đã huỷ' }
    }
    return { cach: 'khac', luc: null, nguoi: null, lyDo: null, suaThanh: null, nhan: 'Phiếu bán đã huỷ' }
}

/** HOÁ ĐƠN ĐÃ PHÁT HÀNH mà phiếu bán phát sinh trả hàng / hoàn tiền / bị huỷ ⇒ phải lập HĐ điều chỉnh (trả một phần)
 *  hoặc thay thế / huỷ (trả toàn bộ, phiếu đã huỷ). Trang Hoá đơn ĐT › Cần điều chỉnh + AI dùng chung.
 *
 *  BA NGUỒN (03/12/2026 — trước chỉ có trả hàng ĐƠN SÀN, nối qua OnlineOrder ⇒ trả ở quầy và phiếu huỷ là điểm mù,
 *  trong khi PUT /transactions/:id/void hứa phiếu huỷ đã xuất HĐ sẽ hiện ở đây):
 *   - trả hàng đơn sàn: nối qua OnlineOrder như cũ, + dạng 'ONLINE-'||originalInvoice khi đơn gốc đã bị cron dọn;
 *   - trả ở quầy / nhập tay / KiotViet: nối thẳng phiếu bán (transactionId, hoặc originalInvoice = số phiếu);
 *   - phiếu bán ĐÃ HUỶ (kể cả huỷ vì "Cập nhật phiếu") mà hoá đơn vẫn hiệu lực ⇒ cả hoá đơn phải thay thế / huỷ.
 *  Mỗi cách nối là MỘT phép bằng, gộp UNION ALL — một điều kiện OR dài buộc Postgres duyệt chéo hai bảng.
 *  Một cặp (hoá đơn, phiếu trả) khớp nhiều cách nối ⇒ gộp lại một dòng.
 *
 *  XÉT TỪNG PHIẾU TRẢ, không xét «hoá đơn đã điều chỉnh hay chưa» (29/12/2026): một hoá đơn được điều chỉnh nhiều lần, mỗi lần khách trả là một tờ. Trước
 *  đây lọc adjustedByInvoiceId IS NULL nên khách trả lần hai thì không ai nhắc, còn tờ điều chỉnh (chưa bị tờ nào điều chỉnh) lại hiện lên như hoá đơn bán.
 *
 *  ĐỀ XUẤT luôn là ĐIỀU CHỈNH GIẢM (03/12/2026): "Thay thế" của hệ thống phát hành lại Y NGUYÊN dòng hàng cũ (làm ra để
 *  sửa thông tin người mua — POST /:id/replace chép dòng gốc khi không gửi items) ⇒ không làm giảm doanh thu đã kê khai.
 *  Trả toàn bộ / phiếu đã huỷ ⇒ điều chỉnh giảm TOÀN BỘ (traToanBo); phiếu huỷ không có phiếu trả ⇒ dựng dòng từ chính
 *  HĐ gốc (GET /:id/adjust-preview?toanBo=1). Quy định không cho huỷ HĐ đã phát hành (xem POST /:id/adjust).
 *
 *  `chiMa` (31/12/2026, tờ khai GTGT và bảng kê bán ra — lib/hangTraVaHoaDon): chỉ xét các phiếu trả này, không kèm phiếu huỷ.
 *  `chiBan` (01/01/2027, chứng từ đi kèm phiếu trả — lib/chungTuPhieuTra): chỉ xét hoá đơn của các phiếu bán này, CÓ kèm phiếu huỷ. */
export async function hoaDonCanDieuChinh(prisma: any, chiMa?: string[], chiBan?: string[]) {
    // Một phiếu bán có thể có vài phiếu trả, trần cắt mất dòng thì phiếu đang chờ hiện thành đã xong
    const TRAN = Math.max(300, chiMa?.length ?? 0, (chiBan?.length ?? 0) * 10)
    const chiHoi = chiMa ?? chiBan
    const COT_HD = `e.id, e."invoiceNumber", e."invoiceSymbol", e."invoiceDate", e.status,
               e."totalAmount", e."buyerName", e."transactionId", e."replacedByInvoiceId",
               e.notes, e."createdAt" AS "issuedAt",
               t."receiptNumber", t.total AS "txTotal", t.status AS "txStatus",
               o.status AS "orderStatus", o.platform, da.tien AS "daDieuChinh"`
    // Các tờ điều chỉnh đã lập cho hoá đơn e
    const TO_DA_LAP = `"EInvoice" dc
            WHERE dc."transactionId" = e."transactionId" AND dc."adjustsInvoiceId" = e.id
              AND dc."invoiceType" = 'ADJUSTMENT' AND dc.status IN ('issued','SENT') AND NOT ${LA_BAN_GHI_LAP('dc')}`
    const TU = `FROM "EInvoice" e
        JOIN "Transaction" t ON t.id = e."transactionId"
        LEFT JOIN "OnlineOrder" o ON ('ONLINE-' || o."orderNumber") = t."receiptNumber"
        CROSS JOIN LATERAL (SELECT COALESCE(SUM(ABS(dc."totalAmount")), 0)::float8 AS tien FROM ${TO_DA_LAP}) da`
    // Tờ điều chỉnh không phải hoá đơn cần điều chỉnh. Hoá đơn bán đã giảm hết thì thôi; mới giảm một phần thì còn phải xét.
    const CON_HIEU_LUC = `e.status IN ('SENT','issued','SIGNED')
          AND e."invoiceType" <> 'ADJUSTMENT'
          AND e."replacedByInvoiceId" IS NULL
          AND (da.tien = 0 OR COALESCE(NULLIF(e."totalAmount", 0), t.total) - da.tien > ${LE_LAM_TRON})`
    /* Phiếu trả ro đã có tờ điều chỉnh riêng chưa. Tờ nào không ghi mã phiếu trả nào (người lập sửa lý do) thì tính cho mọi phiếu trả có TRƯỚC nó: nhắc lại
     * một phiếu đã xong là mời lập thừa một tờ thật. Phiếu trả SAU tờ đó thì chắc chắn chưa có. */
    const TU_GHI_CHU = `regexp_split_to_array(COALESCE(dc.notes, ''), '${TACH_TU}')`
    const CHUA_CO_TO = `NOT EXISTS (SELECT 1 FROM ${TO_DA_LAP}
              AND (dc."adjustReturnCode" = ro.code OR (dc."adjustReturnCode" IS NULL AND (ro.code = ANY(${TU_GHI_CHU})
                   OR (dc."createdAt" >= ro."createdAt" AND NOT EXISTS (SELECT 1 FROM "ReturnOrder" khac WHERE khac.code = ANY(${TU_GHI_CHU})))))))`
    const CUA_BAN = !chiMa && chiBan ? '\n          AND e."transactionId" = ANY($1::text[])' : ''
    // Giá trị hàng trả = totalRefund (trả ở quầy ghi refundAmount = tiền mặt THỰC chi — trừ vào nợ thì 0đ, mà hoá
    // đơn vẫn phải giảm đủ giá trị hàng); sàn / nhập tay ghi hai cột bằng nhau.
    const tra = (noi: string) => `(
        SELECT ${COT_HD}, 'tra'::text AS "nguonDong", NULL::text AS "txNotes",
               ro.id AS "returnId", ro.code AS "returnCode", ro.status AS "returnStatus",
               COALESCE(NULLIF(ro."totalRefund", 0), ro."refundAmount") AS "refundAmount",
               ro."createdAt" AS "returnDate",
               ro."channelId" AS "returnChannelId", ro."refundMethod" AS "returnRefundMethod", ro.reason AS "returnReason",
               (SELECT COUNT(*)::int FROM "ReturnItem" ri WHERE ri."returnOrderId" = ro.id) AS "returnItemCount"
        ${TU}
        JOIN "ReturnOrder" ro ON ${noi}
        WHERE ${CON_HIEU_LUC}
          AND LOWER(ro.status) IN (${TRANG_THAI_PHIEU_TRA_DA_TRA}) AND NOT ${sqlTiktokChuaHoan('ro')}
          AND ${CHUA_CO_TO}${chiMa ? '\n          AND ro.code = ANY($1::text[])' : ''}${CUA_BAN}
        ORDER BY ro."createdAt" DESC
        LIMIT ${TRAN})`
    const huy = `(
        SELECT ${COT_HD}, 'huy'::text AS "nguonDong", t.notes AS "txNotes",
               NULL::text AS "returnId", NULL::text AS "returnCode", NULL::text AS "returnStatus",
               t.total AS "refundAmount", NULL::timestamp(3) AS "returnDate",
               NULL::text AS "returnChannelId", NULL::text AS "returnRefundMethod", NULL::text AS "returnReason",
               0 AS "returnItemCount"
        ${TU}
        WHERE ${CON_HIEU_LUC}
          AND t.status = 'voided'${CUA_BAN}
        ORDER BY t."createdAt" DESC
        LIMIT ${TRAN})`
    const rows: any[] = await prisma.$queryRawUnsafe([
        // Đơn sàn — chịu cả 2 dạng originalInvoice: 'TIK-5852…' (tìm được đơn lúc sync) LẪN '5852…' thô (không tìm
        // được → lưu orderSn trần). Nếu chỉ nối dạng có prefix thì 11 phiếu trả mồ côi thành ĐIỂM MÙ.
        tra(`(ro."originalInvoice" = o."orderNumber" OR o."orderNumber" LIKE '%-' || ro."originalInvoice")`),
        tra(`('ONLINE-' || ro."originalInvoice") = t."receiptNumber"`),   // đơn gốc đã bị cron dọn (o NULL)
        tra(`ro."transactionId" = t.id`),                                // trả ở quầy / KiotViet
        tra(`ro."originalInvoice" = t."receiptNumber"`),                 // nhập tay theo số phiếu
        ...(chiMa ? [] : [huy]),
    ].join('\n        UNION ALL\n'), ...(chiHoi ? [chiHoi] : []))

    // Phiếu đã huỷ ⇒ CẢ hoá đơn phải thay thế / huỷ: một dòng là đủ, bỏ các dòng trả hàng của cùng hoá đơn.
    const hdPhieuHuy = new Set(rows.filter(r => r.nguonDong === 'huy').map(r => String(r.id)))
    const gop = new Map<string, any>()
    for (const r of rows) {
        const laHuy = r.nguonDong === 'huy'
        if (!laHuy && hdPhieuHuy.has(String(r.id))) continue
        const k = `${r.id}|${laHuy ? 'huy' : (r.returnId ?? r.returnCode)}`
        const cu = gop.get(k)
        if (!cu || (!cu.platform && r.platform)) gop.set(k, r)
    }

    const list = [...gop.values()].map(r => {
        const { nguonDong, txNotes, returnChannelId, returnRefundMethod, returnReason, ...giu } = r
        const total = Number(r.totalAmount) || Number(r.txTotal) || 0
        const daDieuChinh = Number(r.daDieuChinh) || 0
        const tien = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`
        if (nguonDong === 'huy') {
            const vi = nguyenNhanPhieuHuy(txNotes, r.receiptNumber)
            const giam = daDieuChinh ? `GIẢM nốt ${tien(total - daDieuChinh)} (trước đó đã giảm ${tien(daDieuChinh)})` : ''
            return {
                ...giu,
                loai: vi.cach === 'sua_phieu' ? 'sua_phieu' : 'huy_phieu',
                nguonTra: null,
                cachHuy: vi.cach,
                huyNhan: vi.nhan,
                huyBoi: vi.nguoi,
                huyLyDo: vi.lyDo,
                suaThanh: vi.suaThanh,
                refundAmount: total - daDieuChinh,
                totalAmount: total,
                daDieuChinh,
                returnDate: vi.luc,
                traToanBo: true,
                // Không có phiếu trả để dựng dòng ⇒ điều chỉnh theo CHÍNH các dòng của HĐ gốc
                dieuChinhToanBo: true,
                suggestion: 'adjust',
                suggestionLabel: vi.suaThanh
                    ? `${vi.nhan} → điều chỉnh ${giam || 'giảm TOÀN BỘ hoá đơn này'}, rồi xuất hoá đơn cho phiếu ${vi.suaThanh}`
                    : `${vi.nhan} → lập HĐ ĐIỀU CHỈNH ${giam || 'GIẢM toàn bộ'}`,
            }
        }
        const refund = Number(r.refundAmount) || 0
        // Phiếu giảm giá sau bán (GG-): cùng cần tờ điều chỉnh, nhưng khách giữ nguyên hàng nên không bao giờ là «trả toàn bộ»
        const giamGia = laPhieuGiamGia(r.returnCode)
        // Hoàn ≥ 98% tổng tiền coi như trả TOÀN BỘ; còn lại là trả một phần. Cả hai đều ĐIỀU CHỈNH GIẢM theo
        // dòng hàng của phiếu trả (trả toàn bộ ⇒ giảm hết) — xem ghi chú đầu hàm vì sao không đề xuất thay thế.
        const fullReturn = !giamGia && total > 0 && refund >= total * 0.98
        const laSan = !!r.platform || String(r.receiptNumber || '').startsWith('ONLINE-')
        return {
            ...giu,
            loai: 'tra_hang',
            giamGia,
            nguonTra: laSan ? 'san' : nguonPhieuTra({
                code: r.returnCode, channelId: returnChannelId, refundMethod: returnRefundMethod,
                reason: returnReason, status: r.returnStatus,
            }),
            refundAmount: refund,
            totalAmount: total,
            daDieuChinh,
            traToanBo: fullReturn,
            dieuChinhToanBo: false,
            suggestion: 'adjust',
            suggestionLabel: (giamGia
                ? `Giảm giá sau bán (${refund.toLocaleString('vi-VN')}đ/${total.toLocaleString('vi-VN')}đ), khách giữ nguyên hàng → lập HĐ ĐIỀU CHỈNH giảm tiền`
                : fullReturn
                ? 'Trả toàn bộ → lập HĐ ĐIỀU CHỈNH GIẢM toàn bộ'
                : `Trả một phần (${refund.toLocaleString('vi-VN')}đ/${total.toLocaleString('vi-VN')}đ) → lập HĐ ĐIỀU CHỈNH giảm`)
                + (daDieuChinh ? `. Hoá đơn này đã điều chỉnh giảm ${tien(daDieuChinh)} cho lần trước` : ''),
        }
    })
    // Mới nhất lên đầu; phiếu sửa không có dấu giờ huỷ thì xếp theo ngày phát hành hoá đơn.
    const moc = (r: any) => new Date(r.returnDate || r.issuedAt || 0).getTime() || 0
    list.sort((a, b) => moc(b) - moc(a))
    const cat = list.slice(0, TRAN)
    const traHang = cat.filter(r => r.loai === 'tra_hang')
    const phieuHuy = cat.filter(r => r.loai !== 'tra_hang')
    return {
        items: cat,
        total: cat.length,
        totalRefund: traHang.reduce((s, r) => s + r.refundAmount, 0),
        fullReturns: traHang.filter(r => r.traToanBo).length,
        voidedReceipts: phieuHuy.length,
        voidedAmount: phieuHuy.reduce((s, r) => s + r.refundAmount, 0),
    }
}

// GET /einvoice/needs-adjust — HOÁ ĐƠN ĐÃ PHÁT HÀNH nhưng đơn phát sinh TRẢ
// HÀNG / HOÀN TIỀN → phải lập hoá đơn ĐIỀU CHỈNH (trả một phần) hoặc THAY THẾ /
// huỷ (trả toàn bộ). Chưa xử lý = còn rủi ro kê khai thừa doanh thu với CQT.
// Bỏ qua hoá đơn đã được thay thế (replacedByInvoiceId), phiếu trả đã có tờ điều chỉnh, hoá đơn đã giảm hết.
router.get('/needs-adjust', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        // CHUNG hàm với công cụ AI einvoice_status (routes/mcpTaxTools)
        const kq = await hoaDonCanDieuChinh(prisma)
        // ?debug=1 — soi từng mắt xích nối bảng để phân biệt "thật sự không có"
        // với "nối sai nên luôn ra 0" (ReturnOrder.originalInvoice có thể là
        // orderNumber CÓ prefix hoặc orderSn thô tuỳ lúc sync tìm được đơn hay không).
        if (String(req.query.debug || '') === '1') {
            const one = async (sql: string) => {
                try { const r: any = await prisma.$queryRawUnsafe(sql); return r?.[0]?.n ?? r } catch (e: any) { return `LOI: ${e?.message}` }
            }
            res.json({
                success: true,
                data: {
                    ketQua: kq.total,
                    theoLoai: kq.items.reduce((m: Record<string, number>, r: any) => {
                        const k = r.loai === 'tra_hang' ? `tra_${r.nguonTra || 'khac'}` : r.loai
                        m[k] = (m[k] || 0) + 1
                        return m
                    }, {}),
                    hdPhieuBanDaHuy: await one(`SELECT COUNT(*)::int AS n FROM "EInvoice" e JOIN "Transaction" t ON t.id = e."transactionId" WHERE e.status IN ('SENT','issued','SIGNED') AND t.status = 'voided'`),
                    phieuTraNoiThangPhieuBan: await one(`SELECT COUNT(*)::int AS n FROM "ReturnOrder" ro WHERE EXISTS (SELECT 1 FROM "Transaction" t WHERE t.id = ro."transactionId" OR t."receiptNumber" = ro."originalInvoice")`),
                    hdDaPhatHanh: await one(`SELECT COUNT(*)::int AS n FROM "EInvoice" WHERE status IN ('SENT','issued','SIGNED')`),
                    hdCoGiaoDich: await one(`SELECT COUNT(*)::int AS n FROM "EInvoice" e JOIN "Transaction" t ON t.id = e."transactionId" WHERE e.status IN ('SENT','issued','SIGNED')`),
                    hdNoiDuocDonSan: await one(`SELECT COUNT(*)::int AS n FROM "EInvoice" e JOIN "Transaction" t ON t.id = e."transactionId" JOIN "OnlineOrder" o ON ('ONLINE-' || o."orderNumber") = t."receiptNumber" WHERE e.status IN ('SENT','issued','SIGNED')`),
                    phieuTraTong: await one(`SELECT COUNT(*)::int AS n FROM "ReturnOrder"`),
                    phieuTraNoiDuocDonSan: await one(`SELECT COUNT(*)::int AS n FROM "ReturnOrder" ro JOIN "OnlineOrder" o ON (ro."originalInvoice" = o."orderNumber" OR o."orderNumber" LIKE '%-' || ro."originalInvoice")`),
                    phieuTraKhongNoiDuoc: await one(`SELECT COUNT(*)::int AS n FROM "ReturnOrder" ro WHERE NOT EXISTS (SELECT 1 FROM "OnlineOrder" o WHERE ro."originalInvoice" = o."orderNumber" OR o."orderNumber" LIKE '%-' || ro."originalInvoice")`),
                    mauOriginalInvoice: await one(`SELECT "originalInvoice" AS n FROM "ReturnOrder" ORDER BY "createdAt" DESC LIMIT 5`),
                    mauOrderNumber: await one(`SELECT "orderNumber" AS n FROM "OnlineOrder" ORDER BY "createdAt" DESC LIMIT 5`),
                },
            })
            return
        }
        res.json({ success: true, data: kq })
    } catch (err: any) {
        console.error('[needs-adjust]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

/** Đếm hoá đơn xuất từ phiếu bán (qua hàng đợi) từ mốc `from`: đã gửi CQT / lỗi — tab Lịch sử xuất + AI dùng chung.
 *  TUẦN TỰ (xem ghi chú pool ở /einvoice/queue). */
export async function demXuatHoaDon(prisma: any, from: Date): Promise<{ sent: number; errors: number }> {
    const sent = await prisma.eInvoice.count({ where: { transactionId: { not: null }, createdAt: { gte: from }, status: 'SENT' } })
    const errors = await prisma.eInvoice.count({ where: { transactionId: { not: null }, createdAt: { gte: from }, status: 'ERROR' } })
    return { sent, errors }
}

// GET /einvoice/queue/history — lịch sử xuất qua hàng đợi: SENT/ERROR + đếm.
router.get('/queue/history', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const days = Math.min(Number(req.query.days) || 30, 90)
        const status = String(req.query.status || '') // '', 'SENT', 'ERROR'
        const page = Math.max(1, Number(req.query.page) || 1)
        const pageSize = Math.min(Math.max(1, Number(req.query.pageSize) || 50), 100)
        const from = new Date(Date.now() - days * 86400_000)
        const where: any = {
            transactionId: { not: null },
            createdAt: { gte: from },
            ...(status ? { status } : { status: { in: ['SENT', 'ERROR'] } }),
        }
        // TUẦN TỰ (xem ghi chú pool ở /einvoice/queue) — 4 truy vấn song song ôm
        // 4 kết nối/lượt tải, trùng cron là cạn pool.
        const items = await prisma.eInvoice.findMany({
            where, orderBy: { createdAt: 'desc' },
            skip: (page - 1) * pageSize, take: pageSize,
            select: {
                id: true, transactionId: true, invoiceNumber: true, status: true,
                errorMessage: true, buyerName: true, totalAmount: true, invoiceType: true,
                issuedAt: true, createdAt: true, provider: true, lookupCode: true,
            },
        })
        const total = await prisma.eInvoice.count({ where })
        const counts = await demXuatHoaDon(prisma, from)
        res.json({ success: true, data: { items, total, page, pageSize, counts } })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// PUT /einvoice/queue/auto {enabled} — bật/tắt tự động xuất mỗi tối
router.put('/queue/auto', einvoiceAuth, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const config = await getActiveConfig(prisma)
        if (!config) return res.status(400).json({ success: false, error: 'Chưa cấu hình NCC hóa đơn — vào Cài đặt hoá đơn điện tử trước' })
        const extra = parseConfigExtra(config)
        extra.autoIssueOnDelivery = !!req.body?.enabled
        // Mốc neo: BỎ QUA hoá đơn quá khứ — chỉ đơn giao TỪ LÚC BẬT trở đi mới
        // vào hàng đợi. Mỗi lần bật lại là neo lại từ thời điểm đó.
        if (extra.autoIssueOnDelivery) extra.autoIssueSince = new Date().toISOString()
        await prisma.eInvoiceConfig.update({ where: { id: config.id }, data: { extra: JSON.stringify(extra) } })
        res.json({ success: true, data: { autoIssueOnDelivery: extra.autoIssueOnDelivery, autoIssueSince: extra.autoIssueSince || null } })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /einvoice/queue/mii — đơn Shopee MII đã giao chưa có hoá đơn, theo từng ngày giao + công tắc tự xuất riêng của MII + bảng đối soát
// (nguồn đơn giá). Chỉ đọc.
router.get('/queue/mii', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        res.json({ success: true, data: await tinhTrangTuXuatMii(req.storePrisma! as any) })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// PUT /einvoice/queue/mii/doi-soat {link?} — lưu link bảng đối soát S-Retail rồi đọc ngay; bỏ trống link ⇒ đọc lại tệp đang nối.
// Link được lưu cả khi tệp CHƯA chia sẻ cho tài khoản Google của cửa hàng: nhịp mỗi giờ tự thử lại, chia sẻ xong là chạy.
router.put('/queue/mii/doi-soat', einvoiceAuth, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const { docDoiSoat, docNguonDoiSoat, luuLinkDoiSoat, tomTatDoiSoat } = await import('../services/doiSoatMii')
        const link = String(req.body?.link ?? '').trim()
        if (link ? !(await luuLinkDoiSoat(prisma, link)) : !(await docNguonDoiSoat(prisma))) {
            return res.status(400).json({ success: false, error: 'Cần link Google Sheet của bảng đối soát (dạng docs.google.com/spreadsheets/d/…)' })
        }
        const luot = await docDoiSoat(prisma, { cachPhut: 1 })
        res.json({ success: true, data: { luot, doiSoat: await tomTatDoiSoat(prisma) } })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// PUT /einvoice/queue/auto-mii {enabled, from?: 'YYYY-MM-DD'} — bật/tắt tự xuất cho đơn Shopee MII (18/12/2026).
// Công tắc RIÊNG, mặc định tắt: hoá đơn MII theo giá khách trả nên tổng hoá đơn cao hơn doanh thu ghi sổ — chủ shop phải tự bật.
// from = ngày giao đầu tiên (giờ VN) được xuất bù; bỏ trống ⇒ chỉ đơn giao từ lúc bật.
router.put('/queue/auto-mii', einvoiceAuth, requireRole('admin', 'manager', 'superadmin'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const bat = req.body?.enabled === true
        const tuNgay = String(req.body?.from ?? '').trim()
        const moc = !bat ? null : tuNgay ? mocTuNgayVN(tuNgay) : new Date()
        if (bat && !moc) return res.status(400).json({ success: false, error: 'Ngày bắt đầu không hợp lệ — cần một ngày đã qua, dạng 2026-12-18' })
        const data = await datTuXuatMii(req.storePrisma! as any, moc)
        if (!data) return res.status(400).json({ success: false, error: 'Chưa cấu hình NCC hóa đơn — vào Cài đặt hoá đơn điện tử trước' })
        res.json({ success: true, data })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /einvoice/queue/run {days?|from?,to?, limit?} — chạy xuất ngay (tay)
router.post('/queue/run', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        let rows: any[]
        let skippedReturns: string[] = []
        if (Array.isArray(b.transactionIds) && b.transactionIds.length > 0) {
            // Xuất theo TICK CHỌN — người dùng tự chỉ định từng phiếu (kể cả phiếu
            // quá khứ). issueInvoiceForTransaction idempotent nên đã có HĐ sẽ skip.
            const ids = b.transactionIds.slice(0, 100).map((x: any) => String(x))
            rows = await prisma.transaction.findMany({
                where: { id: { in: ids } },
                select: { id: true, receiptNumber: true },
            })
            // Đơn ĐANG TRẢ HÀNG/HOÀN TIỀN bị loại kể cả khi người dùng tick chọn
            // (nhánh chạy theo lô đã lọc, nhánh này trước đây thì không → "Chọn tất
            // cả" là xuất HĐ cho cả đơn khách đang trả). Mã đơn lấy từ số phiếu,
            // không nối bảng đơn: đơn cũ có thể đã bị dọn (noiDonCaDaDon).
            const blocked = await prisma.$queryRawUnsafe(
                `SELECT t.id, t."receiptNumber"
                 FROM "Transaction" t
                 JOIN LATERAL (SELECT SUBSTRING(t."receiptNumber" FROM 8) AS "orderNumber") o ON t."receiptNumber" LIKE 'ONLINE-%'
                 WHERE t.id = ANY($1::text[])
                   AND (t.status = 'returned' OR ${OPEN_RETURN_EXISTS})`, ids)
            const blockedIds = new Set((blocked as any[]).map((x: any) => x.id))
            if (blockedIds.size > 0) {
                rows = rows.filter((r: any) => !blockedIds.has(r.id))
                skippedReturns = (blocked as any[]).map((x: any) => x.receiptNumber)
            }
        } else {
            // Mặc định tôn trọng mốc neo (bỏ qua HĐ quá khứ trước khi bật). Truyền
            // from/to tường minh = chủ ý backfill → cho phép vượt neo.
            const extraCfg = parseConfigExtra(await getActiveConfig(prisma))
            const anchor = extraCfg.autoIssueSince ? new Date(extraCfg.autoIssueSince) : null
            const from = b.from
                ? new Date(String(b.from) + 'T00:00:00')
                : (anchor || new Date(Date.now() - (Number(b.days) || 30) * 86400_000))
            const to = b.to ? new Date(String(b.to) + 'T23:59:59') : new Date()
            const mocMii = mocTuXuatMii(extraCfg)
            const all = await findInvoiceQueue(prisma, { from, to, limit: Math.min(Number(b.limit) || 100, 300), miiTu: mocMii && b.from ? from : mocMii })
            rows = all.filter((r: any) => !r.hasReturn) // đơn hoàn không xuất theo lô
        }
        /* 12/11/2026 — phiếu mang cờ choDuyet (thông tin HĐ khách khai mà chưa ai xác minh: trang công khai kengi.vn/hoadon —
         * routes/yeuCauHoaDon, bảng đối soát S-Retail — services/khachXinHoaDonMii) KHÔNG xuất theo LÔ: nhân viên mở phiếu ở hàng chờ, xác minh rồi bấm Lưu (mất cờ)
         * hoặc xuất lẻ đúng phiếu đó. Cùng luật với cron 20:30 (cron/einvoiceQueue). */
        let choDuyetBoQua: string[] = []
        if (rows.length > 1) {
            const cd: any[] = await prisma.transaction.findMany({
                where: { id: { in: rows.map((r: any) => String(r.id)) }, vatBuyerInfo: { contains: CO_CHO_DUYET } },
                select: { id: true, receiptNumber: true },
            })
            if (cd.length) {
                const bo = new Set(cd.map((x: any) => String(x.id)))
                rows = rows.filter((r: any) => !bo.has(String(r.id)))
                choDuyetBoQua = cd.map((x: any) => String(x.receiptNumber || x.id))
            }
        }
        // Thông tin người mua nhập tay chỉ áp cho XUẤT LẺ 1 phiếu (không áp cho lô).
        const buyerBody = (Array.isArray(b.transactionIds) && b.transactionIds.length === 1 && b.buyer)
            ? b.buyer : {}
        let issued = 0, failed = 0, stockSkipped = 0
        // Phiếu Shopee MII chưa đủ điều kiện xuất (chưa giao xong, đang khiếu nại trả hàng, chưa biết khách trả bao nhiêu…) — không phải lỗi
        const miiBoQua: string[] = []
        const miiLyDo: string[] = []
        // …và phiếu chỉ vướng vì đơn chưa lên bảng đối soát: web hỏi lại, người dùng gật thì gửi lại ĐÚNG MỘT phiếu kèm chapNhanChuaDoiSoat
        const miiChuaDoiSoat: { id: string; receiptNumber: string; khachTra: number }[] = []
        const chapNhanChuaDoiSoat = b.chapNhanChuaDoiSoat === true && Array.isArray(b.transactionIds) && b.transactionIds.length === 1
        const errors: string[] = []
        if (choDuyetBoQua.length) {
            errors.push(`Để lại ${choDuyetBoQua.length} phiếu CHỜ DUYỆT thông tin xuất hoá đơn khách khai (kiểm lại rồi bấm Lưu từng phiếu): `
                + `${choDuyetBoQua.slice(0, 5).join(', ')}${choDuyetBoQua.length > 5 ? '…' : ''}`)
        }
        const stockDetails: string[] = []
        let loiKyHieu = ''
        for (const r of rows) {
            try {
                const rs: any = await issueInvoiceForTransaction(prisma, r.id, buyerBody,
                    (req as any).storeId || req.user?.branchSchema || req.user?.storeSchema,
                    { thongBaoLe: rows.length === 1, chapNhanChuaDoiSoat })
                if (rs.success && !rs.skipped) issued++
                else if (rs.kyHieuSaiNam) { loiKyHieu = rs.error || 'Ký hiệu hoá đơn sai năm'; break }   // lỗi cấu hình, các phiếu sau cũng vậy
                else if (!rs.success) {
                    // ĐƠN SHOPEE MII chưa đủ điều kiện → CHỪA lại, chạy tiếp (không bản ghi lỗi, không đếm failed) — xem phieuThuocDonMii.
                    // THIẾU TỒN KHO THUẾ → CHỪA phiếu đó lại (vẫn nằm trong hàng
                    // đợi, không tạo bản ghi lỗi) và CHẠY TIẾP các phiếu sau —
                    // trước đây dừng cả lô làm 1 phiếu thiếu chặn hàng trăm phiếu
                    // đủ điều kiện (yêu cầu chủ shop 2026-07-30).
                    if (rs.chanMii) {
                        miiBoQua.push(String(r.receiptNumber || r.id))
                        miiLyDo.push(`${r.receiptNumber}: ${rs.lyDo || rs.error}`)
                        if (rs.chuaDoiSoat) miiChuaDoiSoat.push({ id: r.id, receiptNumber: r.receiptNumber, khachTra: rs.chuaDoiSoat.khachTra })
                    } else if (rs.stockShort) {
                        stockSkipped++
                        if (stockDetails.length < 5) stockDetails.push(`${r.receiptNumber}: ${rs.error}`)
                    } else {
                        failed++; if (errors.length < 5) errors.push(`${r.receiptNumber}: ${rs.error}`)
                    }
                }
            } catch (e: any) {
                failed++; if (errors.length < 5) errors.push(`${r.receiptNumber}: ${e?.message || e}`)
            }
        }
        if (loiKyHieu && !issued) return res.status(400).json({ success: false, kyHieuSaiNam: true, error: loiKyHieu })
        if (loiKyHieu) errors.unshift(`Dừng giữa chừng. ${loiKyHieu}`)
        // Một dòng giải thích trong errors (như dòng chờ duyệt) để web bản cũ — chỉ đọc errors[0] — vẫn nói lý do
        if (miiBoQua.length) {
            errors.push(`Để lại ${miiBoQua.length} phiếu Shopee MII chưa xuất được — ${miiLyDo.slice(0, 5).join(' | ')}${miiLyDo.length > 5 ? ' …' : ''}`)
        }
        res.json({ success: true, data: { candidates: rows.length, issued, failed, kyHieuSaiNam: !!loiKyHieu, stockSkipped, stockDetails, miiSkipped: miiBoQua.length, miiBoQua, miiLyDo: miiLyDo.slice(0, 20), miiChuaDoiSoat: miiChuaDoiSoat.slice(0, 20), errors, choDuyetBoQua } })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/cancel/:invoiceId (legacy cancel via provider service)
router.post('/cancel/:invoiceId', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const invId = String(req.params.invoiceId)
        const { reason } = req.body || {}

        const invoice = await prisma.eInvoice.findUnique({ where: { id: invId } })
        if (!invoice) return res.status(404).json({ success: false, error: 'Không tìm thấy HĐ' })
        if (invoice.status === 'cancelled' || invoice.status === 'CANCELLED') {
            return res.status(400).json({ success: false, error: 'HĐ đã hủy rồi' })
        }

        const config = await getActiveConfig(prisma)
        const provider = config ? getProvider((config.provider || '').toLowerCase()) : null
        let ok = true
        if (provider) {
            const result = await provider.cancelInvoice(config as EInvoiceProviderConfig, invoice.invoiceNumber || '', reason || 'Sai thông tin')
            ok = result.success
        } else {
            console.log(`[einvoice][STUB] cancel invoice=${invoice.invoiceNumber} reason=${reason || ''}`)
        }
        if (ok) {
            await prisma.eInvoice.update({
                where: { id: invId },
                data: { status: 'CANCELLED', cancelReason: reason || null, cancelledAt: new Date() },
            })
            if (invoice.transactionId) {
                await prisma.transaction.update({
                    where: { id: invoice.transactionId },
                    data: { vatStatus: 'none', vatInvoiceNumber: null, vatIssuedAt: null },
                }).catch(() => {})
            }
        }
        res.json({ success: ok, data: { id: invId, status: ok ? 'CANCELLED' : invoice.status } })
    } catch (err: any) {
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═════════════════════════════════════════════════════════════════════════════
//  Phase-3 routes
// ═════════════════════════════════════════════════════════════════════════════

// POST /api/einvoice/from-sale/:saleId — auto-create DRAFT from a Transaction
/**
 * POST /einvoice/shopee-buyer-info/:transactionId — kéo THÔNG TIN XUẤT HĐ khách
 * khai trên Shopee (get_buyer_invoice_info) về phiếu: ghi vào Transaction.vatBuyerInfo
 * {type, name, taxCode, address, email, nationalId, companyName…}. Từ 28/07/2026
 * Shopee VN trả `national_id` cho HĐ cá nhân → luồng xuất tự đưa vào <CCCDan>.
 * Chỉ ĐỌC từ sàn + ghi lên phiếu; không xuất HĐ ở đây.
 */
router.post('/shopee-buyer-info/:transactionId', einvoiceAuth, requirePermission('einvoice.create', 'einvoice.issue', 'online_orders.update_status'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const txId = String(req.params.transactionId)
        const tx = await prisma.transaction.findUnique({ where: { id: txId } })
        if (!tx) return res.status(404).json({ success: false, error: 'Không thấy phiếu' })
        const rn = String(tx.receiptNumber || '')
        if (!rn.startsWith('ONLINE-')) return res.status(400).json({ success: false, error: 'Không phải đơn sàn' })
        const maDon = rn.replace(/^ONLINE-/, '')
        const oo = await prisma.onlineOrder.findFirst({ where: { orderNumber: maDon }, include: { channel: true } })
        let cacGian: any[] = oo ? [oo.channel] : []
        if (!oo && /^SPE-/i.test(maDon)) {
            // Đơn đã bị dọn: gian lấy từ PhiSanDon, không rõ thì hỏi từng gian Shopee
            const { gianCuaDonDaDon, cacGianShopee } = await import('../lib/hoaDonKhachShopee')
            const kenhId = (await gianCuaDonDaDon(prisma, [maDon])).get(maDon)
            cacGian = kenhId ? [await prisma.onlineChannel.findUnique({ where: { id: kenhId } })] : await cacGianShopee(prisma)
        }
        if (!cacGian.length || String(cacGian[0]?.platform).toLowerCase() !== 'shopee') {
            return res.status(400).json({ success: false, error: 'Chỉ hỗ trợ đơn Shopee (Lazada/TikTok không có API thông tin HĐ người mua)' })
        }
        const { getPlatformService } = await import('../services/platforms')
        const sn = String(oo?.externalOrderId || maDon).replace(/^SPE-/i, '')
        let info: any = null
        let loiGian: any = null
        for (const ch of cacGian) {
            const svc: any = getPlatformService('shopee', {
                apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
                accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
                shopId: ch.shopId || undefined,
            } as any)
            try { info = await svc.getBuyerInvoiceInfo(sn) } catch (e) { loiGian = e }
            if (info) break
        }
        // Có gian không trả lời thì chưa kết luận được «khách không khai»
        if (!info && loiGian) throw loiGian
        if (!info) return res.json({ success: true, data: null, message: 'Khách không khai thông tin xuất hoá đơn trên Shopee cho đơn này' })
        const laCongTy = info.invoiceType === 'company'
        /* Shopee CHE tên + địa chỉ HĐ CÁ NHÂN (A****b — đo 15/10/2026: 532/532 đơn, mọi trạng thái; email thì rõ). Bản trước ghi
         * nguyên chữ bị che lên phiếu. Nay bỏ trường bị che, giữ trường rõ, và nói ra trường nào bị che. */
        const che: string[] = []
        const ro = (ten: string, v: any) => { const x = String(v ?? '').trim(); if (x && /\*{2,}/.test(x)) { che.push(ten); return '' } return x }
        const vbi = {
            source: 'shopee', fetchedAt: new Date().toISOString(),
            type: info.invoiceType,
            name: ro('tên', laCongTy ? (info.companyName || info.name) : info.name),
            taxCode: ro('MST', laCongTy ? info.companyTaxId : info.taxId),
            address: ro('địa chỉ', laCongTy ? (info.companyAddress || info.address) : info.address),
            email: ro('email', laCongTy ? (info.companyEmail || info.email) : info.email),
            phone: ro('SĐT', info.phone),
            nationalId: ro('CCCD', info.nationalId),
        }
        if (!vbi.name && !vbi.taxCode && !vbi.email && !vbi.nationalId) {
            return res.json({ success: true, data: null, message: `Shopee che thông tin của khách (${che.join(', ') || 'mọi trường'}) — không lấy được; nhờ khách nhắn thông tin hoặc gõ tay` })
        }
        await prisma.transaction.update({ where: { id: txId }, data: { vatBuyerInfo: JSON.stringify(vbi) } as any })
        res.json({ success: true, data: vbi, ...(che.length ? { message: `Shopee che ${che.join(', ')} của khách — chỉ lấy được phần còn lại` } : {}) })
    } catch (err: any) {
        console.error('[shopee-buyer-info]', err?.message || err)
        res.status(502).json({ success: false, error: err?.message || 'Không lấy được thông tin từ Shopee' })
    }
})

router.post('/from-sale/:saleId', einvoiceAuth, requireRole('admin', 'manager', 'cashier'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const saleId = String(req.params.saleId)

        // Đọc hỏng mà trả 404 "Không tìm thấy giao dịch" là chẩn sai bệnh — để lỗi nổi lên.
        const tx = await prisma.transaction.findUnique({
            where: { id: saleId },
            include: { items: { include: { product: true } }, customer: true },
        })
        if (!tx) return res.status(404).json({ success: false, error: 'Không tìm thấy giao dịch' })

        // SHOPEE MII: không lập cả hoá đơn NHÁP gắn phiếu MII (nháp này dẫn tới nút xuất ở danh sách HĐ) — phieuThuocDonMii
        if (await phieuThuocDonMii(prisma, tx.receiptNumber)) {
            return res.status(400).json({ success: false, chanMii: true, error: LOI_CHAN_HD_MII })
        }

        /* CHỐT CHỐNG TRÙNG HOÁ ĐƠN. Nuốt lỗi thành null ⇒ tưởng phiếu chưa có hoá đơn ⇒ lập
         * hoá đơn THỨ HAI cho cùng một lần bán. Hoá đơn trùng là việc phải xin huỷ với cơ quan
         * thuế, không sửa được bằng một nút bấm (20/08/2026). */
        const existing = await prisma.eInvoice.findFirst({
            where: { transactionId: saleId, status: { notIn: ['CANCELLED', 'REPLACED', 'ERROR'] } },
        })
        if (existing) {
            return res.status(409).json({ success: false, error: `Giao dịch đã có hóa đơn (${existing.status})`, data: existing })
        }
        const treo = await prisma.eInvoice.findFirst({ where: { transactionId: saleId, ...TO_TREO } })
        if (treo) return res.status(409).json({ success: false, error: treo.errorMessage || `Hoá đơn số ${treo.invoiceNumber} của phiếu này chưa phát hành xong ở VNPT`, data: treo })

        const config = await getActiveConfig(prisma)
        const seller = await resolveSeller(prisma, config)

        // Derive per-line VAT: distribute the transaction's tax over lines by amount.
        const txTax = Number(tx.tax) || 0
        const txSubtotal = Number(tx.subtotal) || (tx.items || []).reduce((s: number, i: any) => s + (i.lineTotal || 0), 0)
        const effRate = txSubtotal > 0 ? Math.round(txTax / txSubtotal * 100) : 0
        const vatRate = VALID_VAT.includes(effRate) ? effRate : (txTax > 0 ? 10 : 0)

        const rawItems = (tx.items || []).map((item: any, i: number) => {
            const quantity = Number(item.quantity) || 0
            const unitPrice = Number(item.unitPrice ?? item.price) || 0
            const amount = item.lineTotal != null ? Number(item.lineTotal) : quantity * unitPrice
            return {
                itemNumber: i + 1,
                itemName: item.productName || item.product?.name || 'Sản phẩm',
                unitName: item.product?.baseUnit || item.unit || 'Cái',
                quantity, unitPrice, vatRate,
                amount,
                vatAmount: Math.round(amount * vatRate / 100),
            }
        })
        const computed = computeItems(rawItems)
        const khNhap = hoaDonCuaKhach(tx.customer)   // thông tin xuất HĐ trên hồ sơ khách (09/10/2026)

        const invoice = await prisma.eInvoice.create({
            data: {
                transactionId: saleId,
                invoiceType: 'SALE',
                status: 'DRAFT',
                invoiceDate: todayISO(),
                ...seller,
                buyerName: tenNguoiMuaHD(khNhap.ten || tx.customerName, khNhap.mst || req.body?.buyerTaxCode, tx.receiptNumber),
                buyerTaxCode: khNhap.mst || req.body?.buyerTaxCode || '',
                buyerAddress: khNhap.diaChi || req.body?.buyerAddress || '',
                totalBeforeVat: computed.totalBeforeVat,
                vatAmount: computed.vatAmount,
                totalAmount: computed.totalAmount,
                currency: 'VND',
                paymentMethod: req.body?.paymentMethod || 'TM/CK',
                notes: req.body?.notes || null,
                branchId: tx.branchId || req.user?.branchId || null,
                createdBy: req.user?.userId || null,
                createdByName: (req.user as any)?.email || null,
                items: { create: computed.items },
            },
            include: { items: true },
        })
        res.status(201).json({ success: true, data: invoice })
    } catch (err: any) {
        console.error('POST /einvoice/from-sale error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/einvoice/vnpt-raw?fkey=… — CHỈ ĐỌC: trả NGUYÊN VĂN phản hồi
// portal/get-pos-by-fkey của VNPT (số hoá đơn, trạng thái ký, trạng thái CQT).
// PHẢI khai TRƯỚC router.get('/:id') — nếu không Express nuốt luôn thành id.
router.get('/vnpt-raw', einvoiceAuth, requirePermission('einvoice.config'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const fkey = String(req.query.fkey || '').trim()
        if (!fkey) return res.status(400).json({ success: false, error: 'Thiếu fkey' })
        const cfgRow: any = await getActiveConfig(prisma).catch(() => null)
        if (!cfgRow) return res.status(400).json({ success: false, error: 'Chưa cấu hình nhà cung cấp HĐĐT' })
        const { VnptProvider } = await import('../services/einvoice/vnpt')
        const vnpt: any = new VnptProvider()
        const kq = await vnpt.findByFkey(cfgRow, fkey)
        return res.json({ success: true, data: kq })
    } catch (err: any) {
        res.status(500).json({ success: false, error: err?.message })
    }
})

/* SOÁT LẠI TỜ ĐÃ GHI «ĐÃ GỬI» (02/01/2027). Trước đó Kengi tin lời đáp của VNPT nên có tờ ghi «đã gửi» mà thật ra chưa phát hành xong. Lượt đêm chỉ xem lại hai
 * ngày gần nhất; kỳ cũ thì người dùng tự soát ở đây, xem danh sách rồi chọn tờ nào ghi nhận là lỗi.
 *
 * GET ?from&to[&sau] — CHỈ XEM, không đổi sổ. Mỗi lần hỏi VNPT về một đoạn (tối đa 120 tờ, chừng 20 giây); `tiep` = vị trí của đoạn sau, null là hết.
 * PHẢI khai TRƯỚC router.get('/:id'). */
const DOAN_SOAT = 120, DOAN_SOAT_MS = 20_000
router.get('/soat-vnpt', einvoiceAuth, requirePermission('einvoice.issue', 'einvoice.config'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const cfgRow: any = await getActiveConfig(prisma, { nemLoi: true })
        if (!laVnpt(cfgRow?.provider)) return res.status(400).json({ success: false, error: 'Chỉ soát được khi nhà cung cấp hoá đơn là VNPT' })
        const ngay = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : '')
        const from = ngay(req.query.from), to = ngay(req.query.to), sau = Math.max(0, Math.floor(Number(req.query.sau)) || 0)
        if (!from || !to) return res.status(400).json({ success: false, error: 'Cần khoảng ngày để soát (from, to dạng YYYY-MM-DD)' })
        const where = { ...getBranchFilter(req), invoiceDate: { gte: from, lte: to }, status: { in: ['SENT', 'issued'] }, provider: { equals: 'vnpt', mode: 'insensitive' } }
        const tong = await prisma.eInvoice.count({ where })
        const ds: any[] = await prisma.eInvoice.findMany({
            where, select: { ...COT_SOAT, invoiceDate: true, buyerName: true, totalAmount: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: sau, take: DOAN_SOAT,
        })
        const het = Date.now() + DOAN_SOAT_MS
        const tra = await new VnptProvider().traNhieu(cfgRow, [...new Set(ds.map(fkeyCuaBanGhi))], () => Date.now() < het)
        // Hỏi theo đúng thứ tự danh sách nên phần đã hỏi nằm ở đầu. Tờ không hỏi được thì dừng ngay trước nó: đoạn sau hỏi lại, đừng để nó lọt qua im lặng
        const hong = ds.findIndex(h => !tra.get(fkeyCuaBanGhi(h)) || tra.get(fkeyCuaBanGhi(h))!.loi)
        const daHoi = hong < 0 ? ds : ds.slice(0, hong)
        if (ds.length && !daHoi.length) return res.status(502).json({ success: false, error: `Chưa hỏi được VNPT, thử lại sau ít phút. ${tra.get(fkeyCuaBanGhi(ds[0]))?.loi || ''}`.trim() })
        const danhSach = daHoi.flatMap(h => {
            const t = tra.get(fkeyCuaBanGhi(h))!
            if (t.found && !t.chuaXong) return []
            return [{
                id: h.id, loaiTo: h.invoiceType, soHoaDon: h.invoiceNumber, kyHieu: h.invoiceSymbol, ngay: h.invoiceDate, nguoiMua: h.buyerName, tien: h.totalAmount,
                // Ghi nhận là lỗi được: chỉ tờ VNPT giữ mà chưa phát hành xong. Tờ đã huỷ ở cổng, hoặc VNPT không có, thì người dùng phải xem lại
                ghiNhanDuoc: !!t.chuaXong && !t.daHuy, lyDo: t.chuaXong?.replace(CACH_GO_TO_CHUA_XONG, '') || 'VNPT không có tờ nào của hoá đơn này.',
            }]
        })
        const toi = sau + daHoi.length
        res.json({ success: true, data: { tong, daSoat: Math.min(toi, tong), tiep: ds.length && toi < tong ? toi : null, danhSach } })
    } catch (err: any) {
        console.error('GET /einvoice/soat-vnpt error:', moTaLoi(err))
        res.status(502).json({ success: false, error: `Chưa soát được với VNPT: ${moTaLoi(err)}` })
    }
})

// POST /api/einvoice/soat-vnpt { ids } — ghi nhận các tờ vừa chọn: hỏi lại từng tờ rồi ghi theo tình trạng lúc này (chưa phát hành xong thì hạ xuống lỗi, kèm số).
router.post('/soat-vnpt', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const ids: string[] = [...new Set<string>((Array.isArray(req.body?.ids) ? req.body.ids : []).map(String))]
        if (!ids.length) return res.status(400).json({ success: false, error: 'Chưa chọn tờ nào' })
        if (ids.length > DOAN_SOAT) return res.status(400).json({ success: false, error: `Mỗi lần ghi nhận tối đa ${DOAN_SOAT} tờ` })
        const cfgRow: any = await getActiveConfig(prisma, { nemLoi: true })
        if (!laVnpt(cfgRow?.provider)) return res.status(400).json({ success: false, error: 'Chỉ soát được khi nhà cung cấp hoá đơn là VNPT' })
        const ds: any[] = (await prisma.eInvoice.findMany({ where: { ...getBranchFilter(req), id: { in: ids } }, select: COT_SOAT })).filter((h: any) => laVnpt(h.provider))
        const kq = await soatNhieu(prisma, cfgRow, ds, { haXuong: true })
        // Chỉ những số vừa ghi thành lỗi. Tờ còn lại: VNPT không trả lời, hoặc vừa được phát hành xong
        res.json({ success: true, data: { cacSo: kq.filter(k => k.doi === 'thanh-loi').map(k => k.banGhi.invoiceNumber) } })
    } catch (err: any) {
        console.error('POST /einvoice/soat-vnpt error:', moTaLoi(err))
        res.status(502).json({ success: false, error: `Chưa soát được với VNPT: ${moTaLoi(err)}` })
    }
})

// POST /api/einvoice/:id/sync-vnpt — hỏi lại VNPT về đúng tờ của bản ghi này rồi ghi sổ theo tình trạng thật: điền số, mã còn thiếu; tờ vừa được phát hành lại
// ở cổng thì thành «đã gửi»; tờ ghi nhầm «đã gửi» mà chưa phát hành xong thì hạ xuống lỗi (`chuaXong` = vì sao). KHÔNG phát hành gì thêm.
router.post('/:id/sync-vnpt', einvoiceAuth, requirePermission('einvoice.issue', 'einvoice.config'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const inv = await prisma.eInvoice.findUnique({ where: { id: String(req.params.id) } })
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        const cfgRow: any = await getActiveConfig(prisma).catch(() => null)
        if (!cfgRow) return res.status(400).json({ success: false, error: 'Chưa cấu hình nhà cung cấp HĐĐT' })
        if (!laVnpt(cfgRow.provider) || !laVnpt(inv.provider)) return res.status(400).json({ success: false, error: 'Chỉ hỏi lại được tờ của VNPT, và cửa hàng đang dùng VNPT' })

        const { ketQua, cau, to, banGhi } = await hoiLaiTo(prisma, cfgRow, inv, { haXuong: true })
        if (ketQua === 'khong-hoi-duoc') return res.status(502).json({ success: false, error: cau })
        if (ketQua === 'khong-co') return res.status(404).json({ success: false, error: cau })
        return res.json({
            success: true,
            data: {
                fkey: fkeyCuaBanGhi(inv),
                capNhat: ['status', 'invoiceNumber', 'invoiceSymbol', 'lookupCode'].filter(k => (banGhi[k] || null) !== (inv[k] || null)),
                invoiceNumber: banGhi.invoiceNumber,
                lookupCode: banGhi.lookupCode,
                status: banGhi.status,
                chuaXong: cau || null,
                vnpt: { soHoaDon: to.invoiceNumber, maCQT: to.lookupCode, maThongDiep: to.messageCode, daGuiCQT: !!to.sent },
            },
        })
    } catch (err: any) {
        console.error('POST /einvoice/:id/sync-vnpt error:', err?.message || err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// GET /api/einvoice — list with filters + pagination
router.get('/', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const q = req.query
        const where: any = { ...getBranchFilter(req) }
        if (q.status) where.status = String(q.status).toUpperCase()
        if (q.invoiceType) where.invoiceType = String(q.invoiceType).toUpperCase()
        if (q.buyerTaxCode) where.buyerTaxCode = { contains: String(q.buyerTaxCode) }
        if (q.invoiceNumber) where.invoiceNumber = { contains: String(q.invoiceNumber) }
        if (q.dateFrom || q.dateTo) {
            where.invoiceDate = {}
            if (q.dateFrom) where.invoiceDate.gte = String(q.dateFrom)
            if (q.dateTo) where.invoiceDate.lte = String(q.dateTo)
        }
        // Ô "Tìm kiếm" của web (Số HĐ, tên người mua, MST…) — trước 06/10/2026 máy chủ
        // KHÔNG đọc tham số này nên gõ gì cũng ra nguyên danh sách. Tên người mua đơn sàn
        // mang mã đơn ("Bán cho người tiêu dùng (26092991P2J3H4)") ⇒ tìm theo mã đơn cũng ra.
        const tim = String(q.search || '').trim()
        if (tim) {
            where.OR = [
                { invoiceNumber: { contains: tim } },
                { buyerName: { contains: tim, mode: 'insensitive' } },
                { buyerTaxCode: { contains: tim } },
            ]
        }
        const page = Math.max(1, Number(q.page) || 1)
        const pageSize = Math.min(200, Math.max(1, Number(q.pageSize) || 50))

        // Tuần tự (pool prod = 1) và KHÔNG nuốt lỗi: bản cũ `.catch(() => 0 / [])` biến
        // lỗi đọc thành "0 hoá đơn" — đọc hỏng ≠ không có.
        const total = await prisma.eInvoice.count({ where })
        const data = await prisma.eInvoice.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            skip: (page - 1) * pageSize,
            take: pageSize,
        })
        // `pagination` là chỗ web đọc tổng — kèm thêm total/page/pageSize ở gốc cho chắc.
        res.json({
            success: true, data, total, page, pageSize,
            pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
        })
    } catch (err: any) {
        console.error('GET /einvoice error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice — create DRAFT from transaction data
router.post('/', einvoiceAuth, requireRole('admin', 'manager', 'cashier'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const b = req.body || {}
        if (!Array.isArray(b.items) || b.items.length === 0) {
            return res.status(400).json({ success: false, error: 'items[] là bắt buộc' })
        }

        const config = await getActiveConfig(prisma)
        const seller = await resolveSeller(prisma, config)
        const computed = computeItems(b.items)

        const invoice = await prisma.eInvoice.create({
            data: {
                transactionId: b.transactionId || null,
                invoiceType: (b.invoiceType || 'SALE').toString().toUpperCase(),
                status: 'DRAFT',
                invoiceDate: b.invoiceDate || todayISO(),
                ...seller,
                buyerName: b.buyerName || 'Khách lẻ',
                buyerTaxCode: b.buyerTaxCode || '',
                buyerAddress: b.buyerAddress || '',
                totalBeforeVat: computed.totalBeforeVat,
                vatAmount: computed.vatAmount,
                totalAmount: computed.totalAmount,
                currency: b.currency || 'VND',
                paymentMethod: b.paymentMethod || 'TM/CK',
                notes: b.notes || null,
                branchId: req.user?.branchId || null,
                createdBy: req.user?.userId || null,
                createdByName: (req.user as any)?.email || null,
                items: { create: computed.items },
            },
            include: { items: true },
        })
        res.status(201).json({ success: true, data: invoice })
    } catch (err: any) {
        console.error('POST /einvoice error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/einvoice/:id — single invoice + items
router.get('/:id', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const inv = await getInvoiceWithItems(prisma, String(req.params.id))
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        /* KHÔNG trả _config (30/10/2026): đó là NGUYÊN dòng cấu hình nhà cung cấp HĐĐT — apiUsername / apiPassword / apiSecret /
         * apiKey thô — mà route này mọi người đăng nhập (cả thu ngân) gọi được. Web không đọc _config; XML / PDF dùng nội bộ
         * qua getInvoiceWithItems. GET /config mới là đường xem cấu hình (đã che mật khẩu). Bộ soát: check:hddt-an-toan. */
        const { _config, ...ra } = inv as any
        // Phiếu bán, hoá đơn gốc, tờ điều chỉnh, phiếu trả quanh tờ này; null = không đọc được, bản thân hoá đơn vẫn xem được
        ra.lienQuan = await lienQuanHoaDon(prisma, inv).catch((e: any) => { console.error('[einvoice/:id] không đọc được chứng từ liên quan:', moTaLoi(e)); return null })
        res.json({ success: true, data: ra })
    } catch (err: any) {
        console.error('GET /einvoice/:id error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// PUT /api/einvoice/:id — update DRAFT only
router.put('/:id', einvoiceAuth, requireRole('admin', 'manager', 'cashier'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const inv = await prisma.eInvoice.findUnique({ where: { id } }).catch(() => null)
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (inv.status !== 'DRAFT') {
            return res.status(400).json({ success: false, error: `Chỉ sửa được hóa đơn nháp (DRAFT). Trạng thái hiện tại: ${inv.status}` })
        }

        const b = req.body || {}
        const data: any = {}
        for (const f of ['buyerName', 'buyerTaxCode', 'buyerAddress', 'paymentMethod', 'notes', 'invoiceDate', 'currency']) {
            if (b[f] !== undefined) data[f] = b[f]
        }
        if (b.invoiceType !== undefined) data.invoiceType = String(b.invoiceType).toUpperCase()

        // Replace items + recompute totals when a new items[] is provided.
        if (Array.isArray(b.items)) {
            const computed = computeItems(b.items)
            data.totalBeforeVat = computed.totalBeforeVat
            data.vatAmount = computed.vatAmount
            data.totalAmount = computed.totalAmount
            /* KHÔNG nuốt lỗi ở lệnh XOÁ (21/08/2026): ngay dưới là `data.items = { create: … }`.
             * Xoá hỏng mà bị nuốt ⇒ dòng hàng MỚI cộng thêm vào dòng CŨ ⇒ **hoá đơn có dòng trùng,
             * tổng tiền nhân đôi** — trên chứng từ gửi cơ quan thuế. `deleteMany` không ném khi
             * không có gì để xoá, nên ném ở đây là lỗi thật: phải dừng. */
            await prisma.eInvoiceItem.deleteMany({ where: { eInvoiceId: id } })
            data.items = { create: computed.items }
        }

        const updated = await prisma.eInvoice.update({ where: { id }, data, include: { items: true } })
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('PUT /einvoice/:id error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// DELETE /api/einvoice/:id — delete DRAFT only
router.delete('/:id', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const inv = await prisma.eInvoice.findUnique({ where: { id } }).catch(() => null)
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (inv.status !== 'DRAFT') {
            return res.status(400).json({ success: false, error: `Chỉ xóa được hóa đơn nháp (DRAFT). Trạng thái hiện tại: ${inv.status}` })
        }
        await prisma.eInvoiceItem.deleteMany({ where: { eInvoiceId: id } }).catch(() => {})
        await prisma.eInvoice.delete({ where: { id } })
        res.json({ success: true, data: { id, deleted: true } })
    } catch (err: any) {
        console.error('DELETE /einvoice/:id error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/:id/sign — sign → SIGNED, generate XML, assign number
router.post('/:id/sign', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const inv = await getInvoiceWithItems(prisma, id)
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (inv.status !== 'DRAFT') {
            return res.status(400).json({ success: false, error: `Chỉ ký được hóa đơn nháp (DRAFT). Trạng thái hiện tại: ${inv.status}` })
        }
        if (!inv.items || inv.items.length === 0) {
            return res.status(400).json({ success: false, error: 'Hóa đơn chưa có dòng hàng hóa' })
        }

        const config = await getActiveConfig(prisma)
        const symbol = inv.invoiceSymbol || buildSymbol(config)
        const invoiceNumber = inv.invoiceNumber || await nextInvoiceNumber(prisma, symbol)

        const signed = { ...inv, invoiceSymbol: symbol, invoiceNumber }
        const xml = generateInvoiceXml(signed, inv.items)

        const updated = await prisma.eInvoice.update({
            where: { id },
            data: {
                status: 'SIGNED',
                invoiceSymbol: symbol,
                invoiceNumber,
                xmlContent: xml,
                signedAt: new Date(),
                issuedAt: new Date(),
            },
            include: { items: true },
        })
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('POST /einvoice/:id/sign error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/:id/send — send to tax authority via provider (STUB) → SENT
router.post('/:id/send', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        // Đọc hỏng ≠ không tìm thấy: 404 ở đây làm người dùng tưởng hoá đơn đã bị xoá.
        const inv = await prisma.eInvoice.findUnique({ where: { id } })
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (inv.status !== 'SIGNED') {
            return res.status(400).json({ success: false, error: `Chỉ gửi được hóa đơn đã ký (SIGNED). Trạng thái hiện tại: ${inv.status}` })
        }

        const config = await getActiveConfig(prisma)
        // STUB: simulate the provider/CQT acceptance response.
        const providerInvoiceId = `${(config?.provider || 'STUB').toUpperCase()}-${inv.invoiceSymbol || ''}-${inv.invoiceNumber || ''}`
        const providerResponse = {
            code: '00',
            message: 'Hóa đơn đã được cơ quan thuế tiếp nhận (mô phỏng)',
            maCQT: `CQT${pad(Math.abs(hashCode(id)) % 1000000000, 9)}`, // mã cơ quan thuế (giả lập)
            providerInvoiceId,
            receivedAt: new Date().toISOString(),
        }
        console.log(`[einvoice][STUB] send invoice=${inv.invoiceSymbol}${inv.invoiceNumber} provider=${config?.provider || 'STUB'} → ${providerInvoiceId}`)

        const updated = await prisma.eInvoice.update({
            where: { id },
            data: {
                status: 'SENT',
                provider: config?.provider || null,
                providerInvoiceId,
                providerResponse: JSON.stringify(providerResponse),
                sentAt: new Date(),
            },
            include: { items: true },
        })
        // Reflect issuance on the linked transaction, if any.
        if (inv.transactionId) {
            await prisma.transaction.update({
                where: { id: inv.transactionId },
                data: { vatStatus: 'issued', vatInvoiceNumber: `${inv.invoiceSymbol || ''}${inv.invoiceNumber || ''}`, vatIssuedAt: new Date() },
            }).catch(() => {})
        }
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('POST /einvoice/:id/send error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/:id/cancel — cancel a SENT invoice (requires reason) → CANCELLED
router.post('/:id/cancel', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const reason = req.body?.reason
        if (!reason) return res.status(400).json({ success: false, error: 'Lý do hủy (reason) là bắt buộc' })

        const inv = await prisma.eInvoice.findUnique({ where: { id } }).catch(() => null)
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (['CANCELLED', 'REPLACED'].includes(inv.status)) {
            return res.status(400).json({ success: false, error: `Hóa đơn đã ở trạng thái ${inv.status}` })
        }
        if (!['SIGNED', 'SENT'].includes(inv.status)) {
            return res.status(400).json({ success: false, error: `Chỉ hủy được hóa đơn đã ký/đã gửi. Trạng thái hiện tại: ${inv.status}` })
        }

        const config = await getActiveConfig(prisma)
        console.log(`[einvoice][STUB] cancel invoice=${inv.invoiceSymbol}${inv.invoiceNumber} provider=${config?.provider || 'STUB'} reason=${reason}`)

        const updated = await prisma.eInvoice.update({
            where: { id },
            data: { status: 'CANCELLED', cancelReason: reason, cancelledAt: new Date() },
            include: { items: true },
        })
        if (inv.transactionId) {
            await prisma.transaction.update({
                where: { id: inv.transactionId },
                data: { vatStatus: 'none', vatInvoiceNumber: null, vatIssuedAt: null },
            }).catch(() => {})
        }
        res.json({ success: true, data: updated })
    } catch (err: any) {
        console.error('POST /einvoice/:id/cancel error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// POST /api/einvoice/:id/replace — create replacement DRAFT, original → REPLACED
/* GET /einvoice/:id/yeu-cau-khach — thông tin xuất HĐ KHÁCH ĐÃ GỬI trên đơn (Transaction.
 * vatBuyerInfo: tên/MST/CCCD/địa chỉ/email) để form "Thay thế" điền sẵn. 06/10/2026: màn đơn
 * hàng hứa "thông tin lưu ở đây sẽ được điền sẵn" mà form thay thế lại lấy thông tin của
 * chính hoá đơn cũ ("Bán cho người tiêu dùng…", MST trống) — phải gõ lại tay. */
router.get('/:id/yeu-cau-khach', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const inv = await prisma.eInvoice.findUnique({ where: { id: String(req.params.id) }, select: { transactionId: true } })
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (!inv.transactionId) return res.json({ success: true, data: null })
        const tx = await prisma.transaction.findUnique({
            where: { id: inv.transactionId }, select: { vatBuyerInfo: true, receiptNumber: true },
        })
        let info: any = null
        try { info = tx?.vatBuyerInfo ? JSON.parse(tx.vatBuyerInfo) : null } catch { /* chuỗi hỏng = coi như chưa có */ }
        res.json({ success: true, data: info ? { ...info, receiptNumber: tx?.receiptNumber || null } : null })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

router.post('/:id/replace', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const original = await getInvoiceWithItems(prisma, id)
        if (!original) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        const _maDonGoc = original.transactionId
            ? ((await prisma.transaction.findUnique({
                where: { id: original.transactionId }, select: { receiptNumber: true },
            }).catch(() => null))?.receiptNumber || '')
            : ''
        if (!['SIGNED', 'SENT', 'CANCELLED'].includes(original.status)) {
            return res.status(400).json({ success: false, error: `Chỉ thay thế hóa đơn đã ký/gửi/hủy. Trạng thái hiện tại: ${original.status}` })
        }
        if (original.replacedByInvoiceId) {
            return res.status(400).json({ success: false, error: 'Hóa đơn đã có hóa đơn thay thế' })
        }

        const b = req.body || {}
        // Replacement uses the supplied items, or clones the original's lines.
        const rawItems = Array.isArray(b.items) && b.items.length
            ? b.items
            : (original.items || []).map((it: any) => ({
                itemNumber: it.itemNumber, itemName: it.itemName, unitName: it.unitName,
                quantity: it.quantity, unitPrice: it.unitPrice, vatRate: it.vatRate,
                amount: it.amount, vatAmount: it.vatAmount, notes: it.notes,
            }))
        const computed = computeItems(rawItems)

        // Hoá đơn đã PHÁT HÀNH THẬT qua VNPT (status SENT + có transactionId):
        // phải thay thế bên VNPT (invoice-adjustment, TCHDon=1) chứ không chỉ tạo
        // nháp local — nếu không cổng thuế vẫn giữ hoá đơn sai.
        const bStr = (v: any) => (v === undefined || v === null ? '' : String(v).trim())
        const cfgRow: any = await getActiveConfig(prisma).catch(() => null)
        const isVnptIssued = String(original.status).toUpperCase() === 'SENT'
            && !!original.transactionId
            && String(cfgRow?.provider || '').toLowerCase() === 'vnpt'
        if (isVnptIssued) {
            // Lần lập trước có tờ VNPT cấp số rồi mà chưa phát hành xong: hỏi lại chính nó, đừng gửi thêm tờ nữa
            const treo = await prisma.eInvoice.findFirst({ where: { replacesInvoiceId: id, invoiceType: 'REPLACEMENT', status: 'ERROR' }, orderBy: { createdAt: 'desc' } })
            const s = treo ? await hoiLaiTo(prisma, cfgRow, treo) : null
            if (s?.ketQua === 'xong') return res.status(409).json({ success: false, error: `Hoá đơn thay thế số ${s.banGhi.invoiceNumber} lập lần trước đã phát hành xong, Kengi vừa ghi nhận. Chưa lập thêm tờ nào.` })
            if (s && s.ketQua !== 'khong-co') return res.status(502).json({ success: false, error: s.cau })

            const { VnptProvider, vnptFkey } = await import('../services/einvoice/vnpt')
            const vnpt = new VnptProvider()
            const totalAmount = computed.totalAmount || original.totalAmount || 0
            const vatAmount = computed.vatAmount || 0
            const subtotal = computed.totalBeforeVat || totalAmount - vatAmount
            const replData = {
                sellerTaxCode: cfgRow.taxCode || original.sellerTaxCode || '',
                sellerName: cfgRow.companyName || original.sellerName || '',
                sellerAddress: cfgRow.companyAddress || original.sellerAddress || '',
                // Nút "Thay thế" cũ ở modal chi tiết gửi body TRỐNG → từng rơi về
                // nguyên tên che dấu sao của sàn và phát hành y chang bản sai (HĐ
                // số 2). Tên dính '*' không kèm MST thì ép về người tiêu dùng.
                buyerName: (() => {
                    const n = bStr(b.buyerName) || original.buyerName || ''
                    return tenNguoiMuaHD(n, b.buyerTaxCode, _maDonGoc)
                })(),
                buyerTaxCode: bStr(b.buyerTaxCode) || '',
                buyerAddress: (bStr(b.buyerAddress) || '').includes('*') ? '' : (bStr(b.buyerAddress) || ''),
                // Email + CCCD khách gửi (06/10/2026) — bản cũ để trống nên HĐ thay thế không
                // tới tay khách và HĐ cá nhân thiếu CCCD. Cùng bộ dựng buildHDon với lần xuất đầu.
                buyerPhone: '',
                buyerEmail: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(bStr(b.buyerEmail)) ? bStr(b.buyerEmail) : '',
                buyerIdNo: /^\d{9,12}$/.test(bStr(b.buyerIdNo)) ? bStr(b.buyerIdNo) : '',
                paymentMethod: b.paymentMethod || original.paymentMethod || 'TM/CK',
                currencyCode: 'VND',
                items: computed.items.map((it: any) => ({
                    name: it.itemName, unit: it.unitName || 'Cái', quantity: it.quantity,
                    unitPrice: it.unitPrice, amount: it.amount,
                    vatRate: it.vatRate || 0, vatAmount: it.vatAmount || 0,
                })),
                subtotal,
                vatRate: vatAmount > 0 && subtotal > 0 ? Math.round(vatAmount * 100 / subtotal) : 0,
                vatAmount,
                total: totalAmount,
                totalInWords: docTienBangChu(Math.round(totalAmount)),
                // Khoá MỚI cho hoá đơn thay thế — KHÔNG dùng transactionId gốc kẻo
                // trùng Fkey với hoá đơn bị thay.
                transactionId: `${original.id}R`,
                receiptNumber: '',
                coTuLuc: original.createdAt,
            }
            // Thay thế MỘT HOÁ ĐƠN THAY THẾ: Fkey bên VNPT của nó là "<id gốc>R"
            // (đặt lúc phát hành thay thế), không phải transactionId.
            const originalFkey = original.invoiceType === 'REPLACEMENT' && original.replacesInvoiceId
                ? vnptFkey(`${original.replacesInvoiceId}R`)
                : vnptFkey(original.transactionId)
            const result = await vnpt.replaceInvoice(cfgRow, originalFkey, replData as any)
            if (result.kyHieuSaiNam) return res.status(400).json({ success: false, kyHieuSaiNam: true, error: result.errorMessage })
            // VNPT giữ tờ rồi mà chưa phát hành xong ⇒ vẫn ghi vào sổ, dạng lỗi, để theo dõi. Hoá đơn gốc còn nguyên hiệu lực tới khi tờ này xong
            if (!result.success && !result.chuaPhatHanhXong) {
                return res.status(502).json({ success: false, error: result.errorMessage || 'Thay thế bên VNPT thất bại' })
            }
            const luc = result.success ? new Date() : null
            const replacement = await prisma.eInvoice.create({
                data: {
                    transactionId: original.transactionId,
                    provider: cfgRow.provider,
                    invoiceType: 'REPLACEMENT',
                    status: result.success ? 'SENT' : 'ERROR',
                    errorMessage: result.success ? null : result.errorMessage,
                    invoiceDate: todayISO(),
                    invoiceNumber: result.invoiceNumber || null,
                    // Ký hiệu của tờ THAY THẾ (đã gửi VNPT). Hoá đơn gốc có thể mang ký hiệu năm trước, nằm ở notes
                    invoiceSymbol: result.invoiceSymbol || null,
                    lookupCode: result.lookupCode || null,
                    issuedAt: luc, sentAt: luc,
                    sellerName: replData.sellerName, sellerTaxCode: replData.sellerTaxCode, sellerAddress: replData.sellerAddress,
                    buyerName: replData.buyerName, buyerTaxCode: replData.buyerTaxCode, buyerAddress: replData.buyerAddress,
                    totalBeforeVat: subtotal, vatAmount, totalAmount, currency: 'VND',
                    paymentMethod: replData.paymentMethod,
                    notes: `Thay thế HĐ ${original.invoiceSymbol || ''} số ${original.invoiceNumber || ''}${b.reason ? `: ${b.reason}` : ''}`,
                    replacesInvoiceId: original.id,
                    branchId: original.branchId || req.user?.branchId || null,
                    createdBy: req.user?.userId || null,
                    createdByName: (req.user as any)?.email || null,
                    items: { create: computed.items },
                },
                include: { items: true },
            })
            if (!result.success) return res.status(502).json({ success: false, error: result.errorMessage })
            await prisma.eInvoice.update({
                where: { id },
                data: { status: 'REPLACED', replacedByInvoiceId: replacement.id, cancelReason: bStr(b.reason) || null },
            })
            // Khách có email → nhờ VNPT gửi HĐ THAY THẾ (khoá "<id gốc>R" như trên). Lỗi email
            // KHÔNG làm hỏng phát hành — ghi vào notes, như luồng xuất lần đầu.
            let email: string | null = null
            if (replData.buyerEmail) {
                try {
                    const mail = await vnpt.sendInvoiceEmail(cfgRow, vnptFkey(`${original.id}R`), replData.buyerEmail)
                    email = mail.success
                        ? `Đã gửi email HĐ tới ${replData.buyerEmail}`
                        : `Gửi email HĐ tới ${replData.buyerEmail} LỖI: ${mail.errorMessage || ''}`.slice(0, 300)
                } catch (e: any) {
                    email = `Gửi email HĐ tới ${replData.buyerEmail} LỖI: ${moTaLoi(e)}`.slice(0, 300)
                }
                await prisma.eInvoice.update({
                    where: { id: replacement.id },
                    data: { notes: `${replacement.notes || ''} · ${email}`.slice(0, 500) },
                }).catch(() => { })
            }
            return res.status(201).json({ success: true, data: { original: { id, status: 'REPLACED' }, replacement, invoiceNumber: result.invoiceNumber, email } })
        }

        const replacement = await prisma.eInvoice.create({
            data: {
                transactionId: original.transactionId || null,
                invoiceType: original.invoiceType || 'SALE',
                status: 'DRAFT',
                invoiceDate: b.invoiceDate || todayISO(),
                sellerName: original.sellerName,
                sellerTaxCode: original.sellerTaxCode,
                sellerAddress: original.sellerAddress,
                buyerName: b.buyerName ?? original.buyerName,
                buyerTaxCode: b.buyerTaxCode ?? original.buyerTaxCode,
                buyerAddress: b.buyerAddress ?? original.buyerAddress,
                totalBeforeVat: computed.totalBeforeVat,
                vatAmount: computed.vatAmount,
                totalAmount: computed.totalAmount,
                currency: original.currency || 'VND',
                paymentMethod: b.paymentMethod ?? original.paymentMethod,
                notes: b.reason ? `Thay thế HĐ ${original.invoiceSymbol || ''}${original.invoiceNumber || ''}: ${b.reason}` : `Thay thế HĐ ${original.invoiceSymbol || ''}${original.invoiceNumber || ''}`,
                replacesInvoiceId: original.id,
                branchId: original.branchId || req.user?.branchId || null,
                createdBy: req.user?.userId || null,
                createdByName: (req.user as any)?.email || null,
                items: { create: computed.items },
            },
            include: { items: true },
        })

        await prisma.eInvoice.update({
            where: { id },
            data: { status: 'REPLACED', replacedByInvoiceId: replacement.id },
        })

        res.status(201).json({ success: true, data: { original: { id, status: 'REPLACED' }, replacement } })
    } catch (err: any) {
        console.error('POST /einvoice/:id/replace error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// ═══════════════════════════════════════════════════════════════════════════════
//  DỰNG DÒNG ĐIỀU CHỈNH TỪ PHIẾU TRẢ
//  Nguyên tắc kế toán: điều chỉnh giảm phải ghi ĐÚNG MẶT HÀNG, ĐÚNG ĐƠN GIÁ và
//  ĐÚNG THUẾ SUẤT như trên hoá đơn gốc — bán món nào giá nào thì điều chỉnh món
//  đó giá đó, số lượng = số lượng khách trả. KHÔNG gom thành một dòng "giảm X
//  đồng" (cơ quan thuế không đối chiếu được, và mất luôn dấu vết mặt hàng).
//  Trả về cả phần lệch so với tiền hoàn thực tế để người lập tự quyết.
//  Tìm dòng + quy đổi đơn vị nằm ở lib/dongDieuChinh; ở đây chỉ đọc dữ liệu.
// ═══════════════════════════════════════════════════════════════════════════════
/** Tên rút gọn để so gần giống: bỏ phần trong ngoặc, ký tự lạ, chỉ giữ chữ + số. */
const tenRutGon = (s: any): string => tenSoSanh(tenSoSanh(s)
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9à-ỹ\s]/gi, ' '))

/**
 * Món trên phiếu trả là mặt hàng nào của phiếu bán. Phiếu trả ở quầy ghi đúng mã của dòng bán. Phiếu trả đơn sàn ghi tên + SKU của SÀN ("[Freeship Toàn Quốc] Máy
 * Xay Sinh Tố…"), mã hàng có khi là mã đã gộp, mã combo (phiếu bán ghi từng thành phần) hoặc trống ⇒ dò lần lượt mã hàng → combo → SKU → tên → phiếu chỉ có một mặt
 * hàng → tên gần giống. Ra nhiều mặt hàng thì coi như không tìm được, không chọn hộ.
 */
async function timMatHangTra(prisma: any, it: any, dongPhieu: any[], chiGhiTien: boolean): Promise<MonTra[]> {
    const mon = { ten: String(it.productName || ''), sku: it.sku || null, quantity: Number(it.quantity) || 1, unitPrice: Number(it.unitPrice) || 0, dongId: it.dongId || null }
    const la = (productId: string | null, canGia = false): MonTra[] => [{ ...mon, productId, canGia }]
    const co = (id: any): boolean => !!id && dongPhieu.some(d => d.productId === id)
    const chiMot = (ds: any[]): string | null => { const ma = new Set<string>(ds.map(d => d.productId)); return ma.size === 1 ? [...ma][0]! : null }
    const theoTen = (khop: (ten: string) => boolean) => chiMot(dongPhieu.filter(d => [d.productName, d.product?.name].some(t => !!t && khop(t))))

    if (co(it.productId)) return la(it.productId)
    const docSp = (id: string) => prisma.product.findUnique({ where: { id }, select: { mergedIntoId: true, bundleId: true } })
    let sp = it.productId ? await docSp(it.productId) : null
    if (sp?.mergedIntoId) {
        if (co(sp.mergedIntoId)) return la(sp.mergedIntoId)
        sp = await docSp(sp.mergedIntoId)
    }
    const sku = khoaMa(it.sku)
    const anhXa: any[] = sku ? await prisma.skuMapping.findMany({
        where: { platformSku: { equals: String(it.sku).trim(), mode: 'insensitive' } }, select: { productId: true, bundleId: true },
    }) : []
    for (const bundleId of new Set([sp?.bundleId, ...anhXa.map(a => a.bundleId)])) {
        if (!bundleId) continue
        const tp = await expandComboItems(prisma, [{ ...mon, product: { bundleId }, lineTotal: mon.quantity * mon.unitPrice }])
        if (tp.every(t => co(t.productId))) return tp.map(t => ({ ...mon, ten: t.productName, productId: t.productId, quantity: t.quantity, unitPrice: t.unitPrice }))
    }
    const chac = (sku && (chiMot(dongPhieu.filter(d => khoaMa(d.sku) === sku)) || chiMot(anhXa.filter(a => !a.bundleId && co(a.productId)))))
        || theoTen(t => tenSoSanh(t) === tenSoSanh(it.productName))
    if (chac) return la(chac)
    const duyNhat = chiMot(dongPhieu)
    if (duyNhat) return la(duyNhat, chiGhiTien || !!it.productId)
    const a = tenRutGon(it.productName)
    return la(a ? theoTen(t => { const b = tenRutGon(t); return !!b && (a.includes(b) || b.includes(a)) }) : null, true)
}

/**
 * Khách trả món đã được GIẢM GIÁ sau bán (phiếu GG- lập trước phiếu trả này): mỗi món trả mang theo bao nhiêu tiền giảm. Tính lại đúng như lúc trả
 * (routes/transactions). Khoá = id món của phiếu trả; không có phiếu giảm giá nào trước đó thì rỗng. Chỉ phiếu trả ở quầy mới có. Đọc hỏng thì NÉM.
 */
async function tienGiamTheoMonTra(prisma: any, tx: any, ro: any): Promise<Map<string, number>> {
    const kq = new Map<string, number>()
    if (!tx || ro.status !== 'completed') return kq
    const truoc: any[] = await prisma.returnOrder.findMany({
        where: { OR: [{ originalInvoice: tx.receiptNumber }, { transactionId: tx.id }], status: { notIn: PHIEU_TRA_KHONG_TINH }, createdAt: { lt: ro.createdAt } },
        include: { items: true }, orderBy: { createdAt: 'asc' },
    })
    if (!truoc.some(r => laPhieuGiamGia(r.code))) return kq
    const sau = dongSauGiam(tx.items, truoc.flatMap(r => r.items || []), { subtotal: Number(tx.subtotal) || 0, giamGiaPhieu: tienGiamGiaPhieu(tx) })
    const daTra = new Map<string, number>()   // một dòng có thể tách hai món: hàng nguyên và hàng hư
    for (const i of ro.items || []) {
        const d = i.dongId ? sau.get(i.dongId) : undefined
        if (!d) continue
        const dau = daTra.get(i.dongId) || 0, toi = dau + (Number(i.quantity) || 0)
        kq.set(i.id, phanGiamKhiTra(d, toi) - phanGiamKhiTra(d, dau))
        daTra.set(i.dongId, toi)
    }
    return kq
}

/** Các tờ điều chỉnh còn hiệu lực đã lập cho một hoá đơn, tờ cũ đứng trước. Hai bản ghi cùng số là MỘT tờ (xem LA_BAN_GHI_LAP). */
async function cacToDieuChinh(prisma: any, hoaDon: any): Promise<any[]> {
    const ds: any[] = await prisma.eInvoice.findMany({
        where: { transactionId: hoaDon.transactionId, invoiceType: 'ADJUSTMENT', status: { in: ['SENT', 'issued'] } },
        include: { items: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
    // Bản cũ cho bấm điều chỉnh ngay trên tờ điều chỉnh: bên nhà cung cấp tờ đó vẫn giảm hoá đơn bán ⇒ cũng tính
    const cua = new Set<string>([hoaDon.id]), daCo = new Set<string>()
    return ds.filter(d => {
        if (!cua.has(d.adjustsInvoiceId)) return false
        cua.add(d.id)
        if (d.invoiceNumber && daCo.has(d.invoiceNumber)) return false
        daCo.add(d.invoiceNumber)
        return true
    })
}
const tongDaGiam = (truoc: any[]): number => truoc.reduce((s, d) => s + Math.abs(Number(d.totalAmount) || 0), 0)

/** Những mã phiếu trả tờ điều chỉnh này nói tới: cột adjustReturnCode; tờ cũ và tờ gộp nhiều phiếu trả thì mã nằm trong ghi chú. */
export const tachTu = (s: unknown): string[] => String(s || '').split(new RegExp(TACH_TU)).filter(Boolean)
const loiDaCoTo = (truoc: any[], maPhieu: string[]): string | null => {
    const to = truoc.find(d => (d.adjustReturnCode ? [d.adjustReturnCode] : tachTu(d.notes)).some((m: string) => maPhieu.includes(m)))
    return to ? `Phiếu trả ${maPhieu.join(', ')} đã có hoá đơn điều chỉnh số ${to.invoiceNumber || '(chưa có số)'}, không lập thêm tờ nữa` : null
}
/** Khách không gửi hàng về thì vụ trả TikTok tự huỷ, mà tờ điều chỉnh đã phát hành thì không rút lại được ⇒ sàn hoàn xong mới cho lập. */
async function loiTiktokChuaHoan(prisma: any, maPhieu: string[]): Promise<string | null> {
    const ds: any[] = maPhieu.length ? await prisma.returnOrder.findMany({ where: { code: { in: maPhieu } }, select: { code: true, status: true } }) : []
    const cho = ds.filter(tiktokChuaHoan).map(r => r.code)
    return cho.length ? `TikTok chưa hoàn tiền cho khách ở phiếu trả ${cho.join(', ')}, chờ sàn hoàn xong rồi mới lập hoá đơn điều chỉnh. Khách không gửi hàng về thì vụ trả tự huỷ.` : null
}
/** Mã mọi phiếu trả của một phiếu bán, nối bằng đúng các cách của hoaDonCanDieuChinh. Đọc hỏng thì NÉM. */
export async function maPhieuTraCua(prisma: any, transactionId: string): Promise<string[]> {
    const so = String((await prisma.transaction.findUnique({ where: { id: transactionId }, select: { receiptNumber: true } }))?.receiptNumber || '')
    const don = so.startsWith('ONLINE-') ? so.slice(7) : ''
    const ds = await prisma.returnOrder.findMany({
        where: { OR: [{ transactionId }, { originalInvoice: { in: [so, don, don.slice(don.indexOf('-') + 1)].filter(Boolean) } }] },
        select: { code: true }, orderBy: { code: 'asc' },
    })
    return ds.map((r: any) => r.code)
}
/** Bỏ các trường chỉ dành cho màn xem trước. */
const boTruongXem = (items: any[]): any[] => items.map(({ _khopHoaDonGoc, _sku, _lyDo, ...giu }: any) => giu)
const LOI_TREN_TO_DIEU_CHINH = 'Đây là hoá đơn điều chỉnh, không phải hoá đơn bán. Khách trả thêm hàng thì lập điều chỉnh trên hoá đơn bán gốc.'

/** `truoc` = các tờ điều chỉnh đã lập trước cho hoá đơn này (cacToDieuChinh): phần đã giảm rồi thì không giảm nữa. */
export async function dungDongDieuChinh(prisma: any, original: any, returnCode: string, truoc: any[] = []) {
    const ro = await prisma.returnOrder.findFirst({
        where: { code: returnCode },
        include: { items: true },
    })
    if (!ro) return { loi: `Không tìm thấy phiếu trả ${returnCode}` }

    // Thuế suất mặc định suy từ tổng HĐ gốc (dùng khi không khớp được dòng nào)
    const goc = Number(original.totalBeforeVat || 0)
    const rateGoc = Number(original.vatAmount || 0) > 0 && goc > 0
        ? Math.round(Number(original.vatAmount) * 100 / goc) : 0
    const lam = (n: number) => Math.round(n)
    const tienHoanThucTe = lam(Number(ro.totalRefund || ro.refundAmount || 0))
    const dongTra: any[] = ro.items || []

    /* EInvoiceItem không lưu mã hàng nên phải đi vòng qua phiếu bán. Đọc phiếu hỏng thì NÉM (29/12/2026, trước đây coi như không có phiếu): mọi món sẽ thành «không
     * khớp» trong khi hoá đơn gốc có đủ dòng. */
    const tx = original.transactionId
        ? await prisma.transaction.findUnique({
            where: { id: original.transactionId },
            include: { items: { include: { product: { include: { unitConversions: true } } } } },
        })
        : null
    const dongPhieu: any[] = tx?.items || []
    const hoaDon: any[] = original.items || []

    // Phiếu trả chỉ ghi số tiền (sàn không gửi danh sách hàng, hoặc nhập tay): một dòng không mã, đơn giá = cả tiền hoàn. Hoàn đúng bằng cả hoá đơn ⇒ giảm hết hoá đơn.
    const chiGhiTien = dongTra.length === 1 && !dongTra[0].productId && !khoaMa(dongTra[0].sku) && Number(dongTra[0].quantity) === 1
        && Math.abs(Number(dongTra[0].unitPrice) - tienHoanThucTe) <= 1
    const caHoaDon: any = chiGhiTien && hoaDon.length ? dungDongDieuChinhToanBo(original, truoc) : null
    let items: any[] = []
    if (caHoaDon && Math.abs(caHoaDon.tongCong - tienHoanThucTe) <= hoaDon.length) {
        items = caHoaDon.items
    } else if (dongTra.length > 0) {
        // Bung combo như lúc phát hành, trừ dòng mà hoá đơn gốc ghi thẳng tên combo (hoá đơn xuất trước khi khai combo)
        const ban: any[] = []
        for (const d of dongPhieu) ban.push(...(coTenTrenHoaDon(d, hoaDon) ? [d] : await expandComboItems(prisma, [d])))
        const phieu = { subtotal: Number(tx?.subtotal) || 0, giamGiaPhieu: tx ? tienGiamGiaPhieu(tx) : 0 }
        if (laPhieuGiamGia(ro.code)) {
            items = dongGiamGia({
                phieu, dongPhieu, ban, hoaDon, thueSuat: rateGoc,
                mon: dongTra.map(i => ({ dongId: i.dongId || null, ten: String(i.productName || ''), sku: i.sku, tien: lam(Number(i.unitPrice) || 0) })),
            })
        } else {
            const daGiam = await tienGiamTheoMonTra(prisma, tx, ro)
            const mon: MonTra[] = []
            for (const it of dongTra) mon.push(...(await timMatHangTra(prisma, it, dongPhieu, chiGhiTien)).map(m => ({ ...m, daGiam: daGiam.get(it.id) || 0 })))
            items = dongDieuChinh({ phieu, dongPhieu, ban, hoaDon, daLap: truoc.flatMap(d => d.items || []), mon, thueSuat: rateGoc })
        }
    } else {
        // Phiếu trả không có dòng hàng (hoàn tiền thuần) → buộc phải ghi 1 dòng tổng
        items.push({
            itemName: `Điều chỉnh giảm theo phiếu trả ${ro.code}`,
            unitName: 'Lần', quantity: 1, unitPrice: tienHoanThucTe, amount: tienHoanThucTe,
            vatRate: rateGoc, vatAmount: lam(tienHoanThucTe * rateGoc / 100),
            _khopHoaDonGoc: false, _sku: null,
        })
    }

    const tongTruocThue = items.reduce((s: number, i: any) => s + i.amount, 0)
    const tongThue = items.reduce((s: number, i: any) => s + (i.vatAmount || 0), 0)
    return {
        items,
        returnCode: ro.code,
        tongTruocThue,
        tongThue,
        tongCong: tongTruocThue + tongThue,
        tienHoanThucTe,
        // >0 nghĩa là dòng hàng cộng lại KHÁC số tiền đã hoàn cho khách
        lech: (tongTruocThue + tongThue) - tienHoanThucTe,
    }
}

/** Dòng điều chỉnh giảm TOÀN BỘ hoá đơn gốc (phiếu bán đã huỷ / đã sửa — không có phiếu trả): chép đúng từng dòng của
 *  HĐ gốc — cùng tên, ĐVT, số lượng, đơn giá, thuế suất — để HĐ gốc + bản điều chỉnh (ghi âm) cộng lại 0đ.
 *  Mốc so là TỔNG HĐ gốc (tienHoanThucTe) — màn xem trước báo lệch nếu làm tròn từng dòng không về đúng tổng.
 *  Khách đã trả một phần và phần đó có tờ điều chỉnh rồi (`truoc`) thì chỉ giảm NỐT phần còn lại, mốc so cũng là phần còn lại. */
export function dungDongDieuChinhToanBo(original: any, truoc: any[] = []) {
    const lam = (n: number) => Math.round(n)
    const dong: any[] = (original.items || []).slice().sort((a: any, b: any) => (Number(a.itemNumber) || 0) - (Number(b.itemNumber) || 0))
    if (!dong.length) return { loi: 'Hoá đơn gốc không có dòng hàng nào để điều chỉnh' }
    const daGiam = daGiamTruoc(dong, truoc.flatMap(d => d.items || []))
    const items = dong.map((g: any) => {
        const giam = daGiam.get(g)!
        const sl = Number(g.quantity) || 0
        const donGia = Number(g.unitPrice) || 0
        const thanhTien = g.amount != null ? lam(Number(g.amount) || 0) : lam(sl * donGia)
        const rate = Number(g.vatRate) || 0
        return {
            itemName: g.itemName,
            unitName: g.unitName || 'Cái',
            quantity: sl - giam.sl,
            unitPrice: donGia,
            amount: thanhTien - lam(giam.tien),
            vatRate: rate,
            vatAmount: (g.vatAmount != null ? lam(Number(g.vatAmount) || 0) : lam(thanhTien * rate / 100)) - lam(giam.thue),
            _khopHoaDonGoc: true,
            _sku: null,
            _hetDong: giam.sl > 0 && sl - giam.sl < 1e-6,
        }
    }).filter(i => !i._hetDong).map(({ _hetDong, ...i }) => i)
    if (!items.length) return { loi: `Hoá đơn này đã điều chỉnh giảm hết (số ${truoc.map(d => d.invoiceNumber).join(', ')})` }
    const tongTruocThue = items.reduce((s: number, i: any) => s + i.amount, 0)
    const tongThue = items.reduce((s: number, i: any) => s + (i.vatAmount || 0), 0)
    const tongGoc = lam((Number(original.totalAmount) || 0) - tongDaGiam(truoc))
    return {
        items,
        returnCode: null,
        toanBo: true,
        tongTruocThue,
        tongThue,
        tongCong: tongTruocThue + tongThue,
        tienHoanThucTe: tongGoc,
        lech: (tongTruocThue + tongThue) - tongGoc,
    }
}

// GET /api/einvoice/vnpt-raw?fkey=… — CHỈ ĐỌC: trả NGUYÊN VĂN phản hồi
// portal/get-pos-by-fkey của VNPT. Dùng để soi tên trường thật (số hoá đơn,
// trạng thái ký, trạng thái CQT) khi bản ghi bên mình thiếu thông tin.
// GET /api/einvoice/:id/adjust-preview?returnCode=… — xem trước CÁC MỤC sẽ ghi
// trên hoá đơn điều chỉnh (để người lập kiểm tra/sửa trước khi phát hành thật).
router.get('/:id/adjust-preview', einvoiceAuth, requirePermission('einvoice.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const original = await getInvoiceWithItems(prisma, String(req.params.id))
        if (!original) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        const returnCode = String(req.query.returnCode || '').trim()
        // ?toanBo=1 — điều chỉnh giảm TOÀN BỘ hoá đơn (phiếu bán đã huỷ, không có phiếu trả để dựng dòng)
        const toanBo = ['1', 'true'].includes(String(req.query.toanBo || ''))
        if (!returnCode && !toanBo) return res.status(400).json({ success: false, error: 'Thiếu returnCode (hoặc toanBo=1 để điều chỉnh giảm toàn bộ hoá đơn)' })
        if (original.invoiceType === 'ADJUSTMENT') return res.status(400).json({ success: false, error: LOI_TREN_TO_DIEU_CHINH })
        const truoc = await cacToDieuChinh(prisma, original)
        const chuaLapDuoc = toanBo ? null : loiDaCoTo(truoc, [returnCode]) ?? await loiTiktokChuaHoan(prisma, [returnCode])
        if (chuaLapDuoc) return res.status(409).json({ success: false, error: chuaLapDuoc })
        const kq: any = toanBo ? dungDongDieuChinhToanBo(original, truoc) : await dungDongDieuChinh(prisma, original, returnCode, truoc)
        if (kq.loi) return res.status(toanBo ? 400 : 404).json({ success: false, error: kq.loi })
        return res.json({
            success: true,
            data: {
                ...kq,
                hoaDonGoc: {
                    id: original.id, invoiceSymbol: original.invoiceSymbol, invoiceNumber: original.invoiceNumber,
                    totalAmount: original.totalAmount, items: original.items || [],
                },
            },
        })
    } catch (err: any) {
        console.error('GET /einvoice/:id/adjust-preview error:', err?.message || err)
        res.status(500).json({ success: false, error: err?.message || 'Internal server error' })
    }
})

// POST /api/einvoice/:id/adjust — hoá đơn ĐIỀU CHỈNH (giảm) cho trả hàng MỘT PHẦN.
// Khác /replace: HĐ gốc VẪN HIỆU LỰC (không đổi status), bản điều chỉnh chỉ ghi
// phần chênh. Quy định hiện hành không cho huỷ HĐ đã phát hành — chỉ điều chỉnh
// hoặc thay thế; trả một phần mà dùng thay thế là sai nghiệp vụ.
// Body: { items: [dòng điều chỉnh], reason? } — items BẮT BUỘC vì phần chênh
// không suy ra được từ HĐ gốc.
//
// MỘT HOÁ ĐƠN ĐIỀU CHỈNH ĐƯỢC NHIỀU LẦN (29/12/2026): mỗi phiếu trả một tờ, tờ nào cũng trỏ về hoá đơn BÁN gốc (Điều 10 Thông tư 91/2026/TT-BTC không giới
// hạn số lần). Mỗi tờ một Fkey riêng (khoaDieuChinh), Fkey đó cũng là id của bản ghi. Chặn: phiếu trả đã có tờ, và cộng các tờ vượt quá hoá đơn.
router.post('/:id/adjust', einvoiceAuth, requireRole('admin', 'manager'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const original = await getInvoiceWithItems(prisma, id)
        if (!original) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        const _maDonGoc = original.transactionId
            ? ((await prisma.transaction.findUnique({
                where: { id: original.transactionId }, select: { receiptNumber: true },
            }).catch(() => null))?.receiptNumber || '')
            : ''
        if (!['SIGNED', 'SENT'].includes(original.status)) {
            return res.status(400).json({ success: false, error: `Chỉ điều chỉnh hóa đơn đã ký/phát hành. Trạng thái hiện tại: ${original.status}` })
        }
        if (original.replacedByInvoiceId) {
            return res.status(400).json({ success: false, error: 'Hóa đơn đã bị thay thế — điều chỉnh bản thay thế thay vì bản này' })
        }
        if (original.invoiceType === 'ADJUSTMENT') return res.status(400).json({ success: false, error: LOI_TREN_TO_DIEU_CHINH })

        const b = req.body || {}
        const bStr = (v: any) => (v === undefined || v === null ? '' : String(v).trim())
        const cfgRow: any = await getActiveConfig(prisma).catch(() => null)
        // Tờ lập trước mà VNPT chưa phát hành xong: hỏi lại chính nó. Xong thì tính là tờ đã lập, chưa xong thì dừng, đừng lập thêm tờ khác cho cùng lần trả
        if (laVnpt(cfgRow?.provider)) {
            for (const treo of await prisma.eInvoice.findMany({ where: { adjustsInvoiceId: id, invoiceType: 'ADJUSTMENT', status: 'ERROR' } })) {
                const s = await hoiLaiTo(prisma, cfgRow, treo)
                if ((s.ketQua === 'chua-xong' && !s.to.daHuy) || s.ketQua === 'khong-hoi-duoc') return res.status(502).json({ success: false, error: s.cau })
            }
        }
        const truoc = await cacToDieuChinh(prisma, original)
        // Tờ này cho phiếu trả nào. Màn «Cần điều chỉnh» gửi các dòng đã xem, mã phiếu trả chỉ nằm trong lý do ("Khách trả hàng — phiếu trả RT-…")
        const tuKhoa = bStr(b.returnCode) ? [bStr(b.returnCode)] : tachTu(b.reason)
        const maPhieu: string[] = tuKhoa.length
            ? (await prisma.returnOrder.findMany({ where: { code: { in: tuKhoa } }, select: { code: true }, orderBy: { code: 'asc' } })).map((r: any) => r.code) : []
        if (bStr(b.returnCode) && !maPhieu.length) return res.status(404).json({ success: false, error: `Không tìm thấy phiếu trả ${bStr(b.returnCode)}` })
        const chuaLapDuoc = loiDaCoTo(truoc, maPhieu) ?? await loiTiktokChuaHoan(prisma, maPhieu)
        if (chuaLapDuoc) return res.status(409).json({ success: false, error: chuaLapDuoc })
        // Dòng điều chỉnh: FE truyền thẳng items, HOẶC truyền returnCode để dựng
        // từ phiếu trả (màn needs-adjust chỉ có mã phiếu, không có dòng hàng).
        let rawItems: any[] | null = Array.isArray(b.items) && b.items.length ? b.items : null
        if (!rawItems && bStr(b.returnCode)) {
            // Dựng từ phiếu trả theo ĐÚNG mặt hàng/đơn giá/thuế suất của HĐ gốc
            // (cùng hàm với /adjust-preview → cái người lập nhìn thấy chính là
            // cái được phát hành, không có bản dựng thứ hai lệch nhau).
            const kq: any = await dungDongDieuChinh(prisma, original, bStr(b.returnCode), truoc)
            if (kq.loi) return res.status(404).json({ success: false, error: kq.loi })
            // Gửi mỗi mã phiếu trả = chưa ai xem từng dòng ⇒ còn món chưa chắc thì dừng ở đây, không phát hành theo suy đoán
            const chuaRo = kq.items.filter((i: any) => i._lyDo)
            if (chuaRo.length) {
                return res.status(400).json({
                    success: false,
                    error: `Phiếu trả ${kq.returnCode} có ${chuaRo.length} món chưa rõ thuộc dòng nào của hoá đơn gốc, xem lại từng dòng rồi mới phát hành. ${chuaRo.map((i: any) => `${i.itemName}: ${i._lyDo}`).join('. ')}`,
                })
            }
            rawItems = kq.items
        }
        // Phiếu bán đã huỷ (Cần điều chỉnh › điều chỉnh giảm TOÀN BỘ) — cùng hàm với /adjust-preview?toanBo=1
        if (!rawItems && b.toanBo === true) {
            const kq: any = dungDongDieuChinhToanBo(original, truoc)
            if (kq.loi) return res.status(400).json({ success: false, error: kq.loi })
            rawItems = kq.items
        }
        // Bỏ field phụ dành cho màn xem trước trước khi tính toán/gửi VNPT
        if (rawItems) rawItems = boTruongXem(rawItems)
        if (!rawItems || rawItems.length === 0) {
            return res.status(400).json({ success: false, error: 'Thiếu dòng điều chỉnh — truyền items hoặc returnCode của phiếu trả' })
        }
        let computed = computeItems(rawItems)
        const daGiam = tongDaGiam(truoc), conLai = (Number(original.totalAmount) || computeItems(original.items).totalAmount) - daGiam
        if (truoc.length && computed.totalAmount > conLai + LE_LAM_TRON) {
            const tien = (n: number) => `${Math.round(Math.max(0, n)).toLocaleString('vi-VN')}đ`
            return res.status(400).json({
                success: false,
                error: `Hoá đơn này đã điều chỉnh giảm ${tien(daGiam)} (số ${truoc.map(d => d.invoiceNumber).join(', ')}), chỉ còn ${tien(conLai)}. Tờ này ghi giảm ${tien(computed.totalAmount)} là quá, xem lại từng dòng.`,
            })
        }

        const isVnptIssued = String(original.status).toUpperCase() === 'SENT'
            && !!original.transactionId
            && laVnpt(cfgRow?.provider)
        if (!isVnptIssued) {
            return res.status(400).json({ success: false, error: 'Hoá đơn chưa phát hành qua VNPT — dùng sửa nháp/thay thế thay vì điều chỉnh' })
        }

        const { VnptProvider, ketQuaTuTo, khoaDieuChinh, vnptFkey } = await import('../services/einvoice/vnpt')
        const vnpt = new VnptProvider()
        const loiVnpt = (loi: string | undefined) => res.status(502).json({ success: false, error: loi || 'Điều chỉnh bên VNPT thất bại' })
        // Cùng một việc phải ra cùng một khoá: bấm lại sau khi đứt mạng thì VNPT nhận ra tờ đã phát hành (đừng đổi chữ trong hai chuỗi này)
        const khoaTra = (ma: string[]): string => khoaDieuChinh(original.id, `phiếu trả ${ma.join(' ')}`)
        const khoaLan = (lan: number): string => {
            const k = khoaDieuChinh(original.id, `không theo phiếu trả, lần ${lan}`)
            return truoc.some(d => d.id === k) ? khoaLan(lan + 1) : k
        }
        let khoa = maPhieu.length ? khoaTra(maPhieu) : khoaLan(1), maCuaTo = maPhieu, lyDo = bStr(b.reason), loiGhiBu = ''
        /* VNPT có thể đã phát hành một tờ cho hoá đơn này mà sổ chưa ghi (đứt mạng đúng lúc đó). Bấm lại đúng việc ấy thì cùng khoá, VNPT từ chối. Nhưng cùng một lần trả mà yêu
         * cầu đổi khác đi (người lập sửa mất mã phiếu trả trong lý do, phiếu bán bị huỷ ở giữa) thì khác khoá, gửi đi là thành hai tờ thật. Nên hỏi trước những khoá có thể đã
         * dùng cho cùng việc, kể cả khoá '<id>A' của bản trước 29/12/2026. Yêu cầu nói rõ một phiếu trả thì khỏi hỏi các phiếu trả khác. Không hỏi được thì dừng. */
        const khoaCu = vnptFkey(`${original.id}A`)
        const traCoTheDaLap = maPhieu.length === 1 ? [] : maPhieu.length ? maPhieu : (await maPhieuTraCua(prisma, original.transactionId)).filter(ma => !loiDaCoTo(truoc, [ma]))
        const toTruoc = await vnpt.timTrongCacFkey(cfgRow, [...(truoc.length ? [] : [khoaCu]), ...traCoTheDaLap.map(ma => khoaTra([ma])), ...(maPhieu.length ? [khoaLan(1)] : [])])
        if (toTruoc.loi) return loiVnpt(`Chưa hỏi được VNPT xem hoá đơn này đã có tờ điều chỉnh nào chưa nên chưa lập. ${toTruoc.loi}`)
        if (toTruoc.found) {
            khoa = toTruoc.fkey!
            const ma = traCoTheDaLap.find(m => khoaTra([m]) === khoa)
            if (ma) {
                // Tờ của phiếu trả `ma`: ghi đúng tờ đó vào sổ. Lý do không còn mã nào mà số tiền bằng đúng tờ đó ⇒ chính là lần bấm lại; khác thì báo để người lập xem lại phần còn phải giảm
                const dangLap = computed.totalAmount
                computed = computeItems(boTruongXem((await dungDongDieuChinh(prisma, original, ma, truoc) as any).items))
                maCuaTo = [ma]
                lyDo = `${laPhieuGiamGia(ma) ? 'Giảm giá hàng bán — phiếu' : 'Khách trả hàng — phiếu trả'} ${ma} (ghi bù tờ phát hành lúc đứt mạng, đối chiếu số tiền với tờ trên cổng VNPT)`
                if (maPhieu.length || Math.abs(computed.totalAmount - dangLap) > 1) {
                    loiGhiBu = `Phiếu trả ${ma} đã có hoá đơn điều chỉnh số ${toTruoc.invoiceNumber} từ lần lập trước (lúc đó đứt mạng nên sổ chưa ghi). Đã ghi bù vào sổ, chưa lập thêm tờ nào. Tải lại danh sách để xem còn phải giảm gì không.`
                }
            } else if (khoa !== khoaCu) {
                return res.status(409).json({ success: false, error: `VNPT đang có hoá đơn điều chỉnh số ${toTruoc.invoiceNumber} cho hoá đơn này mà trong sổ không có (chưa ghi được, hoặc đã bị bấm Huỷ). Xem tờ đó trên cổng VNPT trước, chưa lập thêm tờ nào.` })
            }
        }
        const totalAmount = computed.totalAmount || 0
        const vatAmount = computed.vatAmount || 0
        const subtotal = computed.totalBeforeVat || totalAmount - vatAmount
        const adjData = {
            sellerTaxCode: cfgRow.taxCode || original.sellerTaxCode || '',
            sellerName: cfgRow.companyName || original.sellerName || '',
            sellerAddress: cfgRow.companyAddress || original.sellerAddress || '',
            buyerName: (() => {
                const n = bStr(b.buyerName) || original.buyerName || ''
                return tenNguoiMuaHD(n, bStr(b.buyerTaxCode) || bStr(original.buyerTaxCode), _maDonGoc)
            })(),
            buyerTaxCode: bStr(b.buyerTaxCode) || bStr(original.buyerTaxCode) || '',
            buyerAddress: (bStr(b.buyerAddress) || bStr(original.buyerAddress) || '').includes('*') ? '' : (bStr(b.buyerAddress) || bStr(original.buyerAddress) || ''),
            buyerPhone: '', buyerEmail: '',
            paymentMethod: b.paymentMethod || original.paymentMethod || 'TM/CK',
            currencyCode: 'VND',
            items: computed.items.map((it: any) => ({
                name: it.itemName, unit: it.unitName || 'Cái', quantity: it.quantity,
                unitPrice: it.unitPrice, amount: it.amount,
                vatRate: it.vatRate || 0, vatAmount: it.vatAmount || 0,
            })),
            subtotal,
            vatRate: vatAmount > 0 && subtotal > 0 ? Math.round(vatAmount * 100 / subtotal) : 0,
            vatAmount,
            total: totalAmount,
            totalInWords: docTienBangChu(Math.round(totalAmount)),
            transactionId: khoa,
            receiptNumber: '',
            coTuLuc: original.createdAt,
        }
        let result = toTruoc.found ? ketQuaTuTo(toTruoc) : await vnpt.adjustInvoice(cfgRow, fkeyCuaBanGhi(original), adjData as any)
        if (!result.success && !result.chuaPhatHanhXong) {
            // CỨU bản đã phát hành: lần trước gọi VNPT xong nhưng lưu DB hỏng →
            // hoá đơn có thật bên thuế, phát hành lại bị chặn vì trùng Fkey.
            // Tra theo Fkey của bản điều chỉnh; có thật thì đi tiếp để ghi bản ghi.
            const daCo = await vnpt.findByFkey(cfgRow, khoa)
            if (!daCo.found && result.kyHieuSaiNam) return res.status(400).json({ success: false, kyHieuSaiNam: true, error: result.errorMessage })
            if (!daCo.found) return loiVnpt(result.errorMessage)
            result = ketQuaTuTo(daCo)
            console.warn(`[adjust] HĐ điều chỉnh đã tồn tại bên VNPT (số ${daCo.invoiceNumber}) — ghi bản ghi bù thay vì phát hành lại`)
        }
        // Không có số thì không có gì để theo dõi (tờ đã huỷ, VNPT chưa cấp số): bấm lại là hỏi lại đúng khoá này
        if (!result.success && !result.invoiceNumber) return loiVnpt(result.errorMessage)

        // Tờ VNPT giữ mà chưa phát hành xong vẫn vào sổ, dạng lỗi: chưa giảm doanh thu, chưa nối với hoá đơn gốc
        const luc = result.success ? new Date() : null
        const cuaTo = {
            status: result.success ? 'SENT' : 'ERROR', errorMessage: result.success ? null : result.errorMessage,
            invoiceNumber: result.invoiceNumber || null,
            // Ký hiệu của tờ ĐIỀU CHỈNH (đã gửi, hoặc của tờ tra lại được). Hoá đơn gốc có thể mang ký hiệu năm trước, nằm ở notes
            invoiceSymbol: result.invoiceSymbol || null,
            lookupCode: result.lookupCode || null,
            issuedAt: luc, sentAt: luc,
        }
        const noiDung = {
            transactionId: original.transactionId,
            provider: cfgRow.provider,
            invoiceType: 'ADJUSTMENT',
            invoiceDate: todayISO(),
            sellerName: adjData.sellerName, sellerTaxCode: adjData.sellerTaxCode, sellerAddress: adjData.sellerAddress,
            buyerName: adjData.buyerName, buyerTaxCode: adjData.buyerTaxCode, buyerAddress: adjData.buyerAddress,
            // LƯU SỐ ÂM: bản ghi phải phản ánh đúng hoá đơn đã phát hành
            // (điều chỉnh giảm ghi tiền âm) — báo cáo doanh thu/thuế cộng dồn
            // thẳng là ra số đã trừ, không phải bỏ riêng ADJUSTMENT ra tính tay.
            totalBeforeVat: -Math.abs(subtotal),
            vatAmount: -Math.abs(vatAmount),
            totalAmount: -Math.abs(totalAmount),
            currency: 'VND',
            paymentMethod: adjData.paymentMethod,
            notes: `Điều chỉnh giảm HĐ ${original.invoiceSymbol || ''} số ${original.invoiceNumber || ''}${lyDo ? `: ${lyDo}` : ''}`,
            adjustsInvoiceId: original.id,
            // Tờ gộp nhiều phiếu trả: mã nằm trong ghi chú (từ lý do), xem loiDaCoTo
            adjustReturnCode: maCuaTo.length === 1 ? maCuaTo[0] : null,
            branchId: original.branchId || req.user?.branchId || null,
            createdBy: req.user?.userId || null,
            createdByName: (req.user as any)?.email || null,
        }
        // Dòng hàng cũng ghi âm cho khớp hoá đơn đã phát hành
        const dong = computed.items.map((it: any) => ({
            ...it,
            amount: -Math.abs(Number(it.amount) || 0),
            vatAmount: -Math.abs(Number(it.vatAmount) || 0),
        }))
        const adjustment = await prisma.eInvoice.create({ data: { id: khoa, ...noiDung, ...cuaTo, items: { create: dong } }, include: { items: true } }).catch(async (e: any) => {
            // Bấm hai lần cùng lúc: hai lượt cùng khoá ⇒ VNPT chỉ có một tờ, lượt kia vừa ghi xong
            const daGhi = e?.code === 'P2002' ? await prisma.eInvoice.findUnique({ where: { id: khoa }, include: { items: true } }) : null
            if (!daGhi) throw e
            if (['SENT', 'issued'].includes(daGhi.status)) return daGhi
            return prisma.eInvoice.update({
                where: { id: khoa },
                data: {
                    ...cuaTo, cancelReason: null, cancelledAt: null,
                    // Từng bị bấm «Huỷ» trong sổ: nút đó không báo VNPT, tờ thật vẫn còn ⇒ trả bản ghi về đúng như vậy, nội dung giữ nguyên.
                    // Từng lỗi mà VNPT không giữ tờ nào ⇒ tờ vừa gửi mang nội dung lần này
                    ...(daGhi.status === 'ERROR' ? { ...noiDung, items: { deleteMany: {}, create: dong } } : {}),
                },
                include: { items: true },
            })
        })
        if (!['SENT', 'issued'].includes(adjustment.status)) return loiVnpt([loiGhiBu, result.errorMessage].filter(Boolean).join(' '))
        // HĐ gốc GIỮ NGUYÊN status (vẫn hiệu lực), chỉ ghi liên kết tới tờ MỚI NHẤT
        await prisma.eInvoice.update({
            where: { id },
            data: { adjustedByInvoiceId: adjustment.id },
        })
        if (loiGhiBu) return res.status(409).json({ success: false, error: loiGhiBu })
        return res.status(201).json({ success: true, data: { original: { id, status: original.status }, adjustment, invoiceNumber: result.invoiceNumber } })
    } catch (err: any) {
        console.error('POST /einvoice/:id/adjust error:', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/einvoice/:id/vnpt-file — tải bản hoá đơn THẬT (có QR + chữ ký) từ
// cổng VNPT theo Fkey. FE mở blob trong tab mới.
router.get('/:id/vnpt-file', einvoiceAuth, requirePermission('einvoice.view', 'einvoice.download_pdf'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const record = await prisma.eInvoice.findUnique({ where: { id: String(req.params.id) } })
        if (!record) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })
        if (!record.transactionId) return res.status(400).json({ success: false, error: 'Hóa đơn không gắn giao dịch — không có Fkey bên VNPT' })
        const cfgRow: any = await getActiveConfig(prisma).catch(() => null)
        if (String(cfgRow?.provider || '').toLowerCase() !== 'vnpt') {
            return res.status(400).json({ success: false, error: 'Chưa cấu hình VNPT' })
        }
        const { VnptProvider, fkeyCuaBanGhi } = await import('../services/einvoice/vnpt')
        // Tờ thay thế, tờ điều chỉnh có Fkey riêng: tra bằng transactionId là mở nhầm hoá đơn gốc
        const file = await new VnptProvider().downloadInvoice(cfgRow, fkeyCuaBanGhi(record))
        if (file.kind === 'pdf' && file.base64) {
            res.set('Content-Type', 'application/pdf')
            res.set('Content-Disposition', `inline; filename="HD-${record.invoiceNumber || record.id}.pdf"`)
            return res.send(Buffer.from(file.base64, 'base64'))
        }
        if (file.kind === 'xml' && file.base64) {
            res.set('Content-Type', 'application/xml; charset=utf-8')
            return res.send(Buffer.from(file.base64, 'base64'))
        }
        if (file.kind === 'zip' && file.base64) {
            res.set('Content-Type', 'application/zip')
            res.set('Content-Disposition', `attachment; filename="HD-${record.invoiceNumber || record.id}.zip"`)
            return res.send(Buffer.from(file.base64, 'base64'))
        }
        if (file.kind === 'url') return res.json({ success: true, url: file.raw })
        res.status(502).json({ success: false, error: `VNPT không trả file nhận diện được: ${file.raw || ''}`.slice(0, 400) })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/einvoice/:id/xml — return signed XML
router.get('/:id/xml', einvoiceAuth, requirePermission('einvoice.view', 'einvoice.download_pdf'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const inv = await getInvoiceWithItems(prisma, id)
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })

        // Use stored signed XML when present; otherwise render a live preview.
        // Bản XML ĐÃ LƯU chỉ có giá trị với hoá đơn ĐÃ KÝ/PHÁT HÀNH (bản ký là bất
        // biến). Tờ nháp/lỗi mà trả bản lưu thì người dùng thấy ảnh chụp của code
        // cũ, tưởng bản vá không ăn — phải dựng lại từ dữ liệu hiện tại.
        const daKy = ['issued', 'sent', 'signed'].includes(String(inv.status || '').toLowerCase())
        const xml = daKy
            ? (inv.xmlContent || inv.xmlData || generateInvoiceXml(inv, inv.items))
            : generateInvoiceXml(inv, inv.items)
        if (req.query.download === 'true') {
            res.setHeader('Content-Type', 'application/xml; charset=utf-8')
            res.setHeader('Content-Disposition', `attachment; filename="HDon_${inv.invoiceSymbol || ''}${inv.invoiceNumber || inv.id}.xml"`)
            return res.send(xml)
        }
        res.setHeader('Content-Type', 'application/xml; charset=utf-8')
        res.send(xml)
    } catch (err: any) {
        console.error('GET /einvoice/:id/xml error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// GET /api/einvoice/:id/pdf — HTML preview (or stored pdfUrl)
router.get('/:id/pdf', einvoiceAuth, requirePermission('einvoice.view', 'einvoice.download_pdf'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const id = String(req.params.id)
        const inv = await getInvoiceWithItems(prisma, id)
        if (!inv) return res.status(404).json({ success: false, error: 'Không tìm thấy hóa đơn' })

        if (inv.pdfUrl && req.query.redirect === 'true') return res.redirect(inv.pdfUrl)

        const rows = (inv.items || []).map((it: any) => `
            <tr>
              <td style="text-align:center">${num(it.itemNumber)}</td>
              <td>${escHtml(it.itemName)}</td>
              <td style="text-align:center">${escHtml(it.unitName || '')}</td>
              <td style="text-align:right">${Number(it.quantity) || 0}</td>
              <td style="text-align:right">${fmtMoney(it.unitPrice)}</td>
              <td style="text-align:center">${num(it.vatRate)}%</td>
              <td style="text-align:right">${fmtMoney(it.amount)}</td>
            </tr>`).join('')

        const html = `<!DOCTYPE html>
<html lang="vi"><head><meta charset="UTF-8"><title>Hóa đơn ${escHtml(inv.invoiceSymbol || '')}${escHtml(inv.invoiceNumber || '')}</title>
<style>
  body{font-family:'Times New Roman',serif;max-width:800px;margin:24px auto;color:#111;padding:0 16px}
  h1{text-align:center;font-size:20px;margin:4px 0}
  .sub{text-align:center;font-size:13px;color:#444;margin-bottom:16px}
  .meta{display:flex;justify-content:space-between;font-size:13px;margin-bottom:8px}
  .party{font-size:13px;margin:4px 0}
  table{width:100%;border-collapse:collapse;margin-top:12px;font-size:13px}
  th,td{border:1px solid #444;padding:6px}
  th{background:#f2f2f2}
  .totals{margin-top:12px;font-size:13px}
  .totals div{display:flex;justify-content:space-between;padding:2px 0}
  .words{font-style:italic;margin-top:8px;font-size:13px}
  .status{display:inline-block;padding:2px 8px;border-radius:4px;background:#eee;font-size:12px}
</style></head>
<body>
  <h1>HÓA ĐƠN GIÁ TRỊ GIA TĂNG</h1>
  <div class="sub">(Bản thể hiện của hóa đơn điện tử — TT78/2021/TT-BTC)</div>
  <div class="meta">
    <div>Ký hiệu: <b>${escHtml(inv.invoiceSymbol || '')}</b></div>
    <div>Số: <b>${escHtml(inv.invoiceNumber || '')}</b></div>
    <div>Ngày: <b>${escHtml(inv.invoiceDate || '')}</b></div>
  </div>
  <div class="meta"><div>Trạng thái: <span class="status">${escHtml(inv.status)}</span></div></div>
  <hr/>
  <div class="party"><b>Người bán:</b> ${escHtml(inv.sellerName || inv._config?.companyName || '')}</div>
  <div class="party">MST: ${escHtml(inv.sellerTaxCode || inv._config?.taxCode || '')} &nbsp;|&nbsp; Địa chỉ: ${escHtml(inv.sellerAddress || inv._config?.companyAddress || '')}</div>
  <div class="party" style="margin-top:8px"><b>Người mua:</b> ${escHtml(tenNguoiMua(inv.buyerName, inv.buyerTaxCode))}</div>
  <div class="party">MST: ${escHtml(inv.buyerTaxCode || '')} &nbsp;|&nbsp; Địa chỉ: ${escHtml(inv.buyerAddress || '')}</div>
  <div class="party">Hình thức thanh toán: ${escHtml(inv.paymentMethod || 'TM/CK')}</div>
  <table>
    <thead><tr><th>STT</th><th>Tên hàng hóa, dịch vụ</th><th>ĐVT</th><th>SL</th><th>Đơn giá</th><th>Thuế suất</th><th>Thành tiền</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <div class="totals">
    <div><span>Cộng tiền hàng (chưa VAT):</span><b>${fmtMoney(inv.totalBeforeVat)} ${escHtml(inv.currency || 'VND')}</b></div>
    <div><span>Tiền thuế GTGT:</span><b>${fmtMoney(inv.vatAmount)} ${escHtml(inv.currency || 'VND')}</b></div>
    <div><span>Tổng tiền thanh toán:</span><b>${fmtMoney(inv.totalAmount)} ${escHtml(inv.currency || 'VND')}</b></div>
  </div>
  <div class="words">Số tiền bằng chữ: ${escHtml(docTienBangChu(num(inv.totalAmount)))}</div>
</body></html>`

        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        res.send(html)
    } catch (err: any) {
        console.error('GET /einvoice/:id/pdf error:', err)
        console.error('[EInvoiceQueue route]', err?.message || err)
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// Tiny deterministic hash for the simulated mã cơ quan thuế.
function hashCode(s: string): number {
    let h = 0
    for (let i = 0; i < s.length; i++) { h = (h << 5) - h + s.charCodeAt(i); h |= 0 }
    return h
}

/**
 * POST /einvoice/shopee-buyer-info/:transactionId — kéo THÔNG TIN XUẤT HĐ khách
 * khai trên Shopee (get_buyer_invoice_info) về phiếu: ghi vào Transaction.vatBuyerInfo
 * {type, name, taxCode, address, email, nationalId, companyName…}. Từ 28/07/2026
 * Shopee VN trả `national_id` cho HĐ cá nhân → luồng xuất tự đưa vào <CCCDan>.
 * Chỉ ĐỌC từ sàn + ghi lên phiếu; không xuất HĐ ở đây.
 */
router.post('/shopee-buyer-info/:transactionId', einvoiceAuth, requirePermission('einvoice.create', 'einvoice.issue', 'online_orders.update_status'), async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma! as any
        const txId = String(req.params.transactionId)
        const tx = await prisma.transaction.findUnique({ where: { id: txId } })
        if (!tx) return res.status(404).json({ success: false, error: 'Không thấy phiếu' })
        const rn = String(tx.receiptNumber || '')
        if (!rn.startsWith('ONLINE-')) return res.status(400).json({ success: false, error: 'Không phải đơn sàn' })
        const oo = await prisma.onlineOrder.findFirst({
            where: { orderNumber: rn.replace(/^ONLINE-/, '') }, include: { channel: true },
        })
        if (!oo || String(oo.channel?.platform).toLowerCase() !== 'shopee') {
            return res.status(400).json({ success: false, error: 'Chỉ hỗ trợ đơn Shopee (Lazada/TikTok không có API thông tin HĐ người mua)' })
        }
        const { getPlatformService } = await import('../services/platforms')
        const ch = oo.channel
        const svc: any = getPlatformService('shopee', {
            apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '',
            accessToken: ch.accessToken || undefined, refreshToken: ch.refreshToken || undefined,
            shopId: ch.shopId || undefined,
        } as any)
        const sn = String(oo.externalOrderId || oo.orderNumber).replace(/^SPE-/i, '')
        const info = await svc.getBuyerInvoiceInfo(sn)
        if (!info) return res.json({ success: true, data: null, message: 'Khách không khai thông tin xuất hoá đơn trên Shopee cho đơn này' })
        const laCongTy = info.invoiceType === 'company'
        /* Shopee CHE tên + địa chỉ HĐ CÁ NHÂN (A****b — đo 15/10/2026: 532/532 đơn, mọi trạng thái; email thì rõ). Bản trước ghi
         * nguyên chữ bị che lên phiếu. Nay bỏ trường bị che, giữ trường rõ, và nói ra trường nào bị che. */
        const che: string[] = []
        const ro = (ten: string, v: any) => { const x = String(v ?? '').trim(); if (x && /\*{2,}/.test(x)) { che.push(ten); return '' } return x }
        const vbi = {
            source: 'shopee', fetchedAt: new Date().toISOString(),
            type: info.invoiceType,
            name: ro('tên', laCongTy ? (info.companyName || info.name) : info.name),
            taxCode: ro('MST', laCongTy ? info.companyTaxId : info.taxId),
            address: ro('địa chỉ', laCongTy ? (info.companyAddress || info.address) : info.address),
            email: ro('email', laCongTy ? (info.companyEmail || info.email) : info.email),
            phone: ro('SĐT', info.phone),
            nationalId: ro('CCCD', info.nationalId),
        }
        if (!vbi.name && !vbi.taxCode && !vbi.email && !vbi.nationalId) {
            return res.json({ success: true, data: null, message: `Shopee che thông tin của khách (${che.join(', ') || 'mọi trường'}) — không lấy được; nhờ khách nhắn thông tin hoặc gõ tay` })
        }
        await prisma.transaction.update({ where: { id: txId }, data: { vatBuyerInfo: JSON.stringify(vbi) } as any })
        res.json({ success: true, data: vbi, ...(che.length ? { message: `Shopee che ${che.join(', ')} của khách — chỉ lấy được phần còn lại` } : {}) })
    } catch (err: any) {
        console.error('[shopee-buyer-info]', err?.message || err)
        res.status(502).json({ success: false, error: err?.message || 'Không lấy được thông tin từ Shopee' })
    }
})

/* ── Tra/sửa thông tin người mua THEO MÃ ĐƠN SÀN (ghép lại từ bản đang chạy trên prod).
 * Frontend đã gọi hai đường này từ OrderDetailModal, nhưng cây này không có chúng
 * ⇒  báo "2 lời gọi không khớp route nào" suốt. ── */
// ─── Thông tin xuất HĐ theo MÃ ĐƠN SÀN ──────────────────────────────────────
// Khách nhắn xin hoá đơn thì nhân viên đang đứng ở trang ĐƠN HÀNG ONLINE, tay
// cầm mã đơn — không phải tab hàng đợi xuất HĐ với txId. Cho đọc/ghi thẳng theo
// orderNumber; Transaction của đơn sàn có receiptNumber = 'ONLINE-' + orderNumber.
async function timTxTheoMaDon(prisma: any, orderNumber: string) {
    const ma = String(orderNumber || '').trim()
    if (!ma) return null
    // Đơn cũ trước quy ước ONLINE- có thể mang receipt trần (TIK-xxx) — thử cả hai.
    return await prisma.transaction.findFirst({
        where: { receiptNumber: { in: [`ONLINE-${ma}`, ma] } },
        select: { id: true, receiptNumber: true, total: true, vatBuyerInfo: true },
    })
}

router.get('/buyer/by-order/:orderNumber', einvoiceAuth, requirePermission('einvoice.view', 'online_orders.view'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const tx = await timTxTheoMaDon(prisma, String(req.params.orderNumber || ''))
        if (!tx) {
            res.status(404).json({ success: false, error: 'Đơn chưa có phiếu bán trong hệ thống (chưa đồng bộ xong)' })
            return
        }
        let info: any = null
        try { info = tx.vatBuyerInfo ? JSON.parse(tx.vatBuyerInfo) : null } catch { }
        // Đã có hoá đơn phát hành chưa — có rồi thì thông tin mới chỉ dùng được
        // cho hoá đơn THAY THẾ, phải nói rõ để nhân viên khỏi chờ auto vô ích.
        const issued = await prisma.eInvoice.findFirst({
            where: { transactionId: tx.id, status: { in: ['ISSUING', 'issued', 'SIGNED', 'SENT'] } },
            select: { id: true, invoiceNumber: true, invoiceSymbol: true, status: true },
            orderBy: { createdAt: 'desc' },
        }).catch(() => null)
        res.json({
            success: true,
            data: { txId: tx.id, receiptNumber: tx.receiptNumber, total: tx.total, vatBuyerInfo: info, issuedInvoice: issued },
        })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

// Cùng luật ghi với PUT /queue/receipt/:txId/buyer (email hợp lệ, toàn trường
// rỗng = gỡ yêu cầu) — chỉ khác cách tìm phiếu.
router.put('/buyer/by-order/:orderNumber', einvoiceAuth, requirePermission('einvoice.create', 'einvoice.issue', 'online_orders.update_status'), async (req: AuthRequest, res: Response) => {
    try {
        await ensureTables(req)
        const prisma = req.storePrisma! as any
        const tx = await timTxTheoMaDon(prisma, String(req.params.orderNumber || ''))
        if (!tx) {
            res.status(404).json({ success: false, error: 'Đơn chưa có phiếu bán trong hệ thống (chưa đồng bộ xong)' })
            return
        }
        const b = req.body || {}
        const sv = (v: any) => (v === undefined || v === null ? '' : String(v).trim())
        const info = { name: sv(b.name), taxCode: sv(b.taxCode), address: sv(b.address), email: sv(b.email), nationalId: sv(b.nationalId) }
        if (info.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(info.email)) {
            res.status(400).json({ success: false, error: 'Email không hợp lệ' })
            return
        }
        if (info.nationalId && !/^\d{9,12}$/.test(info.nationalId)) {
            res.status(400).json({ success: false, error: 'CCCD phải là 9–12 chữ số' })
            return
        }
        const has = info.name || info.taxCode || info.address || info.email || info.nationalId
        const saved = await prisma.transaction.update({
            where: { id: tx.id },
            data: { vatBuyerInfo: has ? JSON.stringify(info) : null },
            select: { id: true, vatBuyerInfo: true },
        })
        res.json({ success: true, data: { txId: saved.id, vatBuyerInfo: has ? info : null } })
    } catch (err: any) {
        res.status(500).json({ success: false, error: errMsg(err) })
    }
})

export default router
