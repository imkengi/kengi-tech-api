/* ═══════════════════════════════════════════════════════════════════════════════
 *  HOÁ ĐƠN XML TỪ EMAIL → HÀNG ĐỢI NHẬP HÀNG / PHIẾU CHI CHỜ DUYỆT (26/09/2026)
 *
 *  Chủ shop: "trong phần email có file xml thì sẽ tự động nhập hàng hoặc lấy chi
 *  phí" → "cuối ngày quét 1 lần thôi". Đã chốt: KHÔNG gì tự vào sổ — hàng hoá thì
 *  chờ nhập, dịch vụ thì phiếu chi chờ duyệt; chủ shop soát rồi mới bấm.
 *
 *  Vì sao là HÀNG ĐỢI chứ không phải phiếu nhập nháp: ImportReceiptItem.productId
 *  bắt buộc — phiếu nháp không chứa được dòng hoá đơn CHƯA khớp mã hàng, mà đó
 *  chính là phần cần người quyết (liên kết mã có sẵn hay tạo mã mới). Nên hoá đơn
 *  nằm trong hàng đợi; bấm "Nhập hàng" là mở vào ĐÚNG form Nhập hàng hiện có, y hệt
 *  khi chọn file XML tay (lib/hoaDonDauVao.ts dùng chung).
 *
 *  Luồng quét (chỉ ĐỌC hộp thư — không đánh dấu đã đọc, không xoá thư):
 *    1. tìm thư từ mốc lần quét trước, lọc thư có tệp .xml / .zip (xem cấu trúc
 *       thư trước, chỉ tải thư có tệp)
 *    2. đọc XML hoá đơn TT78 (zip thì giải nén lấy .xml)
 *    3. bỏ: không phải hoá đơn, hoá đơn BÁN RA của chính cửa hàng
 *    4. chống trùng: đã trong hàng đợi (khoá MST|ký hiệu|số) hoặc ĐÃ trong sổ
 *       (phiếu nhập / phiếu chi cùng MST + số HĐ) → ghi 'da-co', không làm gì thêm
 *    5. phân loại hàng hoá / dịch vụ / chưa rõ (xem phanLoai)
 *    6. dịch vụ rõ ràng → phiếu chi CHỜ DUYỆT; còn lại → hàng đợi Nhập Hàng
 *
 *  Đường quay lại: phiếu chi chờ duyệt tạo nhầm → "Chuyển sang nhập hàng" huỷ
 *  phiếu chi (chỉ khi còn chờ duyệt) và đưa hoá đơn về hàng đợi.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { loadMailboxAccounts, withImap, moTaLoiHopThu, HAN_IM_LANG_DAI, type HopThu } from '../lib/hopThuImap'
import {
    parseVnEInvoiceXml, laXmlHoaDon, khopSanPhamHoaDon, hoaDonDaCo, mstCuaHang,
    chuanMst, chuanSoHoaDon, type HoaDonXml, type ParsedInvoiceItem,
} from '../lib/hoaDonDauVao'
import { layXmlTrongZip } from '../lib/giaiNenZip'
import { moTaLoi } from '../lib/gomLoi'
import { khongDau } from '../lib/dvvc'

const BANG = '"HoaDonEmailXml"'
const BANG_LUOT = '"HoaDonEmailLuotQuet"'

/* Chặn cứng để một hộp thư lớn không kéo sập máy 512 MiB / pool 1 kết nối */
/* Xem CẤU TRÚC thư (không tải thân) rất nhẹ — đo 26/09: hộp thư KENGISTORE ~57 thư/ngày,
 * lượt đầu lùi 30 ngày ≈ 1.700 thư. */
const TOI_DA_THU_XET = 2500
const TOI_DA_THU_TAI = 200            // số thư có tệp được tải về
const TOI_DA_BYTE_THU = 25 * 1024 * 1024
const TOI_DA_BYTE_XML = 2 * 1024 * 1024
const TOI_DA_TONG_BYTE = 40 * 1024 * 1024
const TOI_DA_NGAY = 45

// ─── Bảng (tạo lười trong schema cửa hàng — cùng nếp UpgradeRequest) ─────────
const daTaoBang = new Set<string>()
async function tenSchema(prisma: any): Promise<string> {
    const s = (prisma as any).__schema
    if (typeof s === 'string' && s) return s
    const r: any[] = await prisma.$queryRawUnsafe('SELECT current_schema() AS s')
    return String(r[0]?.s || 'mac-dinh')
}

export async function damBaoBang(prisma: any): Promise<void> {
    const schema = await tenSchema(prisma)
    if (daTaoBang.has(schema)) return
    const cau = [
        `CREATE TABLE IF NOT EXISTS ${BANG} (
            "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
            "khoa" TEXT NOT NULL,
            "sellerTaxCode" TEXT, "sellerName" TEXT,
            "buyerTaxCode" TEXT, "buyerName" TEXT,
            "mauSo" TEXT, "kyHieu" TEXT, "invoiceNo" TEXT, "invoiceDate" TIMESTAMP(3),
            "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "vatTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "grandTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "soDong" INTEGER NOT NULL DEFAULT 0,
            "soDongKhop" INTEGER NOT NULL DEFAULT 0,
            "loai" TEXT NOT NULL,
            "lyDoPhanLoai" TEXT,
            "trangThai" TEXT NOT NULL DEFAULT 'cho',
            "tinhChat" TEXT, "canhBao" TEXT, "daCoO" TEXT,
            "xml" TEXT NOT NULL,
            "tenTep" TEXT, "emailFrom" TEXT, "emailSubject" TEXT, "emailDate" TIMESTAMP(3),
            "importReceiptId" TEXT, "expenseId" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT now()
        )`,
        `CREATE UNIQUE INDEX IF NOT EXISTS "HoaDonEmailXml_khoa_key" ON ${BANG} ("khoa")`,
        `CREATE INDEX IF NOT EXISTS "HoaDonEmailXml_trangThai_idx" ON ${BANG} ("trangThai")`,
        `CREATE TABLE IF NOT EXISTS ${BANG_LUOT} (
            "id" TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
            "cheDo" TEXT NOT NULL,
            "batDau" TIMESTAMP(3) NOT NULL DEFAULT now(),
            "xong" TIMESTAMP(3),
            "tuNgay" TIMESTAMP(3),
            "trangThai" TEXT NOT NULL DEFAULT 'dang',
            "soThu" INTEGER NOT NULL DEFAULT 0, "soTep" INTEGER NOT NULL DEFAULT 0,
            "moiHang" INTEGER NOT NULL DEFAULT 0, "moiChiPhi" INTEGER NOT NULL DEFAULT 0,
            "moiChuaRo" INTEGER NOT NULL DEFAULT 0, "daCo" INTEGER NOT NULL DEFAULT 0,
            "boQua" INTEGER NOT NULL DEFAULT 0, "loi" INTEGER NOT NULL DEFAULT 0,
            "ketQua" TEXT
        )`,
        // 06/12/2026 — nhiều hộp thư: {<id hộp>: 'xong' | 'loi'} của lượt ⇒ mốc quét riêng từng hộp (mocQuetCuaHopThu)
        `ALTER TABLE ${BANG_LUOT} ADD COLUMN IF NOT EXISTS "taiKhoan" TEXT`,
    ]
    for (const c of cau) {
        try { await prisma.$executeRawUnsafe(c) }
        catch (e: any) {
            // Hai bản máy cùng tạo một lúc: Postgres có thể ném trùng dù có IF NOT EXISTS
            if (!/already exists|duplicate key value/i.test(String(e?.message || ''))) throw e
        }
    }
    daTaoBang.add(schema)
}

async function coBang(prisma: any): Promise<boolean> {
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"HoaDonEmailXml"') IS NOT NULL AS co`)
    return !!r[0]?.co
}

// ─── Phân loại hàng hoá / dịch vụ ────────────────────────────────────────────
/* Từ khoá dịch vụ — so theo TỪ NGUYÊN VẸN (\p{L} hai bên): "phí" không được bắt
 * "bàn phím", "thuê" không bắt "thuế". Cố ý KHÔNG có "máy chủ"/"lưu trữ" — trùng tên
 * hàng thật (máy chủ Dell, ổ cứng lưu trữ). Chỉ dùng khi KHÔNG dòng nào khớp mã hàng
 * và NCC chưa từng có phiếu nhập — tức là lời gợi ý, người vẫn duyệt. */
const TU_DICH_VU = /(?<!\p{L})(cước|phí|dịch vụ|thuê|thuê bao|tiền điện|điện năng|điện sinh hoạt|tiền nước|nước sinh hoạt|internet|viễn thông|truyền hình|vận chuyển|giao hàng|chuyển phát|quảng cáo|hoa hồng|phần mềm|bản quyền|gia hạn|tên miền|hosting|bảo hiểm|sửa chữa|bảo trì|bảo dưỡng|lắp đặt|tư vấn|đào tạo|kiểm định|xăng|dầu diesel)(?!\p{L})/iu
const DVT_DICH_VU = /^(tháng|kwh|m3|m³|lần|gói|năm|chuyến|km|giờ|dịch vụ|dv|kỳ)$/iu

function laDongDichVu(it: ParsedInvoiceItem): boolean {
    return TU_DICH_VU.test(it.name) || DVT_DICH_VU.test(String(it.unit || '').trim())
}

async function nccCoPhieuNhap(prisma: any, mst: string, ten: string): Promise<boolean> {
    const r: any[] = await prisma.$queryRawUnsafe(
        `SELECT 1 FROM "ImportReceipt" r LEFT JOIN "Supplier" s ON s.id = r."supplierId"
          WHERE r.status <> 'cancelled'
            AND (($1 <> '' AND regexp_replace(COALESCE(s."taxCode", ''), '[^0-9-]', '', 'g') = $1)
                 OR ($2 <> '' AND lower(trim(COALESCE(r."supplierName", ''))) = $2))
          LIMIT 1`, mst, ten.trim().toLowerCase())
    return r.length > 0
}

async function nccCoChiPhiDaDuyet(prisma: any, mst: string): Promise<boolean> {
    if (!mst) return false
    // Chỉ phiếu chi ĐÃ DUYỆT mới là bằng chứng — phiếu chờ có thể chính là phiếu
    // tự tạo nhầm (quét thân thư không phân biệt hàng/dịch vụ)
    const r: any[] = await prisma.$queryRawUnsafe(
        `SELECT 1 FROM "Expense" WHERE status = 'active'
            AND regexp_replace(COALESCE("supplierTaxCode", ''), '[^0-9-]', '', 'g') = $1 LIMIT 1`, mst)
    return r.length > 0
}

export async function phanLoai(prisma: any, hd: HoaDonXml, soDongKhop: number): Promise<{ loai: 'hang' | 'chiphi' | 'chua-ro'; lyDo: string }> {
    const n = hd.items.length
    const mst = chuanMst(hd.sellerTaxCode)
    if (soDongKhop > 0) return { loai: 'hang', lyDo: `${soDongKhop}/${n} dòng khớp mã hàng trong kho` }
    if (await nccCoPhieuNhap(prisma, mst, hd.sellerName)) return { loai: 'hang', lyDo: 'NCC này từng có phiếu nhập hàng' }
    if (await nccCoChiPhiDaDuyet(prisma, mst)) return { loai: 'chiphi', lyDo: 'NCC này trước đây đã duyệt vào chi phí' }
    const dv = hd.items.filter(laDongDichVu)
    if (n > 0 && dv.length === n) return { loai: 'chiphi', lyDo: `mọi dòng là dịch vụ (${dv[0].name.slice(0, 60)})` }
    return {
        loai: 'chua-ro',
        lyDo: dv.length ? `${dv.length}/${n} dòng giống dịch vụ, còn lại chưa khớp mã hàng` : 'chưa khớp mã hàng nào, NCC chưa từng nhập',
    }
}

// ─── Tiện ích ────────────────────────────────────────────────────────────────
function ngayHd(s: string): Date | null {
    const t = String(s || '').trim()
    if (!t) return null
    const d = new Date(/^\d{4}-\d{2}-\d{2}$/.test(t) ? `${t}T00:00:00+07:00` : t)
    return isNaN(d.getTime()) ? null : d
}

function khoaHoaDon(hd: HoaDonXml): string {
    return `${chuanMst(hd.sellerTaxCode) || 'NA'}|${`${hd.mauSo}${hd.kyHieu}`.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}|${chuanSoHoaDon(hd.invoiceNumber)}`
}

function moTaChiPhi(hd: HoaDonXml): string {
    const dong = hd.items.slice(0, 3).map(i => i.name).join('; ')
    const them = hd.items.length > 3 ? ` (+${hd.items.length - 3} dòng)` : ''
    return `HĐ ${hd.mauSo}${hd.kyHieu} số ${hd.invoiceNumber} — ${hd.sellerName || 'NCC'}: ${dong}${them}`.slice(0, 500)
}

async function taoPhieuChiCho(prisma: any, hd: HoaDonXml, khoa: string): Promise<string> {
    const e = await prisma.expense.create({
        data: {
            description: moTaChiPhi(hd),
            amount: hd.totals.grandTotal,
            category: 'Hoá đơn đầu vào',
            date: ngayHd(hd.invoiceDate) || new Date(),
            status: 'pending',               // CHỜ DUYỆT — chưa vào thống kê
            vatAmount: hd.totals.vatTotal || 0,
            supplierName: hd.sellerName || null,
            supplierTaxCode: chuanMst(hd.sellerTaxCode) || null,
            invoiceNo: hd.invoiceNumber,
            invoiceSymbol: `${hd.mauSo}${hd.kyHieu}` || null,
            invoiceDate: ngayHd(hd.invoiceDate),
            sourceRef: khoa,
        },
        select: { id: true },
    })
    return e.id
}

/** Tệp XML lấy từ một thư (kèm thông tin thư để còn lần ngược). */
interface TepXml { ten: string; xml: string; emailFrom: string; emailSubject: string; emailDate: Date | null }

function coTepHoaDon(node: any): boolean {
    if (!node) return false
    const ten = String(node.dispositionParameters?.filename || node.parameters?.name || '').toLowerCase()
    const kieu = String(node.type || '').toLowerCase()
    if (/\.(xml|zip)$/.test(ten)) return true
    if (/(\/xml|\/zip|x-zip)/.test(kieu) && !/^text\/html/.test(kieu)) return true
    return Array.isArray(node.childNodes) && node.childNodes.some(coTepHoaDon)
}

// ─── QUÉT ────────────────────────────────────────────────────────────────────
export type CheDoQuet = 'tu-dong' | 'tay' | 'chay-thu'
/** Một hộp thư trong lượt quét (06/12/2026 — cửa hàng gắn được nhiều hộp thư). */
export interface HopTrongLuot { id: string; email: string; tuNgay: string; soThu: number; soTep: number; loi?: string }
/** Người gửi thư nhắc hoá đơn / biên nhận mà KHÔNG kèm XML (chạy thử theo khoảng ngày) — dò khoản chi định kỳ chưa vào sổ */
export interface NguonThu { nguoiGui: string; so: number; tu: string; den: string; tieuDe: string }

const RE_THU_CHI = /hoa don|invoice|receipt|bien lai|bien nhan|thanh toan|payment|billing|sao ke|statement/

/** Gom thư theo người gửi: số thư, ngày đầu – cuối, tiêu đề mẫu; nhiều thư xếp trước. */
export function gomNguonThu(ds: readonly { from: string; subject: string; date: Date | null }[], toiDa = 80): NguonThu[] {
    const m = new Map<string, { so: number; tu: number; den: number; tieuDe: string }>()
    for (const t of ds) {
        const nguoi = String(t.from || '').trim().toLowerCase()
        if (!nguoi || !RE_THU_CHI.test(khongDau(String(t.subject || '')).toLowerCase())) continue
        const luc = t.date instanceof Date && !Number.isNaN(t.date.getTime()) ? t.date.getTime() : 0
        const g = m.get(nguoi)
        if (!g) m.set(nguoi, { so: 1, tu: luc, den: luc, tieuDe: String(t.subject).slice(0, 120) })
        else { g.so++; if (luc) { g.tu = g.tu ? Math.min(g.tu, luc) : luc; g.den = Math.max(g.den, luc) } }
    }
    const ngay = (n: number) => (n ? new Date(n + 7 * 3600_000).toISOString().slice(0, 10) : '')
    return [...m].map(([nguoiGui, g]) => ({ nguoiGui, so: g.so, tu: ngay(g.tu), den: ngay(g.den), tieuDe: g.tieuDe }))
        .sort((a, b) => b.so - a.so || a.nguoiGui.localeCompare(b.nguoiGui)).slice(0, toiDa)
}

export interface KetQuaQuet {
    cheDo: CheDoQuet
    tuNgay: string
    soThu: number
    soTep: number
    moiHang: number
    moiChiPhi: number
    moiChuaRo: number
    daCo: number
    boQua: number
    loi: string[]
    ghiChu: string[]
    /** MST của chính cửa hàng dùng để lọc hoá đơn bán ra — rỗng = CHƯA khai, không lọc được */
    mstCuaHang: string[]
    mau: Array<{ ncc: string; mst: string; mua: string; so: string; ngay: string; tong: number; loai: string; lyDo: string; ketQua: string; canhBao: string }>
    /** Từng hộp thư: quét từ ngày nào, bao nhiêu thư / tệp, lỗi gì. Hộp lỗi không làm hỏng lượt — nhưng mốc của nó đứng yên. */
    hopThu: HopTrongLuot[]
    /** chỉ có ở lượt chạy thử theo khoảng ngày */
    thuKhac?: NguonThu[]
}

/**
 * MỐC QUÉT CỦA TỪNG HỘP THƯ (thuần — scripts/check-hop-thu-nhieu.ts). `luot` = các lượt 'xong' không phải chạy thử,
 * MỚI → CŨ; cột "taiKhoan" = {<id hộp>: 'xong' | 'loi'} (lượt trước 06/12/2026: NULL).
 * Hộp X lấy lượt gần nhất mà X đọc ĐƯỢC. Lượt NULL chỉ tính cho hộp dạng cũ (addedAt null — hộp duy nhất của thời đó);
 * hộp mới gắn chưa từng được quét ⇒ 30 ngày như lần đầu. Có mốc ⇒ lùi 1 ngày (IMAP SINCE tính theo NGÀY, thư có thể tới
 * trễ — trùng lặp đã có khoá chống). Kẹp trần TOI_DA_NGAY. Hộp hỏng đăng nhập nhiều ngày: lượt vẫn 'xong' nhờ hộp khác
 * nhưng mốc của hộp hỏng ĐỨNG YÊN ⇒ kết nối lại là lượt sau quét bù đúng khoảng bị lỡ.
 */
export function mocQuetCuaHopThu(
    hop: { id: string; addedAt: string | null },
    luot: Array<{ batDau: Date | string; taiKhoan?: string | null }>,
    bayGio: number = Date.now(),
): Date {
    let moc: number | null = null
    for (const l of luot) {
        let doc = false
        if (l.taiKhoan == null || l.taiKhoan === '') doc = hop.addedAt == null
        else { try { doc = JSON.parse(l.taiKhoan)?.[hop.id] === 'xong' } catch { doc = false } }
        const t = new Date(l.batDau).getTime()
        if (doc && Number.isFinite(t)) { moc = t; break }
    }
    const tu = moc != null ? moc - 86400_000 : bayGio - 30 * 86400_000
    return new Date(Math.max(tu, bayGio - TOI_DA_NGAY * 86400_000))
}

/**
 * `khoang` (22/12/2026 — rà chi phí cuối năm): quét thư nhận trong [tu, den) bất kể mốc lượt trước, CHỈ chạy thử — thư cũ hơn
 * cửa sổ quét tự động (45 ngày) chưa từng được đọc. Kèm `thuKhac`: người gửi thư hoá đơn / biên nhận không có XML.
 */
export async function quetHoaDonXmlEmail(prisma: any, opts: { cheDo: CheDoQuet; soNgay?: number; accountId?: string; khoang?: { tu: Date; den: Date } }): Promise<KetQuaQuet> {
    if (opts.khoang) {
        if (opts.cheDo !== 'chay-thu') throw new Error('Quét theo khoảng ngày chỉ dùng cho lượt chạy thử')
        if (!(opts.khoang.den.getTime() > opts.khoang.tu.getTime())) throw new Error('Khoảng ngày quét không hợp lệ')
    }
    const thuKhac: { from: string; subject: string; date: Date | null }[] = []
    const tatCa = await loadMailboxAccounts(prisma)
    if (!tatCa.length) throw new Error('Chưa gắn hộp thư (Hộp Thư → Thêm hộp thư)')
    const hop = opts.accountId && opts.accountId !== 'all' ? tatCa.filter(h => h.id === opts.accountId) : tatCa
    if (!hop.length) throw Object.assign(new Error('Không thấy hộp thư đã chọn — tải lại trang'), { status: 404 })
    const ghi = opts.cheDo !== 'chay-thu'
    if (ghi) await damBaoBang(prisma)
    const daCoBang = ghi || await coBang(prisma)

    /* MỐC: từng hộp thư một — mocQuetCuaHopThu. Chưa quét bao giờ → 30 ngày:
     * đo 26/09 hộp thư KENGISTORE có hoá đơn mua vào từ 16/09 chưa nhập, lùi 7 ngày là
     * bỏ sót; hoá đơn đã nhập rồi thì hoaDonDaCo tự nhận ra, không mời nhập lại.
     * `to_jsonb(l)->>'taiKhoan'`: bảng tạo trước 06/12 mà chưa có lượt GHI nào chạy damBaoBang (chỉ chạy thử) thì chưa
     * có cột — đọc kiểu này ra NULL thay vì lỗi "column does not exist". */
    const bayGio = Date.now()
    const luotCu: any[] = !opts.soNgay && !opts.khoang && daCoBang ? await prisma.$queryRawUnsafe(
        `SELECT l."batDau", to_jsonb(l)->>'taiKhoan' AS "taiKhoan" FROM ${BANG_LUOT} l
          WHERE l."trangThai" = 'xong' AND l."cheDo" <> 'chay-thu' ORDER BY l."batDau" DESC LIMIT 500`) : []
    const tuNgayCua = new Map<string, Date>(hop.map(h => [h.id, opts.khoang ? opts.khoang.tu : opts.soNgay
        ? new Date(bayGio - Math.min(TOI_DA_NGAY, Math.max(1, opts.soNgay)) * 86400_000)
        : mocQuetCuaHopThu(h, luotCu, bayGio)]))
    const tuNgay = new Date(Math.min(...[...tuNgayCua.values()].map(d => d.getTime())))

    const kq: KetQuaQuet = {
        cheDo: opts.cheDo, tuNgay: tuNgay.toISOString(), soThu: 0, soTep: 0,
        moiHang: 0, moiChiPhi: 0, moiChuaRo: 0, daCo: 0, boQua: 0, loi: [], ghiChu: [], mstCuaHang: [], mau: [], hopThu: [],
    }
    let luotId: string | null = null
    if (ghi) {
        const r: any[] = await prisma.$queryRawUnsafe(
            `INSERT INTO ${BANG_LUOT} ("cheDo", "tuNgay") VALUES ($1, $2) RETURNING "id"`, opts.cheDo, tuNgay)
        luotId = r[0]?.id || null
    }

    try {
        const { simpleParser } = require('mailparser') as typeof import('mailparser')

        // ── 1–2. Đọc MỘT hộp thư: gom XML vào bộ nhớ rồi ĐÓNG kết nối IMAP trước khi đụng DB ──
        // Trần thư / dung lượng tính theo TỪNG hộp; hộp nào đọc xong xử lý luôn ⇒ bộ nhớ chỉ giữ XML của một hộp.
        const docHop = async (h: HopThu, tuNgayH: Date, muc: HopTrongLuot): Promise<TepXml[]> => {
            const tep: TepXml[] = []
            const nhan = hop.length > 1 ? `${h.user}: ` : ''
            await withImap(h, async (client) => {
                const lock = await client.getMailboxLock('INBOX', { readOnly: true })
                try {
                    const uids = (await client.search(opts.khoang ? { since: opts.khoang.tu, before: opts.khoang.den } : { since: tuNgayH }, { uid: true }) as number[]) || []
                    const xet = uids.slice(-TOI_DA_THU_XET)
                    if (uids.length > xet.length) kq.ghiChu.push(`${nhan}Hộp thư có ${uids.length} thư từ mốc quét — chỉ xét ${xet.length} thư mới nhất`)
                    const canTai: number[] = []
                    if (xet.length) {
                        for await (const m of client.fetch(xet.join(','), { uid: true, bodyStructure: true, size: true, envelope: !!opts.khoang }, { uid: true })) {
                            if (Number(m.size) > TOI_DA_BYTE_THU) continue
                            if (coTepHoaDon(m.bodyStructure)) canTai.push(Number(m.uid))
                            else if (opts.khoang) {
                                const e = m.envelope
                                thuKhac.push({ from: String(e?.from?.[0]?.address || ''), subject: String(e?.subject || ''), date: e?.date instanceof Date ? e.date : null })
                            }
                        }
                    }
                    const tai = canTai.slice(-TOI_DA_THU_TAI)
                    if (canTai.length > tai.length) kq.ghiChu.push(`${nhan}${canTai.length} thư có tệp — lượt này chỉ đọc ${tai.length} thư mới nhất, lượt sau đọc tiếp`)
                    let tongByte = 0
                    for (const uid of tai) {
                        if (tongByte > TOI_DA_TONG_BYTE) { kq.ghiChu.push(`${nhan}Chạm trần dung lượng một lượt — phần còn lại để lượt sau`); break }
                        const msg = await client.fetchOne(String(uid), { source: true }, { uid: true })
                        if (!msg?.source) continue
                        kq.soThu++
                        muc.soThu++
                        const mail = await simpleParser(msg.source)
                        const meta = {
                            emailFrom: String(mail.from?.text || '').slice(0, 300),
                            emailSubject: String(mail.subject || '').slice(0, 500),
                            emailDate: mail.date instanceof Date ? mail.date : null,
                        }
                        for (const a of mail.attachments || []) {
                            const ten = String(a.filename || '').trim()
                            const noiDung: Buffer | undefined = a.content
                            if (!noiDung?.length) continue
                            if (/\.zip$/i.test(ten) || /zip/i.test(String(a.contentType || ''))) {
                                for (const z of layXmlTrongZip(noiDung)) {
                                    if (z.noiDung.length > TOI_DA_BYTE_XML) continue
                                    tongByte += z.noiDung.length
                                    tep.push({ ten: `${ten} › ${z.ten}`, xml: z.noiDung.toString('utf8'), ...meta })
                                }
                            } else if (/\.xml$/i.test(ten) || /xml/i.test(String(a.contentType || ''))) {
                                if (noiDung.length > TOI_DA_BYTE_XML) continue
                                tongByte += noiDung.length
                                tep.push({ ten, xml: noiDung.toString('utf8'), ...meta })
                            }
                        }
                    }
                } finally { lock.release() }
            }, opts.cheDo === 'tu-dong' ? { socketTimeout: HAN_IM_LANG_DAI } : {})   // lượt 23:00 chạy nền, CPU có lúc bị cắt
            return tep
        }

        // ── 3–6. Xử lý TUẦN TỰ (pool 1 kết nối — không Promise.all) ──
        const mstMinh = await mstCuaHang(prisma)
        kq.mstCuaHang = mstMinh
        if (!mstMinh.length) kq.ghiChu.push('Cửa hàng CHƯA khai mã số thuế (Cài đặt / HĐĐT) — không lọc được hoá đơn BÁN RA của chính mình')
        const daXuLy = new Set<string>()      // cùng hoá đơn gửi 2 lần / nằm ở 2 hộp thư trong cùng lượt
        const xuLy = async (t: TepXml): Promise<void> => {
            try {
                if (!laXmlHoaDon(t.xml)) { kq.boQua++; return }      // tờ khai thuế, XML lạ…
                const hd = parseVnEInvoiceXml(t.xml)
                if (!hd.invoiceNumber || hd.items.length === 0) { kq.boQua++; return }
                const mstBan = chuanMst(hd.sellerTaxCode)
                if (mstBan && mstMinh.includes(mstBan)) { kq.boQua++; return }   // hoá đơn BÁN RA của mình
                const khoa = khoaHoaDon(hd)
                if (daXuLy.has(khoa)) return                                // cùng hoá đơn gửi 2 lần trong lượt
                daXuLy.add(khoa)

                if (daCoBang) {
                    const tonTai: any[] = await prisma.$queryRawUnsafe(`SELECT 1 FROM ${BANG} WHERE "khoa" = $1 LIMIT 1`, khoa)
                    if (tonTai.length) { kq.daCo++; return }               // lượt trước đã lấy
                }

                const ngay = ngayHd(hd.invoiceDate)
                const trongSo = await hoaDonDaCo(prisma, {
                    mst: mstBan, so: hd.invoiceNumber, kyHieu: hd.kyHieu,
                    tenNcc: hd.sellerName, nam: ngay ? ngay.getFullYear() : null,
                })

                // Khớp mã hàng trên BẢN SAO dòng — dữ liệu gốc của hoá đơn giữ nguyên trong XML
                const banSao = hd.items.map(i => ({ ...i }))
                await khopSanPhamHoaDon(prisma, banSao, { autoCreate: false })
                const soDongKhop = banSao.filter(i => i.matched).length
                const pl = await phanLoai(prisma, hd, soDongKhop)

                const canhBao: string[] = []
                const mstMua = chuanMst(hd.buyerTaxCode)
                if (mstMua && mstMinh.length && !mstMinh.includes(mstMua)) canhBao.push(`MST người mua ${mstMua} không phải MST cửa hàng`)
                if (hd.tinhChat) canhBao.push(`Hoá đơn ${hd.tinhChat === 'thay-the' ? 'THAY THẾ' : 'ĐIỀU CHỈNH'} cho HĐ số ${hd.hoaDonLienQuan || '?'} — kiểm HĐ gốc trước khi nhập`)
                if (!(hd.totals.grandTotal > 0)) canhBao.push('XML thiếu tổng tiền thanh toán')

                // Chỉ dịch vụ RÕ RÀNG và không vướng cảnh báo mới tự thành phiếu chi chờ duyệt
                const tuChiPhi = !trongSo && pl.loai === 'chiphi' && canhBao.length === 0
                const trangThai = trongSo ? 'da-co' : tuChiPhi ? 'da-chi-phi' : 'cho'
                const ketQua = trongSo ? `đã có trong sổ (${trongSo.ma})`
                    : tuChiPhi ? 'phiếu chi chờ duyệt'
                    : pl.loai === 'chiphi' ? 'chờ xem (giống chi phí nhưng có cảnh báo)'
                    : 'chờ nhập hàng'

                if (kq.mau.length < (opts.khoang ? 400 : 30)) kq.mau.push({
                    ncc: hd.sellerName.slice(0, 80), mst: mstBan, mua: mstMua, so: hd.invoiceNumber,
                    ngay: hd.invoiceDate, tong: hd.totals.grandTotal, loai: pl.loai, lyDo: pl.lyDo, ketQua,
                    canhBao: canhBao.join(' · '),
                })
                if (trongSo) kq.daCo++
                else if (tuChiPhi) kq.moiChiPhi++
                else if (pl.loai === 'hang') kq.moiHang++
                else kq.moiChuaRo++
                if (!ghi) return

                let expenseId: string | null = null
                if (tuChiPhi) expenseId = await taoPhieuChiCho(prisma, hd, khoa)
                await prisma.$executeRawUnsafe(
                    `INSERT INTO ${BANG} ("khoa", "sellerTaxCode", "sellerName", "buyerTaxCode", "buyerName",
                        "mauSo", "kyHieu", "invoiceNo", "invoiceDate", "subtotal", "vatTotal", "grandTotal",
                        "soDong", "soDongKhop", "loai", "lyDoPhanLoai", "trangThai", "tinhChat", "canhBao", "daCoO",
                        "xml", "tenTep", "emailFrom", "emailSubject", "emailDate", "expenseId")
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
                     ON CONFLICT ("khoa") DO NOTHING`,
                    khoa, mstBan || null, hd.sellerName || null, mstMua || null, hd.buyerName || null,
                    hd.mauSo || null, hd.kyHieu || null, hd.invoiceNumber, ngay,
                    hd.totals.subtotal || 0, hd.totals.vatTotal || 0, hd.totals.grandTotal || 0,
                    hd.items.length, soDongKhop, pl.loai, pl.lyDo, trangThai, hd.tinhChat,
                    canhBao.join(' · ') || null, trongSo ? trongSo.ma : null,
                    t.xml, t.ten.slice(0, 300), t.emailFrom || null, t.emailSubject || null, t.emailDate, expenseId,
                )
            } catch (e) {
                kq.loi.push(`${t.ten}: ${moTaLoi(e).slice(0, 200)}`)
            }
        }

        // Từng hộp: đọc (hỏng ⇒ ghi lỗi, mốc hộp đó đứng yên, sang hộp sau) rồi xử lý luôn
        const taiKhoan: Record<string, 'xong' | 'loi'> = {}
        for (const h of hop) {
            const tuNgayH = tuNgayCua.get(h.id)!
            const muc: HopTrongLuot = { id: h.id, email: h.user, tuNgay: tuNgayH.toISOString(), soThu: 0, soTep: 0 }
            kq.hopThu.push(muc)
            let tep: TepXml[]
            try {
                tep = await docHop(h, tuNgayH, muc)
            } catch (e) {
                muc.loi = moTaLoiHopThu(e, h)
                taiKhoan[h.id] = 'loi'
                kq.ghiChu.push(`Hộp thư ${h.user} không đọc được: ${muc.loi}`)
                continue
            }
            muc.soTep = tep.length
            kq.soTep += tep.length
            for (const t of tep) await xuLy(t)
            taiKhoan[h.id] = 'xong'
        }
        if (kq.hopThu.every(m => m.loi)) {
            // Không hộp nào đọc được ⇒ lượt 'loi' (mọi mốc đứng yên); cron đọc `hopThu` để báo người dùng
            throw Object.assign(new Error(hop.length === 1
                ? String(kq.hopThu[0].loi)
                : `Không đọc được hộp thư nào — ${kq.hopThu.map(m => `${m.email}: ${m.loi}`).join('; ')}`), { hopThu: kq.hopThu })
        }

        if (luotId) await prisma.$executeRawUnsafe(
            `UPDATE ${BANG_LUOT} SET "trangThai" = 'xong', "xong" = now(), "soThu" = $2, "soTep" = $3,
                "moiHang" = $4, "moiChiPhi" = $5, "moiChuaRo" = $6, "daCo" = $7, "boQua" = $8, "loi" = $9, "ketQua" = $10,
                "taiKhoan" = $11
              WHERE "id" = $1`,
            luotId, kq.soThu, kq.soTep, kq.moiHang, kq.moiChiPhi, kq.moiChuaRo, kq.daCo, kq.boQua, kq.loi.length,
            [...kq.ghiChu, ...kq.loi.slice(0, 10)].join('\n').slice(0, 4000) || null, JSON.stringify(taiKhoan))
        if (opts.khoang) kq.thuKhac = gomNguonThu(thuKhac)
        return kq
    } catch (e) {
        if (luotId) await prisma.$executeRawUnsafe(
            `UPDATE ${BANG_LUOT} SET "trangThai" = 'loi', "xong" = now(), "ketQua" = $2 WHERE "id" = $1`,
            luotId, moTaLoi(e).slice(0, 2000)).catch(() => { })
        throw e
    }
}

// ─── HÀNG ĐỢI: danh sách + thao tác ──────────────────────────────────────────
const COT_DS = `"id", "sellerTaxCode", "sellerName", "mauSo", "kyHieu", "invoiceNo", "invoiceDate",
    "subtotal", "vatTotal", "grandTotal", "soDong", "soDongKhop", "loai", "lyDoPhanLoai", "trangThai",
    "tinhChat", "canhBao", "daCoO", "tenTep", "emailSubject", "emailDate", "expenseId", "importReceiptId", "createdAt"`

export async function danhSachHoaDonXml(prisma: any): Promise<{ cho: any[]; chiPhiGanDay: any[]; luotCuoi: any | null; daGanHopThu: boolean }> {
    const daGanHopThu = (await loadMailboxAccounts(prisma)).length > 0
    if (!(await coBang(prisma))) return { cho: [], chiPhiGanDay: [], luotCuoi: null, daGanHopThu }

    /* Dọn trước khi liệt kê: hoá đơn đang chờ mà người dùng đã nhập TAY bằng file
     * (không qua hàng đợi) → đánh dấu 'da-co' để danh sách không mời nhập lần hai. */
    const cho: any[] = await prisma.$queryRawUnsafe(`SELECT ${COT_DS} FROM ${BANG} WHERE "trangThai" = 'cho' ORDER BY "invoiceDate" DESC NULLS LAST LIMIT 200`)
    const conLai: any[] = []
    for (const r of cho) {
        const ngay = r.invoiceDate ? new Date(r.invoiceDate) : null
        const trongSo = await hoaDonDaCo(prisma, { mst: r.sellerTaxCode || '', so: r.invoiceNo, kyHieu: r.kyHieu, tenNcc: r.sellerName, nam: ngay ? ngay.getFullYear() : null })
        if (trongSo) {
            await prisma.$executeRawUnsafe(
                `UPDATE ${BANG} SET "trangThai" = 'da-co', "daCoO" = $2, "updatedAt" = now() WHERE "id" = $1 AND "trangThai" = 'cho'`,
                r.id, trongSo.ma)
            continue
        }
        conLai.push(r)
    }
    const chiPhiGanDay: any[] = await prisma.$queryRawUnsafe(
        `SELECT ${COT_DS} FROM ${BANG} WHERE "trangThai" = 'da-chi-phi' AND "updatedAt" > now() - interval '14 days'
          ORDER BY "invoiceDate" DESC NULLS LAST LIMIT 50`)
    const luot: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM ${BANG_LUOT} ORDER BY "batDau" DESC LIMIT 1`)
    return { cho: conLai, chiPhiGanDay, luotCuoi: luot[0] || null, daGanHopThu }
}

async function docDong(prisma: any, id: string): Promise<any> {
    await damBaoBang(prisma)
    const r: any[] = await prisma.$queryRawUnsafe(`SELECT * FROM ${BANG} WHERE "id" = $1`, id)
    if (!r.length) throw Object.assign(new Error('Không tìm thấy hoá đơn trong hàng đợi'), { status: 404 })
    return r[0]
}

/** Mở hoá đơn vào form Nhập hàng: trả ĐÚNG dạng của POST /import-data/parse-invoice. */
export async function phanTichHoaDonXml(prisma: any, id: string): Promise<any> {
    const r = await docDong(prisma, id)
    const hd = parseVnEInvoiceXml(String(r.xml || ''))
    await khopSanPhamHoaDon(prisma, hd.items, { autoCreate: false })
    return { ...hd, hoaDonEmailId: r.id, trangThai: r.trangThai, canhBao: r.canhBao || null }
}

export async function danhDauDaNhap(prisma: any, id: string, importReceiptId: string): Promise<void> {
    const r = await docDong(prisma, id)
    const pn = await prisma.importReceipt.findUnique({ where: { id: String(importReceiptId) }, select: { id: true } })
    if (!pn) throw Object.assign(new Error('Không tìm thấy phiếu nhập vừa tạo'), { status: 400 })
    await prisma.$executeRawUnsafe(
        `UPDATE ${BANG} SET "trangThai" = 'da-nhap', "importReceiptId" = $2, "updatedAt" = now() WHERE "id" = $1`,
        r.id, pn.id)
}

export async function chuyenThanhChiPhi(prisma: any, id: string): Promise<{ expenseId: string }> {
    const r = await docDong(prisma, id)
    if (r.trangThai === 'da-nhap') throw Object.assign(new Error('Hoá đơn này đã nhập hàng — không chuyển sang chi phí được'), { status: 409 })
    if (r.expenseId) {
        const e = await prisma.expense.findUnique({ where: { id: r.expenseId }, select: { id: true, status: true } })
        if (e && e.status !== 'cancelled') {
            await prisma.$executeRawUnsafe(`UPDATE ${BANG} SET "trangThai" = 'da-chi-phi', "updatedAt" = now() WHERE "id" = $1`, r.id)
            return { expenseId: e.id }
        }
    }
    const hd = parseVnEInvoiceXml(String(r.xml || ''))
    const ngay = ngayHd(hd.invoiceDate)
    const trongSo = await hoaDonDaCo(prisma, { mst: chuanMst(hd.sellerTaxCode), so: hd.invoiceNumber, kyHieu: hd.kyHieu, tenNcc: hd.sellerName, nam: ngay ? ngay.getFullYear() : null })
    if (trongSo) throw Object.assign(new Error(`Hoá đơn đã có trong sổ (${trongSo.ma}) — không tạo thêm phiếu chi`), { status: 409 })
    const expenseId = await taoPhieuChiCho(prisma, hd, r.khoa)
    await prisma.$executeRawUnsafe(
        `UPDATE ${BANG} SET "trangThai" = 'da-chi-phi', "loai" = 'chiphi', "expenseId" = $2, "updatedAt" = now() WHERE "id" = $1`,
        r.id, expenseId)
    return { expenseId }
}

export async function boQuaHoaDonXml(prisma: any, id: string): Promise<void> {
    const r = await docDong(prisma, id)
    if (r.trangThai !== 'cho') throw Object.assign(new Error('Chỉ bỏ qua được hoá đơn đang chờ'), { status: 409 })
    await prisma.$executeRawUnsafe(`UPDATE ${BANG} SET "trangThai" = 'bo-qua', "updatedAt" = now() WHERE "id" = $1`, r.id)
}

/** Phiếu chi tự tạo nhầm (thật ra là hàng) → huỷ phiếu chi CHỜ DUYỆT, đưa về hàng đợi nhập hàng. */
export async function veNhapHang(prisma: any, id: string): Promise<void> {
    const r = await docDong(prisma, id)
    if (r.trangThai !== 'da-chi-phi') throw Object.assign(new Error('Hoá đơn này không ở dạng phiếu chi'), { status: 409 })
    if (r.expenseId) {
        const e = await prisma.expense.findUnique({ where: { id: r.expenseId }, select: { id: true, status: true } })
        if (e && e.status === 'active') {
            throw Object.assign(new Error('Phiếu chi đã được DUYỆT — huỷ phiếu chi ở trang Chi phí trước rồi mới chuyển sang nhập hàng'), { status: 409 })
        }
        if (e && e.status === 'pending') {
            await prisma.expense.update({
                where: { id: e.id },
                data: { status: 'cancelled', cancelledAt: new Date(), cancelReason: 'Chuyển sang nhập hàng (hoá đơn XML từ email)' },
            })
        }
    }
    await prisma.$executeRawUnsafe(
        `UPDATE ${BANG} SET "trangThai" = 'cho', "loai" = 'hang', "expenseId" = NULL, "updatedAt" = now() WHERE "id" = $1`, r.id)
}

/** Quét thân thư (scan-invoices) hỏi: hoá đơn này đã nằm trong hàng đợi XML chưa? */
export async function trongHangDoiXml(prisma: any, mst: string, so: string): Promise<boolean> {
    if (!(await coBang(prisma))) return false
    const r: any[] = await prisma.$queryRawUnsafe(
        `SELECT 1 FROM ${BANG} WHERE "trangThai" IN ('cho', 'da-nhap', 'da-chi-phi')
            AND COALESCE("sellerTaxCode", '') = $1
            AND regexp_replace(regexp_replace(COALESCE("invoiceNo", ''), '\\D', '', 'g'), '^0+', '') = $2 LIMIT 1`,
        chuanMst(mst), chuanSoHoaDon(so))
    return r.length > 0
}
