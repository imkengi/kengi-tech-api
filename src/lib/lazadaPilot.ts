/* ═══════════════════════════════════════════════════════════════════════════════
 *  LAZADA PILOT — định giá + đẩy tồn cho gian Lazada, chạy TRÊN KENGI (14/11/2026)
 *
 *  Chủ shop: "lazada pilot đã đủ chức năng set giá điều chỉnh giá và tính phí chưa" → "làm cho đến khi hoàn thiện chứ sao hỏi"
 *  (bước 3, sau phí THẬT từng đơn — lib/phiLazada — và đổi giá Lazada — lib/dayGiaLenSan). Cùng khuôn TikTok Pilot
 *  (lib/tiktokPilot.ts): mọi thao tác ghi đi qua KẾ HOẠCH (draft) → THỰC THI; chế độ 'preview' (mặc định) thì thực thi không gọi
 *  Lazada; lịch tự chạy TẮT mặc định; khoá idempotency; giành kế hoạch nguyên tử; trần ghi / ngày theo giờ VN; báo chủ shop qua
 *  lib/pilotBaoChuShop. Rào máy chủ chặn (không trông vào giao diện): giá dưới giá sàn (biên tối thiểu sau phí Lazada ĐO từ đơn,
 *  đóng gói, quảng cáo, affiliate, thuế GTGT khai); đổi quá maxPriceChangeRate mỗi lần so với giá ĐỌC THẲNG từ Lazada (trừ khi
 *  đang nâng lên giá sàn); máy tự chạy không HẠ giá khi phí chưa đủ tin; CHƯA BIẾT PHÍ ⇒ không giá nào tính / ghi được.
 *
 *  KHÁC TikTok Pilot:
 *    - Đơn vị đổi giá là TỪNG SKU: Lazada ghi giá theo SKU (UpdatePriceQuantity, chỉ <Price> — LazadaService.updatePrice) nên hàng
 *      nhiều phân loại đổi được; mỗi phân loại lấy giá vốn riêng theo mã kho TRÙNG SellerSku (SKU đại diện của mã — mã một SKU,
 *      hoặc SellerSku = SKU lưu của listing — dùng mã kho đã nối), cùng luật nút "Đẩy giá lên sàn" (lib/dayGiaLenSan).
 *    - Giá đang bán đọc THẲNG GetProducts cả gian (mọi SKU trong 1–2 lời gọi) — hệ thống không có bảng phân loại Lazada. Trang
 *      dùng bản đọc ≤ 5 phút; chu kỳ đọc mới; thực thi dùng bản đọc ≤ 60 giây (chu kỳ vừa đọc thì khỏi đọc lại từng mã).
 *    - SKU có special_price CÒN HIỆU LỰC (đang / sắp chạy — hết hạn thì thôi, LazadaService.kmCuaSku) ⇒ máy để yên GIÁ GỐC cả hai
 *      chiều, người cũng không lập được kế hoạch giá gốc: khách trả giá khuyến mãi (đo 13/11: đơn thật bán đúng special_price) nên
 *      đổi giá gốc không đổi giá khách trả; nâng giá gốc lên trên giá khuyến mãi đang tắt là bật lại nó; Lazada còn có thể từ chối
 *      (4119 SPECIAL_PRICE_RATE_OUT_OF_RANGE). Giá khuyến mãi đi kế hoạch RIÊNG (kind 'promo', mục «Khuyến mãi» — 08/12/2026); giá KM
 *      DƯỚI GIÁ SÀN ⇒ chu kỳ lập NHÁP nâng lên sàn cho người duyệt (không tự ghi).
 *    - Token: Lazada trả IllegalAccessToken / InvalidToken / AccessTokenExpire ⇒ cần uỷ quyền lại (MỘT dòng 'token', dừng ghi
 *      lượt đó). "IP whitelist" KHÔNG phải token — là đường ra mạng của máy chủ (proxy IP tĩnh) — uỷ quyền lại không ích gì ⇒ báo
 *      nguyên văn như lỗi thường.
 *  Trợ lý AI (tool lazada_*, routes/mcpLazadaTools): mục «Trợ lý AI» bên dưới — một người lập kế hoạch nữa, cùng rào chu kỳ.
 *  Khuyến mãi (SalePrice có hạn ngày, kế hoạch người duyệt): mục «Khuyến mãi» bên dưới.
 *  Đăng sản phẩm mới (CreateProduct — kế hoạch người duyệt, hoặc chu kỳ theo HỒ SƠ ĐĂNG khi chủ shop bật): mục «Đăng sản phẩm mới».
 *  Combo & quà tặng (Flexi Combo giảm tiền theo bậc / tặng quà — kế hoạch người duyệt, rào lãi đơn xấu nhất): mục «Combo & quà tặng».
 *  CHƯA làm: combo giảm theo % (Lazada không nói rõ số gửi đọc thế nào), flash sale, voucher người bán trên Lazada.
 * ═══════════════════════════════════════════════════════════════════════════════ */

import crypto from 'crypto'
import { ToolError } from './mcpTypes'
import { tinhGiaDeXuat, danhGiaGia, chanGiaDuoiSan, lyDoPhiChuaDuTin, lyDoChuaBietPhi, dongChuKyChuaBietPhi, SO_DON_TU_GHI, type ThamSoGia, type KetQuaGia, type MauPhi } from './giaShopee'
import { docMauPhiSanPham, docMauPhiTheoNganh, tomTatMauPhi, luuDanhMucSan, timHangKho, lyDoKhongDangDuoc, listingDaCo, tonBanDuoc, thuTuAnh, laDiaChiNoiBo } from './shopeeTuQuan'
import { num, giaVonHangLoat, soBan14Ngay, daBanCuaListing, timUngVien, THIEU_MO_TA, type VonListing } from './shopeeThaoTac'
import { chuanHoaChinhSach, quyetDinhGia, vuotBienDong, dauNgayVN, dayTonChuKy, cauConDuoiSan, nhomHangKho, NGHI_DOI_GIA_MS } from './shopeePilot'
import { chuanHoaLaiRieng, polCua, khoaListing, khoaHangKho, moTaLaiRieng, docDsLaiRieng, TRAN_LAI_RIENG, type LaiRieng } from './laiRiengPilot'
import { goiYAnh, tomTatAnh, TOI_DA_ANH_LAZADA } from './goiYAnhSanPham'
import { baoChuShop, ketQuaDeBao } from './pilotBaoChuShop'
import { ghiDoiCauHinh, NHAN_LAZADA } from './pilotDoiCauHinh'
import { docTrangThaiMay, khoDoiCua, type KhoDoi } from './pilotDoi'
import { apTonBanOnline } from './daChiNhanh'
import { LazadaService, LoiChuaGuiLazada, LoiQuyenApiLazada, type NganhLazada, type ThuocTinhNganhLazada, type ThuongHieuLazada, type ComboLazada, type ThamSoComboLazada } from '../services/platforms/lazada'

const docJson = (s: any, d: any = null) => { try { return s ? JSON.parse(s) : d } catch { return d } }
const kep = (v: any, d: number, min: number, max: number) => Math.min(Math.max(num(v, d), min), max)
const ngayVN = (now = Date.now()) => new Date(now + 7 * 3600_000).toISOString().slice(0, 10)
const vnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`
/** "dd/mm" theo giờ VN */
const ngayThangVN = (ms: number) => { const d = new Date(ms + 7 * 3600_000).toISOString(); return `${d.slice(8, 10)}/${d.slice(5, 7)}` }

// ─── Chính sách ─────────────────────────────────────────────────────────────────

export interface ChinhSachLazada {
    targetMarginRate: number
    minMarginRate: number
    maxPriceChangeRate: number
    maxWritesPerDay: number
    priceStep: number
    packagingCost: number
    adsRate: number
    /** hoa hồng affiliate (tỷ lệ giá bán) — CHỈ vào giá sàn: sàn tính như mọi đơn đều qua affiliate */
    affiliateRate: number
    /** thuế GTGT đầu ra trên giá bán (doanh nghiệp khấu trừ) */
    vatRate: number
    /** chu kỳ đổi giá tối đa bao nhiêu SKU */
    maxRepricePerCycle: number
    /** giá khuyến mãi (special price) lập MỚI / hạ: giảm tối đa bao nhiêu so với giá gốc (08/12/2026 — cùng nút Shopee Pilot) */
    maxDiscountRate: number
    /** khuyến mãi lập MỚI dài tối đa bao nhiêu ngày (tính cả ngày đầu lẫn ngày cuối) */
    maxCampaignDays: number
    /** chu kỳ tự đăng tối đa bao nhiêu mặt hàng mới (theo hồ sơ đăng — 08/12/2026) */
    maxPublishPerCycle: number
    /** publishNewProducts: chu kỳ tự đăng hàng kho có HỒ SƠ ĐĂNG (mặc định TẮT — tạo mã mới trên sàn là việc chủ shop tự bật) */
    automation: { reprice: boolean; syncStock: boolean; publishNewProducts: boolean }
    /** Lãi riêng theo nhóm hàng / mã hàng (08/12/2026, cùng lib/laiRiengPilot với Shopee Pilot) — vắng = mọi SKU theo hai biên lãi
     *  chung ở trên. Tính giá cho MỘT SKU thì lấy chính sách qua polSku / polCua, đừng đọc thẳng targetMarginRate / minMarginRate. */
    marginRules?: LaiRieng[]
}

/** Chuẩn hoá chính sách — phần chung kẹp đúng như Shopee Pilot (lib/shopeePilot.chuanHoaChinhSach), phần riêng ở đây
 *  (cùng mặc định TikTok Pilot: đổi giá BẬT, đẩy tồn TẮT, tối đa 10 SKU / chu kỳ). */
export function chuanHoaChinhSachLazada(x: any): ChinhSachLazada {
    const c = chuanHoaChinhSach(x)
    const tu = x?.automation || {}
    return {
        // chỉ mang trường khi có quy tắc — chính sách chưa khai giữ đúng hình cũ (sổ "Đổi cấu hình" không đổi)
        ...(c.marginRules?.length ? { marginRules: c.marginRules } : {}),
        targetMarginRate: c.targetMarginRate, minMarginRate: c.minMarginRate, maxPriceChangeRate: c.maxPriceChangeRate,
        maxWritesPerDay: c.maxWritesPerDay, priceStep: c.priceStep, packagingCost: c.packagingCost, adsRate: c.adsRate,
        affiliateRate: c.affiliateRate, vatRate: c.vatRate,
        maxRepricePerCycle: Math.floor(kep(x?.maxRepricePerCycle, 10, 0, 50)),
        // khuyến mãi: kẹp như Shopee Pilot (1%–90%, 1–180 ngày) — Lazada còn tự chặn giá KM dưới 20% giá gốc (4119)
        maxDiscountRate: c.maxDiscountRate, maxCampaignDays: c.maxCampaignDays,
        // đăng mới: cùng kẹp Shopee Pilot (0–20 / chu kỳ, mặc định 3) nhưng TẮT mặc định — Shopee bật sẵn vì có từ đầu
        maxPublishPerCycle: Math.floor(kep(x?.maxPublishPerCycle, 3, 0, 20)),
        automation: {
            reprice: typeof tu.reprice === 'boolean' ? tu.reprice : true,
            syncStock: typeof tu.syncStock === 'boolean' ? tu.syncStock : false,
            publishNewProducts: tu.publishNewProducts === true,
        },
    }
}
export const CHINH_SACH_LAZADA_MAC_DINH: ChinhSachLazada = chuanHoaChinhSachLazada({})

/**
 * Chính sách Lazada Pilot của cửa hàng — đọc thẳng, KHÔNG tạo bảng hộ. Cho nút tay "Đẩy giá lên sàn" (lib/dayGiaLenSan): giá sàn
 * ở đó theo đúng biên chủ shop đặt cho Pilot. Chưa từng dùng Pilot ⇒ mặc định. Đọc HỎNG vì lý do khác ⇒ ném: rơi về mặc định có
 * thể LỎNG hơn mức chủ shop đặt — rào an toàn không mở khi hỏng.
 */
export async function docChinhSachLazada(prisma: any): Promise<ChinhSachLazada> {
    let r: any
    try {
        [r] = await prisma.$queryRawUnsafe(`SELECT policy FROM "LazadaPilotConfig" WHERE id = 'default'`)
    } catch (e: any) {
        const loi = `${e?.message || e} ${JSON.stringify(e?.meta || {})}`
        if (/42P01|does not exist|không tồn tại/i.test(loi)) return chuanHoaChinhSachLazada({})
        throw new ToolError('Không đọc được chính sách Lazada Pilot của cửa hàng — không ghi giá khi chưa biết giá sàn chủ shop đặt. Thử lại sau.')
    }
    return chuanHoaChinhSachLazada(docJson(r?.policy, {}))
}

/**
 * Chính sách cho MỘT SKU Lazada: lãi riêng theo mã (SellerSku của SKU → mã kho của SKU) rồi theo nhóm hàng kho (+ hai cấp cha)
 * của mã kho SKU đó. Không quy tắc nào khớp ⇒ nguyên `pol`. KHOÁ y hệt nút «Đẩy giá lên sàn» (lib/dayGiaLenSan, nhánh Lazada:
 * khoaListing({ sku: SellerSku }, vốn của SKU)) — hai đường cùng một giá sàn cho cùng một SKU. KHÔNG lấy SKU lưu của listing làm
 * khoá: Lazada bắt buộc SellerSku từng SKU, phân loại B không được ăn quy tắc của mã A chỉ vì A là SKU đại diện.
 * MỌI chỗ tính giá / giá sàn của một SKU phải đi qua đây — quên một chỗ là chỗ đó hạ dưới sàn riêng (check-lazada-pilot soát nguồn).
 */
export function polSku<T extends ChinhSachLazada>(pol: T, s: { sellerSku?: string | null } | null | undefined, v?: VonListing | null): T & { laiRieng?: LaiRieng } {
    return polCua(pol, khoaListing({ sku: s?.sellerSku || null }, v || null))
}

function thamSoTinh(p: ChinhSachLazada, giaVon: number, phi: MauPhi): ThamSoGia {
    return {
        giaVon, phi,
        bienLoiNhuanPct: p.targetMarginRate * 100,
        bienToiThieuPct: p.minMarginRate * 100,
        phiDongGoi: p.packagingCost,
        phiQuangCaoPct: p.adsRate * 100,
        phiAffiliatePct: p.affiliateRate * 100,
        thueGtgtPct: p.vatRate * 100,
        lamTron: p.priceStep,
    }
}

export interface LichLazada { enabled: boolean; intervalMinutes: number }
export const LICH_LAZADA_MAC_DINH: LichLazada = { enabled: false, intervalMinutes: 180 }
export function chuanHoaLichLazada(x: any): LichLazada {
    return { enabled: x?.enabled === true, intervalMinutes: Math.floor(kep(x?.intervalMinutes, LICH_LAZADA_MAC_DINH.intervalMinutes, 30, 24 * 60)) }
}

export interface CauHinhLazada {
    channelId: string | null
    executionMode: 'preview' | 'auto'
    policy: ChinhSachLazada
    schedule: LichLazada
    nextRunAt: number | null
    lastRunAt: number | null
    lastResult: any
    updatedAt: number
    /** hồ sơ đăng hàng (mục «Đăng sản phẩm mới») — CHỈ đổi qua luuHoSoLazada / xoaHoSoLazada (kho.luuHoSo); luuCauHinh không ghi
     *  cột này: form chính sách mở từ trước gửi lại không đè mất hồ sơ vừa lưu ở tab khác */
    profiles: HoSoDangLazada[]
}

function cauHinhMacDinh(): CauHinhLazada {
    return { channelId: null, executionMode: 'preview', policy: chuanHoaChinhSachLazada({}), schedule: { ...LICH_LAZADA_MAC_DINH }, nextRunAt: null, lastRunAt: null, lastResult: null, updatedAt: 0, profiles: [] }
}

/**
 * HỒ SƠ ĐĂNG HÀNG LAZADA (08/12/2026): kho Kengi không có ngành Lazada, thương hiệu, cân nặng / kích thước gói, thuộc tính ngành —
 * chủ shop khai MỘT lần cho cả NHÓM HÀNG (tên nhóm trong kho) hoặc cho MỘT MÃ; form «Đăng lên Lazada» điền sẵn từ hồ sơ, chu kỳ Tự
 * động dùng hồ sơ để tự đăng (khi chủ shop bật). Hồ sơ theo mã thắng hồ sơ theo nhóm (cùng luật Shopee Pilot). Không có tên / mô tả
 * (lấy từ hàng kho lúc đăng). Thương hiệu: `brandId` của Lazada (GetBrandByPages) — vắng ⇒ "No Brand" tra lúc đăng.
 */
export interface HoSoDangLazada {
    id: string
    scope: 'nhom' | 'sku'
    key: string
    /** ngành LÁ Lazada (chuỗi số) */
    categoryId: string
    categoryPath?: string
    brandId?: string
    brandName?: string
    /** gói hàng: cân nặng (gram), dài / rộng / cao (cm) — Lazada bắt buộc, tính phí vận chuyển theo đây */
    weightGram: number
    lengthCm: number
    widthCm: number
    heightCm: number
    /** thuộc tính ngành theo TÊN khoá Lazada (`name` của GetCategoryAttributes) — giá trị lựa chọn gửi en_name */
    attributes: { name: string; value: string }[]
    updatedAt?: number
}

// ─── Kho lưu ────────────────────────────────────────────────────────────────────

export interface KeHoachLazada {
    id: string
    /** 'price' = đổi giá gốc MỘT SKU (data.khoa / data.price); 'promo' = giá khuyến mãi (data.op 'tao' | 'sua' | 'ket-thuc',
     *  data.lines[] mỗi dòng một SKU — KHÔNG có data.khoa / data.price ở gốc) — mục «Khuyến mãi» bên dưới; 'listing' = đăng MỘT
     *  mặt hàng kho thành mã Lazada mới (data.khoa = "listing:<mã kho>", data.price = giá đăng) — mục «Đăng sản phẩm mới»; 'combo' =
     *  Flexi Combo (data.op 'tao' | 'ket-thuc', data.lines[] mỗi dòng một SKU — KHÔNG có data.khoa / data.price) — mục «Combo & quà tặng» */
    kind: 'price' | 'promo' | 'listing' | 'combo'
    status: string
    idempotencyKey: string | null
    data: any
    result: any
    createdBy: string | null
    createdAt: number
    updatedAt: number
}
export interface NhatKyLazada { id: string; action: string; status: string; planId: string | null; payload: any; response: any; createdAt: number }

export interface KhoLazadaPilot {
    docCauHinh(): Promise<CauHinhLazada | null>
    /** ghi cấu hình — KHÔNG đụng cột hồ sơ đăng (`c.profiles` bỏ qua; đổi hồ sơ qua luuHoSo) */
    luuCauHinh(c: CauHinhLazada): Promise<void>
    /** ghi CẢ danh sách hồ sơ đăng hàng (chỉ cột đó) */
    luuHoSo(ds: HoSoDangLazada[]): Promise<void>
    /* DANH BẠ THƯƠNG HIỆU (bảng "LazadaBrand" + cột "brandScan") */
    docQuetThuongHieu(): Promise<QuetThuongHieu>
    luuQuetThuongHieu(q: QuetThuongHieu): Promise<void>
    /** ghi / cập nhật MỘT trang thương hiệu theo brand_id */
    ghiThuongHieu(ds: ThuongHieuLazada[], luc: number): Promise<void>
    /** thương hiệu có khoá tên HOẶC khoá tên tiếng Anh nằm trong `khoas` (so đúng khoá) */
    thuongHieuTheoKhoa(khoas: string[]): Promise<ThuongHieuLazada[]>
    /** khoá chứa chuỗi `khoa` — khớp đúng trước, tên ngắn trước; tối đa `lim` */
    timThuongHieu(khoa: string, lim: number): Promise<ThuongHieuLazada[]>
    demThuongHieu(): Promise<number>
    taoKeHoach(k: KeHoachLazada): Promise<KeHoachLazada>
    layKeHoach(id: string): Promise<KeHoachLazada | null>
    /** kế hoạch theo khoá idempotency, null khi chưa có — tool AI: gọi lại cùng việc trong ngày ⇒ cùng kế hoạch (08/12/2026) */
    timKeHoachTheoKhoa(khoa: string): Promise<KeHoachLazada | null>
    /** draft → running, nguyên tử. false = bản khác đã giành / không còn là nháp. */
    gianhKeHoach(id: string): Promise<boolean>
    capNhatKeHoach(id: string, status: string, result: any): Promise<void>
    /** draft → cancelled. false = không còn là nháp. */
    huyKeHoach(id: string): Promise<boolean>
    dsKeHoach(lim: number): Promise<KeHoachLazada[]>
    /** kế hoạch tạo từ mốc `tuLuc` */
    dsKeHoachTu(tuLuc: number): Promise<KeHoachLazada[]>
    /** kế hoạch ở các trạng thái `trangThai`, CẬP NHẬT từ mốc `tuLuc`, mới nhất trước — nghỉ 24 giờ tính từ lúc THỰC THI, giá
     *  Pilot ghi lần cuối (giữ giá người sửa) */
    dsKeHoachTheoTrangThai(trangThai: string[], tuLuc: number): Promise<KeHoachLazada[]>
    ghiNhatKy(w: Omit<NhatKyLazada, 'id' | 'createdAt'>): Promise<void>
    dsNhatKy(lim: number): Promise<NhatKyLazada[]>
    demGhiTuLuc(ms: number): Promise<number>
    gianhLich(cu: number, moi: number): Promise<boolean>
    ghiKetQuaLich(luc: number, ketQua: any): Promise<void>
}

/** Ba bảng của Lazada Pilot — tạo lười lần đầu dùng (và trong /admin/migrate). Thời gian là epoch ms (BIGINT). */
export const SQL_TAO_BANG_LAZADA_PILOT = [
    `CREATE TABLE IF NOT EXISTS "LazadaPilotConfig" (
        "id" TEXT NOT NULL, "channelId" TEXT, "executionMode" TEXT NOT NULL DEFAULT 'preview',
        "policy" TEXT NOT NULL DEFAULT '{}', "schedule" TEXT NOT NULL DEFAULT '{}',
        "nextRunAt" BIGINT, "lastRunAt" BIGINT, "lastResult" TEXT, "updatedAt" BIGINT NOT NULL DEFAULT 0,
        CONSTRAINT "LazadaPilotConfig_pkey" PRIMARY KEY ("id"))`,
    `CREATE TABLE IF NOT EXISTS "LazadaPilotPlan" (
        "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "status" TEXT NOT NULL, "idempotencyKey" TEXT,
        "data" TEXT NOT NULL DEFAULT '{}', "result" TEXT, "createdBy" TEXT,
        "createdAt" BIGINT NOT NULL, "updatedAt" BIGINT NOT NULL,
        CONSTRAINT "LazadaPilotPlan_pkey" PRIMARY KEY ("id"))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "LazadaPilotPlan_idempotencyKey_key" ON "LazadaPilotPlan"("idempotencyKey")`,
    `CREATE INDEX IF NOT EXISTS "LazadaPilotPlan_createdAt_idx" ON "LazadaPilotPlan"("createdAt")`,
    `CREATE TABLE IF NOT EXISTS "LazadaPilotWrite" (
        "id" TEXT NOT NULL, "action" TEXT NOT NULL, "status" TEXT NOT NULL, "planId" TEXT,
        "payload" TEXT NOT NULL DEFAULT '{}', "response" TEXT, "createdAt" BIGINT NOT NULL,
        CONSTRAINT "LazadaPilotWrite_pkey" PRIMARY KEY ("id"))`,
    `CREATE INDEX IF NOT EXISTS "LazadaPilotWrite_createdAt_idx" ON "LazadaPilotWrite"("createdAt")`,
    // 08/12/2026: hồ sơ đăng hàng (mục «Đăng sản phẩm mới») — bảng tạo trước ngày này thiếu cột
    `ALTER TABLE "LazadaPilotConfig" ADD COLUMN IF NOT EXISTS "profiles" TEXT NOT NULL DEFAULT '[]'`,
    /* 08/12/2026: DANH BẠ THƯƠNG HIỆU Lazada — CreateProduct bắt brand_id, GetProducts chỉ trả TÊN thương hiệu, GetBrandByPages
     * không lọc theo tên (146.219 thương hiệu / 732 trang, không theo thứ tự chữ — đo 08/12) ⇒ quét dần MỘT lần rồi tra tại chỗ.
     * khoa / khoaEn = LazadaService.khoaThuongHieu của tên / tên tiếng Anh. Tiến độ quét ở cột "brandScan" của cấu hình. */
    `CREATE TABLE IF NOT EXISTS "LazadaBrand" (
        "id" TEXT NOT NULL, "name" TEXT NOT NULL, "nameEn" TEXT NOT NULL DEFAULT '', "khoa" TEXT NOT NULL, "khoaEn" TEXT NOT NULL DEFAULT '',
        "seenAt" BIGINT NOT NULL, CONSTRAINT "LazadaBrand_pkey" PRIMARY KEY ("id"))`,
    `CREATE INDEX IF NOT EXISTS "LazadaBrand_khoa_idx" ON "LazadaBrand"("khoa")`,
    `ALTER TABLE "LazadaPilotConfig" ADD COLUMN IF NOT EXISTS "brandScan" TEXT NOT NULL DEFAULT '{}'`,
]

/** Tiến độ quét danh bạ thương hiệu (cột "brandScan"): `next` = startRow trang kế, `doneAt` = lúc quét xong lượt gần nhất. */
export interface QuetThuongHieu { next: number; total: number | null; startedAt: number | null; doneAt: number | null; updatedAt: number | null; error?: string | null }
const QUET_TH_TRONG: QuetThuongHieu = { next: 0, total: null, startedAt: null, doneAt: null, updatedAt: null }
function chuanQuetTH(x: any): QuetThuongHieu {
    const so = (v: any) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))
    return {
        next: Math.max(0, Math.floor(Number(x?.next) || 0)), total: so(x?.total), startedAt: so(x?.startedAt), doneAt: so(x?.doneAt), updatedAt: so(x?.updatedAt),
        ...(x?.error ? { error: String(x.error).slice(0, 300) } : {}),
    }
}
/** Thoát ký tự đại diện của LIKE (\ % _) — khoá tìm thương hiệu do người gõ. */
const thoatLike = (s: string) => s.replace(/[\\%_]/g, c => `\\${c}`)

const daTaoBang = new WeakSet<object>()
const COT_KH = `id, kind, status, "idempotencyKey", data, result, "createdBy", "createdAt"::float8 AS "createdAt", "updatedAt"::float8 AS "updatedAt"`
function hangKeHoach(r: any): KeHoachLazada {
    return {
        id: r.id, kind: r.kind, status: r.status, idempotencyKey: r.idempotencyKey ?? null,
        data: docJson(r.data, {}), result: docJson(r.result, null), createdBy: r.createdBy ?? null,
        createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
    }
}

/** Kho lưu trên schema của cửa hàng (raw SQL — không phụ thuộc client Prisma sinh lại). */
export function khoSqlLazada(prisma: any): KhoLazadaPilot {
    const chacBang = async () => {
        if (daTaoBang.has(prisma)) return
        for (const sql of SQL_TAO_BANG_LAZADA_PILOT) await prisma.$executeRawUnsafe(sql)
        daTaoBang.add(prisma)
    }
    const q = async (sql: string, ...v: any[]) => { await chacBang(); return prisma.$queryRawUnsafe(sql, ...v) as Promise<any[]> }
    const x = async (sql: string, ...v: any[]) => { await chacBang(); return prisma.$executeRawUnsafe(sql, ...v) as Promise<number> }
    return {
        async docCauHinh() {
            const [r] = await q(`SELECT "channelId", "executionMode", policy, schedule, profiles, "updatedAt"::float8 AS "updatedAt",
                                        "nextRunAt"::float8 AS "nextRunAt", "lastRunAt"::float8 AS "lastRunAt", "lastResult"
                                   FROM "LazadaPilotConfig" WHERE id = 'default'`)
            if (!r) return null
            return {
                channelId: r.channelId ?? null, executionMode: r.executionMode === 'auto' ? 'auto' : 'preview',
                policy: chuanHoaChinhSachLazada(docJson(r.policy, {})), schedule: chuanHoaLichLazada(docJson(r.schedule, {})),
                nextRunAt: r.nextRunAt == null ? null : Number(r.nextRunAt), lastRunAt: r.lastRunAt == null ? null : Number(r.lastRunAt),
                lastResult: docJson(r.lastResult, null), updatedAt: Number(r.updatedAt) || 0,
                profiles: docDsHoSoLazada(r.profiles),
            }
        },
        async luuHoSo(ds) {
            await x(`INSERT INTO "LazadaPilotConfig" (id, profiles, "updatedAt") VALUES ('default', $1, $2)
                     ON CONFLICT (id) DO UPDATE SET profiles = EXCLUDED.profiles`, JSON.stringify(ds || []), Date.now())
        },
        async docQuetThuongHieu() {
            const [r] = await q(`SELECT "brandScan" FROM "LazadaPilotConfig" WHERE id = 'default'`)
            return chuanQuetTH(docJson(r?.brandScan, {}))
        },
        async luuQuetThuongHieu(qt) {
            await x(`INSERT INTO "LazadaPilotConfig" (id, "brandScan", "updatedAt") VALUES ('default', $1, $2)
                     ON CONFLICT (id) DO UPDATE SET "brandScan" = EXCLUDED."brandScan"`, JSON.stringify(chuanQuetTH(qt)), Date.now())
        },
        async ghiThuongHieu(ds, lucGhi) {
            // trùng brand_id trong CÙNG một lệnh ⇒ Postgres từ chối ON CONFLICT DO UPDATE ("cannot affect row a second time")
            const theoId = new Map<string, ThuongHieuLazada>()
            for (const b of ds || []) if (b?.id && String(b.ten || b.tenEn || '').trim()) theoId.set(String(b.id), b)
            const dong = [...theoId.values()]
            for (let i = 0; i < dong.length; i += 250) {
                const lo = dong.slice(i, i + 250)
                const v: any[] = []
                const giaTri = lo.map((b, j) => {
                    const ten = String(b.ten || b.tenEn).trim().slice(0, 200), tenEn = String(b.tenEn || '').trim().slice(0, 200)
                    v.push(String(b.id), ten, tenEn, LazadaService.khoaThuongHieu(ten), LazadaService.khoaThuongHieu(tenEn), lucGhi)
                    const o = j * 6
                    return `($${o + 1}, $${o + 2}, $${o + 3}, $${o + 4}, $${o + 5}, $${o + 6})`
                })
                await x(`INSERT INTO "LazadaBrand" (id, name, "nameEn", khoa, "khoaEn", "seenAt") VALUES ${giaTri.join(', ')}
                         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, "nameEn" = EXCLUDED."nameEn", khoa = EXCLUDED.khoa,
                         "khoaEn" = EXCLUDED."khoaEn", "seenAt" = EXCLUDED."seenAt"`, ...v)
            }
        },
        async thuongHieuTheoKhoa(khoas) {
            const ks = [...new Set((khoas || []).filter(Boolean))]
            if (!ks.length) return []
            const rs = await q(`SELECT id, name, "nameEn" FROM "LazadaBrand" WHERE khoa = ANY($1::text[]) OR "khoaEn" = ANY($1::text[]) LIMIT 200`, ks)
            return rs.map(r => ({ id: String(r.id), ten: String(r.name || ''), tenEn: String(r.nameEn || '') }))
        },
        async timThuongHieu(khoa, lim) {
            if (!khoa) return []
            const rs = await q(`SELECT id, name, "nameEn" FROM "LazadaBrand" WHERE khoa LIKE $1 ESCAPE '\\' OR "khoaEn" LIKE $1 ESCAPE '\\'
                                ORDER BY (khoa = $2 OR "khoaEn" = $2) DESC, length(name) ASC, name ASC LIMIT $3`,
                `%${thoatLike(khoa)}%`, khoa, Math.min(Math.max(Math.floor(lim) || 20, 1), 50))
            return rs.map(r => ({ id: String(r.id), ten: String(r.name || ''), tenEn: String(r.nameEn || '') }))
        },
        async demThuongHieu() {
            const [r] = await q(`SELECT COUNT(*)::int AS n FROM "LazadaBrand"`)
            return Number(r?.n) || 0
        },
        async luuCauHinh(c) {
            // KHÔNG ghi lastRunAt / lastResult ở đây — đó là việc của lượt chạy theo lịch (ghiKetQuaLich)
            await x(`INSERT INTO "LazadaPilotConfig" (id, "channelId", "executionMode", policy, schedule, "nextRunAt", "updatedAt")
                     VALUES ('default', $1, $2, $3, $4, $5, $6)
                     ON CONFLICT (id) DO UPDATE SET "channelId" = EXCLUDED."channelId", "executionMode" = EXCLUDED."executionMode",
                     policy = EXCLUDED.policy, schedule = EXCLUDED.schedule, "nextRunAt" = EXCLUDED."nextRunAt", "updatedAt" = EXCLUDED."updatedAt"`,
                c.channelId, c.executionMode, JSON.stringify(c.policy), JSON.stringify(c.schedule || LICH_LAZADA_MAC_DINH), c.nextRunAt, Date.now())
        },
        async gianhLich(cu, moi) {
            return (await x(`UPDATE "LazadaPilotConfig" SET "nextRunAt" = $2 WHERE id = 'default' AND "nextRunAt" = $1`, cu, moi)) === 1
        },
        async ghiKetQuaLich(luc, ketQua) {
            await x(`UPDATE "LazadaPilotConfig" SET "lastRunAt" = $1, "lastResult" = $2 WHERE id = 'default'`, luc, JSON.stringify(ketQua).slice(0, 20000))
        },
        async taoKeHoach(k) {
            const rs = await q(`INSERT INTO "LazadaPilotPlan" (id, kind, status, "idempotencyKey", data, result, "createdBy", "createdAt", "updatedAt")
                                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING ${COT_KH}`,
                k.id, k.kind, k.status, k.idempotencyKey, JSON.stringify(k.data), k.result == null ? null : JSON.stringify(k.result), k.createdBy, k.createdAt, k.updatedAt)
            if (rs[0]) return hangKeHoach(rs[0])
            const [cu] = k.idempotencyKey ? await q(`SELECT ${COT_KH} FROM "LazadaPilotPlan" WHERE "idempotencyKey" = $1`, k.idempotencyKey) : []
            if (!cu) throw new Error('Không lưu được kế hoạch')
            return hangKeHoach(cu)
        },
        async layKeHoach(id) {
            const [r] = await q(`SELECT ${COT_KH} FROM "LazadaPilotPlan" WHERE id = $1`, id)
            return r ? hangKeHoach(r) : null
        },
        async timKeHoachTheoKhoa(khoa) {
            const [r] = await q(`SELECT ${COT_KH} FROM "LazadaPilotPlan" WHERE "idempotencyKey" = $1`, khoa)
            return r ? hangKeHoach(r) : null
        },
        async gianhKeHoach(id) {
            return (await x(`UPDATE "LazadaPilotPlan" SET status = 'running', "updatedAt" = $2 WHERE id = $1 AND status = 'draft'`, id, Date.now())) === 1
        },
        async capNhatKeHoach(id, status, result) {
            await x(`UPDATE "LazadaPilotPlan" SET status = $2, result = $3, "updatedAt" = $4 WHERE id = $1`, id, status, result == null ? null : JSON.stringify(result), Date.now())
        },
        async huyKeHoach(id) {
            return (await x(`UPDATE "LazadaPilotPlan" SET status = 'cancelled', "updatedAt" = $2 WHERE id = $1 AND status = 'draft'`, id, Date.now())) === 1
        },
        async dsKeHoach(lim) {
            return (await q(`SELECT ${COT_KH} FROM "LazadaPilotPlan" ORDER BY "createdAt" DESC LIMIT $1`, lim)).map(hangKeHoach)
        },
        async dsKeHoachTu(tuLuc) {
            return (await q(`SELECT ${COT_KH} FROM "LazadaPilotPlan" WHERE "createdAt" >= $1 ORDER BY "createdAt" DESC LIMIT 2000`, tuLuc)).map(hangKeHoach)
        },
        async dsKeHoachTheoTrangThai(trangThai, tuLuc) {
            return (await q(`SELECT ${COT_KH} FROM "LazadaPilotPlan" WHERE status = ANY($1::text[]) AND "updatedAt" >= $2 ORDER BY "updatedAt" DESC LIMIT 2000`,
                trangThai, tuLuc)).map(hangKeHoach)
        },
        async ghiNhatKy(w) {
            await x(`INSERT INTO "LazadaPilotWrite" (id, action, status, "planId", payload, response, "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                crypto.randomUUID(), w.action, w.status, w.planId, JSON.stringify(w.payload ?? {}), w.response == null ? null : JSON.stringify(w.response).slice(0, 20000), Date.now())
        },
        async dsNhatKy(lim) {
            const rs = await q(`SELECT id, action, status, "planId", payload, response, "createdAt"::float8 AS "createdAt" FROM "LazadaPilotWrite" ORDER BY "createdAt" DESC LIMIT $1`, lim)
            return rs.map(r => ({ id: r.id, action: r.action, status: r.status, planId: r.planId ?? null, payload: docJson(r.payload, {}), response: docJson(r.response, null), createdAt: Number(r.createdAt) }))
        },
        async demGhiTuLuc(ms) {
            // dòng 'config' (ai đổi cấu hình) không phải lệnh ghi lên Lazada — không tính trần ghi / ngày
            const [r] = await q(`SELECT COUNT(*)::int AS n FROM "LazadaPilotWrite" WHERE "createdAt" >= $1 AND action <> 'config'`, ms)
            return Number(r?.n) || 0
        },
    }
}

/** Kho trong bộ nhớ — cho bộ kiểm (cùng hợp đồng với khoSqlLazada). `dongHo` = đồng hồ đóng dấu updatedAt / createdAt sổ ghi. */
export function khoBoNhoLazada(dongHo: () => number = () => Date.now()): KhoLazadaPilot & { _keHoach: KeHoachLazada[]; _nhatKy: NhatKyLazada[]; _danhBa: Map<string, ThuongHieuLazada & { khoa: string; khoaEn: string }> } {
    let cfg: CauHinhLazada | null = null
    const keHoach: KeHoachLazada[] = []
    const nhatKy: NhatKyLazada[] = []
    let quetTH: QuetThuongHieu = { ...QUET_TH_TRONG }
    const danhBa = new Map<string, ThuongHieuLazada & { khoa: string; khoaEn: string }>()
    const sao = <T>(v: T): T => JSON.parse(JSON.stringify(v))
    return {
        _keHoach: keHoach, _nhatKy: nhatKy, _danhBa: danhBa,
        async docCauHinh() { return cfg ? sao(cfg) : null },
        // như bản SQL: luuCauHinh KHÔNG ghi hồ sơ đăng (giữ bản đang lưu), luuHoSo chỉ ghi hồ sơ
        async luuCauHinh(c) { cfg = sao({ ...c, lastRunAt: cfg?.lastRunAt ?? null, lastResult: cfg?.lastResult ?? null, updatedAt: Date.now(), profiles: cfg?.profiles ?? [] }) },
        async luuHoSo(ds) { cfg = sao({ ...(cfg || cauHinhMacDinh()), profiles: ds || [] }) },
        async docQuetThuongHieu() { return sao(quetTH) },
        async luuQuetThuongHieu(qt) { quetTH = chuanQuetTH(qt) },
        async ghiThuongHieu(ds) {
            for (const b of ds || []) {
                if (!b?.id || !String(b.ten || b.tenEn || '').trim()) continue
                const ten = String(b.ten || b.tenEn).trim(), tenEn = String(b.tenEn || '').trim()
                danhBa.set(String(b.id), { id: String(b.id), ten, tenEn, khoa: LazadaService.khoaThuongHieu(ten), khoaEn: LazadaService.khoaThuongHieu(tenEn) })
            }
        },
        async thuongHieuTheoKhoa(khoas) {
            const ks = new Set((khoas || []).filter(Boolean))
            return [...danhBa.values()].filter(b => ks.has(b.khoa) || (!!b.khoaEn && ks.has(b.khoaEn))).map(b => ({ id: b.id, ten: b.ten, tenEn: b.tenEn }))
        },
        async timThuongHieu(khoa, lim) {
            if (!khoa) return []
            return [...danhBa.values()].filter(b => b.khoa.includes(khoa) || b.khoaEn.includes(khoa))
                .sort((a, b) => Number(b.khoa === khoa || b.khoaEn === khoa) - Number(a.khoa === khoa || a.khoaEn === khoa) || a.ten.length - b.ten.length || a.ten.localeCompare(b.ten))
                .slice(0, Math.min(Math.max(Math.floor(lim) || 20, 1), 50)).map(b => ({ id: b.id, ten: b.ten, tenEn: b.tenEn }))
        },
        async demThuongHieu() { return danhBa.size },
        async gianhLich(cu, moi) { if (!cfg || cfg.nextRunAt !== cu) return false; cfg.nextRunAt = moi; return true },
        async ghiKetQuaLich(luc, ketQua) { if (cfg) { cfg.lastRunAt = luc; cfg.lastResult = sao(ketQua) } },
        async taoKeHoach(k) {
            const cu = k.idempotencyKey ? keHoach.find(x => x.idempotencyKey === k.idempotencyKey) : null
            if (cu) return sao(cu)
            keHoach.push(sao(k)); return sao(k)
        },
        async layKeHoach(id) { const k = keHoach.find(x => x.id === id); return k ? sao(k) : null },
        async timKeHoachTheoKhoa(khoa) { const k = keHoach.find(x => x.idempotencyKey === khoa); return k ? sao(k) : null },
        async gianhKeHoach(id) { const k = keHoach.find(x => x.id === id); if (!k || k.status !== 'draft') return false; k.status = 'running'; k.updatedAt = dongHo(); return true },
        async capNhatKeHoach(id, status, result) { const k = keHoach.find(x => x.id === id); if (k) { k.status = status; k.result = sao(result); k.updatedAt = dongHo() } },
        async huyKeHoach(id) { const k = keHoach.find(x => x.id === id); if (!k || k.status !== 'draft') return false; k.status = 'cancelled'; k.updatedAt = dongHo(); return true },
        async dsKeHoach(lim) { return sao([...keHoach].sort((a, b) => b.createdAt - a.createdAt).slice(0, lim)) },
        async dsKeHoachTu(tuLuc) { return sao(keHoach.filter(k => k.createdAt >= tuLuc)) },
        async dsKeHoachTheoTrangThai(trangThai, tuLuc) {
            return sao(keHoach.filter(k => trangThai.includes(k.status) && k.updatedAt >= tuLuc).sort((a, b) => b.updatedAt - a.updatedAt))
        },
        async ghiNhatKy(w) { nhatKy.push({ ...sao(w), id: crypto.randomUUID(), createdAt: dongHo() }) },
        async dsNhatKy(lim) { return sao([...nhatKy].sort((a, b) => b.createdAt - a.createdAt).slice(0, lim)) },
        async demGhiTuLuc(ms) { return nhatKy.filter(w => w.createdAt >= ms && w.action !== 'config').length },
    }
}

// ─── Ngữ cảnh ───────────────────────────────────────────────────────────────────

/** Phần LazadaService Pilot dùng — bộ kiểm thay bằng Lazada giả ghi lại mọi lời gọi. */
export interface DichVuLazada {
    testConnection(): Promise<{ success: boolean; shopName?: string; error?: string }>
    /** GetProducts cả gian, mọi trang (items[].skus[] có SkuId / SellerSku / price / special_price / Status) — NÉM khi hỏng */
    docSanPhamTho(o?: { options1?: boolean; toiDaTrang?: number }): Promise<{ items: any[]; tong: number; catTai?: string }>
    /** UpdatePriceQuantity MỘT SKU, chỉ <Price> — GHI SÀN THẬT */
    updatePrice(itemId: string, price: number, skuId?: string, sellerSku?: string): Promise<void>
    /** UpdatePriceQuantity MỘT SKU: Price + SalePrice + SaleStartDate / SaleEndDate (ngày VN, "" cả hai = Long Time) — GHI SÀN THẬT.
     *  Vắng ⇒ kế hoạch khuyến mãi không ghi được (báo, không đoán đường khác). */
    updateSalePrice?(o: { itemId: string; skuId?: string; sellerSku?: string; gia: number; giaKm: number; tuNgay: string; denNgay: string }): Promise<void>
    /** danh mục gian (cùng đường nút "Đồng bộ") — chu kỳ tự làm mới khi bản lưu cũ; bộ kiểm không giả thì chu kỳ bỏ bước này */
    fetchProducts?(): Promise<{ products: any[]; total?: number }>
    /** giao dịch tài chính thô (QueryTransactionDetails) — bước kiểm kết nối; bộ kiểm không giả thì bỏ bước đó */
    docGiaoDichTaiChinh?(o: { tu: string; den: string; toiDaTrang?: number }): Promise<{ dong: any[]; catTai?: string }>
    /* ĐĂNG SẢN PHẨM MỚI (08/12/2026, LazadaService mục «Đăng sản phẩm mới») — vắng ⇒ form / kế hoạch đăng báo "chưa hỗ trợ" */
    /** cây ngành vi_VN đã trải phẳng (nhớ 12 giờ) — NÉM khi hỏng */
    docCayNganh?(now?: number): Promise<NganhLazada[]>
    /** ngành Lazada gợi ý theo tên + ảnh (đường ngành tiếng Anh — map sang cây vi_VN theo id) */
    goiYNganh?(tenSp: string, anhUrl?: string | null): Promise<{ id: string; ten: string; duong: string }[]>
    /** thuộc tính MỘT ngành (nhớ 12 giờ) */
    docThuocTinhNganh?(categoryId: string | number, now?: number): Promise<ThuocTinhNganhLazada[]>
    /** MỘT trang GetBrandByPages (≤ 200) — danh bạ thương hiệu quét dần (Lazada không lọc theo tên) */
    trangThuongHieu?(startRow: number, pageSize?: number): Promise<{ ds: ThuongHieuLazada[]; tong: number | null; soTrang: number | null }>
    /** MigrateImage — ảnh công khai ⇒ ảnh trên kho Lazada — GHI kho ảnh (không đụng sản phẩm) */
    chuyenAnh?(url: string): Promise<string>
    /** CreateProduct ĐÚNG MỘT lần — GHI SÀN THẬT, TẠO MÃ MỚI */
    taoSanPham?(payload: any): Promise<{ itemId: string; skus: { sellerSku: string; skuId: string; shopSku: string }[]; trangThai: string }>
    /* COMBO & QUÀ TẶNG (Flexi Combo — 08/12/2026, LazadaService mục «Flexi Combo»; cần nhóm quyền «Flexicombo API») — vắng ⇒ kế
     * hoạch combo không ghi được (báo, không đoán đường khác) */
    /** CreateFlexiCombo ĐÚNG MỘT lần — GHI SÀN THẬT, TẠO MỚI */
    taoFlexiCombo?(o: ThamSoComboLazada): Promise<{ id: string }>
    /** AddFlexiComboProducts ĐÚNG MỘT lần — GHI SÀN THẬT; trả SKU Lazada không thêm được */
    themSpFlexiCombo?(id: string, skuIds: string[]): Promise<{ hong: Record<string, string> }>
    /** SkuId đang nằm trong combo (đọc) */
    dsSpFlexiCombo?(id: string, toiDaTrang?: number): Promise<string[]>
    /** chi tiết MỘT combo (đọc) */
    chiTietFlexiCombo?(id: string): Promise<ComboLazada>
    /** một trang danh sách combo của gian (đọc) — bước kiểm kết nối «Quyền combo», dò lại combo vừa tạo khi mất kết nối */
    dsFlexiCombo?(o?: { trang?: number; kichThuoc?: number; ten?: string; trangThai?: string }): Promise<{ ds: ComboLazada[]; tong: number | null }>
    /** DeactivateFlexiCombo ĐÚNG MỘT lần — GHI SÀN THẬT */
    tatFlexiCombo?(id: string): Promise<void>
    /** moDichVuLazada ghi lý do khi làm mới token HỎNG — lượt đó không ghi gì lên Lazada */
    loiLamMoiToken?: string | null
}

/** banDocSan: bản đọc sàn của lượt chạy thử — shopeePilot.dayTonChuKy đưa lại cho lượt thật (lib/dayTonLenSan) */
export interface KetQuaDayTonGon { ok: boolean; loi?: string; data?: any; banDocSan?: any }

export interface NgCanhLazada {
    prisma: any
    kho: KhoLazadaPilot
    nguoi?: string | null
    /** Lazada giả cho bộ kiểm; bỏ trống ⇒ LazadaService thật bằng token của gian (tự làm mới khi sắp hết hạn) */
    taoLazada?: (ch: any) => Promise<DichVuLazada>
    /** đẩy tồn giả cho bộ kiểm; bỏ trống ⇒ lib/dayTonLenSan */
    dayTon?: (prisma: any, channelId: string, o: { dryRun?: boolean; docSanTruoc?: any }) => Promise<KetQuaDayTonGon>
    bayGio?: () => number
    /** Trung tâm Pilot giả cho bộ kiểm (dừng khẩn cấp / gian tạm dừng); bỏ trống ⇒ SQL trên schema cửa hàng */
    doi?: KhoDoi
    /** dịch vụ đã mở trong lượt này (theo gian) — mở MỘT lần mỗi lượt: mỗi lần mở có thể làm mới token */
    _dichVu?: Map<string, Promise<DichVuLazada>>
}

const luc = (ctx: NgCanhLazada) => (ctx.bayGio ? ctx.bayGio() : Date.now())

/** LazadaService của gian — làm mới access token nếu còn < 5 phút (cùng luật cron/autoSync). Làm mới hỏng ⇒ đọc lại kênh (bản
 *  khác có thể VỪA làm mới — refresh token mình cầm đã bị thay): token KHÁC còn hạn thì dùng; không thì ghi lý do lên dịch vụ. */
export async function moDichVuLazada(prisma: any, ch: any): Promise<DichVuLazada> {
    const svc = new LazadaService({
        apiKey: ch.apiKey || '', apiSecret: ch.apiSecret || '', accessToken: ch.accessToken || '',
        refreshToken: ch.refreshToken || '', shopId: ch.shopId || '',
    } as any)
    if (ch.tokenExpiresAt && new Date(ch.tokenExpiresAt).getTime() < Date.now() + 5 * 60_000) {
        try {
            const t = await svc.refreshAccessToken()
            if (!t?.accessToken) throw new Error('Lazada không trả access token mới')
            ;(svc as any).credentials.accessToken = t.accessToken
            ;(svc as any).credentials.refreshToken = t.refreshToken || ch.refreshToken || ''
            const het = new Date(Date.now() + (Number(t.expiresIn) || 604800) * 1000)
            await prisma.onlineChannel.update({
                where: { id: ch.id },
                data: { accessToken: t.accessToken, refreshToken: t.refreshToken || ch.refreshToken, tokenExpiresAt: het },
            })
            Object.assign(ch, { accessToken: t.accessToken, refreshToken: t.refreshToken || ch.refreshToken, tokenExpiresAt: het })
        } catch (e: any) {
            const lyDo = String(e?.message || e || 'không rõ').slice(0, 300)
            let moi: any = null
            try { moi = await prisma.onlineChannel.findUnique({ where: { id: ch.id } }) } catch { moi = null }
            const hetMoi = moi?.tokenExpiresAt ? new Date(moi.tokenExpiresAt).getTime() : 0
            if (moi?.accessToken && moi.accessToken !== ch.accessToken && (!hetMoi || hetMoi > Date.now() + 60_000)) {
                ;(svc as any).credentials.accessToken = moi.accessToken
                ;(svc as any).credentials.refreshToken = moi.refreshToken || ''
                Object.assign(ch, { accessToken: moi.accessToken, refreshToken: moi.refreshToken, tokenExpiresAt: moi.tokenExpiresAt })
                console.log(`[LazadaPilot] làm mới token ${ch.name} hỏng (${lyDo}) — dùng token bản khác vừa làm mới`)
            } else {
                console.warn(`[LazadaPilot] làm mới token ${ch.name} hỏng:`, lyDo)
                ;(svc as any).loiLamMoiToken = lyDo
            }
        }
    }
    return svc as unknown as DichVuLazada
}

/** LazadaService của gian, mở MỘT lần mỗi lượt (chu kỳ / thực thi / lập kế hoạch). */
function dichVu(ctx: NgCanhLazada, ch: any): Promise<DichVuLazada> {
    const bo = (ctx._dichVu ||= new Map())
    let fb = bo.get(ch.id)
    if (!fb) { fb = ctx.taoLazada ? ctx.taoLazada(ch) : moDichVuLazada(ctx.prisma, ch); bo.set(ch.id, fb) }
    return fb
}

/** Lỗi TOKEN của Lazada (hết hạn / sai / thiếu) — cần chủ shop uỷ quyền lại. KHÔNG gồm "IP whitelist" (đường ra mạng của máy chủ). */
const MA_LOI_TOKEN_LAZADA = /IllegalAccessToken|InvalidToken|AccessTokenExpire|MissingParameter:access_token|Lazada refresh error/i
/** Token Lazada hỏng — chu kỳ dừng ghi, báo MỘT dòng action 'token'. `lyDo` = lời gốc, message = câu chỉ đường. */
export class LoiTokenLazada extends ToolError {
    constructor(readonly lyDo: string, tenGian?: string | null) { super(cauUyQuyenLaiLazada(tenGian, lyDo)) }
}
export const laLoiTokenLazada = (e: any): boolean => e instanceof LoiTokenLazada || MA_LOI_TOKEN_LAZADA.test(String(e?.message || e || ''))

/** Câu báo uỷ quyền lại — ĐƯỜNG BẤM đứng đầu (thông báo chủ shop cắt 180 ký tự / việc), lý do kỹ thuật để cuối. */
export function cauUyQuyenLaiLazada(tenGian: string | null | undefined, lyDo: string): string {
    const gian = tenGian ? `gian Lazada "${tenGian}"` : 'gian Lazada'
    const duong = 'Đơn Hàng Online → nút «Kênh bán hàng» → nút «Cấp lại quyền» ở dòng của gian'
    const ly = String(lyDo || 'không rõ').slice(0, 200)
    return laLoiMang(lyDo)
        ? `Không làm mới được token ${gian} (mất kết nối?) — Pilot dừng ghi lên Lazada lượt này; lặp lại thì uỷ quyền lại: ${duong}. (${ly})`
        : `Cần uỷ quyền lại ${gian} — ${duong}. Pilot dừng ghi lên Lazada lượt này. (${ly})`
}

/** Lỗi mạng sau khi đã gửi: không biết Lazada đã nhận chưa ⇒ 'uncertain'. */
function laLoiMang(e: any): boolean {
    return !(e instanceof ToolError) && /fetch failed|network|ECONNRESET|ETIMEDOUT|socket|aborted|EAI_AGAIN|timeout/i.test(String(e?.message || e))
}

async function dayTon(ctx: NgCanhLazada, channelId: string, o: { dryRun?: boolean; docSanTruoc?: any }): Promise<KetQuaDayTonGon> {
    if (ctx.dayTon) return ctx.dayTon(ctx.prisma, channelId, o)
    const { dayTonLenSan } = await import('./dayTonLenSan')
    return dayTonLenSan(ctx.prisma, channelId, o as any) as any
}

export async function docCauHinhLazada(ctx: NgCanhLazada): Promise<{ cfg: CauHinhLazada; kenh: any[]; ch: any | null }> {
    const cfg = (await ctx.kho.docCauHinh()) || cauHinhMacDinh()
    const kenh: any[] = await ctx.prisma.onlineChannel.findMany({ where: { platform: 'lazada' }, orderBy: { createdAt: 'asc' } })
    const ch = (cfg.channelId && kenh.find(c => c.id === cfg.channelId)) || (kenh.length === 1 ? kenh[0] : null)
    return { cfg, kenh, ch }
}

async function canGian(ctx: NgCanhLazada) {
    const r = await docCauHinhLazada(ctx)
    if (!r.ch) {
        throw new ToolError(r.kenh.length
            ? `Cửa hàng có ${r.kenh.length} gian Lazada — chọn gian cho Pilot ở Tự động hóa → Sửa chính sách.`
            : 'Cửa hàng chưa kết nối gian Lazada nào — kết nối ở Kênh bán online trên kengi.vn trước.')
    }
    if (!r.ch.accessToken) throw new ToolError(`Gian "${r.ch.name}" chưa uỷ quyền API Lazada.`)
    return r as { cfg: CauHinhLazada; kenh: any[]; ch: any }
}

/** Chạm trần thao tác ghi / ngày theo chính sách — KHÔNG phải hỏng: chu kỳ dừng ghi, giữ nháp, báo MỘT dòng 'skipped'. */
export class LoiHetLuotGhi extends ToolError { }

async function conLuotGhi(ctx: NgCanhLazada, pol: ChinhSachLazada) {
    const dem = await ctx.kho.demGhiTuLuc(dauNgayVN(luc(ctx)))
    if (dem >= pol.maxWritesPerDay) throw new LoiHetLuotGhi(`Đã đạt giới hạn ${pol.maxWritesPerDay} thao tác ghi hôm nay theo chính sách — để mai hoặc nâng giới hạn.`)
}

// ─── Giá sống từng SKU ──────────────────────────────────────────────────────────

/** Một SKU Lazada đọc THẲNG (GetProducts) — đơn vị đổi giá của Lazada Pilot. */
export interface SkuSongLazada {
    itemId: string
    /** SkuId (chuỗi) — '' khi Lazada không trả */
    skuId: string
    /** SellerSku — '' khi không có */
    sellerSku: string
    /** khoá SKU trong sổ kế hoạch: `<item_id>:<SkuId>` (không có SkuId thì `<item_id>:s:<SellerSku>`) */
    khoa: string
    ten: string
    /** tên phân loại (saleProp) — '' khi mã một SKU */
    phanLoai: string
    soSku: number
    /** giá gốc `price` (0 = rỗng / hỏng) */
    giaGoc: number
    /** `special_price` CÒN HIỆU LỰC (đang chạy hoặc sắp chạy — LazadaService.kmCuaSku); 0 = không có / ĐÃ HẾT HẠN */
    giaKm: number
    /** giá khuyến mãi CHƯA tới ngày bắt đầu: khách đang trả giá gốc, nhưng đổi giá gốc lúc này vẫn làm lệch mức giảm đã đặt */
    kmSap: boolean
    /** ngày khuyến mãi VN "yyyy-MM-dd" để GỬI LẠI khi sửa giá KM ('' cả hai = Long Time — vĩnh viễn) */
    kmTuNgay: string
    kmDenNgay: string
    /** mốc giờ khuyến mãi (epoch ms) — null khi không có (Long Time) */
    kmTu: number | null
    kmDen: number | null
    ton: number
    /** trạng thái MÃ đã chuẩn hoá (LazadaService.trangThaiMa: NORMAL / UNLIST / DELETED / BANNED / giá trị lạ) */
    trangThaiMa: string
    /** `Status` thô của SKU ('active' …, '' khi không trả) */
    trangThaiSku: string
    anh: string | null
    /** primary_category của mã */
    nganh: string | null
    /** TÊN thương hiệu của mã (attributes.brand — GetProducts không trả brand_id, đo 08/12/2026); vắng khi không đọc sống */
    thuongHieu?: string
}

export const khoaSkuLazada = (itemId: any, skuId: any, sellerSku?: any): string =>
    `${String(itemId)}:${String(skuId ?? '').trim() || `s:${String(sellerSku ?? '').trim()}`}`

/** Mọi SKU của MỘT mã GetProducts. `now` = giờ xét hạn giá khuyến mãi (hết hạn ⇒ giaKm 0: khách trả giá gốc, đổi giá như thường). */
export function skuTuMaLazada(it: any, now: number = Date.now()): SkuSongLazada[] {
    const itemId = String(it?.item_id ?? '').trim()
    if (!itemId) return []
    const skus: any[] = (Array.isArray(it?.skus) ? it.skus : []).filter(Boolean)
    const ten = String(it?.attributes?.name || it?.attributes?.name_en || '').trim()
    const anhMa = (Array.isArray(it?.images) ? it.images : []).find((x: any) => typeof x === 'string' && x.trim()) || null
    const nganh = it?.primary_category != null && String(it.primary_category).trim() ? String(it.primary_category) : null
    const thuongHieu = String(it?.attributes?.brand ?? '').trim()
    return skus.map(s => {
        const skuId = String(s?.SkuId ?? '').trim(), sellerSku = String(s?.SellerSku ?? '').trim()
        const anhSku = (Array.isArray(s?.Images) ? s.Images : []).find((x: any) => typeof x === 'string' && x.trim()) || null
        const goc = Number(s?.price)
        const km = LazadaService.kmCuaSku(s, now)
        const conHieuLuc = km.trangThai === 'dang-chay' || km.trangThai === 'sap-chay'
        return {
            itemId, skuId, sellerSku, khoa: khoaSkuLazada(itemId, skuId, sellerSku),
            ten: ten || sellerSku || itemId,
            phanLoai: skus.length > 1 ? LazadaService.tenPhanLoaiSku(s) : '',
            soSku: skus.length,
            giaGoc: Number.isFinite(goc) && goc > 0 ? goc : 0,
            giaKm: conHieuLuc ? km.gia : 0,
            kmSap: km.trangThai === 'sap-chay',
            kmTuNgay: conHieuLuc ? km.tuNgay : '', kmDenNgay: conHieuLuc ? km.denNgay : '',
            kmTu: conHieuLuc ? km.tu : null, kmDen: conHieuLuc && !km.vinhVien ? km.den : null,
            ton: LazadaService.tonDangBanSku(s),
            trangThaiMa: LazadaService.trangThaiMa(it?.status),
            trangThaiSku: String(s?.Status ?? '').trim(),
            anh: anhSku || anhMa, nganh,
            ...(thuongHieu ? { thuongHieu } : {}),
        }
    })
}

/** SKU đang bán: mã Active VÀ SKU active (SKU không trả Status thì theo mã). */
export const skuDangBanLazada = (s: SkuSongLazada) => s.trangThaiMa === 'NORMAL' && (!s.trangThaiSku || s.trangThaiSku.toLowerCase() === 'active')

/** SKU đại diện của listing (dòng OnlineProduct): mã một SKU, hoặc SellerSku = SKU lưu — dùng mã kho đã nối của listing. */
export const laSkuDaiDien = (l: any, s: SkuSongLazada) => s.soSku === 1
    || (!!String(l?.sku || '').trim() && s.sellerSku.toLowerCase() === String(l.sku).trim().toLowerCase())

/** Giá khách trả của SKU (special_price ĐANG CHẠY khi thấp hơn giá gốc; sắp chạy / hết hạn ⇒ giá gốc). */
const giaKhachTra = (s: SkuSongLazada) => (s.giaKm > 0 && !s.kmSap && (s.giaGoc <= 0 || s.giaKm < s.giaGoc) ? s.giaKm : s.giaGoc)

/** "dd/mm" của ngày VN "yyyy-MM-dd" ('' ⇒ '') */
const ngayNgan = (d: string) => (d ? `${d.slice(8, 10)}/${d.slice(5, 7)}` : '')
/** Hạn khuyến mãi của SKU cho câu báo: "từ dd/mm tới dd/mm" / "tới dd/mm" / "không hạn". */
export function hanKmLazada(s: Pick<SkuSongLazada, 'kmSap' | 'kmTuNgay' | 'kmDenNgay'>): string {
    if (!s.kmDenNgay) return s.kmSap && s.kmTuNgay ? `từ ${ngayNgan(s.kmTuNgay)}, không hạn` : 'không hạn'
    return s.kmSap ? `từ ${ngayNgan(s.kmTuNgay)} tới ${ngayNgan(s.kmDenNgay)}` : `tới hết ${ngayNgan(s.kmDenNgay)}`
}

/** Lý do để yên GIÁ GỐC của SKU có special_price còn hiệu lực — cùng lời nút "Đẩy giá lên sàn" (lib/dayGiaLenSan.lyDoKhuyenMaiLazada). */
export function lyDoKhuyenMaiLazada(s: Pick<SkuSongLazada, 'giaGoc' | 'giaKm'> & Partial<Pick<SkuSongLazada, 'kmSap' | 'kmTuNgay' | 'kmDenNgay'>>): string {
    const xem = 'Giá gốc để yên; sửa giá khuyến mãi ở tab Khuyến mãi (hoặc Lazada Seller Center).'
    const han = hanKmLazada({ kmSap: !!s.kmSap, kmTuNgay: s.kmTuNgay || '', kmDenNgay: s.kmDenNgay || '' })
    if (s.kmSap) return `Sắp chạy giá khuyến mãi ${vnd(s.giaKm)} (${han}, giá gốc ${vnd(s.giaGoc)}) — đổi giá gốc lúc này làm lệch mức giảm đã đặt. ${xem}`
    return s.giaGoc > 0 && s.giaKm < s.giaGoc
        ? `Đang có giá khuyến mãi ${vnd(s.giaKm)} (${han}, giá gốc ${vnd(s.giaGoc)}) — khách trả giá khuyến mãi, đổi giá gốc không đổi giá khách trả. ${xem}`
        : `Có giá khuyến mãi ${vnd(s.giaKm)} đang tắt (không thấp hơn giá gốc ${vnd(s.giaGoc)}) — nâng giá gốc lên trên mức này là bật lại giá khuyến mãi, Lazada cũng có thể từ chối. ${xem}`
}

/** SKU đang có giá khuyến mãi — không ai đổi giá gốc qua Pilot (thực thi ⇒ 'skipped', không phải hỏng). */
export class LoiKhuyenMaiLazada extends ToolError { constructor(readonly s: SkuSongLazada) { super(lyDoKhuyenMaiLazada(s)) } }

/** Bản đọc GetProducts cả gian, gom theo mã. */
export interface BanDocLazada { luc: number; theoMa: Map<string, SkuSongLazada[]>; soMa: number; soSku: number; catTai?: string }

/** Bản đọc gần nhất theo gian — trang dùng ≤ 5 phút, thực thi ≤ 60 giây (chu kỳ vừa đọc thì khỏi đọc lại). */
const boNhoDoc = new WeakMap<object, Map<string, BanDocLazada>>()
export const TUOI_DOC_TRANG_MS = 5 * 60_000
export const TUOI_DOC_THUC_THI_MS = 60_000
/** Bộ kiểm: xoá bản đọc nhớ. */
export function xoaBoNhoDocLazada(prisma: any) { boNhoDoc.delete(prisma) }

/** Đọc SỐNG cả gian (hoặc dùng bản đọc còn tươi ≤ `tuoiToiDa`). Hỏng ⇒ NÉM (lỗi Lazada nguyên văn) — người gọi không đổi giá. */
export async function docSanLazada(ctx: NgCanhLazada, ch: any, fb: DichVuLazada, tuoiToiDa: number): Promise<BanDocLazada> {
    const now = luc(ctx)
    let bo = boNhoDoc.get(ctx.prisma)
    if (!bo) { bo = new Map(); boNhoDoc.set(ctx.prisma, bo) }
    const cu = bo.get(ch.id)
    if (cu && now >= cu.luc && now - cu.luc <= tuoiToiDa) return cu
    const r = await fb.docSanPhamTho()
    const theoMa = new Map<string, SkuSongLazada[]>()
    let soSku = 0
    for (const it of r?.items || []) {
        const ds = skuTuMaLazada(it, now)
        if (!ds.length || theoMa.has(ds[0].itemId)) continue
        theoMa.set(ds[0].itemId, ds)
        soSku += ds.length
    }
    const kq: BanDocLazada = { luc: now, theoMa, soMa: theoMa.size, soSku, ...(r?.catTai ? { catTai: r.catTai } : {}) }
    bo.set(ch.id, kq)
    return kq
}

/** Ghi giá xong ⇒ sửa giá trong bản đọc nhớ (trang / lần thực thi kế tiếp khỏi thấy giá cũ). */
function suaGiaTrongBanDoc(ctx: NgCanhLazada, chId: string, khoa: string, gia: number) {
    const ban = boNhoDoc.get(ctx.prisma)?.get(chId)
    for (const ds of ban?.theoMa.values() || []) for (const s of ds) if (s.khoa === khoa) s.giaGoc = gia
}

function timSkuTrongBan(ban: BanDocLazada, itemId: string, a: { skuId?: any; sellerSku?: any }): SkuSongLazada | null {
    const ds = ban.theoMa.get(String(itemId)) || []
    const skuId = String(a?.skuId ?? '').trim(), sellerSku = String(a?.sellerSku ?? '').trim().toLowerCase()
    if (skuId) return ds.find(s => s.skuId === skuId) || null
    if (sellerSku) return ds.find(s => s.sellerSku.toLowerCase() === sellerSku) || null
    return ds.length === 1 ? ds[0] : null
}

/** Soát một SKU sống trước khi dùng để ĐỔI giá: thấy SKU, đang bán, không khuyến mãi, giá gốc > 0, có mã — không thì ném. */
function skuDuyTu(s: SkuSongLazada | null, catTai?: string): SkuSongLazada {
    if (!s) throw new ToolError(`Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${catTai ? ` / ${catTai}` : ''}) — không đổi giá.`)
    if (!skuDangBanLazada(s)) throw new ToolError(`SKU đang ở trạng thái ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — chỉ đổi giá SKU đang bán.`)
    if (s.giaKm > 0) throw new LoiKhuyenMaiLazada(s)
    // giá 0 / rỗng: không biết giá đang bán ⇒ rào biên độ và rào chỉ-tăng mất tác dụng — không đổi
    if (!(s.giaGoc > 0)) throw new ToolError('Lazada trả giá gốc 0 / rỗng — không đọc được giá đang bán, không đổi giá.')
    if (!s.skuId && !s.sellerSku) throw new ToolError('Lazada không trả SkuId lẫn SellerSku — không biết đổi giá SKU nào.')
    return s
}

/** SKU sống của một mã (đọc / dùng bản đọc ≤ `tuoi`). Đọc hỏng ⇒ ToolError (chưa gửi gì lên Lazada ⇒ 'failed', không 'uncertain'). */
async function docSkuLazada(ctx: NgCanhLazada, ch: any, fb: DichVuLazada, itemId: string, a: { skuId?: any; sellerSku?: any }, tuoi: number): Promise<SkuSongLazada> {
    let ban: BanDocLazada
    try {
        ban = await docSanLazada(ctx, ch, fb, tuoi)
    } catch (e: any) {
        const loi = String(e?.message || e).slice(0, 200)
        if (laLoiTokenLazada(e)) throw new LoiTokenLazada(e instanceof LoiTokenLazada ? e.lyDo : loi, ch.name)
        throw new ToolError(`Không đọc được giá đang bán trên Lazada — không đổi giá. (${loi})`)
    }
    // mã nhiều phân loại mà không nói SKU nào ⇒ nói đúng việc (không phải "Lazada không trả SKU")
    const soSku = (ban.theoMa.get(String(itemId)) || []).length
    if (soSku > 1 && !String(a?.skuId ?? '').trim() && !String(a?.sellerSku ?? '').trim()) {
        throw new ToolError(`Mã này có ${soSku} SKU (phân loại) trên Lazada — chọn SKU cần đổi giá (mỗi phân loại một dòng trên Lazada Pilot).`)
    }
    return skuDuyTu(timSkuTrongBan(ban, itemId, a), ban.catTai)
}

/** Dòng OnlineProduct của mã trên gian — thiếu ⇒ bảo đồng bộ (lập kế hoạch cần ngành + mã kho đã nối của listing). */
async function timListingLazada(prisma: any, channelId: string, itemId: any): Promise<any> {
    if (!itemId) throw new ToolError('Cần mã sản phẩm Lazada (item_id)')
    const l = await prisma.onlineProduct.findFirst({ where: { channelId, platformProductId: String(itemId) } })
    if (!l) throw new ToolError('Không thấy mã này trên gian trong hệ thống — bấm Đồng bộ sản phẩm ở Kênh bán online nếu vừa đăng ngoài hệ thống.')
    return l
}

/** Giá vốn của MỘT SKU: SKU đại diện dùng mã kho đã nối của listing; còn lại mã kho TRÙNG SellerSku (ánh xạ / mã gộp như mọi nơi). */
async function vonSku(prisma: any, l: any, s: SkuSongLazada): Promise<VonListing | undefined> {
    const m = await giaVonHangLoat(prisma, [{ id: s.khoa, localProductId: laSkuDaiDien(l, s) ? l.localProductId ?? null : null, sku: s.sellerSku || null }])
    return m.get(s.khoa)
}

/** Lời nhắc thuế theo loại hình khai ở Cài đặt cửa hàng (StoreSettings.businessType). */
async function nhacThue(prisma: any, pol: ChinhSachLazada): Promise<string | null> {
    const s = await prisma.storeSettings?.findFirst?.({ select: { businessType: true } }).catch(() => null)
    const loai = String(s?.businessType || 'company')
    if (loai === 'company' && !(pol.vatRate > 0)) {
        return 'Cửa hàng khai là DOANH NGHIỆP: nếu nộp thuế GTGT theo phương pháp khấu trừ, nhập "Thuế GTGT trên giá bán" ở Sửa chính sách — ' +
            'tiền Lazada chuyển về không trừ thuế đầu ra, chưa khai thì biên lãi thật thấp hơn số Pilot tính.'
    }
    if (loai !== 'company' && pol.vatRate > 0) {
        return 'Cửa hàng khai là HỘ / CÁ NHÂN KINH DOANH: Lazada đã khấu trừ thuế ngay trong tiền về (nằm trong phí đo được) — ' +
            'thuế GTGT trong chính sách đang làm giá sàn cao hơn cần.'
    }
    return null
}

function giaUi(kq: KetQuaGia, ts: ThamSoGia, mauPhi?: MauPhi) {
    const dk = kq.duKien || (kq.giaDeXuat ? danhGiaGia(kq.giaDeXuat, ts) : null)
    const xau = kq.duKienAffiliate || (kq.giaDeXuat ? danhGiaGia(kq.giaDeXuat, ts, true) : null)
    const chuaTin = mauPhi && kq.hopLe ? lyDoPhiChuaDuTin(kq.giaDeXuat, mauPhi, ts.bienToiThieuPct) : null
    return {
        price: kq.hopLe ? kq.giaDeXuat : null,
        floor: kq.giaSan || null,
        breakEven: kq.giaHoaVon || null,
        profit: dk ? dk.loiNhuan : null,
        marginRate: dk ? dk.bienPct / 100 : null,
        affiliateProfit: xau && kq.thamSo.phiAffiliatePct ? xau.loiNhuan : null,
        affiliateMarginRate: xau && kq.thamSo.phiAffiliatePct ? xau.bienPct / 100 : null,
        ...(kq.hopLe ? {} : { reason: kq.lyDo }),
        ...(chuaTin ? { autoBlocked: chuaTin } : {}),
    }
}

// ─── Để yên: giá người vừa sửa ──────────────────────────────────────────────────

/** Giá chủ shop vừa sửa tay ⇒ máy để yên chừng này kể từ lúc PHÁT HIỆN (như TikTok Pilot TT-14). */
const GIU_GIA_NGUOI_SUA_MS = 7 * 86400_000
/** Cửa sổ tìm "giá Pilot ghi lần cuối": SKU Pilot không ghi trong chừng này coi như chưa từng ghi ⇒ xét như cũ. */
const CUA_SO_GIA_PILOT_MS = 30 * 86400_000

interface DeYen { nguoiSua: Map<string, KeHoachLazada>; theoKhoa: Map<string, KeHoachLazada> }

/** SKU máy đang ĐỂ YÊN vì giá chủ shop vừa sửa tay (7 ngày từ lúc phát hiện) — đọc dòng 'skipped' của sổ kế hoạch. */
async function maDangDeYen(ctx: NgCanhLazada, now: number): Promise<DeYen> {
    const ra: DeYen = { nguoiSua: new Map(), theoKhoa: new Map() }
    for (const k of await ctx.kho.dsKeHoachTheoTrangThai(['skipped'], now - GIU_GIA_NGUOI_SUA_MS)) {   // mới nhất trước
        if (k.idempotencyKey) ra.theoKhoa.set(k.idempotencyKey, k)
        const khoa = k.data?.khoa ? String(k.data.khoa) : ''
        if (khoa && k.data?.nguoiSua && k.createdAt + GIU_GIA_NGUOI_SUA_MS > now && !ra.nguoiSua.has(khoa)) ra.nguoiSua.set(khoa, k)
    }
    return ra
}

function lyDoDeYen(d: DeYen, khoa: string, giaSong: number): { reason: 'manual'; until: number; message: string } | null {
    const tay = d.nguoiSua.get(khoa)
    const n = tay?.data?.nguoiSua
    if (tay && n && Math.abs(giaSong - Number(n.gia)) < 1) {
        const den = tay.createdAt + GIU_GIA_NGUOI_SUA_MS
        return { reason: 'manual', until: den, message: `Chủ shop vừa sửa giá tay trên Lazada (Pilot ghi ${vnd(Number(n.giaPilot) || 0)}, nay ${vnd(Number(n.gia) || 0)}) — Pilot để yên tới ${ngayThangVN(den)}.` }
    }
    return null
}

/** Giá Pilot ĐÃ GHI lần cuối cho từng SKU: kế hoạch 'succeeded' mới nhất + các lần 'uncertain' sau nó (không rõ Lazada nhận chưa
 *  thì cả giá mới lẫn giá trước lần ghi đều có thể đang nằm trên sàn). SKU vắng = Pilot chưa ghi trong cửa sổ. */
function giaPilotDaGhi(ds: KeHoachLazada[]): Map<string, { gia: number[]; cuoi: KeHoachLazada }> {
    const theoKhoa = new Map<string, KeHoachLazada[]>()
    for (const k of ds) {
        if (!k.data?.khoa || (k.status !== 'succeeded' && k.status !== 'uncertain')) continue
        const khoa = String(k.data.khoa)
        const ks = theoKhoa.get(khoa)
        if (ks) ks.push(k); else theoKhoa.set(khoa, [k])
    }
    const ra = new Map<string, { gia: number[]; cuoi: KeHoachLazada }>()
    for (const [khoa, ks] of theoKhoa) {
        ks.sort((a, b) => b.updatedAt - a.updatedAt)
        const gia: number[] = []
        for (const k of ks) {
            const p = Number(k.data?.price)
            if (p > 0) gia.push(p)
            if (k.status === 'succeeded') break
            const s = Number(k.data?.snapshot?.price)
            if (s > 0) gia.push(s)
        }
        if (gia.length) ra.set(khoa, { gia, cuoi: ks[0] })
    }
    return ra
}

// ─── Trạng thái cho giao diện (GET /state) ─────────────────────────────────────

/** Số SKU tối đa /state trả. */
const TRAN_SKU_UI = 300
/** Số nháp tối đa /state trả cho khối "Chờ duyệt" (kèm `draftsTotal`). */
export const TRAN_NHAP_UI = 300
/** Dòng GHI NHỚ của máy ('skipped' không mang giá — giá người vừa sửa) — không phải kế hoạch người cần xem. */
const laGhiNho = (k: KeHoachLazada) => k.status === 'skipped' && !(Number(k.data?.price) > 0)

export async function xayTrangThaiLazada(ctx: NgCanhLazada): Promise<any> {
    const now = luc(ctx)
    const { cfg, kenh, ch } = await docCauHinhLazada(ctx)
    const pol = cfg.policy
    // TUẦN TỰ có chủ ý: pool Prisma của cửa hàng chỉ 1 kết nối trên prod
    const plans = (await ctx.kho.dsKeHoach(300)).filter(k => !laGhiNho(k)).slice(0, 60)
    const moHet = await ctx.kho.dsKeHoachTheoTrangThai(['draft'], 0)
    const drafts = moHet.slice(0, TRAN_NHAP_UI)
    const audit = await ctx.kho.dsNhatKy(100)
    const todayWrites = await ctx.kho.demGhiTuLuc(dauNgayVN(now))
    const thue = await nhacThue(ctx.prisma, pol)
    // nhóm hàng kho (+ số mặt hàng một quy tắc nhóm phủ) cho bộ chọn lãi riêng — đọc hỏng ⇒ danh sách rỗng, trang vẫn mở
    const nhomKho = await nhomHangKho(ctx.prisma).catch(() => [])
    // danh bạ thương hiệu Lazada (đăng sản phẩm mới) — đọc hỏng ⇒ null, trang vẫn mở
    const danhBa = await docTinhTrangDanhBa(ctx).catch(() => null)
    const channels = kenh.map(c => ({ id: c.id, name: c.name, shopId: c.shopId, authorized: !!c.accessToken }))
    const status: any = {
        executionMode: cfg.executionMode, policy: pol, channels, khoGroups: nhomKho,
        profiles: cfg.profiles, brandDirectory: danhBa,
        shop: ch ? { id: ch.id, name: ch.name, shopId: ch.shopId, authorized: !!ch.accessToken, tokenExpiresAt: ch.tokenExpiresAt ? new Date(ch.tokenExpiresAt).getTime() : null } : null,
        schedule: { ...cfg.schedule, nextRunAt: cfg.nextRunAt, lastRunAt: cfg.lastRunAt, lastResult: cfg.lastResult },
        ...(thue ? { taxNote: thue } : {}),
    }
    const goc = { now, todayWrites, plans, audit, status, drafts, draftsTotal: moHet.length }
    if (!ch) {
        status.notice = kenh.length ? `Cửa hàng có ${kenh.length} gian Lazada — chọn một gian ở Tự động hóa → Sửa chính sách.` : 'Cửa hàng chưa kết nối gian Lazada nào.'
        return { ...goc, products: [], unlisted: [] }
    }
    const listing: any[] = await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id }, orderBy: { updatedAt: 'desc' }, take: 1000 })
    const theoMa = new Map<string, any>(listing.map(l => [String(l.platformProductId), l]))
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    const mauPhi = bang.toanGian
    const chuaTuGhi = mauPhi.nguon === 'cau-hinh-kenh' || !!mauPhi.khai || !!mauPhi.chuaBiet || !(mauPhi.soDon >= SO_DON_TU_GHI)
    const tomTatGian = tomTatMauPhi(mauPhi, bang)
    status.feeModel = {
        rate: mauPhi.tyLe, fixedPerOrder: mauPhi.coDinh, source: mauPhi.nguon, orders: mauPhi.soDon, note: mauPhi.ghiChu,
        trusted: !chuaTuGhi,
        declared: !!mauPhi.khai, unknown: !!mauPhi.chuaBiet, scope: tomTatGian.scope, detail: tomTatGian.detail,
        autoFromPrice: chuaTuGhi ? null : mauPhi.nguon === 'ty-le-don' ? Math.ceil(mauPhi.giaBanTB || 0) : Math.ceil(mauPhi.giaBanMin || 0),
        ...(mauPhi.chuaBiet ? { warning: lyDoChuaBietPhi(mauPhi.soDon, ch.name) } : chuaTuGhi ? { warning: lyDoPhiChuaDuTin(0, mauPhi) } : {}),
        byCategory: [...bang.theoNganh.values()].sort((a, b) => b.soDon - a.soDon).slice(0, 30).map(m => tomTatMauPhi(m, bang)),
        unmeasuredCategories: [...bang.viDuNganh.keys()].filter(k => !bang.theoNganh.has(k)).length,
        uncategorized: bang.theoNganh.size ? listing.filter(l => !String(l.categoryId ?? '').trim()).length : 0,
    }
    // combo & quà tặng (mục «Combo & quà tặng») — chỉ đọc sổ kế hoạch, không gọi Lazada; đọc hỏng ⇒ rỗng + lý do, trang vẫn mở,
    // nhưng KHÔNG cho chọn SKU vào combo (không biết SKU nào đang bị combo giữ)
    status.combo = {
        note: GHI_CHU_QUYEN_COMBO, maxSkus: TRAN_SKU_COMBO, maxTiers: LazadaService.COMBO_TOI_DA_BAC, defaultOrderLimit: SO_DON_COMBO_MAC_DINH,
        maxOrderLimit: TRAN_SO_DON_COMBO, maxStartDays: COMBO_BAT_DAU_TOI_DA_NGAY, maxDays: pol.maxCampaignDays, maxDiscountRate: pol.maxDiscountRate,
    }
    let comboGiu: Map<string, GiuCombo> | null = null
    try {
        status.combos = await dsComboPilotLazada(ctx, now)
        comboGiu = await skuTrongComboLazada(ctx, now)
    } catch (e: any) {
        status.combos = []
        status.combo.readError = `Không đọc được danh sách combo Pilot (${String(e?.message || e).slice(0, 160)}) — tải lại trang.`
    }
    // SKU trong kế hoạch khuyến mãi chờ duyệt — combo không nhận (giá sắp đổi)
    const kmNhap = new Set<string>()
    for (const k of moHet) if (k.kind === 'promo') for (const d of Array.isArray(k.data?.lines) ? k.data.lines : []) if (d?.khoa) kmNhap.add(String(d.khoa))

    /* SKU từ bản đọc SỐNG (≤ 5 phút) — hệ thống không lưu phân loại Lazada. Đọc hỏng ⇒ hiện SKU đại diện theo bản lưu, KHÔNG cho
     * lập kế hoạch (lập kế hoạch cũng đọc sống — đọc hỏng là từ chối), nói rõ lý do ở `readError`. */
    let ban: BanDocLazada | null = null
    try { ban = await docSanLazada(ctx, ch, await dichVu(ctx, ch), TUOI_DOC_TRANG_MS) } catch (e: any) {
        status.readError = `Không đọc được giá đang bán trên Lazada (${String(e?.message || e).slice(0, 200)}) — bảng dưới hiện theo bản lưu, chưa lập được kế hoạch giá.`
        if (laLoiTokenLazada(e)) status.readError = cauUyQuyenLaiLazada(ch.name, String(e?.message || e))
    }
    type Dong = { l: any | null; s: SkuSongLazada }
    const dong: Dong[] = []
    if (ban) {
        status.liveRead = { at: ban.luc, items: ban.soMa, skus: ban.soSku, ...(ban.catTai ? { note: ban.catTai } : {}) }
        for (const [itemId, ds] of ban.theoMa) for (const s of ds) dong.push({ l: theoMa.get(itemId) || null, s })
        // đang bán trước, rồi theo listing mới cập nhật — cùng thứ tự mã trong một mã
        dong.sort((a, b) => Number(skuDangBanLazada(b.s)) - Number(skuDangBanLazada(a.s)))
    } else {
        for (const l of listing) {
            dong.push({
                l, s: {
                    itemId: String(l.platformProductId), skuId: '', sellerSku: String(l.sku || ''), khoa: khoaSkuLazada(l.platformProductId, '', l.sku),
                    ten: l.name, phanLoai: '', soSku: 1, giaGoc: Number(l.price) || 0, giaKm: 0, ton: Number(l.stock) || 0,
                    kmSap: false, kmTuNgay: '', kmDenNgay: '', kmTu: null, kmDen: null,
                    trangThaiMa: String(l.status || ''), trangThaiSku: '', anh: l.imageUrl || null, nganh: l.categoryId || null,
                },
            })
        }
    }
    const xem = dong.slice(0, TRAN_SKU_UI)
    const von = await giaVonHangLoat(ctx.prisma, xem.map(d => ({ id: d.s.khoa, localProductId: d.l && laSkuDaiDien(d.l, d.s) ? d.l.localProductId ?? null : null, sku: d.s.sellerSku || null })))
    // đọc hỏng ⇒ null: cột "đã bán 14 ngày" hiện "—", không hiện 0
    const daBan = await soBan14Ngay(ctx.prisma, ch.id).catch((e: any) => { console.error('[LazadaPilot] đọc số bán 14 ngày hỏng:', e?.message || e); return null })
    const deYen = await maDangDeYen(ctx, now)
    const products: any[] = xem.map(({ l, s }) => {
        const v = von.get(s.khoa)
        const giaVon = v && v.giaVon > 0 ? v.giaVon : 0
        const mp = bang.chon(l?.categoryId || s.nganh)
        const polH = polSku(pol, s, v)   // lãi riêng theo mã / nhóm hàng của SKU
        const ts = thamSoTinh(polH, giaVon, mp)
        const kq = tinhGiaDeXuat(ts)
        const dangBan = skuDangBanLazada(s)
        const hold = lyDoDeYen(deYen, s.khoa, s.giaGoc)
        // lãi / biên ở giá KHÁCH ĐANG TRẢ (khuyến mãi thì giá khuyến mãi) — chưa biết phí thì không có (6% cấu hình là số bịa)
        const khach = giaKhachTra(s)
        const hienTai = giaVon > 0 && khach > 0 && !mp.chuaBiet ? danhGiaGia(khach, ts) : null
        const loi = !ban ? 'Chưa đọc được giá đang bán trên Lazada — tải lại trang.'
            : !l ? 'Mã chưa có trong hệ thống — bấm Đồng bộ sản phẩm ở Kênh bán online.'
                : !dangBan ? `Đang ở trạng thái ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — chỉ đổi giá SKU đang bán.`
                    : s.giaKm > 0 ? lyDoKhuyenMaiLazada(s)
                        : !v ? 'Chưa nối với mã trong kho (SellerSku không trùng mã kho) — nối ở Sản Phẩm Trên Sàn để có giá vốn.'
                            : !giaVon ? 'Mã kho chưa có giá vốn — không tính được lãi, không đổi giá.'
                                : !(s.giaGoc > 0) ? 'Lazada trả giá gốc 0 / rỗng — không đổi giá.' : null
        return {
            key: s.khoa, itemId: s.itemId, skuId: s.skuId || null, sellerSku: s.sellerSku || null, sku: s.sellerSku || null,
            name: s.ten, variant: s.phanLoai || null, skuCount: s.soSku, status: s.trangThaiMa, active: dangBan,
            imageUrl: s.anh || l?.imageUrl || null, costPrice: giaVon || null,
            currentPrice: s.giaGoc || null, promoPrice: s.giaKm || null, customerPrice: khach || null, stock: s.ton,
            ...(hienTai ? { currentProfit: hienTai.loiNhuan, currentMarginRate: hienTai.bienPct / 100 } : {}),
            // khuyến mãi (tab Khuyến mãi): hạn theo ngày VN ('' = không hạn), lãi ở chính giá KM, lý do chưa làm KM được
            ...(s.giaKm > 0 ? {
                promoStartDate: s.kmTuNgay || null, promoEndDate: s.kmDenNgay || null, promoUpcoming: s.kmSap, promoLongTime: !s.kmDenNgay,
                ...(giaVon > 0 && !mp.chuaBiet ? (() => { const k = danhGiaGia(s.giaKm, ts); return { promoProfit: k.loiNhuan, promoMarginRate: k.bienPct / 100 } })() : {}),
            } : {}),
            ...(() => {
                const chan = !ban ? 'Chưa đọc được giá đang bán trên Lazada — tải lại trang.'
                    : !l ? 'Mã chưa có trong hệ thống — bấm Đồng bộ sản phẩm ở Kênh bán online.'
                        : !dangBan ? `Đang ở trạng thái ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — chỉ làm khuyến mãi cho SKU đang bán.`
                            : !v || !giaVon ? 'Chưa có giá vốn (chưa nối mã kho / mã kho chưa có giá vốn) — không làm khuyến mãi khi không biết lãi/lỗ.'
                                : mp.chuaBiet ? lyDoChuaBietPhi(mp.soDon, ch.name)
                                    : !(s.giaGoc > 0) ? 'Lazada trả giá gốc 0 / rỗng.'
                                        : !(kq.giaSan > 0) ? kq.lyDo || 'Không tính được giá sàn.' : null
                return chan ? { promoBlock: chan } : {}
            })(),
            // combo (tab Khuyến mãi → Combo & quà tặng): combo Pilot đang giữ SKU, lý do chưa vào combo được, lý do chưa làm quà được
            ...(() => {
                const g = comboGiu?.get(s.khoa)
                const p = giaCoSoComboLazada(s)
                const so = /^\d+$/.test(s.skuId)
                const coVon = !!v && giaVon > 0
                const chan = !ban ? 'Chưa đọc được giá đang bán trên Lazada — tải lại trang.'
                    : !l ? 'Mã chưa có trong hệ thống — bấm Đồng bộ sản phẩm ở Kênh bán online.'
                        : !dangBan ? `Đang ở trạng thái ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — chỉ làm combo cho SKU đang bán.`
                            : !so ? 'Lazada không trả SkuId dạng số — combo thêm SKU theo SkuId.'
                                : !comboGiu ? 'Không đọc được danh sách combo Pilot — tải lại trang.'
                                    : g ? lyDoComboGiu(g, 'đưa vào combo mới')
                                        : kmNhap.has(s.khoa) ? 'Đang nằm trong kế hoạch khuyến mãi chờ duyệt (giá sắp đổi) — duyệt hoặc huỷ kế hoạch đó trước.'
                                            : !coVon ? 'Chưa có giá vốn (chưa nối mã kho / mã kho chưa có giá vốn) — không làm combo khi không biết lãi/lỗ.'
                                                : mp.chuaBiet ? lyDoChuaBietPhi(mp.soDon, ch.name)
                                                    : !(s.giaGoc > 0) ? 'Lazada trả giá gốc 0 / rỗng.'
                                                        : !(kq.giaSan > 0) ? kq.lyDo || 'Không tính được giá sàn.'
                                                            : p < kq.giaSan - 0.5 ? `Đang bán ${vnd(p)} — DƯỚI giá sàn ${vnd(kq.giaSan)} ngay cả khi không có combo; nâng giá trước.` : null
                const quaChan = !ban ? 'Chưa đọc được giá đang bán trên Lazada.'
                    : !so || !/^\d+$/.test(s.itemId) ? 'Lazada không trả SkuId / item_id dạng số.'
                        : !(s.ton > 0) ? 'Hết hàng trên Lazada.'
                            : !l ? 'Mã chưa có trong hệ thống.'
                                : !coVon ? 'Chưa có giá vốn — không tính được quà tốn bao nhiêu.' : null
                return {
                    ...(g ? { combo: { name: g.name, endDate: g.endDate || null, pending: g.open, ...(g.khongRo ? { unknown: true } : {}) } } : {}),
                    ...(p > 0 ? { comboBasePrice: p } : {}),
                    ...(chan ? { comboBlock: chan } : {}),
                    ...(quaChan ? { giftBlock: quaChan } : {}),
                }
            })(),
            sold14: daBan ? daBanCuaListing(daBan, { sku: s.sellerSku, localProductId: v?.productId || (l && laSkuDaiDien(l, s) ? l.localProductId : null) }) : null,
            mapped: !!v, localSku: v?.sku || null, localCategory: v?.nhomHang || null,
            ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
            enabled: !loi,
            ...(hold ? { hold } : {}),
            pricing: { ...giaUi(kq, ts, mp), fee: tomTatMauPhi(mp, bang), snapshot: { price: s.giaGoc, stock: s.ton } },
            ...(loi ? { error: loi } : {}),
        }
    })
    /* Hàng kho "chưa có trên gian": timUngVien chỉ biết SKU đại diện lưu ở listing — phân loại KHÁC đang bán trên Lazada (SellerSku
     * trùng mã kho, hoặc đã ra giá vốn từ mã kho) cũng là ĐÃ CÓ, đừng bảo chủ shop đăng lại. */
    const skuSong = new Set(dong.map(d => d.s.sellerSku.toLowerCase()).filter(Boolean))
    const hangDaCo = new Set([...von.values()].map(v => v.productId).filter(Boolean))
    const uv = await timUngVien(ctx.prisma, ch.id, { lim: 60 })
    const ungVien = uv.ungVien.filter(u => !skuSong.has(String(u.sku || '').trim().toLowerCase()) && !hangDaCo.has(u.id)).slice(0, 30)
    const unlisted = ungVien.map(u => {
        const thieu = u.thieu.filter(t => t !== THIEU_MO_TA)
        const hoSo = timHoSoLazada(cfg.profiles, u.sku, u.nhomHang)
        // giá đăng dự kiến theo phí NGÀNH của hồ sơ (chưa có hồ sơ ⇒ phí cả gian — ngành thật chọn ở form đăng)
        const mp = bang.chon(hoSo?.categoryId)
        const polH = polCua(pol, { skus: [u.sku], nhom: u.nhomHang, nhomCha: u.nhomCha })
        const ts = thamSoTinh(polH, u.giaVon || 0, mp)
        const kq = tinhGiaDeXuat(ts)
        const chan = thieu.length ? `Thiếu ${thieu.join(', ')} trong kho — bổ sung trên kengi.vn rồi mới đăng được.`
            : !String(u.sku || '').trim() ? 'Mã kho chưa có SKU — Lazada cần SellerSku.'
                : mp.chuaBiet ? lyDoChuaBietPhi(mp.soDon, ch.name) : null
        return {
            sku: u.sku, name: u.ten, category: u.nhomHang || null, stock: u.tonBanDuoc, costPrice: u.giaVon || null, retailPrice: u.giaBanLe || null,
            imageUrl: u.anhDau, missing: thieu, imageCount: u.soAnh,
            // ảnh cần chụp trước khi đăng (lib/goiYAnhSanPham — bản gọn; đủ danh sách: thao tác image-guide)
            imageNeed: tomTatAnh({ ten: u.ten, nhomHang: u.nhomHang, nhomCha: u.nhomCha, soAnh: u.soAnh, san: 'lazada' }),
            profile: hoSo ? { id: hoSo.id, scope: hoSo.scope, key: hoSo.key, categoryId: hoSo.categoryId, categoryPath: hoSo.categoryPath || `Ngành ${hoSo.categoryId}`, weightGram: hoSo.weightGram } : null,
            ...(u.giaVon > 0 ? { pricing: { ...giaUi(kq, ts, mp), fee: tomTatMauPhi(mp, bang) } } : {}),
            ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
            ...(chan ? { listBlock: chan } : {}),
        }
    })
    const soMa = ban ? ban.soMa : listing.length
    return {
        ...goc, products, unlisted,
        catalogNote: `${ban ? `${ban.soMa} mã / ${ban.soSku} SKU đọc thẳng từ Lazada lúc ${new Date(ban.luc + 7 * 3600_000).toISOString().slice(11, 16)}` : `${listing.length} mã theo bản lưu`}`
            + `${dong.length > TRAN_SKU_UI ? ` · hiện ${TRAN_SKU_UI} SKU đầu` : ''} · ${ungVien.length}${ungVien.length >= 30 ? '+' : ''} mặt hàng kho còn tồn chưa có trên gian`
            + (soMa === 0 ? ' · Gian chưa có sản phẩm nào — bấm Đồng bộ sản phẩm ở Kênh bán online trước.' : ''),
    }
}

// ─── Kế hoạch ───────────────────────────────────────────────────────────────────

function keHoachMoi(data: any, khoa: string | null | undefined, nguoi: string | null | undefined, now: number, status = 'draft', kind: KeHoachLazada['kind'] = 'price'): KeHoachLazada {
    return { id: crypto.randomUUID(), kind, status, idempotencyKey: khoa ? String(khoa).slice(0, 200) : null, data, result: null, createdBy: nguoi ?? null, createdAt: now, updatedAt: now }
}

/** Kế hoạch đổi giá MỘT SKU (item_id + SkuId / SellerSku; mã một SKU thì item_id là đủ). Dưới sàn / vượt biên độ / SKU khuyến mãi
 *  / không đọc được giá đang bán ⇒ từ chối. `song`: chu kỳ đã đọc cả gian ngay trước đó — khỏi đọc lại. */
export async function taoKeHoachGiaLazada(ctx: NgCanhLazada, b: { itemId?: string; skuId?: string; sellerSku?: string; price: number; idempotencyKey?: string; song?: SkuSongLazada; lyDo?: string | null }): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const { cfg, ch } = await canGian(ctx)
    const gia = Math.round(num(b.price, 0))
    if (!(gia > 0)) throw new ToolError('Giá mới không hợp lệ')
    const l = await timListingLazada(ctx.prisma, ch.id, b.itemId)
    const s = b.song ? skuDuyTu(b.song) : await docSkuLazada(ctx, ch, await dichVu(ctx, ch), String(l.platformProductId), { skuId: b.skuId, sellerSku: b.sellerSku }, TUOI_DOC_THUC_THI_MS)
    const nhan = s.sellerSku || s.skuId
    const v = await vonSku(ctx.prisma, l, s)
    if (!v || !(v.giaVon > 0)) throw new ToolError(`${nhan} chưa có giá vốn trong kho — không đổi giá khi không biết lãi/lỗ.`)
    const mauPhi = await docMauPhiSanPham(ctx.prisma, ch, l.categoryId || s.nganh)   // phí ĐÚNG ngành của mã
    const polH = polSku(cfg.policy, s, v)   // lãi riêng theo mã / nhóm hàng của SKU
    const ts = thamSoTinh(polH, v.giaVon, mauPhi)
    const kq = tinhGiaDeXuat(ts)
    if (!kq.hopLe && !(kq.giaSan > 0)) throw new ToolError(mauPhi.chuaBiet ? lyDoChuaBietPhi(mauPhi.soDon, ch.name) : kq.lyDo || 'Không tính được giá sàn')
    const giaCu = s.giaGoc
    const chan = chanGiaDuoiSan(gia, kq) || vuotBienDong(giaCu, gia, cfg.policy.maxPriceChangeRate, kq.giaSan)
    if (chan) throw new ToolError(chan)
    // SKU trong combo Pilot còn hiệu lực / kế hoạch combo đang mở ⇒ không lập HẠ giá gốc (combo tính lãi theo giá lúc lập); nâng thì được
    if (gia < giaCu) {
        const g = (await skuTrongComboLazada(ctx, now)).get(s.khoa)
        if (g) throw new ToolError(`${nhan}: ${lyDoComboGiu(g, 'hạ giá gốc')}`)
    }
    const dk = danhGiaGia(gia, ts), xau = danhGiaGia(gia, ts, true)
    const phiChuaTin = lyDoPhiChuaDuTin(gia, mauPhi, polH.minMarginRate * 100)
    return ctx.kho.taoKeHoach(keHoachMoi({
        khoa: s.khoa, itemId: s.itemId, skuId: s.skuId || null, sellerSku: s.sellerSku || null, sku: nhan,
        name: s.ten, ...(s.phanLoai ? { variant: s.phanLoai } : {}), price: gia,
        snapshot: { price: giaCu, stock: s.ton },
        economics: {
            marginRate: dk.bienPct / 100, profit: dk.loiNhuan, floor: kq.giaSan, suggested: kq.hopLe ? kq.giaDeXuat : null, cost: v.giaVon,
            fee: tomTatMauPhi(mauPhi),
            ...(kq.thamSo.phiAffiliatePct > 0 ? { affiliateProfit: xau.loiNhuan, affiliateMarginRate: xau.bienPct / 100 } : {}),
            ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
        },
        ...(phiChuaTin ? { feeWarning: phiChuaTin } : {}),
        // lý do người / trợ lý AI ghi kèm (tool lazada_update_price) — chỉ để đọc lại trong Kế hoạch
        ...(b.lyDo && String(b.lyDo).trim() ? { reason: String(b.lyDo).trim().slice(0, 300) } : {}),
    }, b.idempotencyKey, ctx.nguoi, now))
}

export async function huyKeHoachLazada(ctx: NgCanhLazada, id: string): Promise<KeHoachLazada> {
    if (!(await ctx.kho.huyKeHoach(String(id || '')))) throw new ToolError('Kế hoạch không còn là bản nháp — không huỷ được.')
    return (await ctx.kho.layKeHoach(String(id)))!
}

export async function thucThiLazada(ctx: NgCanhLazada, planId: string, tuyChon: { tuDong?: boolean } = {}): Promise<any> {
    const plan = await ctx.kho.layKeHoach(planId)
    if (!plan) throw new ToolError('Không thấy kế hoạch — tải lại trang.')
    if (plan.status !== 'draft') return plan
    const { cfg, ch } = await canGian(ctx)
    if (cfg.executionMode !== 'auto') return { executed: false, plan }
    // máy tự ghi: dừng khẩn cấp / gian tạm dừng ở Trung tâm Pilot ⇒ không ghi (đọc hỏng cũng không); người bấm duyệt tay vẫn được
    if (tuyChon.tuDong === true) {
        const may = await docTrangThaiMay(khoDoiCua(ctx), 'lazada', ch.id, ch.name)
        if (may.chanMay) throw new ToolError(may.chanMay)
    }
    // khuyến mãi: mỗi SKU MỘT lượt ghi ⇒ đủ lượt cho CẢ kế hoạch mới bắt đầu (không ghi nửa chừng rồi hết lượt)
    if (plan.kind === 'promo') await conLuotGhiKm(ctx, cfg.policy, Array.isArray(plan.data?.lines) ? plan.data.lines.length : 1)
    // combo: tạo = 2 lượt ghi (tạo combo + thêm SKU), kết thúc = 1 — đủ cho CẢ kế hoạch mới bắt đầu
    else if (plan.kind === 'combo') await conLuotGhiKm(ctx, cfg.policy, plan.data?.op === 'ket-thuc' ? 1 : 2)
    else await conLuotGhi(ctx, cfg.policy)
    if (!(await ctx.kho.gianhKeHoach(plan.id))) return (await ctx.kho.layKeHoach(plan.id)) || plan
    if (plan.kind === 'promo') return thucThiKmLazada(ctx, plan, cfg.policy, ch)
    // đăng sản phẩm mới: MỘT lượt ghi (CreateProduct; chuyển ảnh vào kho ảnh Lazada không tính) — mục «Đăng sản phẩm mới»
    if (plan.kind === 'listing') return thucThiDangLazada(ctx, plan, cfg.policy, ch, tuyChon.tuDong === true)
    // combo & quà tặng (Flexi Combo) — mục «Combo & quà tặng»
    if (plan.kind === 'combo') return thucThiComboLazada(ctx, plan, cfg.policy, ch)

    const d = plan.data || {}
    const payload = { sku: d.sku, itemId: d.itemId, skuId: d.skuId, price: d.price }
    let status = 'succeeded', result: any = null
    try {
        result = await doiGiaLazada(ctx, ch, d, cfg.policy, tuyChon.tuDong === true)
        await ctx.kho.ghiNhatKy({ action: 'price', status, planId: plan.id, payload, response: result })
    } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 800)
        if (e instanceof LoiKhuyenMaiLazada) {
            // SKU vừa có giá khuyến mãi (đọc ngay trước khi ghi) — chưa gửi gì lên Lazada; sàn không chặn gì, chính Pilot để yên ⇒ 'skipped'
            status = 'skipped'
            result = { khuyenMai: true, message: msg }
        } else {
            status = laLoiMang(e) ? 'uncertain' : 'failed'
            result = { message: msg }
            if (status === 'uncertain') result.message = `Mất kết nối giữa chừng — không rõ Lazada đã nhận giá mới chưa. Kiểm tra trên Lazada Seller Center trước khi lập lại. (${result.message})`
            // token hỏng: chu kỳ đọc cờ này ⇒ MỘT dòng 'token' rồi dừng ghi cả lượt
            if (laLoiTokenLazada(e)) { result.loiToken = true; result.lyDoToken = e instanceof LoiTokenLazada ? e.lyDo : msg.slice(0, 300) }
        }
        await ctx.kho.ghiNhatKy({ action: 'price', status, planId: plan.id, payload, response: result }).catch(() => { })
        if (!(e instanceof ToolError)) console.error(`[LazadaPilot] thực thi ${plan.id} lỗi:`, e?.message || e)
    }
    await ctx.kho.capNhatKeHoach(plan.id, status, result)
    return (await ctx.kho.layKeHoach(plan.id)) || { ...plan, status, result }
}

/** Ghi giá lên Lazada — soát lại với giá vốn / phí / chính sách / giá đang bán HIỆN TẠI (kế hoạch có thể lập từ trước). */
async function doiGiaLazada(ctx: NgCanhLazada, ch: any, d: any, pol: ChinhSachLazada, tuDong: boolean): Promise<any> {
    const l = await timListingLazada(ctx.prisma, ch.id, d.itemId)
    const fb = await dichVu(ctx, ch)
    // làm mới token hỏng lúc mở dịch vụ ⇒ không ghi — đường uỷ quyền lại nằm ngay trong câu báo
    if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
    // giá 0 / rỗng / SKU khuyến mãi / đọc hỏng ⇒ ném: rào biên độ + chỉ-tăng dưới đây luôn so với giá gốc DƯƠNG thật
    const s = await docSkuLazada(ctx, ch, fb, String(d.itemId), { skuId: d.skuId, sellerSku: d.sellerSku }, TUOI_DOC_THUC_THI_MS)
    if (d.khoa && String(d.khoa) !== s.khoa) throw new ToolError('SKU trên Lazada đã đổi từ lúc lập kế hoạch — lập lại kế hoạch.')
    if (d.sellerSku && s.sellerSku && String(d.sellerSku).toLowerCase() !== s.sellerSku.toLowerCase()) {
        throw new ToolError(`SellerSku của SKU đã đổi trên Lazada (${d.sellerSku} → ${s.sellerSku}) — giá vốn có thể khác, lập lại kế hoạch.`)
    }
    const nhan = s.sellerSku || s.skuId
    const v = await vonSku(ctx.prisma, l, s)
    if (!v || !(v.giaVon > 0)) throw new ToolError(`${nhan} thiếu giá vốn — không đổi giá khi không biết lãi/lỗ.`)
    const gia = Math.round(Number(d.price) || 0)
    const mauPhi = await docMauPhiSanPham(ctx.prisma, ch, l.categoryId || s.nganh)
    // lãi riêng ĐỌC LẠI lúc ghi: quy tắc vừa thêm / sửa sau khi lập kế hoạch vẫn chặn được giá dưới sàn riêng
    const polH = polSku(pol, s, v)
    const kq = tinhGiaDeXuat(thamSoTinh(polH, v.giaVon, mauPhi))
    const chan = chanGiaDuoiSan(gia, kq)
    if (chan) throw new ToolError(`Giá vốn / phí / chính sách đã đổi từ lúc lập kế hoạch: ${chan}`)
    const loiBien = vuotBienDong(s.giaGoc, gia, pol.maxPriceChangeRate, kq.giaSan)
    if (loiBien) throw new ToolError(`Giá trên Lazada đã đổi từ lúc lập kế hoạch. ${loiBien}`)
    // SKU trong combo Pilot còn hiệu lực: combo đã tính lãi đơn xấu nhất theo giá lúc lập ⇒ không HẠ giá gốc (nâng thì được)
    if (gia < s.giaGoc) {
        const g = (await skuTrongComboLazada(ctx, luc(ctx))).get(s.khoa)
        if (g) throw new ToolError(`${nhan}: ${lyDoComboGiu(g, 'hạ giá gốc')}`)
    }
    // Máy tự chạy + phí chưa đủ tin ⇒ chỉ được TĂNG giá (lãi mỗi đơn tăng theo giá, không bao giờ lỗ thêm)
    const phiChuaTin = tuDong ? lyDoPhiChuaDuTin(gia, mauPhi, polH.minMarginRate * 100) : null
    if (phiChuaTin && !(gia > s.giaGoc)) throw new ToolError(`Không tự hạ giá: ${phiChuaTin}`)
    // giữ giá cũ TRƯỚC khi ghi: `s` là chính đối tượng trong bản đọc nhớ — suaGiaTrongBanDoc sửa nó sang giá mới
    const giaCu = s.giaGoc
    await fb.updatePrice(s.itemId, gia, s.skuId || undefined, s.sellerSku || undefined)
    suaGiaTrongBanDoc(ctx, ch.id, s.khoa, gia)
    // listing lưu giá của SKU ĐẠI DIỆN (chuyenSanPham) — chỉ SKU đó cập nhật dòng OnlineProduct
    if (laSkuDaiDien(l, s)) await ctx.prisma.onlineProduct.update({ where: { id: l.id }, data: { price: gia } }).catch(() => { })
    console.log(`[LazadaPilot] ĐỔI GIÁ ${nhan} (${ch.name}) ${giaCu} → ${gia}`)
    return {
        item_id: s.itemId, sku_id: s.skuId || null, seller_sku: s.sellerSku || null, old_price: giaCu, new_price: gia,
        ...(phiChuaTin ? { warning: `Chỉ được TĂNG giá vì phí Lazada chưa đủ tin — giá sàn có thể còn thấp, xem lại trên Lazada Pilot. ${phiChuaTin}` } : {}),
    }
}

// ─── Khuyến mãi: giá special price có hạn ngày (08/12/2026, chủ shop "làm hết đi") ─────────────────
/*
 * Lazada không có "chương trình giảm giá" cho người bán qua API: giá khuyến mãi là SalePrice TỪNG SKU (UpdatePriceQuantity —
 * LazadaService.updateSalePrice) kèm ngày bắt đầu / kết thúc (ngày VN; cả hai rỗng = Long Time, vĩnh viễn). Ba việc, mỗi việc MỘT
 * kế hoạch kind 'promo' do NGƯỜI duyệt — chu kỳ / tool AI KHÔNG tự ghi khuyến mãi (chu kỳ chỉ lập NHÁP nâng giá KM dưới sàn):
 *  - 'tao'      đặt khuyến mãi MỚI có hạn cho nhiều SKU đang KHÔNG có giá khuyến mãi: giảm X% giá gốc (≤ maxDiscountRate; Lazada
 *               chặn dưới 20% giá gốc), dài ≤ maxCampaignDays, bắt đầu từ hôm nay; dòng dưới giá sàn ⇒ nâng lên sàn; sàn ≥ giá gốc ⇒ loại.
 *  - 'sua'      sửa giá khuyến mãi đang có của MỘT SKU, GIỮ hạn: Long Time vẫn Long Time; đang chạy có hạn ⇒ gửi bắt đầu = hôm nay
 *               (cùng hiệu lực, khỏi gửi ngày quá khứ); sắp chạy ⇒ giữ nguyên hai ngày. Giá mới ≥ giá sàn, < giá gốc; HẠ thì theo
 *               maxDiscountRate + maxPriceChangeRate so với giá KM đang có — NÂNG luôn được (lãi tăng).
 *  - 'ket-thuc' kết thúc sớm: Lazada KHÔNG có lệnh gỡ giá KM (tài liệu A3) ⇒ ngày kết thúc = HÔM NAY, giữ giá KM. CHƯA RÕ Lazada cắt
 *               lúc 0 giờ hay 24 giờ hôm nay — câu báo nói thật vậy. KM chưa bắt đầu ⇒ không làm được (đặt hôm nay là BẬT nó).
 * Thực thi: đọc lại giá SỐNG ngay trước khi ghi; giá gốc / giá KM / hạn KM khác lúc lập ⇒ dòng đó hỏng, KHÔNG ghi (lập lại); soát
 * lại giá sàn theo vốn / phí / lãi riêng HIỆN TẠI; mỗi dòng MỘT lời gọi + MỘT dòng sổ 'promo' (tính trần ghi / ngày; đủ lượt cho CẢ
 * kế hoạch mới bắt đầu); mất kết nối ⇒ dòng đó 'uncertain', các dòng sau KHÔNG gửi; token hỏng ⇒ dừng như chu kỳ.
 */

/** Mỗi kế hoạch khuyến mãi tối đa bao nhiêu SKU (mỗi SKU một lời gọi + một lượt ghi). */
export const TRAN_SKU_KM = 50
/** Lazada chặn giá KM dưới 20% giá gốc (4119) ⇒ chính sách cho giảm hơn thì vẫn chỉ tới 80%. */
const GIAM_TOI_DA_LAZADA = 1 - LazadaService.KM_TY_LE_TOI_THIEU

/** Ngày "yyyy-MM-dd" có thật (2026-02-30 ⇒ null). */
function ngayThat(v: any): string | null {
    const t = String(v ?? '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null
    const d = new Date(`${t}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === t ? t : null
}
/** Số ngày từ `tu` tới `den`, tính cả hai đầu. */
const soNgayKm = (tu: string, den: string) => Math.round((Date.parse(`${den}T00:00:00Z`) - Date.parse(`${tu}T00:00:00Z`)) / 86400_000) + 1

/** Đủ lượt ghi hôm nay cho `n` lời gọi (kế hoạch khuyến mãi nhiều SKU) — thiếu ⇒ LoiHetLuotGhi, kế hoạch giữ nháp. */
async function conLuotGhiKm(ctx: NgCanhLazada, pol: ChinhSachLazada, n: number) {
    const dem = await ctx.kho.demGhiTuLuc(dauNgayVN(luc(ctx)))
    const can = Math.max(1, n)
    if (dem + can > pol.maxWritesPerDay) {
        throw new LoiHetLuotGhi(`Kế hoạch cần ${can} lượt ghi, hôm nay còn ${Math.max(0, pol.maxWritesPerDay - dem)}/${pol.maxWritesPerDay} theo chính sách — để mai, bớt SKU, hoặc nâng «Thao tác ghi mỗi ngày» ở Sửa chính sách.`)
    }
}

/** Bản đọc SỐNG của gian cho khuyến mãi — đọc hỏng ⇒ ToolError (token ⇒ LoiTokenLazada), không lập / ghi theo bản lưu. */
async function banDocKm(ctx: NgCanhLazada, ch: any, tuoi: number): Promise<BanDocLazada> {
    const fb = await dichVu(ctx, ch)
    if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
    try { return await docSanLazada(ctx, ch, fb, tuoi) } catch (e: any) {
        const loi = String(e?.message || e).slice(0, 200)
        if (laLoiTokenLazada(e)) throw new LoiTokenLazada(e instanceof LoiTokenLazada ? e.lyDo : loi, ch.name)
        throw new ToolError(`Không đọc được giá đang bán trên Lazada — không lập / ghi khuyến mãi. (${loi})`)
    }
}

/** SKU theo khoá `<item_id>:<SkuId>` / `<item_id>:s:<SellerSku>` trong bản đọc. */
function skuTheoKhoa(ban: BanDocLazada, khoa: string): SkuSongLazada | null {
    const itemId = String(khoa ?? '').split(':')[0]
    return (ban.theoMa.get(itemId) || []).find(s => s.khoa === String(khoa)) || null
}

/** SKU đang nằm trong kế hoạch khuyến mãi MỞ (nháp / đang chạy) — không lập chồng; chu kỳ không đổi giá gốc của chúng. */
async function skuKmDangMo(ctx: NgCanhLazada): Promise<Map<string, KeHoachLazada>> {
    const ra = new Map<string, KeHoachLazada>()
    for (const k of await ctx.kho.dsKeHoachTheoTrangThai(['draft', 'running'], 0)) {
        if (k.kind !== 'promo') continue
        for (const d of Array.isArray(k.data?.lines) ? k.data.lines : []) if (d?.khoa && !ra.has(String(d.khoa))) ra.set(String(d.khoa), k)
    }
    return ra
}

/** Hạn gửi cho 'sua' theo hạn SỐNG của SKU: Long Time ⇒ "" ""; đang chạy có hạn ⇒ hôm nay → ngày kết thúc; sắp chạy ⇒ giữ nguyên. */
function hanGuiSuaKm(s: SkuSongLazada, homNay: string): { tu: string; den: string } {
    if (s.kmSap) {
        if (!s.kmDenNgay || !s.kmTuNgay) throw new ToolError('Giá khuyến mãi vĩnh viễn chưa tới ngày bắt đầu — sửa trên Lazada Seller Center (gửi lại là bật nó ngay).')
        return { tu: s.kmTuNgay, den: s.kmDenNgay }
    }
    if (!s.kmDenNgay) return { tu: '', den: '' }
    if (s.kmDenNgay < homNay) throw new ToolError(`Khuyến mãi đã hết hạn (${ngayNgan(s.kmDenNgay)}) — đặt khuyến mãi mới.`)
    return { tu: homNay, den: s.kmDenNgay }
}

/** Dòng kế hoạch khuyến mãi của MỘT SKU — ảnh chụp giá / hạn lúc lập (thực thi so lại) + kinh tế ở giá KM. */
function dongKm(s: SkuSongLazada, kt: Awaited<ReturnType<typeof kinhTeSkuLazada>>, giaKm: number, them: Record<string, any>) {
    const dk = danhGiaGia(giaKm, kt.ts)
    return {
        khoa: s.khoa, itemId: s.itemId, skuId: s.skuId || null, sellerSku: s.sellerSku || null, sku: s.sellerSku || s.skuId,
        name: s.ten, ...(s.phanLoai ? { variant: s.phanLoai } : {}),
        price: s.giaGoc, salePrice: giaKm, oldSalePrice: s.giaKm || 0, oldStartDate: s.kmTuNgay, oldEndDate: s.kmDenNgay,
        discountRate: s.giaGoc > 0 ? 1 - giaKm / s.giaGoc : 0,
        floor: kt.kq.giaSan || null, cost: kt.v?.giaVon || null, profit: dk.loiNhuan, marginRate: dk.bienPct / 100,
        fee: tomTatMauPhi(kt.mauPhi),
        ...(kt.polH.laiRieng ? { marginRule: kt.polH.laiRieng } : {}),
        ...them,
    }
}

/** Soát chung một SKU trước khi lập khuyến mãi / combo (`viec`): đang bán, có giá gốc, có mã ghi, có listing + giá vốn + phí + giá sàn. */
async function soatSkuKm(ctx: NgCanhLazada, ch: any, s: SkuSongLazada, pol: ChinhSachLazada, bang?: Awaited<ReturnType<typeof docMauPhiTheoNganh>>, viec = 'khuyến mãi') {
    if (!skuDangBanLazada(s)) throw new ToolError(`Đang ở trạng thái ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — chỉ làm ${viec} cho SKU đang bán.`)
    if (!(s.giaGoc > 0)) throw new ToolError('Lazada trả giá gốc 0 / rỗng — không đọc được giá đang bán.')
    if (!s.skuId && !s.sellerSku) throw new ToolError('Lazada không trả SkuId lẫn SellerSku — không biết ghi SKU nào.')
    const l = await timListingLazada(ctx.prisma, ch.id, s.itemId)
    const kt = await kinhTeSkuLazada(ctx.prisma, ch, l, s, pol, bang)
    if (!kt.v || !(kt.v.giaVon > 0)) throw new ToolError(`Chưa có giá vốn trong kho — không làm ${viec} khi không biết lãi/lỗ.`)
    if (kt.mauPhi.chuaBiet) throw new ToolError(lyDoChuaBietPhi(kt.mauPhi.soDon, ch.name))
    if (!(kt.kq.giaSan > 0)) throw new ToolError(kt.kq.lyDo || 'Không tính được giá sàn.')
    return { l, kt }
}

/**
 * KẾ HOẠCH 'tao' — đặt khuyến mãi MỚI có hạn cho nhiều SKU (khoá SKU từ bảng Lazada Pilot). Giảm `discountRate` giá gốc, làm tròn
 * LÊN theo bước giá; dưới giá sàn của chính SKU ⇒ nâng lên sàn (ghi 'Nâng lên giá sàn'); sàn ≥ giá gốc / SKU đang có KM / chưa vốn /
 * chưa biết phí / đang trong kế hoạch KM khác ⇒ loại, nói lý do từng SKU. Không SKU nào được ⇒ ToolError.
 */
export async function taoKeHoachKmLazada(ctx: NgCanhLazada, b: { keys?: any; discountRate?: any; startDate?: any; endDate?: any; name?: any; idempotencyKey?: any }): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const khoaYc = b?.idempotencyKey ? String(b.idempotencyKey).slice(0, 200) : null
    if (khoaYc) { const cu = await ctx.kho.timKeHoachTheoKhoa(khoaYc); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const pol = cfg.policy
    const khoas = [...new Set((Array.isArray(b?.keys) ? b.keys : []).map((x: any) => String(x ?? '').trim()).filter(Boolean))] as string[]
    if (!khoas.length) throw new ToolError('Chọn ít nhất một SKU.')
    if (khoas.length > TRAN_SKU_KM) throw new ToolError(`Mỗi kế hoạch khuyến mãi tối đa ${TRAN_SKU_KM} SKU — chia làm nhiều lần.`)
    const giam = num(b?.discountRate, 0)
    const giamToiDa = Math.min(pol.maxDiscountRate, GIAM_TOI_DA_LAZADA)
    if (!(giam >= 0.01 - 1e-9) || giam > giamToiDa + 1e-9) {
        throw new ToolError(`Mức giảm phải trong khoảng 1%–${pctLai(giamToiDa)} theo chính sách${pol.maxDiscountRate > GIAM_TOI_DA_LAZADA ? ' (Lazada không nhận giá khuyến mãi dưới 20% giá gốc)' : ''}.`)
    }
    const homNay = ngayVN(now)
    const tu = ngayThat(b?.startDate), den = ngayThat(b?.endDate)
    if (!tu || !den) throw new ToolError('Ngày bắt đầu / kết thúc phải là ngày có thật, dạng yyyy-MM-dd.')
    if (tu < homNay) throw new ToolError(`Ngày bắt đầu không được trước hôm nay (${ngayNgan(homNay)}).`)
    if (den < tu) throw new ToolError('Ngày kết thúc phải từ ngày bắt đầu trở đi.')
    if (soNgayKm(tu, den) > pol.maxCampaignDays) throw new ToolError(`Khuyến mãi dài tối đa ${pol.maxCampaignDays} ngày theo chính sách (đang chọn ${soNgayKm(tu, den)} ngày) — nâng ở Sửa chính sách nếu cần.`)
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    if (bang.toanGian.chuaBiet && !bang.theoNganh.size) throw new ToolError(lyDoChuaBietPhi(bang.toanGian.soDon, ch.name))
    const ban = await banDocKm(ctx, ch, TUOI_DOC_THUC_THI_MS)
    const dangMo = await skuKmDangMo(ctx)
    const giuCombo = await skuTrongComboLazada(ctx, now)
    const buoc = pol.priceStep
    const lines: any[] = [], rejected: { key: string; sku: string; reason: string }[] = []
    const phiChuaTin: string[] = []
    for (const khoa of khoas) {
        const s = skuTheoKhoa(ban, khoa)
        const nhan = s ? s.sellerSku || s.skuId : khoa
        try {
            if (!s) throw new ToolError(`Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${ban.catTai ? ` / ${ban.catTai}` : ''}).`)
            if (s.giaKm > 0) throw new ToolError(`Đang có giá khuyến mãi ${vnd(s.giaKm)} (${hanKmLazada(s)}) — sửa hoặc kết thúc khuyến mãi đó, không đặt chồng.`)
            if (dangMo.has(khoa)) throw new ToolError('Đang nằm trong kế hoạch khuyến mãi khác chờ duyệt — duyệt hoặc huỷ kế hoạch đó trước.')
            const g = giuCombo.get(khoa)
            if (g) throw new ToolError(lyDoComboGiu(g, 'đặt khuyến mãi'))
            const { kt } = await soatSkuKm(ctx, ch, s, pol, bang)
            let giaKm = Math.ceil((s.giaGoc * (1 - giam)) / buoc) * buoc
            let dieuChinh = false
            if (giaKm < kt.kq.giaSan) { giaKm = Math.ceil(kt.kq.giaSan / buoc) * buoc; dieuChinh = true }
            if (giaKm >= s.giaGoc) throw new ToolError(`Giá sàn ${vnd(kt.kq.giaSan)} không thấp hơn giá gốc ${vnd(s.giaGoc)} — không giảm được.`)
            const chuaTin = lyDoPhiChuaDuTin(giaKm, kt.mauPhi, kt.polH.minMarginRate * 100)
            if (chuaTin) phiChuaTin.push(chuaTin)
            lines.push(dongKm(s, kt, giaKm, { startDate: tu, endDate: den, ...(dieuChinh ? { adjusted: 'Nâng lên giá sàn' } : {}) }))
        } catch (e: any) {
            if (!(e instanceof ToolError)) throw e   // đọc CSDL hỏng ≠ "SKU không đủ điều kiện"
            rejected.push({ key: khoa, sku: nhan, reason: e.message })
        }
    }
    if (!lines.length) throw new ToolError(`Không SKU nào đặt được khuyến mãi: ${rejected.map(r => `${r.sku} (${r.reason})`).join('; ').slice(0, 900)}`)
    const ten = String(b?.name ?? '').trim().slice(0, 100) || `Giảm ${pctLai(giam)} ${ngayNgan(tu)}–${ngayNgan(den)}`
    return ctx.kho.taoKeHoach(keHoachMoi({
        op: 'tao', name: ten, discountRate: giam, startDate: tu, endDate: den, lines, rejected, channelId: ch.id, channelName: ch.name,
        ...(phiChuaTin.length ? { feeWarning: phiChuaTin[0] } : {}),
    }, khoaYc, ctx.nguoi, now, 'draft', 'promo'))
}

/**
 * KẾ HOẠCH 'sua' — sửa giá khuyến mãi ĐANG CÓ của MỘT SKU (`key` từ bảng, hoặc item_id + SkuId / SellerSku), giữ hạn (hanGuiSuaKm).
 * `song`: chu kỳ vừa đọc cả gian — khỏi đọc lại (nháp nâng giá KM dưới sàn).
 */
export async function taoKeHoachSuaKmLazada(ctx: NgCanhLazada, b: { key?: any; itemId?: any; skuId?: any; sellerSku?: any; salePrice?: any; idempotencyKey?: any; song?: SkuSongLazada; lyDo?: any; bang?: Awaited<ReturnType<typeof docMauPhiTheoNganh>> }): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const khoaYc = b?.idempotencyKey ? String(b.idempotencyKey).slice(0, 200) : null
    if (khoaYc) { const cu = await ctx.kho.timKeHoachTheoKhoa(khoaYc); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const pol = cfg.policy
    const gia = Math.round(num(b?.salePrice, 0))
    if (!(gia > 0)) throw new ToolError('Giá khuyến mãi mới không hợp lệ.')
    let s = b?.song || null
    if (!s) {
        const ban = await banDocKm(ctx, ch, TUOI_DOC_THUC_THI_MS)
        s = b?.key ? skuTheoKhoa(ban, String(b.key)) : b?.itemId ? timSkuTrongBan(ban, String(b.itemId), { skuId: b?.skuId, sellerSku: b?.sellerSku }) : null
        if (!s) throw new ToolError(`Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${ban.catTai ? ` / ${ban.catTai}` : ''}).`)
    }
    const nhan = s.sellerSku || s.skuId
    if (!(s.giaKm > 0)) throw new ToolError(`${nhan} không có giá khuyến mãi đang chạy / sắp chạy — dùng «Đặt khuyến mãi» để đặt mới.`)
    if ((await skuKmDangMo(ctx)).has(s.khoa)) throw new ToolError(`${nhan} đang nằm trong kế hoạch khuyến mãi khác chờ duyệt — duyệt hoặc huỷ kế hoạch đó trước.`)
    const { kt } = await soatSkuKm(ctx, ch, s, pol, b?.bang)
    if (Math.abs(gia - s.giaKm) < 1) throw new ToolError(`Giá khuyến mãi đang là ${vnd(s.giaKm)} — không có gì để đổi.`)
    if (gia >= s.giaGoc) throw new ToolError(`Giá khuyến mãi phải THẤP HƠN giá gốc ${vnd(s.giaGoc)} (Lazada từ chối 4157). Muốn bỏ khuyến mãi thì dùng «Kết thúc».`)
    if (gia / s.giaGoc < LazadaService.KM_TY_LE_TOI_THIEU - 1e-9) throw new ToolError(`Giá khuyến mãi không được dưới 20% giá gốc (${vnd(Math.ceil(s.giaGoc * LazadaService.KM_TY_LE_TOI_THIEU))}) — Lazada từ chối (4119).`)
    const chan = chanGiaDuoiSan(gia, kt.kq)
    if (chan) throw new ToolError(chan)
    // HẠ giá KM: theo mức giảm tối đa + biên độ mỗi lần như đổi giá gốc; NÂNG thì luôn được (lãi mỗi đơn tăng)
    if (gia < s.giaKm) {
        const g = (await skuTrongComboLazada(ctx, now)).get(s.khoa)
        if (g) throw new ToolError(`${nhan}: ${lyDoComboGiu(g, 'hạ giá khuyến mãi')}`)
        const giamToiDa = Math.min(pol.maxDiscountRate, GIAM_TOI_DA_LAZADA)
        if (1 - gia / s.giaGoc > giamToiDa + 1e-9) throw new ToolError(`Giảm ${pctLai(1 - gia / s.giaGoc)} so với giá gốc ${vnd(s.giaGoc)} — vượt mức giảm tối đa ${pctLai(giamToiDa)} theo chính sách.`)
        const bien = vuotBienDong(s.giaKm, gia, pol.maxPriceChangeRate, kt.kq.giaSan)
        if (bien) throw new ToolError(bien.replace('giá đang bán', 'giá khuyến mãi đang có'))
    }
    const han = hanGuiSuaKm(s, ngayVN(now))
    const chuaTin = lyDoPhiChuaDuTin(gia, kt.mauPhi, kt.polH.minMarginRate * 100)
    return ctx.kho.taoKeHoach(keHoachMoi({
        op: 'sua', name: `Sửa giá khuyến mãi ${nhan}${s.phanLoai ? ` (${s.phanLoai})` : ''}`,
        lines: [dongKm(s, kt, gia, { startDate: han.tu, endDate: han.den, ...(gia > s.giaKm && s.giaKm < kt.kq.giaSan ? { adjusted: 'Nâng lên giá sàn' } : {}) })],
        rejected: [], channelId: ch.id, channelName: ch.name,
        ...(chuaTin ? { feeWarning: chuaTin } : {}),
        ...(b?.lyDo && String(b.lyDo).trim() ? { reason: String(b.lyDo).trim().slice(0, 300) } : {}),
    }, khoaYc, ctx.nguoi, now, 'draft', 'promo'))
}

/**
 * KẾ HOẠCH 'ket-thuc' — kết thúc sớm giá khuyến mãi đang chạy của MỘT SKU: gửi lại CHÍNH giá KM đó với hạn hôm nay → hôm nay.
 * Lazada không có lệnh gỡ ⇒ đây là cách duy nhất qua API; Lazada cắt lúc 0 giờ hay hết ngày CHƯA RÕ ⇒ nói thật trong cảnh báo.
 */
export async function taoKeHoachKetThucKmLazada(ctx: NgCanhLazada, b: { key?: any; idempotencyKey?: any }): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const khoaYc = b?.idempotencyKey ? String(b.idempotencyKey).slice(0, 200) : null
    if (khoaYc) { const cu = await ctx.kho.timKeHoachTheoKhoa(khoaYc); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const pol = cfg.policy
    const ban = await banDocKm(ctx, ch, TUOI_DOC_THUC_THI_MS)
    const s = skuTheoKhoa(ban, String(b?.key ?? ''))
    if (!s) throw new ToolError(`Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${ban.catTai ? ` / ${ban.catTai}` : ''}).`)
    const nhan = s.sellerSku || s.skuId
    if (!(s.giaKm > 0)) throw new ToolError(`${nhan} không có giá khuyến mãi đang chạy — không có gì để kết thúc.`)
    if (s.kmSap) throw new ToolError(`Giá khuyến mãi của ${nhan} chưa bắt đầu (${hanKmLazada(s)}) — Kengi không gỡ được (đặt hạn hôm nay là BẬT nó); huỷ trên Lazada Seller Center.`)
    if (!(s.giaKm < s.giaGoc)) throw new ToolError(`Giá khuyến mãi ${vnd(s.giaKm)} không thấp hơn giá gốc ${vnd(s.giaGoc)} — đang tắt, khách đã trả giá gốc.`)
    const homNay = ngayVN(now)
    if (s.kmDenNgay && s.kmDenNgay <= homNay) throw new ToolError(`Khuyến mãi của ${nhan} tự hết hạn hết ngày ${ngayNgan(s.kmDenNgay)} — không cần kết thúc sớm.`)
    if ((await skuKmDangMo(ctx)).has(s.khoa)) throw new ToolError(`${nhan} đang nằm trong kế hoạch khuyến mãi khác chờ duyệt — duyệt hoặc huỷ kế hoạch đó trước.`)
    const { kt } = await soatSkuKm(ctx, ch, s, pol)
    const sau = danhGiaGia(s.giaGoc, kt.ts)   // sau khi hết KM khách trả giá gốc
    return ctx.kho.taoKeHoach(keHoachMoi({
        op: 'ket-thuc', name: `Kết thúc khuyến mãi ${nhan}${s.phanLoai ? ` (${s.phanLoai})` : ''}`,
        lines: [dongKm(s, kt, s.giaKm, { startDate: homNay, endDate: homNay, priceAfter: s.giaGoc, profitAfter: sau.loiNhuan, marginRateAfter: sau.bienPct / 100 })],
        rejected: [], channelId: ch.id, channelName: ch.name,
        warning: `Lazada không có lệnh gỡ giá khuyến mãi — Kengi đặt hạn khuyến mãi là hôm nay (${ngayNgan(homNay)}). Lazada chưa nói rõ cắt lúc 0 giờ hay hết ngày: chậm nhất hết hôm nay khách trả giá gốc ${vnd(s.giaGoc)}.`
            + (s.giaGoc < kt.kq.giaSan ? ` Giá gốc ${vnd(s.giaGoc)} cũng DƯỚI giá sàn ${vnd(kt.kq.giaSan)} — nâng giá gốc sau đó.` : ''),
    }, khoaYc, ctx.nguoi, now, 'draft', 'promo'))
}

/** Ghi MỘT dòng khuyến mãi: soát lại theo giá SỐNG (vừa đọc) + vốn / phí / chính sách HIỆN TẠI rồi gọi Lazada. Soát hỏng ⇒ ToolError
 *  (chưa gửi gì). Thành công ⇒ sửa bản đọc nhớ + giá listing của SKU đại diện. */
async function ghiDongKm(ctx: NgCanhLazada, ch: any, fb: DichVuLazada, ban: BanDocLazada, op: string, d: any, pol: ChinhSachLazada, bang?: Awaited<ReturnType<typeof docMauPhiTheoNganh>>, giuCombo?: Map<string, GiuCombo> | null): Promise<any> {
    const homNay = ngayVN(luc(ctx))
    const s = skuTheoKhoa(ban, String(d?.khoa ?? ''))
    if (!s) throw new ToolError(`Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${ban.catTai ? ` / ${ban.catTai}` : ''}) — không ghi.`)
    if (!skuDangBanLazada(s)) throw new ToolError(`SKU đang ở trạng thái ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — không ghi.`)
    if (d.sellerSku && s.sellerSku && String(d.sellerSku).toLowerCase() !== s.sellerSku.toLowerCase()) {
        throw new ToolError(`SellerSku của SKU đã đổi trên Lazada (${d.sellerSku} → ${s.sellerSku}) — giá vốn có thể khác, lập lại kế hoạch.`)
    }
    if (!(s.giaGoc > 0) || Math.abs(s.giaGoc - Number(d.price)) >= 1) throw new ToolError(`Giá gốc trên Lazada đã đổi từ lúc lập kế hoạch (${vnd(Number(d.price) || 0)} → ${vnd(s.giaGoc)}) — lập lại.`)
    let tu: string, den: string
    if (op === 'tao') {
        if (s.giaKm > 0) throw new ToolError(`SKU vừa có giá khuyến mãi ${vnd(s.giaKm)} (${hanKmLazada(s)}) — không đặt chồng; lập lại nếu vẫn cần.`)
        den = String(d.endDate || '')
        if (!ngayThat(den) || den < homNay) throw new ToolError(`Ngày kết thúc ${ngayNgan(den)} đã qua — lập lại kế hoạch.`)
        // duyệt muộn: ngày bắt đầu đã qua ⇒ bắt đầu từ hôm nay (chỉ NGẮN lại, không dài thêm)
        tu = String(d.startDate || '') < homNay ? homNay : String(d.startDate)
    } else {
        if (!(s.giaKm > 0)) throw new ToolError('SKU không còn giá khuyến mãi (đã hết hạn / bị gỡ) — lập lại.')
        if (Math.abs(s.giaKm - Number(d.oldSalePrice)) >= 1 || s.kmTuNgay !== String(d.oldStartDate ?? '') || s.kmDenNgay !== String(d.oldEndDate ?? '')) {
            throw new ToolError(`Giá / hạn khuyến mãi trên Lazada đã đổi từ lúc lập kế hoạch (nay ${vnd(s.giaKm)}, ${hanKmLazada(s)}) — lập lại.`)
        }
        if (op === 'ket-thuc') {
            if (s.kmSap) throw new ToolError('Khuyến mãi chưa bắt đầu — đặt hạn hôm nay là BẬT nó; huỷ trên Lazada Seller Center.')
            if (s.kmDenNgay && s.kmDenNgay <= homNay) throw new ToolError(`Khuyến mãi tự hết hạn hết ngày ${ngayNgan(s.kmDenNgay)} — không cần kết thúc sớm.`)
            tu = homNay; den = homNay
        } else {
            ({ tu, den } = hanGuiSuaKm(s, homNay))
        }
    }
    const giaKm = op === 'ket-thuc' ? s.giaKm : Math.round(Number(d.salePrice) || 0)
    // SKU trong combo Pilot còn hiệu lực ⇒ không đặt KM mới / hạ giá KM (combo đã tính lãi theo giá lúc lập). null = đọc hỏng ⇒ không ghi.
    if (giuCombo !== undefined && (op === 'tao' || (op === 'sua' && giaKm < s.giaKm))) {
        if (giuCombo === null) throw new ToolError('Không đọc được danh sách combo Pilot đang chạy — không ghi dòng này lúc này (thử lại sau).')
        const g = giuCombo.get(s.khoa)
        if (g) throw new ToolError(lyDoComboGiu(g, op === 'tao' ? 'đặt khuyến mãi' : 'hạ giá khuyến mãi'))
    }
    const l = await timListingLazada(ctx.prisma, ch.id, s.itemId)
    const kt = await kinhTeSkuLazada(ctx.prisma, ch, l, s, pol, bang)
    if (!kt.v || !(kt.v.giaVon > 0)) throw new ToolError(`${s.sellerSku || s.skuId} thiếu giá vốn — không ghi khi không biết lãi/lỗ.`)
    // lãi riêng / vốn / phí ĐỌC LẠI lúc ghi — kết thúc KM thì khách về giá gốc (lãi tăng), khỏi rào sàn trên giá KM cũ
    if (op !== 'ket-thuc') {
        const chan = chanGiaDuoiSan(giaKm, kt.kq)
        if (chan) throw new ToolError(`Giá vốn / phí / chính sách đã đổi từ lúc lập kế hoạch: ${chan}`)
    }
    if (typeof fb.updateSalePrice !== 'function') throw new ToolError('Dịch vụ Lazada của máy chủ chưa ghi được giá khuyến mãi — không ghi.')
    const cu = { giaKm: s.giaKm, tu: s.kmTuNgay, den: s.kmDenNgay }
    await fb.updateSalePrice({ itemId: s.itemId, skuId: s.skuId || undefined, sellerSku: s.sellerSku || undefined, gia: s.giaGoc, giaKm, tuNgay: tu, denNgay: den })
    // bản đọc nhớ theo giá vừa ghi (trang / dòng kế tiếp khỏi thấy giá cũ) — `s` là chính đối tượng trong bản đọc
    Object.assign(s, {
        giaKm, kmSap: !!tu && tu > homNay, kmTuNgay: tu, kmDenNgay: den,
        kmTu: tu ? LazadaService.msNgayLazada(tu) : null, kmDen: den ? LazadaService.msNgayLazada(den, true) : null,
    })
    if (laSkuDaiDien(l, s)) {
        const khach = giaKhachTra(s)
        if (Math.abs((Number(l.price) || 0) - khach) >= 1) await ctx.prisma.onlineProduct.update({ where: { id: l.id }, data: { price: khach } }).catch(() => { })
    }
    console.log(`[LazadaPilot] KHUYẾN MÃI ${op} ${s.sellerSku || s.skuId} (${ch.name}) ${cu.giaKm || '—'} → ${giaKm} [${tu || '∞'} → ${den || '∞'}]`)
    return {
        item_id: s.itemId, sku_id: s.skuId || null, seller_sku: s.sellerSku || null, price: s.giaGoc,
        old_sale_price: cu.giaKm || null, new_sale_price: giaKm, start_date: tu, end_date: den,
        ...(op === 'tao' && tu !== String(d.startDate) ? { note: `Duyệt sau ngày bắt đầu đã đặt — khuyến mãi chạy từ hôm nay ${ngayNgan(tu)}.` } : {}),
    }
}

/** Thực thi kế hoạch khuyến mãi (đã giành 'running'): từng dòng tuần tự, mỗi dòng một dòng sổ 'promo'. */
async function thucThiKmLazada(ctx: NgCanhLazada, plan: KeHoachLazada, pol: ChinhSachLazada, ch: any): Promise<KeHoachLazada> {
    const d = plan.data || {}
    const op = String(d.op || '')
    const dong: any[] = Array.isArray(d.lines) ? d.lines : []
    const ketQua: any[] = []
    let loiToken: string | null = null, matKetNoi = false, loiDoc: string | null = null
    let ban: BanDocLazada | null = null
    let fb: DichVuLazada | null = null
    // phí cả gian đọc MỘT lần cho mọi dòng; đọc hỏng thì từng dòng tự đọc (kinhTeSkuLazada) — hỏng nữa là dòng đó hỏng
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch).catch((e: any) => {
        console.error('[LazadaPilot] khuyến mãi: đọc bảng phí cả gian hỏng — từng dòng đọc lại:', e?.message || e)
        return undefined
    })
    // combo Pilot giữ giá (khoá chéo) đọc MỘT lần; hỏng ⇒ null: dòng đặt mới / hạ giá KM không ghi (đọc hỏng ≠ "không có combo")
    const giuCombo = await skuTrongComboLazada(ctx, luc(ctx)).catch((e: any) => {
        console.error('[LazadaPilot] khuyến mãi: đọc kế hoạch combo hỏng — không ghi dòng đặt mới / hạ giá:', e?.message || e)
        return null
    })
    try {
        fb = await dichVu(ctx, ch)
        if (fb.loiLamMoiToken) loiToken = fb.loiLamMoiToken
        else ban = await docSanLazada(ctx, ch, fb, TUOI_DOC_THUC_THI_MS)
    } catch (e: any) {
        const loi = String(e?.message || e).slice(0, 300)
        if (laLoiTokenLazada(e)) loiToken = e instanceof LoiTokenLazada ? e.lyDo : loi
        else loiDoc = loi
    }
    for (const x of dong) {
        const nhan = x?.sku || x?.khoa
        const goc = { key: x?.khoa, sku: nhan }
        if (loiToken) { ketQua.push({ ...goc, status: 'skipped', message: 'Chưa gửi — token Lazada của gian cần uỷ quyền lại.' }); continue }
        if (matKetNoi) { ketQua.push({ ...goc, status: 'skipped', message: 'Chưa gửi — dòng trước mất kết nối với Lazada, không gửi tiếp cho tới khi kiểm xong.' }); continue }
        const payload = { op, sku: nhan, itemId: x?.itemId, skuId: x?.skuId, price: x?.price, salePrice: op === 'ket-thuc' ? x?.oldSalePrice : x?.salePrice, startDate: x?.startDate, endDate: x?.endDate }
        let status = 'succeeded', response: any = null
        try {
            if (!ban || !fb) throw new ToolError(`Không đọc được giá đang bán trên Lazada — không ghi. (${loiDoc || 'không rõ'})`)
            response = await ghiDongKm(ctx, ch, fb, ban, op, x, pol, bang, giuCombo)
        } catch (e: any) {
            const msg = String(e?.message || e).slice(0, 600)
            status = laLoiMang(e) ? 'uncertain' : 'failed'
            response = { message: status === 'uncertain' ? `Mất kết nối giữa chừng — không rõ Lazada đã nhận giá khuyến mãi chưa. Kiểm trên Lazada Seller Center trước khi lập lại. (${msg})` : msg }
            if (status === 'uncertain') matKetNoi = true
            if (laLoiTokenLazada(e)) loiToken = e instanceof LoiTokenLazada ? e.lyDo : msg.slice(0, 300)
            if (!(e instanceof ToolError) && status !== 'uncertain') console.error(`[LazadaPilot] khuyến mãi ${plan.id} / ${nhan} lỗi:`, e?.message || e)
        }
        // nhật ký là dấu vết + bộ đếm trần ghi / ngày — ghi hỏng thì không chặn kết quả (Lazada đã nhận / từ chối rồi) nhưng PHẢI ra log
        await ctx.kho.ghiNhatKy({ action: 'promo', status, planId: plan.id, payload, response })
            .catch((e: any) => console.error(`[LazadaPilot] ghi nhật ký khuyến mãi ${plan.id} / ${nhan} hỏng (dòng này không vào trần ghi / ngày):`, e?.message || e))
        ketQua.push({ ...goc, status, ...(status === 'succeeded' ? response : { message: response?.message }) })
    }
    const ok = ketQua.filter(r => r.status === 'succeeded').length
    const khongRo = ketQua.filter(r => r.status === 'uncertain').length
    const status = khongRo ? 'uncertain' : ok === ketQua.length && ok > 0 ? 'succeeded' : ok > 0 ? 'partial' : 'failed'
    const result: any = {
        lines: ketQua,
        message: `${ok}/${ketQua.length} SKU đã ghi lên Lazada${khongRo ? ` — ${khongRo} SKU KHÔNG RÕ Lazada đã nhận chưa (mất kết nối), kiểm trên Lazada Seller Center` : ''}${ok < ketQua.length && !khongRo ? ` — ${ketQua.length - ok} SKU không ghi (xem từng dòng)` : ''}.`,
        ...(loiToken ? { loiToken: true, lyDoToken: loiToken } : {}),
    }
    if (loiToken) result.message += ` ${cauUyQuyenLaiLazada(ch.name, loiToken)}`
    await ctx.kho.capNhatKeHoach(plan.id, status, result)
    return (await ctx.kho.layKeHoach(plan.id)) || { ...plan, status, result }
}

// ─── Combo & quà tặng: Flexi Combo (08/12/2026, chủ shop "làm hết đi") ─────────────────────────────
/*
 * Flexi Combo của Lazada = giảm cho cả ĐƠN khi khách mua đủ số món / đủ tiền trong nhóm SKU chọn — người bán chịu tiền giảm. Kengi làm
 * hai kiểu, mỗi combo MỘT kế hoạch kind 'combo' do NGƯỜI lập và duyệt (chu kỳ / tool AI không lập, không ghi combo):
 *  - 'money': mua ≥ N món (QUANTITY) hoặc đơn ≥ A đồng (AMOUNT) giảm X đồng — 1–3 bậc, bậc sau ngưỡng cao hơn thì giảm nhiều hơn;
 *  - 'gift' : đủ ngưỡng (một bậc) tặng MỘT món quà — một SKU của gian, còn hàng, có giá vốn.
 *  KHÔNG làm kiểu giảm % (discount): tài liệu không nói số gửi lên đọc là % hay gì — đoán sai là giảm sai tiền thật.
 * Rào lãi (máy chủ, không trông vào giao diện) — ĐƠN XẤU NHẤT cho từng SKU, giá p = giá khách trả (giá khuyến mãi đang / sắp chạy nếu
 * thấp hơn giá gốc), giả định Lazada chia tiền giảm cho các món theo tỷ lệ giá trị (CHƯA xác nhận — nói rõ trong kế hoạch):
 *  - QUANTITY bậc (N, X): đơn ít giá trị nhất có SKU này = nó + (N−1) món RẺ NHẤT combo ⇒ phần giảm r = X / (p + (N−1)·pMin);
 *  - AMOUNT bậc (A, X): đơn nhỏ nhất đủ ngưỡng ≈ max(A, p) ⇒ r = X / max(A, p);
 *  - giá sau combo p·(1 − r) ≥ giá sàn của SKU, r ≤ mức giảm tối đa của chính sách; quà: lãi ở p trừ phần vốn quà chia theo tỷ lệ ≥ lãi ở
 *    giá sàn. Phí vận chuyển thêm của quà KHÔNG tính. SKU trượt ⇒ loại kèm lý do; món rẻ nhất trượt ⇒ bỏ nó rồi tính lại.
 * Thực thi (chế độ Tự động, người bấm duyệt): đủ 2 lượt ghi; đọc lại giá SỐNG + vốn / phí / lãi riêng HIỆN TẠI — SKU đổi giá / không còn
 * qua rào ⇒ bỏ khỏi combo; tạo combo ĐÚNG MỘT lần (mất kết nối ⇒ dò lại theo tên + giờ, không thấy ⇒ KHÔNG RÕ, dừng) → thêm SKU (đọc lại
 * danh sách SKU trong combo để kết luận) → đọc trạng thái combo. Kết thúc combo Pilot tạo = deactivate (1 lượt ghi).
 * Khoá chéo: SKU trong combo Pilot còn hiệu lực / kế hoạch combo đang mở ⇒ không đặt khuyến mãi mới, không hạ giá khuyến mãi, không hạ
 * giá gốc (người, tool AI, chu kỳ) — combo đã tính lãi theo giá lúc lập; NÂNG giá thì được.
 * Cần nhóm quyền «Flexicombo API» của app + chủ shop uỷ quyền lại gian ⇒ thiếu: báo đường xin quyền (cauQuyenComboLazada).
 */

/** Mỗi combo tối đa bao nhiêu SKU (MỘT lời gọi thêm SKU cho cả combo). */
export const TRAN_SKU_COMBO = 100
/** Số đơn tối đa dùng combo — mặc định / trần (Lazada bắt buộc order_numbers). */
export const SO_DON_COMBO_MAC_DINH = 1000
export const TRAN_SO_DON_COMBO = 100_000
/** Ngưỡng số món tối đa của một bậc. */
const TRAN_MON_COMBO = 100
/** Combo bắt đầu sớm nhất sau lúc duyệt chừng này — giờ bắt đầu đã qua / quá sát Lazada có thể từ chối. */
const COMBO_BAT_DAU_SAU_MS = 10 * 60_000
/** Ngày bắt đầu combo cách hôm nay tối đa chừng này ngày — rào lãi tính trên giá lúc lập. */
export const COMBO_BAT_DAU_TOI_DA_NGAY = 60
/** Cửa sổ đọc kế hoạch combo (khoá chéo giá, danh sách combo): bắt đầu ≤ 60 ngày + dài ≤ 180 ngày. */
const CUA_SO_COMBO_MS = 300 * 86400_000

export type LoaiComboLazada = 'money' | 'gift'
export type TieuChiComboLazada = 'QUANTITY' | 'AMOUNT'
export interface BacComboLazada { nguong: number; giam: number }

/** Ghi chú quyền — trang và kế hoạch. */
export const GHI_CHU_QUYEN_COMBO = 'Ghi combo lên Lazada cần app của gian có nhóm quyền «Flexicombo API» (open.lazada.com → App → API Permission) '
    + 'và chủ shop uỷ quyền lại gian SAU khi Lazada duyệt — kiểm ở tab Kết nối, bước «Quyền combo & quà tặng».'

/** Thiếu quyền combo — ĐƯỜNG LÀM đứng đầu (thông báo chủ shop cắt 180 ký tự / việc), lý do kỹ thuật cuối. */
export function cauQuyenComboLazada(tenGian: string | null | undefined, lyDo: string, ketQua = 'Chưa có combo nào được tạo.'): string {
    const gian = tenGian ? `gian Lazada "${tenGian}"` : 'gian Lazada'
    return `Lazada chưa cho app của ${gian} dùng combo (Flexi Combo): open.lazada.com → App (App Key của kênh) → API Permission → xin nhóm «Flexicombo API»; `
        + `được duyệt thì uỷ quyền lại gian ở Đơn Hàng Online → nút «Kênh bán hàng» → nút «Cấp lại quyền». ${ketQua} (${String(lyDo || 'không rõ').slice(0, 200)})`
}

/** Đã gửi lời gọi ghi combo mà không biết Lazada đã làm chưa (mất kết nối / phản hồi lạ, dò lại không thấy) ⇒ 'uncertain'. */
class LoiKhongRoComboLazada extends Error { readonly khongRo = true }

/** Lỗi ghi combo mà CHẮC Lazada chưa làm gì: chưa gửi (LoiChuaGuiLazada / ToolError / ngắt mạch proxy), Lazada từ chối có nhãn
 *  ("Lazada flexicombo/…:", "Lazada từ chối kênh:", thiếu quyền), HTTP 4xx. Còn lại (mất kết nối, 5xx, phản hồi lạ) ⇒ KHÔNG RÕ. */
export function loiComboChacChuaGui(e: any): boolean {
    if (e instanceof LoiKhongRoComboLazada) return false
    if (e instanceof LoiChuaGuiLazada || e instanceof ToolError || e instanceof LoiQuyenApiLazada) return true
    if (e?.chuaGui === true || e?.quyenApi === true || e?.ngatMachProxy === true) return true
    const m = String(e?.message || e || '')
    if (/^Lazada (flexicombo\/[a-z/]+|từ chối kênh):/.test(m)) return true
    const h = /^HTTP (\d{3})\b/.exec(m)
    return !!h && Number(h[1]) >= 400 && Number(h[1]) < 500
}

/** "mua 2 món giảm 20.000đ" / "đơn từ 500.000đ giảm 30.000đ" / "mua 2 món tặng quà". */
export function moTaBacComboLazada(loai: LoaiComboLazada, tieuChi: TieuChiComboLazada, b: BacComboLazada): string {
    const dk = tieuChi === 'QUANTITY' ? `mua ${b.nguong} món` : `đơn từ ${vnd(b.nguong)}`
    return loai === 'gift' ? `${dk} tặng quà` : `${dk} giảm ${vnd(b.giam)}`
}

/** Trạng thái combo Lazada ⇒ chữ. */
const TEN_TRANG_THAI_COMBO: Record<string, string> = { NOT_START: 'chưa bắt đầu', ONGOING: 'đang chạy', SUSPEND: 'tạm dừng', FINISH: 'đã kết thúc' }

/** Bậc combo người nhập ({threshold, discount}[]) ⇒ BacComboLazada[] đã kiểm — hàm thuần, ToolError khi sai. */
export function chuanBacComboLazada(tiers: any, loai: LoaiComboLazada, tieuChi: TieuChiComboLazada): BacComboLazada[] {
    const vao: any[] = Array.isArray(tiers) ? tiers : []
    if (!vao.length) throw new ToolError(loai === 'gift' ? 'Cần ngưỡng tặng quà (số món / tiền đơn).' : 'Cần ít nhất một bậc (ngưỡng + tiền giảm).')
    const tran = loai === 'gift' ? 1 : LazadaService.COMBO_TOI_DA_BAC
    if (vao.length > tran) throw new ToolError(loai === 'gift' ? 'Combo tặng quà chỉ một bậc.' : `Tối đa ${tran} bậc.`)
    const bac = vao.map((t: any) => ({ nguong: Math.round(num(t?.threshold, 0)), giam: loai === 'gift' ? 0 : Math.round(num(t?.discount, 0)) }))
    bac.forEach((x, i) => {
        const ten = `Bậc ${i + 1}`
        if (tieuChi === 'QUANTITY') {
            if (!(x.nguong >= 1 && x.nguong <= TRAN_MON_COMBO)) throw new ToolError(`${ten}: số món phải từ 1 tới ${TRAN_MON_COMBO}.`)
        } else if (!(x.nguong >= 1000 && x.nguong <= 1_000_000_000)) throw new ToolError(`${ten}: ngưỡng đơn phải từ 1.000đ trở lên.`)
        if (i > 0 && !(x.nguong > bac[i - 1].nguong)) throw new ToolError(`${ten}: ngưỡng phải cao hơn bậc ${i}.`)
        if (loai === 'money') {
            if (!(x.giam >= 1000)) throw new ToolError(`${ten}: tiền giảm tối thiểu 1.000đ.`)
            if (i > 0 && !(x.giam > bac[i - 1].giam)) throw new ToolError(`${ten}: ngưỡng cao hơn thì phải giảm nhiều hơn bậc ${i}.`)
            if (tieuChi === 'AMOUNT' && !(x.giam < x.nguong)) throw new ToolError(`${ten}: tiền giảm phải nhỏ hơn ngưỡng đơn ${vnd(x.nguong)}.`)
        }
    })
    return bac
}

/** Giá combo tính trên: giá khuyến mãi đang / SẮP chạy nếu thấp hơn giá gốc (thấp hơn = xấu hơn cho lãi), không thì giá gốc. */
export const giaCoSoComboLazada = (s: Pick<SkuSongLazada, 'giaGoc' | 'giaKm'>) => (s.giaKm > 0 && s.giaKm < s.giaGoc ? s.giaKm : s.giaGoc)

/**
 * Kinh tế XẤU NHẤT của MỘT SKU (giá khách trả `p`) ở từng bậc combo — hàm thuần (bộ kiểm gọi thẳng). Đơn nhỏ nhất đủ bậc: QUANTITY
 * ⇒ p + (N−1)·pMin (các món còn lại là món RẺ NHẤT combo); AMOUNT ⇒ max(A, p). Tiền giảm / giá vốn quà chia theo tỷ lệ giá trị món.
 *  - money: phần giảm r = X / đơn; giá sau combo q = p·(1 − r) phải ≥ giá sàn và r ≤ mức giảm tối đa của chính sách;
 *  - gift : lãi ở p − vốn quà·p / đơn phải ≥ lãi ở giá sàn; vốn quà / đơn ≤ mức giảm tối đa.
 * `loi` = lý do của bậc ĐẦU TIÊN trượt (null = qua hết bậc).
 */
export function kinhTeComboSku(o: {
    p: number; pMin: number; tieuChi: TieuChiComboLazada; loai: LoaiComboLazada; bac: BacComboLazada[]; vonQua: number
    ts: ThamSoGia; giaSan: number; giamToiDa: number
}): { bac: { don: number; tyLe: number; giaSau: number; loiNhuan: number; bienPct: number }[]; loi: string | null } {
    const ra: { don: number; tyLe: number; giaSau: number; loiNhuan: number; bienPct: number }[] = []
    let loi: string | null = null
    const laiSan = danhGiaGia(o.giaSan, o.ts).loiNhuan
    const laiP = danhGiaGia(o.p, o.ts).loiNhuan
    o.bac.forEach((b, i) => {
        const don = o.tieuChi === 'QUANTITY' ? o.p + (b.nguong - 1) * o.pMin : Math.max(b.nguong, o.p)
        const nhan = `Bậc ${i + 1} (${moTaBacComboLazada(o.loai, o.tieuChi, b)})`
        if (o.loai === 'money') {
            const r = don > 0 ? b.giam / don : 1
            const q = o.p * (1 - r)
            const dk = danhGiaGia(Math.max(q, 0), o.ts)
            ra.push({ don, tyLe: r, giaSau: q, loiNhuan: dk.loiNhuan, bienPct: dk.bienPct })
            if (loi) return
            if (!(r < 1)) loi = `${nhan}: tiền giảm ${vnd(b.giam)} không nhỏ hơn đơn nhỏ nhất ${vnd(don)}.`
            else if (r > o.giamToiDa + 1e-9) loi = `${nhan}: đơn nhỏ nhất ${vnd(don)} được giảm ${pctLai(r)} — quá mức giảm tối đa ${pctLai(o.giamToiDa)} theo chính sách.`
            else if (q < o.giaSan - 0.5) loi = `${nhan}: đơn nhỏ nhất ${vnd(don)} ⇒ giá sau combo ${vnd(q)} DƯỚI giá sàn ${vnd(o.giaSan)}.`
        } else {
            const r = don > 0 ? o.vonQua / don : 1
            const phan = don > 0 ? (o.vonQua * o.p) / don : o.vonQua
            const lai = laiP - phan
            ra.push({ don, tyLe: r, giaSau: o.p - phan, loiNhuan: lai, bienPct: o.p > 0 ? (lai / o.p) * 100 : 0 })
            if (loi) return
            if (r > o.giamToiDa + 1e-9) loi = `${nhan}: quà vốn ${vnd(o.vonQua)} bằng ${pctLai(r)} đơn nhỏ nhất ${vnd(don)} — quá mức giảm tối đa ${pctLai(o.giamToiDa)} theo chính sách.`
            else if (lai < laiSan - 0.5) loi = `${nhan}: lãi sau khi trừ phần quà ${vnd(lai)} THẤP hơn lãi ở giá sàn ${vnd(laiSan)}.`
        }
    })
    return { bac: ra, loi }
}

/**
 * Lọc SKU combo theo kinhTeComboSku — hàm thuần. QUANTITY: đơn nhỏ nhất phụ thuộc món RẺ NHẤT còn trong combo ⇒ món rẻ nhất trượt (cùng
 * món khác) thì chỉ bỏ món rẻ nhất rồi tính lại — món khác có thể qua khi món rẻ nhất đắt hơn; món rẻ nhất qua ⇒ món nào trượt là trượt.
 */
export function locSkuComboLazada<T extends { p: number; ts: ThamSoGia; giaSan: number }>(ds: T[], o: { tieuChi: TieuChiComboLazada; loai: LoaiComboLazada; bac: BacComboLazada[]; vonQua: number; giamToiDa: number }):
    { giu: { d: T; k: ReturnType<typeof kinhTeComboSku> }[]; truot: { d: T; loi: string }[]; pMin: number } {
    let con = [...ds]
    const truot: { d: T; loi: string }[] = []
    for (let vong = 0; vong <= ds.length && con.length; vong++) {
        const pMin = Math.min(...con.map(d => d.p))
        const kq = con.map(d => ({ d, k: kinhTeComboSku({ ...o, p: d.p, pMin, ts: d.ts, giaSan: d.giaSan }) }))
        const hong = kq.filter(x => x.k.loi)
        if (!hong.length) return { giu: kq, truot, pMin }
        const reNhat = hong.filter(x => x.d.p <= pMin + 0.5)
        const bo = o.tieuChi === 'QUANTITY' && reNhat.length && reNhat.length < hong.length ? reNhat : hong
        for (const x of bo) truot.push({ d: x.d, loi: x.k.loi as string })
        const boSet = new Set(bo.map(x => x.d))
        con = con.filter(d => !boSet.has(d))
    }
    return { giu: [], truot, pMin: 0 }
}

/** `open` = kế hoạch tạo combo còn nháp / đang chạy; `khongRo` = lượt tạo KHÔNG RÕ đã tạo trên Lazada chưa (không có mã combo) */
interface GiuCombo { planId: string; name: string; endDate: string; open: boolean; khongRo: boolean }

/** SKU đang bị combo Pilot "giữ giá": combo đã tạo còn hiệu lực (chưa hết hạn, chưa kết thúc qua Pilot — 'uncertain' cũng tính: có thể
 *  đã tạo) hoặc kế hoạch tạo combo đang mở (nháp / đang chạy). `boQua` = kế hoạch đang thực thi (không tự chặn mình). */
async function skuTrongComboLazada(ctx: NgCanhLazada, now: number, boQua?: string): Promise<Map<string, GiuCombo>> {
    const ra = new Map<string, GiuCombo>()
    const homNay = ngayVN(now)
    for (const k of await ctx.kho.dsKeHoachTheoTrangThai(['draft', 'running', 'succeeded', 'partial', 'uncertain'], now - CUA_SO_COMBO_MS)) {
        if (k.kind !== 'combo' || k.data?.op !== 'tao' || k.id === boQua) continue
        const mo = k.status === 'draft' || k.status === 'running'
        if (!mo && (k.result?.endedAt || String(k.data?.endDate || '') < homNay)) continue
        const khoas: string[] = !mo && Array.isArray(k.result?.inCombo)
            ? k.result.inCombo.map((x: any) => String(x ?? ''))
            : (Array.isArray(k.data?.lines) ? k.data.lines : []).map((x: any) => String(x?.khoa ?? ''))
        const khongRo = !mo && !k.result?.comboId
        for (const x of khoas) if (x && !ra.has(x)) ra.set(x, { planId: k.id, name: String(k.data?.name || ''), endDate: String(k.data?.endDate || ''), open: mo, khongRo })
    }
    return ra
}

/** Lý do SKU đang bị combo giữ — mọi chỗ chặn (khuyến mãi, hạ giá, combo mới) nói cùng một câu. */
export function lyDoComboGiu(g: GiuCombo, viec = 'hạ giá'): string {
    if (g.open) return `Đang nằm trong kế hoạch combo «${g.name}» chờ duyệt — duyệt hoặc huỷ kế hoạch đó trước khi ${viec}.`
    if (g.khongRo) {
        return `Nằm trong combo «${g.name}» KHÔNG RÕ đã tạo trên Lazada chưa (tới hết ${ngayNgan(g.endDate)}) — kiểm trên Lazada Seller Center → Khuyến mãi → Flexi Combo; `
            + `có combo thì dừng nó ở đó trước khi ${viec}.`
    }
    return `Đang trong combo «${g.name}» (Pilot tạo) tới hết ${ngayNgan(g.endDate)} — combo đã tính lãi theo giá hiện tại, ${viec} lúc này có thể bán dưới giá sàn. Kết thúc combo ở tab Khuyến mãi trước.`
}

type UngVienCombo = { s: SkuSongLazada; kt: Awaited<ReturnType<typeof kinhTeSkuLazada>>; p: number; ts: ThamSoGia; giaSan: number }

/** Soát từng SKU muốn vào combo (bản đọc sống `ban`): SkuId số, không bị combo / kế hoạch khuyến mãi khác giữ, đang bán + vốn + phí + sàn
 *  (soatSkuKm), giá khách trả hiện tại không dưới sàn. `boQua` = kế hoạch combo đang thực thi. */
async function soatDongComboLazada(ctx: NgCanhLazada, ch: any, pol: ChinhSachLazada, ban: BanDocLazada, khoas: string[], bang: Awaited<ReturnType<typeof docMauPhiTheoNganh>> | undefined, now: number, boQua?: string) {
    const giu = await skuTrongComboLazada(ctx, now, boQua)
    const dangMoKm = await skuKmDangMo(ctx)
    const ung: UngVienCombo[] = [], rejected: { key: string; sku: string; reason: string }[] = []
    for (const khoa of khoas) {
        const s = skuTheoKhoa(ban, khoa)
        const nhan = s ? s.sellerSku || s.skuId : khoa
        try {
            if (!s) throw new ToolError(`Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${ban.catTai ? ` / ${ban.catTai}` : ''}).`)
            if (!/^\d+$/.test(s.skuId)) throw new ToolError('Lazada không trả SkuId dạng số — combo thêm SKU theo SkuId.')
            const g = giu.get(khoa)
            if (g) throw new ToolError(lyDoComboGiu(g, 'đưa vào combo mới'))
            if (dangMoKm.has(khoa)) throw new ToolError('Đang nằm trong kế hoạch khuyến mãi chờ duyệt (giá sắp đổi) — duyệt hoặc huỷ kế hoạch đó trước.')
            const { kt } = await soatSkuKm(ctx, ch, s, pol, bang, 'combo')
            const p = giaCoSoComboLazada(s)
            if (p < kt.kq.giaSan - 0.5) throw new ToolError(`Đang bán ${vnd(p)} — DƯỚI giá sàn ${vnd(kt.kq.giaSan)} ngay cả khi không có combo; nâng giá trước.`)
            ung.push({ s, kt, p, ts: kt.ts, giaSan: kt.kq.giaSan })
        } catch (e: any) {
            if (!(e instanceof ToolError)) throw e   // đọc CSDL hỏng ≠ "SKU không đủ điều kiện"
            rejected.push({ key: khoa, sku: nhan, reason: e.message })
        }
    }
    return { ung, rejected }
}

/** SKU quà: trên gian (bản đọc sống), SkuId + item_id dạng số, còn hàng, có giá vốn (vốn quà vào rào lãi). Đang không bán ⇒ cảnh báo. */
async function soatQuaComboLazada(ctx: NgCanhLazada, ch: any, ban: BanDocLazada, khoa: string): Promise<{ s: SkuSongLazada; von: number; canhBao: string | null }> {
    if (!khoa) throw new ToolError('Chọn SKU làm quà tặng.')
    const s = skuTheoKhoa(ban, khoa)
    if (!s) throw new ToolError(`SKU quà: Lazada không trả SKU này lúc đọc (đã xoá / đổi mã${ban.catTai ? ` / ${ban.catTai}` : ''}).`)
    const nhan = s.sellerSku || s.skuId
    if (!/^\d+$/.test(s.skuId) || !/^\d+$/.test(s.itemId)) throw new ToolError(`SKU quà ${nhan}: Lazada không trả SkuId / item_id dạng số — không gửi được.`)
    if (!(s.ton > 0)) throw new ToolError(`SKU quà ${nhan} hết hàng trên Lazada — khách không nhận được quà.`)
    let l: any
    try { l = await timListingLazada(ctx.prisma, ch.id, s.itemId) } catch (e: any) {
        if (e instanceof ToolError) throw new ToolError(`SKU quà ${nhan}: ${e.message}`)
        throw e
    }
    const v = await vonSku(ctx.prisma, l, s)
    if (!v || !(v.giaVon > 0)) throw new ToolError(`SKU quà ${nhan} chưa có giá vốn trong kho — không tính được quà tốn bao nhiêu.`)
    const canhBao = skuDangBanLazada(s) ? null : `SKU quà ${nhan} đang ${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''} trên Lazada — Lazada có thể từ chối quà không bán.`
    return { s, von: v.giaVon, canhBao }
}

/** Dòng kế hoạch combo của MỘT SKU — ảnh chụp giá lúc lập (thực thi so lại) + kinh tế đơn xấu nhất từng bậc. */
function dongComboLazada(d: UngVienCombo, k: ReturnType<typeof kinhTeComboSku>) {
    const { s, kt } = d
    const hien = danhGiaGia(d.p, kt.ts)
    const xau = k.bac.reduce((m, x) => (x.loiNhuan < m.loiNhuan ? x : m), k.bac[0])
    return {
        khoa: s.khoa, itemId: s.itemId, skuId: s.skuId, sellerSku: s.sellerSku || null, sku: s.sellerSku || s.skuId,
        name: s.ten, ...(s.phanLoai ? { variant: s.phanLoai } : {}),
        price: s.giaGoc, salePrice: s.giaKm || 0, ...(s.giaKm > 0 ? { promoUpcoming: s.kmSap } : {}),
        customerPrice: d.p, floor: kt.kq.giaSan, cost: kt.v?.giaVon || null, fee: tomTatMauPhi(kt.mauPhi),
        profit: hien.loiNhuan, marginRate: hien.bienPct / 100,
        tiers: k.bac.map(x => ({ basket: Math.round(x.don), share: x.tyLe, effectivePrice: Math.round(x.giaSau), profit: Math.round(x.loiNhuan), marginRate: x.bienPct / 100 })),
        worstProfit: Math.round(xau.loiNhuan), worstMarginRate: xau.bienPct / 100,
        ...(kt.polH.laiRieng ? { marginRule: kt.polH.laiRieng } : {}),
    }
}

function tenComboMacDinh(loai: LoaiComboLazada, tieuChi: TieuChiComboLazada, bac: BacComboLazada[], qua?: SkuSongLazada | null): string {
    if (loai === 'gift') return `${tieuChi === 'QUANTITY' ? `Mua ${bac[0].nguong} món` : `Đơn từ ${vnd(bac[0].nguong)}`} tặng ${qua?.ten || 'quà'}`
    const t = bac.map(x => moTaBacComboLazada(loai, tieuChi, x)).join(', ')
    return t.charAt(0).toUpperCase() + t.slice(1)
}

/** Giờ gửi combo: bắt đầu 0 giờ ngày bắt đầu (VN) nhưng sớm nhất `now` + 10 phút; kết thúc 23:59:59 ngày kết thúc (VN). */
function gioCombo(tu: string, den: string, now: number): { tuMs: number; denMs: number } {
    const tuMs = Math.max(LazadaService.msNgayLazada(tu) || 0, now + COMBO_BAT_DAU_SAU_MS)
    const denMs = Math.floor((LazadaService.msNgayLazada(den, true) || 0) / 1000) * 1000
    return { tuMs: Math.ceil(tuMs / 1000) * 1000, denMs }
}

/**
 * KẾ HOẠCH 'tao' — combo MỚI cho nhiều SKU (khoá SKU từ bảng Lazada Pilot): kiểu 'money' (1–3 bậc giảm tiền) hoặc 'gift' (1 bậc tặng
 * MỘT SKU quà — `giftKey`), điều kiện theo số món (QUANTITY) hoặc tiền đơn (AMOUNT), số đơn tối đa, ngày bắt đầu (hôm nay → 60 ngày) /
 * kết thúc (dài ≤ maxCampaignDays). SKU không qua rào lãi đơn xấu nhất / chưa vốn / chưa biết phí / đang trong combo hoặc kế hoạch
 * khuyến mãi khác ⇒ loại, nói lý do từng SKU; không SKU nào được ⇒ ToolError. CHỈ lập kế hoạch — ghi lên Lazada qua /execute.
 */
export async function taoKeHoachComboLazada(ctx: NgCanhLazada, b: any): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const khoaYc = b?.idempotencyKey ? String(b.idempotencyKey).slice(0, 200) : null
    if (khoaYc) { const cu = await ctx.kho.timKeHoachTheoKhoa(khoaYc); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const pol = cfg.policy
    const kieu = String(b?.type ?? '').trim()
    if (kieu === 'discount' || kieu === 'percent') throw new ToolError('Kengi chưa làm combo giảm theo % — tài liệu Lazada không nói rõ con số gửi lên được hiểu thế nào; dùng giảm tiền hoặc tặng quà.')
    if (kieu !== 'money' && kieu !== 'gift') throw new ToolError('Chọn kiểu combo: giảm tiền (money) hoặc tặng quà (gift).')
    const loai: LoaiComboLazada = kieu
    const tc = String(b?.criteria ?? 'QUANTITY').trim().toUpperCase()
    if (tc !== 'QUANTITY' && tc !== 'AMOUNT') throw new ToolError('Điều kiện combo là theo số món (QUANTITY) hoặc theo tiền đơn (AMOUNT).')
    const tieuChi: TieuChiComboLazada = tc
    const bac = chuanBacComboLazada(b?.tiers, loai, tieuChi)
    const soDon = b?.orderLimit === undefined || b?.orderLimit === null || b?.orderLimit === '' ? SO_DON_COMBO_MAC_DINH : Math.round(num(b.orderLimit, 0))
    if (!(soDon >= 1 && soDon <= TRAN_SO_DON_COMBO)) throw new ToolError(`Số đơn tối đa dùng combo phải từ 1 tới ${TRAN_SO_DON_COMBO.toLocaleString('vi-VN')}.`)
    const homNay = ngayVN(now)
    const tu = ngayThat(b?.startDate), den = ngayThat(b?.endDate)
    if (!tu || !den) throw new ToolError('Ngày bắt đầu / kết thúc phải là ngày có thật, dạng yyyy-MM-dd.')
    if (tu < homNay) throw new ToolError(`Ngày bắt đầu không được trước hôm nay (${ngayNgan(homNay)}).`)
    if (soNgayKm(homNay, tu) - 1 > COMBO_BAT_DAU_TOI_DA_NGAY) throw new ToolError(`Ngày bắt đầu cách hôm nay tối đa ${COMBO_BAT_DAU_TOI_DA_NGAY} ngày — combo tính lãi theo giá hiện tại.`)
    if (den < tu) throw new ToolError('Ngày kết thúc phải từ ngày bắt đầu trở đi.')
    if (soNgayKm(tu, den) > pol.maxCampaignDays) throw new ToolError(`Combo dài tối đa ${pol.maxCampaignDays} ngày theo chính sách (đang chọn ${soNgayKm(tu, den)} ngày) — nâng ở Sửa chính sách nếu cần.`)
    const khoas = [...new Set((Array.isArray(b?.keys) ? b.keys : []).map((x: any) => String(x ?? '').trim()).filter(Boolean))] as string[]
    if (!khoas.length) throw new ToolError('Chọn ít nhất một SKU cho combo.')
    if (khoas.length > TRAN_SKU_COMBO) throw new ToolError(`Mỗi combo tối đa ${TRAN_SKU_COMBO} SKU.`)
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    if (bang.toanGian.chuaBiet && !bang.theoNganh.size) throw new ToolError(lyDoChuaBietPhi(bang.toanGian.soDon, ch.name))
    const ban = await banDocKm(ctx, ch, TUOI_DOC_THUC_THI_MS)
    const qua = loai === 'gift' ? await soatQuaComboLazada(ctx, ch, ban, String(b?.giftKey ?? '').trim()) : null
    const { ung, rejected } = await soatDongComboLazada(ctx, ch, pol, ban, khoas, bang, now)
    const loc = locSkuComboLazada(ung, { tieuChi, loai, bac, vonQua: qua?.von || 0, giamToiDa: pol.maxDiscountRate })
    for (const t of loc.truot) rejected.push({ key: t.d.s.khoa, sku: t.d.s.sellerSku || t.d.s.skuId, reason: t.loi })
    if (!loc.giu.length) throw new ToolError(`Không SKU nào vào được combo: ${rejected.map(r => `${r.sku} (${r.reason})`).join('; ').slice(0, 900)}`)
    const lines = loc.giu.map(({ d, k }) => dongComboLazada(d, k))
    const ten = (String(b?.name ?? '').trim() || tenComboMacDinh(loai, tieuChi, bac, qua?.s)).slice(0, 60)
    // dựng thử tham số gửi (giờ tạm — tính lại lúc duyệt): sai thì nói ngay, khỏi đợi tới lúc duyệt
    const gio = gioCombo(tu, den, now)
    const thamSo: ThamSoComboLazada = {
        ten, tieuChi, nguong: bac.map(x => x.nguong), loaiGiam: loai === 'gift' ? 'freeGift' : 'money', giam: bac.map(x => x.giam), soDon, ...gio,
        ...(qua ? { qua: [{ itemId: qua.s.itemId, skuId: qua.s.skuId }], soQua: 1 } : {}),
    }
    let payload: Record<string, string>
    try { payload = LazadaService.thamSoTaoCombo(thamSo) } catch (e: any) { throw new ToolError(String(e?.message || e)) }
    const canhBao: string[] = ['Rào lãi tính ĐƠN XẤU NHẤT, giả định Lazada chia tiền giảm cho các món theo tỷ lệ giá (Lazada chưa nói rõ cách chia).']
    const soKm = lines.filter(x => x.salePrice > 0).length
    if (soKm) canhBao.push(`${soKm} SKU đang có giá khuyến mãi — combo tính trên giá khuyến mãi (khách được giảm chồng).`)
    if (qua) {
        canhBao.push('Quà tặng: Lazada không nói rõ mức giảm của kiểu quà — Kengi gửi 0; Lazada từ chối thì không có combo nào được tạo. Phí vận chuyển thêm của quà KHÔNG tính vào rào lãi.')
        if (qua.canhBao) canhBao.push(qua.canhBao)
    }
    canhBao.push('Trong thời gian combo, Pilot không hạ giá gốc, không đặt / hạ giá khuyến mãi các SKU này (chu kỳ, trợ lý AI, người) — nâng giá thì được.')
    // phí chưa đủ tin ở giá sau combo XẤU NHẤT ⇒ cảnh báo (người duyệt quyết)
    let feeWarning: string | null = null
    for (const { d, k } of loc.giu) feeWarning = feeWarning || lyDoPhiChuaDuTin(Math.round(Math.min(...k.bac.map(x => x.giaSau))), d.kt.mauPhi, d.kt.polH.minMarginRate * 100)
    return ctx.kho.taoKeHoach(keHoachMoi({
        op: 'tao', name: ten, type: loai, criteria: tieuChi,
        tiers: bac.map(x => ({ threshold: x.nguong, discount: loai === 'money' ? x.giam : null, label: moTaBacComboLazada(loai, tieuChi, x) })),
        ...(qua ? {
            gift: {
                key: qua.s.khoa, itemId: qua.s.itemId, skuId: qua.s.skuId, sku: qua.s.sellerSku || qua.s.skuId, name: qua.s.ten,
                ...(qua.s.phanLoai ? { variant: qua.s.phanLoai } : {}), cost: qua.von, stock: qua.s.ton, price: qua.s.giaGoc, active: skuDangBanLazada(qua.s), quantity: 1,
            },
        } : {}),
        orderLimit: soDon, startDate: tu, endDate: den, minPrice: loc.pMin,
        lines, rejected, skuIds: lines.map(x => x.skuId),
        payload: { ...payload, start_time: `${payload.start_time} (tạm — lúc duyệt tính lại: 0 giờ ngày bắt đầu, sớm nhất lúc duyệt + 10 phút)`, sku_ids: `[${lines.map(x => x.skuId).join(',')}]` },
        warnings: canhBao, note: GHI_CHU_QUYEN_COMBO, channelId: ch.id, channelName: ch.name,
        ...(feeWarning ? { feeWarning } : {}),
    }, khoaYc, ctx.nguoi, now, 'draft', 'combo'))
}

/**
 * KẾ HOẠCH 'ket-thuc' — dừng combo Pilot ĐÃ tạo (`planId` = kế hoạch tạo combo): deactivate trên Lazada (không có lệnh xoá). Combo
 * chưa rõ đã tạo (không có mã) / đã hết hạn / đã kết thúc ⇒ ToolError. Đã có kế hoạch kết thúc đang mở cho combo đó ⇒ trả kế hoạch đó.
 */
export async function taoKeHoachKetThucComboLazada(ctx: NgCanhLazada, b: { planId?: any; idempotencyKey?: any }): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const khoaYc = b?.idempotencyKey ? String(b.idempotencyKey).slice(0, 200) : null
    if (khoaYc) { const cu = await ctx.kho.timKeHoachTheoKhoa(khoaYc); if (cu) return cu }
    const { ch } = await canGian(ctx)
    const goc = await ctx.kho.layKeHoach(String(b?.planId ?? ''))
    if (!goc || goc.kind !== 'combo' || goc.data?.op !== 'tao') throw new ToolError('Không thấy combo Pilot đã tạo này — tải lại trang.')
    if (goc.data?.channelId && String(goc.data.channelId) !== String(ch.id)) throw new ToolError('Combo thuộc gian Lazada khác gian Pilot đang chọn.')
    if (!goc.result?.comboId) {
        throw new ToolError(goc.status === 'uncertain'
            ? 'Combo KHÔNG RÕ đã tạo trên Lazada chưa (không có mã combo) — kiểm và dừng trên Lazada Seller Center → Khuyến mãi → Flexi Combo.'
            : 'Combo này chưa được tạo trên Lazada — không có gì để kết thúc.')
    }
    if (goc.result?.endedAt) throw new ToolError('Combo đã kết thúc qua Pilot.')
    if (String(goc.data?.endDate || '') < ngayVN(now)) throw new ToolError(`Combo đã hết hạn (${ngayNgan(String(goc.data?.endDate || ''))}) — không cần kết thúc.`)
    const mo = (await ctx.kho.dsKeHoachTheoTrangThai(['draft', 'running'], 0)).find(k => k.kind === 'combo' && k.data?.op === 'ket-thuc' && String(k.data?.sourcePlanId) === goc.id)
    if (mo) return mo
    const soSku = Array.isArray(goc.result?.inCombo) ? goc.result.inCombo.length : Array.isArray(goc.data?.lines) ? goc.data.lines.length : 0
    return ctx.kho.taoKeHoach(keHoachMoi({
        op: 'ket-thuc', name: String(goc.data?.name || ''), comboId: String(goc.result.comboId), sourcePlanId: goc.id,
        type: goc.data?.type, criteria: goc.data?.criteria, tiers: goc.data?.tiers, startDate: goc.data?.startDate, endDate: goc.data?.endDate,
        skuCount: soSku, channelId: ch.id, channelName: ch.name,
        warning: 'Dừng combo trên Lazada (deactivate) — Lazada không có lệnh xoá; dừng rồi Kengi không bật lại được (bật trên Lazada Seller Center nếu cần).',
    }, khoaYc, ctx.nguoi, now, 'draft', 'combo'))
}

/** Soát LẠI kế hoạch tạo combo ngay trước khi gửi: ngày, giá SỐNG (giá khách trả khác lúc lập ⇒ bỏ SKU), vốn / phí / lãi riêng HIỆN TẠI
 *  (trượt rào ⇒ bỏ SKU), quà còn hàng + còn vốn. Không SKU nào còn ⇒ ToolError (chưa gửi gì). */
async function soatLaiComboLazada(ctx: NgCanhLazada, ch: any, pol: ChinhSachLazada, d: any, planId: string) {
    const now = luc(ctx), homNay = ngayVN(now)
    if (d.channelId && String(d.channelId) !== String(ch.id)) throw new ToolError('Kế hoạch combo lập cho gian Lazada khác gian Pilot đang chọn — lập lại.')
    const den = String(d.endDate || '')
    if (!ngayThat(den) || den < homNay) throw new ToolError(`Ngày kết thúc ${ngayNgan(den)} đã qua — lập lại kế hoạch.`)
    const tu = String(d.startDate || '') < homNay ? homNay : String(d.startDate || '')
    if (!ngayThat(tu)) throw new ToolError('Ngày bắt đầu không hợp lệ — lập lại kế hoạch.')
    const gio = gioCombo(tu, den, now)
    if (!(gio.denMs > gio.tuMs)) throw new ToolError('Combo sẽ kết thúc trước giờ bắt đầu sớm nhất (lúc duyệt + 10 phút) — lập lại với ngày kết thúc sau.')
    const loai: LoaiComboLazada = d.type === 'gift' ? 'gift' : 'money'
    const tieuChi: TieuChiComboLazada = d.criteria === 'AMOUNT' ? 'AMOUNT' : 'QUANTITY'
    const bac = chuanBacComboLazada((Array.isArray(d.tiers) ? d.tiers : []).map((t: any) => ({ threshold: t?.threshold, discount: t?.discount })), loai, tieuChi)
    // phí cả gian đọc MỘT lần; hỏng thì từng SKU tự đọc (kinhTeSkuLazada) — hỏng nữa là SKU đó bị bỏ
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch).catch((e: any) => {
        console.error('[LazadaPilot] combo: đọc bảng phí cả gian hỏng — từng SKU đọc lại:', e?.message || e)
        return undefined
    })
    const ban = await banDocKm(ctx, ch, TUOI_DOC_THUC_THI_MS)
    let qua: Awaited<ReturnType<typeof soatQuaComboLazada>> | null = null
    if (loai === 'gift') {
        qua = await soatQuaComboLazada(ctx, ch, ban, String(d.gift?.key || ''))
        if (String(qua.s.skuId) !== String(d.gift?.skuId ?? '')) throw new ToolError('SKU quà đã đổi mã trên Lazada — lập lại kế hoạch.')
    }
    const lines: any[] = Array.isArray(d.lines) ? d.lines : []
    const { ung, rejected: bo } = await soatDongComboLazada(ctx, ch, pol, ban, lines.map(x => String(x?.khoa ?? '')), bang, now, planId)
    const theoKhoa = new Map(lines.map(x => [String(x?.khoa ?? ''), x]))
    const conLai = ung.filter(u => {
        const x = theoKhoa.get(u.s.khoa)
        const nhan = x?.sku || u.s.sellerSku || u.s.skuId
        if (String(x?.skuId ?? '') !== u.s.skuId) { bo.push({ key: u.s.khoa, sku: nhan, reason: 'SkuId đã đổi trên Lazada — lập lại.' }); return false }
        if (Math.abs(u.p - Number(x?.customerPrice)) >= 1) {
            bo.push({ key: u.s.khoa, sku: nhan, reason: `Giá khách trả đã đổi từ lúc lập (${vnd(Number(x?.customerPrice) || 0)} → ${vnd(u.p)}) — lập lại nếu vẫn cần.` })
            return false
        }
        return true
    })
    const loc = locSkuComboLazada(conLai, { tieuChi, loai, bac, vonQua: qua?.von || 0, giamToiDa: pol.maxDiscountRate })
    for (const t of loc.truot) bo.push({ key: t.d.s.khoa, sku: t.d.s.sellerSku || t.d.s.skuId, reason: `Vốn / phí / chính sách đã đổi từ lúc lập: ${t.loi}` })
    if (!loc.giu.length) throw new ToolError(`Không SKU nào còn qua rào lúc duyệt — chưa tạo combo: ${bo.map(r => `${r.sku} (${r.reason})`).join('; ').slice(0, 700)}`)
    const thamSo: ThamSoComboLazada = {
        ten: String(d.name || '').trim().slice(0, 100), tieuChi, nguong: bac.map(x => x.nguong), loaiGiam: loai === 'gift' ? 'freeGift' : 'money',
        giam: bac.map(x => x.giam), soDon: Math.round(Number(d.orderLimit) || SO_DON_COMBO_MAC_DINH), ...gio,
        ...(qua ? { qua: [{ itemId: qua.s.itemId, skuId: qua.s.skuId }], soQua: 1 } : {}),
    }
    try { LazadaService.thamSoTaoCombo(thamSo) } catch (e: any) { throw new ToolError(String(e?.message || e)) }
    return {
        thamSo, bo, batDauMuon: tu !== String(d.startDate || ''),
        giu: loc.giu.map(x => ({ khoa: x.d.s.khoa, skuId: x.d.s.skuId, sku: x.d.s.sellerSku || x.d.s.skuId })),
    }
}

/** Mất kết nối lúc TẠO combo: tìm combo vừa tạo theo tên + giờ bắt đầu / kết thúc (ListFlexiCombo — đọc). Đúng MỘT combo khớp ⇒ mã. */
async function doLaiComboVuaTao(fb: DichVuLazada, t: ThamSoComboLazada): Promise<string | null> {
    if (typeof fb.dsFlexiCombo !== 'function') return null
    const r = await fb.dsFlexiCombo({ trang: 1, kichThuoc: 20, ten: t.ten })
    const khop = r.ds.filter(c => c.ten === t.ten && c.tuMs !== null && Math.abs(c.tuMs - t.tuMs) < 60_000 && c.denMs !== null && Math.abs(c.denMs - t.denMs) < 60_000)
    return khop.length === 1 ? khop[0].id : null
}

/** Thực thi kế hoạch combo (đã giành 'running'). */
async function thucThiComboLazada(ctx: NgCanhLazada, plan: KeHoachLazada, pol: ChinhSachLazada, ch: any): Promise<KeHoachLazada> {
    return plan.data?.op === 'ket-thuc' ? thucThiKetThucComboLazada(ctx, plan, ch) : thucThiTaoComboLazada(ctx, plan, pol, ch)
}

/** TẠO combo: soát lại → CreateFlexiCombo MỘT lần → AddFlexiComboProducts → đọc lại SKU trong combo + trạng thái. Mỗi lời gọi ghi MỘT
 *  dòng sổ 'combo' (tính trần ghi / ngày). */
async function thucThiTaoComboLazada(ctx: NgCanhLazada, plan: KeHoachLazada, pol: ChinhSachLazada, ch: any): Promise<KeHoachLazada> {
    const d = plan.data || {}
    let soDongNk = 0
    const nk = async (st: string, payload: any, response: any) => {
        soDongNk++
        await ctx.kho.ghiNhatKy({ action: 'combo', status: st, planId: plan.id, payload, response })
            .catch((e: any) => console.error(`[LazadaPilot] ghi nhật ký combo ${plan.id} hỏng (lượt này không vào trần ghi / ngày):`, e?.message || e))
    }
    let status = 'succeeded', result: any = null
    let comboId: string | null = null
    try {
        const fb = await dichVu(ctx, ch)
        if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
        if (typeof fb.taoFlexiCombo !== 'function' || typeof fb.themSpFlexiCombo !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ combo Lazada — không ghi.')
        const sx = await soatLaiComboLazada(ctx, ch, pol, d, plan.id)
        const t = sx.thamSo
        const nkTao = { op: 'tao', step: 'create', name: t.ten, type: t.loaiGiam, criteria: t.tieuChi, thresholds: t.nguong, discounts: t.giam, orders: t.soDon, start: t.tuMs, end: t.denMs, ...(t.qua ? { gift: t.qua } : {}) }
        let doLai = false
        try {
            comboId = (await fb.taoFlexiCombo(t)).id
        } catch (e: any) {
            const msg = String(e?.message || e).slice(0, 400)
            if (loiComboChacChuaGui(e) || laLoiTokenLazada(e)) { await nk('failed', nkTao, { message: msg }); throw e }
            const thay = await doLaiComboVuaTao(fb, t).catch(() => null)
            if (!thay) {
                const khongRo = `KHÔNG RÕ Lazada đã tạo combo «${t.ten}» chưa (${msg.slice(0, 200)}). ĐỪNG lập lại ngay: kiểm trên Lazada Seller Center → Khuyến mãi → Flexi Combo trước.`
                await nk('uncertain', nkTao, { message: khongRo })
                throw new LoiKhongRoComboLazada(khongRo)
            }
            comboId = thay
            doLai = true
        }
        await nk('succeeded', nkTao, { combo_id: comboId, ...(doLai ? { note: 'Mất kết nối lúc tạo — dò lại thấy combo trên Lazada.' } : {}) })
        console.log(`[LazadaPilot] TẠO COMBO «${t.ten}» (${ch.name}) mã ${comboId} — ${sx.giu.length} SKU`)

        // thêm SKU — mỗi kết luận dựa trên lần ĐỌC LẠI danh sách SKU trong combo khi đọc được
        const skuIds = sx.giu.map(x => x.skuId)
        let hong: Record<string, string> = {}, loiThem: string | null = null, themKhongRo = false
        try { hong = (await fb.themSpFlexiCombo(comboId, skuIds)).hong } catch (e: any) {
            loiThem = String(e?.message || e).slice(0, 400)
            themKhongRo = !(loiComboChacChuaGui(e) || laLoiTokenLazada(e))
        }
        let trong: Set<string> | null = null
        if (typeof fb.dsSpFlexiCombo === 'function') {
            try { trong = new Set(await fb.dsSpFlexiCombo(comboId)) } catch (e: any) { console.warn(`[LazadaPilot] combo ${comboId}: đọc lại SKU trong combo hỏng:`, e?.message || e) }
        }
        const dongKq = sx.giu.map(x => {
            const vao = trong ? trong.has(x.skuId) : !loiThem && !hong[x.skuId]
            const st = vao ? 'succeeded' : !trong && themKhongRo ? 'uncertain' : 'failed'
            const message = vao ? undefined : st === 'uncertain' ? 'Không rõ đã vào combo chưa (mất kết nối) — kiểm trên Lazada Seller Center.'
                : hong[x.skuId] || loiThem || 'Lazada không thêm SKU này (đọc lại không thấy trong combo).'
            return { key: x.khoa, sku: x.sku, skuId: x.skuId, status: st, ...(message ? { message } : {}) }
        })
        const soVao = dongKq.filter(r => r.status === 'succeeded').length
        const soKhongRo = dongKq.filter(r => r.status === 'uncertain').length
        await nk(soKhongRo ? 'uncertain' : soVao === dongKq.length ? 'succeeded' : soVao ? 'partial' : 'failed',
            { op: 'tao', step: 'add', comboId, skuIds },
            { added: soVao, total: dongKq.length, ...(trong ? { verified: true } : {}), failed: dongKq.filter(r => r.status === 'failed').map(r => ({ sku: r.sku, message: r.message })), ...(loiThem ? { message: loiThem } : {}) })

        // trạng thái combo (đọc)
        let ct: ComboLazada | null = null, loiCt: string | null = null
        if (typeof fb.chiTietFlexiCombo === 'function') {
            try { ct = await fb.chiTietFlexiCombo(comboId) } catch (e: any) { loiCt = String(e?.message || e).slice(0, 200) }
        }
        const dung = ct?.trangThai === 'SUSPEND' || ct?.trangThai === 'FINISH'
        status = soKhongRo ? 'uncertain' : soVao === dongKq.length && !dung ? 'succeeded' : 'partial'
        const inCombo = dongKq.filter(r => r.status !== 'failed').map(r => r.key)
        const tenTT = ct?.trangThai ? TEN_TRANG_THAI_COMBO[ct.trangThai] || ct.trangThai : null
        const phan = [
            `Đã tạo combo «${t.ten}» trên Lazada (mã ${comboId}) — ${soVao}/${dongKq.length} SKU vào combo${tenTT ? `, trạng thái ${tenTT}` : ''}.`,
            soKhongRo ? `${soKhongRo} SKU KHÔNG RÕ đã vào combo chưa (mất kết nối) — kiểm trên Lazada Seller Center.` : '',
            dongKq.length - soVao - soKhongRo > 0 ? `${dongKq.length - soVao - soKhongRo} SKU Lazada không thêm (xem từng dòng).` : '',
            !soVao && !soKhongRo ? 'Combo chưa có SKU nào nên không áp cho đơn nào — kết thúc combo hoặc thêm SKU trên Seller Center.' : '',
            dung ? `Lazada để combo ở trạng thái ${tenTT} — bật trên Lazada Seller Center nếu cần (Kengi không tự bật).` : '',
            sx.bo.length ? `${sx.bo.length} SKU bỏ khỏi combo lúc duyệt: ${sx.bo.slice(0, 3).map(r => `${r.sku} (${r.reason})`).join('; ')}${sx.bo.length > 3 ? '; …' : ''}` : '',
            sx.batDauMuon ? `Duyệt sau ngày bắt đầu đã đặt — combo chạy từ hôm nay.` : '',
            loiCt ? `Không đọc lại được trạng thái combo (${loiCt}).` : '',
        ].filter(Boolean).join(' ')
        result = {
            comboId, comboStatus: ct?.trangThai || null, startTime: t.tuMs, endTime: t.denMs, lines: dongKq, inCombo, dropped: sx.bo,
            ...(doLai ? { recovered: true } : {}), message: phan,
        }
    } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 800)
        status = e instanceof LoiKhongRoComboLazada ? 'uncertain' : comboId ? 'partial' : 'failed'
        result = { message: msg, ...(comboId ? { comboId } : {}) }
        if (e instanceof LoiQuyenApiLazada || e?.quyenApi === true) { result.quyenApi = true; result.message = cauQuyenComboLazada(ch.name, msg) }
        if (laLoiTokenLazada(e)) { result.loiToken = true; result.lyDoToken = e instanceof LoiTokenLazada ? e.lyDo : msg.slice(0, 300) }
        if (!soDongNk) await nk(status, { op: 'tao', name: d.name }, result)
        if (!(e instanceof ToolError) && !(e instanceof LoiKhongRoComboLazada) && !result.quyenApi && !result.loiToken) console.error(`[LazadaPilot] combo ${plan.id} lỗi:`, e?.message || e)
    }
    await ctx.kho.capNhatKeHoach(plan.id, status, result)
    return (await ctx.kho.layKeHoach(plan.id)) || { ...plan, status, result }
}

/** KẾT THÚC combo: DeactivateFlexiCombo MỘT lần; Lazada báo lỗi / mất kết nối ⇒ đọc lại trạng thái (đã dừng ⇒ coi như xong). Xong ⇒ đánh
 *  dấu kế hoạch tạo combo `endedAt` (khoá chéo giá thôi giữ SKU của nó). */
async function thucThiKetThucComboLazada(ctx: NgCanhLazada, plan: KeHoachLazada, ch: any): Promise<KeHoachLazada> {
    const d = plan.data || {}
    const id = String(d.comboId || '')
    const payload = { op: 'ket-thuc', comboId: id, name: d.name }
    let status = 'succeeded', result: any = null
    try {
        const fb = await dichVu(ctx, ch)
        if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
        if (typeof fb.tatFlexiCombo !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ combo Lazada — không ghi.')
        if (d.channelId && String(d.channelId) !== String(ch.id)) throw new ToolError('Combo thuộc gian Lazada khác gian Pilot đang chọn.')
        const goc = d.sourcePlanId ? await ctx.kho.layKeHoach(String(d.sourcePlanId)) : null
        if (goc?.result?.endedAt) throw new ToolError('Combo đã kết thúc qua Pilot trước đó — không cần làm lại.')
        let ghiChu = ''
        try { await fb.tatFlexiCombo(id) } catch (e: any) {
            if (laLoiTokenLazada(e) || e instanceof LoiQuyenApiLazada || e?.quyenApi === true || e instanceof LoiChuaGuiLazada) throw e
            const msg = String(e?.message || e).slice(0, 200)
            const ct = typeof fb.chiTietFlexiCombo === 'function' ? await fb.chiTietFlexiCombo(id).catch(() => null) : null
            if (ct && (ct.trangThai === 'SUSPEND' || ct.trangThai === 'FINISH')) ghiChu = ` (Lazada báo "${msg}" nhưng đọc lại thấy combo ${TEN_TRANG_THAI_COMBO[ct.trangThai]}.)`
            else if (loiComboChacChuaGui(e)) throw e
            else throw new LoiKhongRoComboLazada(`KHÔNG RÕ Lazada đã dừng combo «${d.name}» chưa (${msg}) — kiểm trên Lazada Seller Center → Khuyến mãi → Flexi Combo.`)
        }
        result = { comboId: id, message: `Đã dừng combo «${d.name}» (mã ${id}) trên Lazada — từ giờ đơn mới không còn được giảm theo combo này.${ghiChu}` }
        if (goc) await ctx.kho.capNhatKeHoach(goc.id, goc.status, { ...(goc.result || {}), endedAt: luc(ctx), endedBy: plan.id })
        console.log(`[LazadaPilot] DỪNG COMBO «${d.name}» (${ch.name}) mã ${id}`)
    } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 800)
        status = e instanceof LoiKhongRoComboLazada ? 'uncertain' : 'failed'
        result = { message: msg, comboId: id }
        if (e instanceof LoiQuyenApiLazada || e?.quyenApi === true) { result.quyenApi = true; result.message = cauQuyenComboLazada(ch.name, msg, 'Combo vẫn chạy — dừng trên Lazada Seller Center nếu gấp.') }
        if (laLoiTokenLazada(e)) { result.loiToken = true; result.lyDoToken = e instanceof LoiTokenLazada ? e.lyDo : msg.slice(0, 300) }
        if (!(e instanceof ToolError) && !(e instanceof LoiKhongRoComboLazada) && !result.quyenApi && !result.loiToken) console.error(`[LazadaPilot] dừng combo ${plan.id} lỗi:`, e?.message || e)
    }
    await ctx.kho.ghiNhatKy({ action: 'combo', status, planId: plan.id, payload, response: result })
        .catch((e: any) => console.error(`[LazadaPilot] ghi nhật ký dừng combo ${plan.id} hỏng (không vào trần ghi / ngày):`, e?.message || e))
    await ctx.kho.capNhatKeHoach(plan.id, status, result)
    return (await ctx.kho.layKeHoach(plan.id)) || { ...plan, status, result }
}

/** Combo Pilot đã tạo (cho trang) — mới nhất trước, tối đa 30. Chỉ đọc sổ kế hoạch (không gọi Lazada). */
async function dsComboPilotLazada(ctx: NgCanhLazada, now: number): Promise<any[]> {
    const homNay = ngayVN(now)
    const ds = (await ctx.kho.dsKeHoachTheoTrangThai(['succeeded', 'partial', 'uncertain', 'draft', 'running'], now - CUA_SO_COMBO_MS)).filter(k => k.kind === 'combo')
    const ketThucMo = new Map<string, KeHoachLazada>()
    for (const k of ds) if (k.data?.op === 'ket-thuc' && (k.status === 'draft' || k.status === 'running')) ketThucMo.set(String(k.data?.sourcePlanId), k)
    return ds.filter(k => k.data?.op === 'tao' && ['succeeded', 'partial', 'uncertain'].includes(k.status)).slice(0, 30).map(k => {
        const d = k.data || {}, r = k.result || {}
        // bắt đầu hôm nay ⇒ giờ gửi là now + 10 phút (gioCombo) — trước giờ đó Lazada còn "chưa bắt đầu", đừng ghi "Đang chạy"
        const tuMs = Number(r.startTime) || 0
        const state = r.endedAt ? 'ended' : !r.comboId ? 'unknown' : String(d.endDate || '') < homNay ? 'expired'
            : String(d.startDate || '') > homNay || now < tuMs ? 'upcoming' : 'running'
        const ketThuc = ketThucMo.get(k.id)
        return {
            planId: k.id, comboId: r.comboId || null, name: d.name, type: d.type, criteria: d.criteria, tiers: d.tiers,
            gift: d.gift ? { sku: d.gift.sku, name: d.gift.name } : null,
            startDate: d.startDate, endDate: d.endDate, orderLimit: d.orderLimit,
            skuCount: Array.isArray(r.inCombo) ? r.inCombo.length : Array.isArray(d.lines) ? d.lines.length : 0,
            planStatus: k.status, comboStatus: r.comboStatus || null, state, endedAt: r.endedAt || null, executedAt: k.updatedAt,
            ...(ketThuc ? { endPlanId: ketThuc.id } : {}),
        }
    })
}

// ─── Hồ sơ đăng hàng (08/12/2026) ───────────────────────────────────────────────

/** Tối đa bao nhiêu hồ sơ đăng (cùng trần Shopee Pilot). */
export const TRAN_HO_SO_LAZADA = 300
/** Lazada: cân gói ≤ 40 kg (4164), dài + rộng + cao ≤ 300 cm (4165), hai số lẻ (4149). */
export const CAN_TOI_DA_GRAM = 40_000
export const TONG_CANH_TOI_DA_CM = 300

const lamTron2 = (v: number) => Math.round(v * 100) / 100

/** Một hồ sơ người gửi lên ⇒ HoSoDangLazada. Thiếu ngành / cân / kích thước ⇒ ToolError (không đoán). */
export function chuanHoaHoSoLazada(x: any): HoSoDangLazada {
    const scope = x?.scope === 'sku' ? 'sku' : 'nhom'
    const key = String(x?.key ?? '').trim()
    if (!key) throw new ToolError(scope === 'sku' ? 'Nhập mã hàng cho hồ sơ' : 'Chọn nhóm hàng cho hồ sơ')
    const categoryId = String(x?.categoryId ?? '').trim()
    if (!/^\d+$/.test(categoryId)) throw new ToolError('Chọn ngành hàng Lazada (ngành cấp cuối) cho hồ sơ')
    const brandId = String(x?.brandId ?? '').trim()
    return {
        id: String(x?.id || crypto.randomUUID()),
        scope, key: key.slice(0, 120), categoryId,
        ...(String(x?.categoryPath ?? '').trim() ? { categoryPath: String(x.categoryPath).trim().slice(0, 300) } : {}),
        ...(/^\d+$/.test(brandId) ? { brandId, brandName: String(x?.brandName ?? '').trim().slice(0, 100) } : {}),
        ...chuanGoiHangLazada(x), attributes: chuanDsThuocTinhLazada(x?.attributes),
        updatedAt: Date.now(),
    }
}

/** Gói hàng người nhập ⇒ số Lazada nhận (cân gram nguyên, cạnh cm hai số lẻ). Sai / thiếu ⇒ ToolError (không đoán). */
export function chuanGoiHangLazada(x: any): { weightGram: number; lengthCm: number; widthCm: number; heightCm: number } {
    const weightGram = Math.round(num(x?.weightGram, 0))
    if (!(weightGram > 0) || weightGram > CAN_TOI_DA_GRAM) throw new ToolError(`Cân nặng gói hàng phải là số gram thật (> 0, Lazada nhận tối đa ${CAN_TOI_DA_GRAM / 1000} kg)`)
    const g = (v: any) => lamTron2(num(v, 0))
    const lengthCm = g(x?.lengthCm), widthCm = g(x?.widthCm), heightCm = g(x?.heightCm)
    if (!(lengthCm > 0 && widthCm > 0 && heightCm > 0)) throw new ToolError('Nhập đủ dài, rộng, cao của gói hàng (cm, > 0)')
    if (lengthCm + widthCm + heightCm > TONG_CANH_TOI_DA_CM) throw new ToolError(`Dài + rộng + cao = ${lamTron2(lengthCm + widthCm + heightCm)} cm — Lazada nhận tối đa ${TONG_CANH_TOI_DA_CM} cm`)
    return { weightGram, lengthCm, widthCm, heightCm }
}

/** Thuộc tính ngành người nhập: {name, value} chuỗi, bỏ dòng rỗng, trùng tên lấy dòng đầu, tối đa 60. */
export function chuanDsThuocTinhLazada(ds: any): { name: string; value: string }[] {
    const daCo = new Set<string>()
    return (Array.isArray(ds) ? ds : [])
        .map((a: any) => ({ name: String(a?.name ?? '').trim().slice(0, 80), value: String(a?.value ?? '').trim().slice(0, 500) }))
        .filter((a: { name: string; value: string }) => a.name && a.value && !daCo.has(a.name.toLowerCase()) && (daCo.add(a.name.toLowerCase()), true))
        .slice(0, 60)
}

/** Danh sách hồ sơ đọc từ cột JSON — dòng hỏng BỎ QUA (không làm hỏng cả trang / chu kỳ), không bao giờ ném. */
export function docDsHoSoLazada(raw: any): HoSoDangLazada[] {
    const ds = typeof raw === 'string' ? docJson(raw, []) : raw
    const ra: HoSoDangLazada[] = []
    for (const h of Array.isArray(ds) ? ds : []) {
        try { ra.push({ ...chuanHoaHoSoLazada(h), id: String(h?.id || crypto.randomUUID()), updatedAt: Number(h?.updatedAt) || 0 }) } catch { /* bỏ dòng hỏng */ }
    }
    return ra
}

/** Hồ sơ áp cho một mặt hàng kho: theo mã trước, rồi theo nhóm (so tên không phân biệt hoa thường) — cùng luật Shopee Pilot. */
export function timHoSoLazada(ds: HoSoDangLazada[] | null | undefined, sku: string | null | undefined, nhom?: string | null): HoSoDangLazada | null {
    const t = (v: any) => String(v ?? '').trim().toLowerCase()
    const list = ds || []
    return (sku ? list.find(h => h.scope === 'sku' && t(h.key) === t(sku)) : undefined)
        || (nhom ? list.find(h => h.scope === 'nhom' && t(h.key) === t(nhom)) : undefined)
        || null
}

/** Thêm / sửa MỘT hồ sơ (trùng phạm vi + khoá ⇒ thay). Sổ «Đổi cấu hình» ghi MỘT dòng trước → sau. */
export async function luuHoSoLazada(ctx: NgCanhLazada, b: any): Promise<{ profile: HoSoDangLazada; profiles: HoSoDangLazada[] }> {
    const cfg = (await ctx.kho.docCauHinh()) || cauHinhMacDinh()
    const moi = chuanHoaHoSoLazada(b?.profile ?? b)
    const t = (v: string) => v.trim().toLowerCase()
    const truoc = cfg.profiles.find(h => h.id === moi.id) || cfg.profiles.find(h => h.scope === moi.scope && t(h.key) === t(moi.key)) || null
    const con = cfg.profiles.filter(h => h.id !== moi.id && !(h.scope === moi.scope && t(h.key) === t(moi.key)))
    if (con.length >= TRAN_HO_SO_LAZADA) throw new ToolError(`Tối đa ${TRAN_HO_SO_LAZADA} hồ sơ đăng — xoá bớt hồ sơ cũ.`)
    const profiles = [...con, moi]
    await ctx.kho.luuHoSo(profiles)
    await ghiDoiCauHinh(ctx.kho, { nguoi: ctx.nguoi, nhan: NHAN_LAZADA, cu: { hoSoDang: truoc ? moTaHoSoLazada(truoc) : null }, moi: { hoSoDang: moTaHoSoLazada(moi) } })
    return { profile: moi, profiles }
}

/** Xoá MỘT hồ sơ theo id. */
export async function xoaHoSoLazada(ctx: NgCanhLazada, b: { id?: any }): Promise<{ daXoa: boolean; profiles: HoSoDangLazada[] }> {
    const cfg = (await ctx.kho.docCauHinh()) || cauHinhMacDinh()
    const truoc = cfg.profiles.find(h => h.id === String(b?.id ?? ''))
    if (!truoc) return { daXoa: false, profiles: cfg.profiles }
    const profiles = cfg.profiles.filter(h => h !== truoc)
    await ctx.kho.luuHoSo(profiles)
    await ghiDoiCauHinh(ctx.kho, { nguoi: ctx.nguoi, nhan: NHAN_LAZADA, cu: { hoSoDang: moTaHoSoLazada(truoc) }, moi: { hoSoDang: null } })
    return { daXoa: true, profiles }
}

/** Một câu tả hồ sơ cho sổ «Đổi cấu hình». */
export function moTaHoSoLazada(h: HoSoDangLazada): string {
    return `${h.scope === 'sku' ? 'mã' : 'nhóm'} «${h.key}»: ngành ${h.categoryPath || h.categoryId}${h.brandName ? `, thương hiệu ${h.brandName}` : ''}`
        + `, gói ${h.weightGram} g ${h.lengthCm}×${h.widthCm}×${h.heightCm} cm${h.attributes.length ? `, ${h.attributes.length} thuộc tính` : ''}`
}

// ─── Danh bạ thương hiệu (08/12/2026) ───────────────────────────────────────────

/** Danh bạ quét xong quá 30 ngày ⇒ lượt quét sau quét lại từ đầu (thương hiệu mới) — bản cũ vẫn dùng trong lúc quét. */
const QUET_LAI_TH_MS = 30 * 86400_000
/** Mỗi lần gọi `brand-scan` quét tối đa bấy nhiêu rồi trả tiến độ — giao diện gọi tiếp tới khi xong (yêu cầu web không treo lâu). */
export const NGAN_SACH_QUET_TH_MS = 20_000
const TRANG_TH = 200
/** Trần số trang mỗi lần gọi — đồng hồ bộ kiểm đứng yên cũng không quét vô tận. */
const TRANG_TH_MOI_LAN = 120
/** Hai trang song song: trần tần suất GetBrandByPages là CHUNG mọi nhà phát triển (mã 901) — đừng dồn hơn. */
const SONG_SONG_TH = 2
const KHOA_NO_BRAND = LazadaService.khoaThuongHieu('No Brand')

export interface TinhTrangDanhBa {
    /** số thương hiệu đang có trong danh bạ */
    count: number
    total: number | null
    next: number
    /** quét xong trong 30 ngày qua */
    done: boolean
    doneAt: number | null
    startedAt: number | null
    updatedAt: number | null
    percent: number | null
    error?: string | null
}

function tinhTrangDanhBa(q: QuetThuongHieu, count: number, now: number): TinhTrangDanhBa {
    const done = !!q.doneAt && now - q.doneAt < QUET_LAI_TH_MS
    return {
        count, total: q.total, next: q.next, done, doneAt: q.doneAt, startedAt: q.startedAt, updatedAt: q.updatedAt,
        percent: done ? 100 : q.total ? Math.min(99, Math.floor((Math.min(q.next, q.total) / q.total) * 100)) : null,
        ...(q.error ? { error: q.error } : {}),
    }
}

async function docTinhTrangDanhBa(ctx: NgCanhLazada): Promise<TinhTrangDanhBa> {
    const q = await ctx.kho.docQuetThuongHieu()
    return tinhTrangDanhBa(q, await ctx.kho.demThuongHieu(), luc(ctx))   // tuần tự: pool Prisma cửa hàng 1 kết nối trên prod
}

/**
 * QUÉT DANH BẠ THƯƠNG HIỆU Lazada vào bảng "LazadaBrand" — CreateProduct bắt brand_id mà Lazada không cho tìm thương hiệu theo tên
 * (GetBrandByPages chỉ lật trang: 146.219 thương hiệu / 732 trang, không theo chữ cái — đo 08/12/2026). Mỗi lần gọi quét tiếp từ
 * chỗ dừng (cột "brandScan"), tối đa `nganSachMs` rồi trả tiến độ; giao diện gọi tiếp tới khi `done`. Quét xong ⇒ 30 ngày không
 * quét lại (trừ `batDauLai`). Chỉ ĐỌC Lazada, chỉ GHI bảng danh bạ của cửa hàng. Lazada trả lỗi ⇒ dừng, ghi `error`, lần sau tiếp.
 */
export async function quetDanhBaThuongHieuLazada(ctx: NgCanhLazada, b: { nganSachMs?: any; batDauLai?: any } = {}): Promise<TinhTrangDanhBa & { pagesThisCall: number }> {
    const now = luc(ctx)
    const { ch } = await canGian(ctx)
    const batDauLai = b?.batDauLai === true
    let q = await ctx.kho.docQuetThuongHieu()
    if (!batDauLai && q.doneAt && now - q.doneAt < QUET_LAI_TH_MS) return { ...tinhTrangDanhBa(q, await ctx.kho.demThuongHieu(), now), pagesThisCall: 0 }
    const fb = await dichVu(ctx, ch)
    if (typeof fb.trangThuongHieu !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ đọc danh bạ thương hiệu Lazada.')
    if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
    // lượt quét MỚI: chưa từng quét / bắt đầu lại / lượt trước xong đã quá 30 ngày — dòng cũ giữ nguyên, ghi đè theo brand_id
    if (batDauLai || q.doneAt || q.startedAt == null) q = { next: 0, total: q.total, startedAt: now, doneAt: null, updatedAt: now }
    q = { ...q, error: null }
    const han = Date.now() + Math.min(Math.max(num(b?.nganSachMs, NGAN_SACH_QUET_TH_MS), 1000), 25_000)
    let soTrang = 0
    while (!q.doneAt && soTrang < TRANG_TH_MOI_LAN && Date.now() < han) {
        const dau = q.next
        const lo = Array.from({ length: SONG_SONG_TH }, (_, i) => dau + i * TRANG_TH).filter(r => r === dau || q.total == null || r < q.total)
        let trang: { ds: ThuongHieuLazada[]; tong: number | null }[]
        try {
            trang = await Promise.all(lo.map(r => fb.trangThuongHieu!(r, TRANG_TH)))
        } catch (e: any) {
            const msg = String(e?.message || e)
            q = { ...q, error: laLoiTokenLazada(e) ? cauUyQuyenLaiLazada(ch.name, msg) : `Lazada trả lỗi khi đọc danh bạ từ dòng ${dau}: ${msg.slice(0, 200)} — bấm quét tiếp sau ít phút.`, updatedAt: luc(ctx) }
            await ctx.kho.luuQuetThuongHieu(q)
            break
        }
        let het = false
        for (const t of trang) {   // theo thứ tự trang: trang ngắn ở CUỐI danh bạ ⇒ xong, trang sau nó (nếu có) bỏ
            if (het) break
            await ctx.kho.ghiThuongHieu(t.ds, luc(ctx))
            q.total = t.tong ?? q.total
            q.next += TRANG_TH
            soTrang++
            if (t.ds.length < TRANG_TH && (q.total == null || q.next >= q.total)) het = true
        }
        if (het || (q.total != null && q.next >= q.total)) q.doneAt = luc(ctx)
        q.updatedAt = luc(ctx)
        await ctx.kho.luuQuetThuongHieu(q)
    }
    return { ...tinhTrangDanhBa(q, await ctx.kho.demThuongHieu(), luc(ctx)), pagesThisCall: soTrang }
}

/** Tìm thương hiệu trong danh bạ đã quét (khoá tên: bỏ hoa thường, khoảng trắng, gạch, chấm) — CHỈ đọc bảng, không gọi Lazada. */
export async function timThuongHieuLazada(ctx: NgCanhLazada, b: { keyword?: any }): Promise<{ brands: { id: string; name: string; nameEn: string }[]; directory: TinhTrangDanhBa }> {
    const khoa = LazadaService.khoaThuongHieu(String(b?.keyword ?? '').slice(0, 100))
    const brands = khoa.length >= 2 ? (await ctx.kho.timThuongHieu(khoa, 30)).map(t => ({ id: t.id, name: t.ten, nameEn: t.tenEn })) : []
    return { brands, directory: await docTinhTrangDanhBa(ctx) }
}

/** "No Brand" trong danh bạ (ưu tiên đúng tên) — thương hiệu mặc định khi người không chọn. Chưa quét ⇒ null. */
async function timNoBrandLazada(ctx: NgCanhLazada): Promise<ThuongHieuLazada | null> {
    const ds = await ctx.kho.thuongHieuTheoKhoa([KHOA_NO_BRAND])
    return ds.find(t => t.ten.trim().toLowerCase() === 'no brand') || ds[0] || null
}

/** Thương hiệu gợi ý cho form đăng: thương hiệu các mã ĐANG có trên gian dùng (bản đọc sống — GetProducts chỉ trả TÊN) tra ra
 *  brand_id trong danh bạ, nhiều mã trước; cuối cùng là No Brand. Danh bạ chưa quét ⇒ `id: null` (giao diện bảo quét). */
async function thuongHieuGoiYLazada(ctx: NgCanhLazada, ban: BanDocLazada | null): Promise<{ id: string | null; name: string; uses: number; noBrand?: true }[]> {
    const dem = new Map<string, { ten: string; n: number }>()
    for (const ds of ban ? ban.theoMa.values() : []) {
        const ten = ds[0]?.thuongHieu
        const k = LazadaService.khoaThuongHieu(ten)
        if (!ten || !k || k === KHOA_NO_BRAND) continue
        const cu = dem.get(k)
        if (cu) cu.n++; else dem.set(k, { ten, n: 1 })
    }
    const top = [...dem].sort((a, b) => b[1].n - a[1].n).slice(0, 10)
    const tim = await ctx.kho.thuongHieuTheoKhoa([...top.map(([k]) => k), KHOA_NO_BRAND])
    const theoKhoa = new Map<string, ThuongHieuLazada>()
    // đúng tên trước (nhiều thương hiệu cùng khoá — "No Brand" / "NoBrand")
    for (const t of [...tim].sort((a, b) => Number(b.ten.trim().toLowerCase() === 'no brand') - Number(a.ten.trim().toLowerCase() === 'no brand'))) {
        for (const k of [LazadaService.khoaThuongHieu(t.ten), LazadaService.khoaThuongHieu(t.tenEn)]) if (k && !theoKhoa.has(k)) theoKhoa.set(k, t)
    }
    const ra: { id: string | null; name: string; uses: number; noBrand?: true }[] = top.map(([k, v]) => {
        const t = theoKhoa.get(k)
        return { id: t?.id || null, name: t?.ten || v.ten, uses: v.n }
    })
    const nb = theoKhoa.get(KHOA_NO_BRAND)
    ra.push({ id: nb?.id || null, name: nb?.ten || 'No Brand', uses: 0, noBrand: true })
    return ra
}

// ─── Đăng sản phẩm mới (08/12/2026, chủ shop "làm hết đi") ──────────────────────
/*
 * MỘT mặt hàng KHO ⇒ MỘT mã Lazada mới (CreateProduct, một SKU — SellerSku = mã kho ⇒ giá vốn, đổi giá, đẩy tồn nối ngay). Cùng
 * khuôn kế hoạch → thực thi như đổi giá: LẬP kế hoạch (kind 'listing') soát đủ rào bằng số liệu thật; người duyệt (hoặc chu kỳ Tự
 * động theo HỒ SƠ ĐĂNG khi chủ shop bật) thì THỰC THI soát lại từ đầu trên số liệu HIỆN TẠI rồi mới gửi. Giá đăng = giá đề xuất theo
 * phí ĐÚNG ngành sẽ đăng + lãi riêng của mã / nhóm (form không có ô giá — như Shopee Pilot); dưới giá sàn ⇒ từ chối. Ảnh = ảnh sản
 * phẩm trong kho (≤ 8, ảnh chính trước), lúc thực thi chuyển sang kho ảnh Lazada (MigrateImage) — CreateProduct chỉ nhận ảnh của
 * Lazada. Trùng (mã kho đã nối / cùng SKU trên gian, SellerSku đọc THẲNG từ Lazada, kế hoạch đăng cùng mã đang chạy / vừa xong) ⇒
 * từ chối. CreateProduct gửi ĐÚNG MỘT lần: mất kết nối sau khi gửi ⇒ 'uncertain', bảo đồng bộ + kiểm trước khi đăng lại.
 */

export const ANH_TOI_DA_LAZADA = TOI_DA_ANH_LAZADA
export const TEN_TOI_DA_LAZADA = 255
const MO_TA_TOI_DA_LAZADA = 25_000
/** Lần đăng cùng mã vừa xong / không rõ trong khoảng này ⇒ chưa cho đăng lại (GetProducts có thể chưa kịp có mã mới). */
const CHO_SAU_DANG_MS = 2 * 3600_000
/** Ảnh giữ chỗ lúc LẬP kế hoạch (chưa chuyển ảnh) — dài cỡ đường ảnh Lazada thật, để ước độ dài yêu cầu. */
const ANH_GIU_CHO = `https://vn-live-01.slatic.net/p/${'0'.repeat(40)}.jpg`

/** Thuộc tính HỆ THỐNG điền (tên, mô tả, thương hiệu, mã, giá, tồn, gói hàng, ảnh…) — không hỏi người, không lấy từ hồ sơ. */
const TT_HE_THONG = new Set(['name', 'name_en', 'description', 'description_en', 'short_description', 'short_description_en', 'brand', 'brand_id',
    'sellersku', 'price', 'special_price', 'special_from_date', 'special_to_date', 'quantity', 'package_weight', 'package_length', 'package_width',
    'package_height', 'package_content', '__images__', 'color_thumbnail', 'video', 'promotion_whitebkg_image', 'tax_class'])
export const laThuocTinhHeThongLazada = (ten: any): boolean => TT_HE_THONG.has(String(ten ?? '').trim().toLowerCase())
const laKieuAnh = (t: ThuocTinhNganhLazada) => /img|image/i.test(t.kieuNhap)

/** Bỏ dấu tiếng Việt + chữ thường — tìm ngành không cần gõ dấu. */
const boDauLazada = (s: any) => String(s ?? '').normalize('NFD').replace(/\p{M}+/gu, '').replace(/[đĐ]/g, 'd').toLowerCase()

/** Mô tả trong kho có thể là HTML (trang Thông tin sản phẩm) ⇒ chữ thường để sửa trong form / dựng lại HTML gọn; chữ thường thì giữ. */
export function chuThuanMoTa(s: any): string {
    let t = String(s ?? '').replace(/\r\n?/g, '\n')
    if (/<[a-z][^>]*>/i.test(t)) {
        t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n').replace(/<li[^>]*>/gi, '• ')
            .replace(/<[^>]+>/g, '').replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&amp;/gi, '&')
    }
    return t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, MO_TA_TOI_DA_LAZADA)
}

const thoatHtml = (x: string) => x.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Chữ thường ⇒ HTML mô tả Lazada: đoạn (cách dòng trống) ⇒ <p>, xuống dòng trong đoạn ⇒ <br>; < > & được thoát (Lazada 4129). */
export function moTaHtmlLazada(s: string): string {
    const t = String(s ?? '').trim()
    if (!t) return ''
    return t.split(/\n\s*\n/).map(d => d.trim()).filter(Boolean)
        .map(d => `<p>${d.split('\n').map(x => thoatHtml(x.trim())).join('<br>')}</p>`).join('')
}

/** Mô tả ngắn (<ul><li>, ≤ 3 dòng đầu) — chỉ gửi khi ngành bắt buộc short_description. */
function moTaNganLazada(s: string, ten: string): string {
    const dong = String(s || '').split('\n').map(x => x.replace(/^[•*-]\s*/, '').trim()).filter(Boolean).slice(0, 3)
    return `<ul>${(dong.length ? dong : [ten]).map(x => `<li>${thoatHtml(x.slice(0, 200))}</li>`).join('')}</ul>`
}

/** Cắt chữ ở ranh giới từ + "…". */
function catChu(s: string, n: number): string {
    if (s.length <= n) return s
    const c = s.slice(0, n)
    const i = c.search(/\s\S*$/)
    return `${(i > n * 0.6 ? c.slice(0, i) : c).trimEnd()}…`
}

/** Giá trị GỬI Lazada của MỘT thuộc tính: lựa chọn ⇒ en_name (tài liệu 120946), nhiều lựa chọn cách dấu phẩy; số ⇒ số; sai ⇒ { loi }. */
function giaTriGuiLazada(t: ThuocTinhNganhLazada, v: string): string | { loi: string } {
    const s = String(v ?? '').trim()
    if (!s) return { loi: 'chưa nhập' }
    const kieu = t.kieuNhap.toLowerCase()
    const khop = (x: string) => {
        const k = x.trim().toLowerCase()
        return t.luaChon.find(o => [o.tenEn, o.ten, o.id].some(y => !!y && y.trim().toLowerCase() === k))
    }
    const cac = kieu.startsWith('multi') ? s.split(',').map(x => x.trim()).filter(Boolean) : [s]
    if (kieu === 'singleselect' || kieu === 'multiselect') {
        if (!t.luaChon.length) return s   // Lazada không trả lựa chọn cho ngành này ⇒ gửi nguyên chữ
        const gui: string[] = []
        for (const x of cac) {
            const o = khop(x)
            if (!o) return { loi: `«${x}» không có trong lựa chọn của Lazada` }
            gui.push(o.tenEn || o.ten)
        }
        return gui.join(',')
    }
    if (kieu === 'enuminput' || kieu === 'multienuminput') return cac.map(x => { const o = khop(x); return o ? o.tenEn || o.ten : x }).join(',')
    if (kieu === 'numeric') {
        const n = Number(s.replace(',', '.'))
        return Number.isFinite(n) ? String(n) : { loi: `«${s}» không phải số` }
    }
    return s.slice(0, 500)
}

interface ThuocTinhDaXu { thuong: Record<string, string>; sku: Record<string, string>; thieu: string[]; sai: string[]; anh: string[]; boQua: string[]; moTaNgan: boolean }

/** Thuộc tính ngành + giá trị người nhập ⇒ phần Attributes (loại 'normal') / phần Sku (loại 'sku', kể cả thuộc tính phân loại như
 *  color_family — sản phẩm MỘT SKU thì Lazada nhận thẳng trong Sku). Bắt buộc mà thiếu / sai ⇒ `thieu` / `sai`; bắt buộc dạng ảnh ⇒
 *  `anh` (chưa gửi được); tuỳ chọn mà sai / ngành không có ⇒ bỏ, ghi `boQua`. */
function xuLyThuocTinhLazada(tt: ThuocTinhNganhLazada[], vao: { name: string; value: string }[]): ThuocTinhDaXu {
    const ra: ThuocTinhDaXu = { thuong: {}, sku: {}, thieu: [], sai: [], anh: [], boQua: [], moTaNgan: false }
    const theoTen = new Map(vao.map(a => [a.name.trim().toLowerCase(), a.value]))
    const coTen = new Set(tt.map(t => t.ten.toLowerCase()))
    for (const t of tt) {
        const k = t.ten.toLowerCase()
        if (laThuocTinhHeThongLazada(t.ten)) { if (k === 'short_description' && t.batBuoc) ra.moTaNgan = true; continue }
        if (laKieuAnh(t)) { if (t.batBuoc) ra.anh.push(t.nhan || t.ten); continue }
        const v = theoTen.get(k)
        if (v === undefined || !String(v).trim()) { if (t.batBuoc) ra.thieu.push(t.nhan || t.ten); continue }
        const g = giaTriGuiLazada(t, String(v))
        if (typeof g !== 'string') { (t.batBuoc ? ra.sai : ra.boQua).push(`${t.nhan || t.ten}: ${g.loi}`); continue }
        (t.loai === 'sku' ? ra.sku : ra.thuong)[t.ten] = g
    }
    for (const a of vao) if (!coTen.has(a.name.trim().toLowerCase()) && !laThuocTinhHeThongLazada(a.name)) ra.boQua.push(`${a.name}: ngành này không có`)
    return ra
}

/** Kết quả soát MỘT lần đăng — đủ để dựng thân CreateProduct. */
interface SoatDangLazada {
    p: any
    sellerSku: string
    ten: string
    /** mô tả chữ thường đã chuẩn — HTML dựng lúc gửi */
    moTa: string
    nganh: NganhLazada
    brand: { id: string; ten: string; noBrand: boolean }
    goi: { weightGram: number; lengthCm: number; widthCm: number; heightCm: number }
    tt: ThuocTinhDaXu
    vao: { name: string; value: string }[]
    gia: number
    ton: { ton: number; nguon: string }
    anh: string[]
    mauPhi: MauPhi
    ts: ThamSoGia
    kq: KetQuaGia
    polH: ChinhSachLazada & { laiRieng?: LaiRieng }
    feeWarning: string | null
    canhBao: string[]
}

/** Câu chặn khi có kế hoạch đăng CÙNG mã kho: đang chạy; vừa xong / không rõ trong 2 giờ; (lúc lập) đang có nháp chờ duyệt. */
async function lyDoDangTrungLazada(ctx: NgCanhLazada, sku: string, now: number, o: { boQua?: string; chanNhap?: boolean } = {}): Promise<string | null> {
    const ma = String(sku || '').trim().toLowerCase()
    for (const k of await ctx.kho.dsKeHoachTu(now - 30 * 86400_000)) {
        if (k.kind !== 'listing' || k.id === o.boQua || String(k.data?.sku || '').trim().toLowerCase() !== ma) continue
        if (k.status === 'running') return `Đang có lượt đăng ${sku} chạy dở — chờ xong rồi kiểm trên Lazada Seller Center.`
        if ((k.status === 'succeeded' || k.status === 'uncertain') && now - k.updatedAt < CHO_SAU_DANG_MS) {
            return k.status === 'succeeded'
                ? `${sku} vừa được Pilot đăng lên Lazada lúc ${gioVN(k.updatedAt)} (mã ${k.result?.item_id || '?'}) — không đăng lại.`
                : `Lần đăng ${sku} lúc ${gioVN(k.updatedAt)} KHÔNG RÕ Lazada đã tạo sản phẩm chưa — kiểm trên Lazada Seller Center; sau ${CHO_SAU_DANG_MS / 3600_000} giờ Pilot soát trùng bằng danh sách sản phẩm đọc thẳng từ Lazada.`
        }
        if (o.chanNhap && k.status === 'draft') return `Đang có kế hoạch đăng ${sku} chờ duyệt (lập ${gioVN(k.createdAt)}) — duyệt hoặc huỷ kế hoạch đó trước.`
    }
    return null
}

/**
 * SOÁT MỘT lần đăng — chạy lúc LẬP kế hoạch và chạy LẠI lúc THỰC THI (số liệu có thể đã đổi): mặt hàng đăng riêng được; chưa có
 * trên gian (mã kho đã nối / cùng SKU, SellerSku đọc THẲNG từ Lazada — Lazada KHÔNG chặn SellerSku trùng giữa hai mã từ 2023 —, kế
 * hoạch đăng cùng mã); gói hàng; tên; giá vốn; ảnh; tồn; ngành LÁ của cây ngành Lazada VN; thuộc tính bắt buộc của ngành; thương
 * hiệu (vắng ⇒ No Brand trong danh bạ); phí ĐÚNG ngành ⇒ giá đề xuất / giá sàn. `giaDat` (thực thi) = giá đã duyệt, soát lại với giá
 * sàn HIỆN TẠI. Chỉ ĐỌC (Lazada + kho).
 */
async function soatDangLazada(ctx: NgCanhLazada, ch: any, pol: ChinhSachLazada, fb: DichVuLazada, a: any, o: { giaDat?: number; boQua?: string; chanNhap?: boolean } = {}): Promise<SoatDangLazada> {
    const now = luc(ctx)
    const p = await timHangKho(ctx.prisma, String(a?.sku || ''))
    const sellerSku = String(p.sku || '').trim()
    const khongDuoc = lyDoKhongDangDuoc(p)
    if (khongDuoc) throw new ToolError(`Không đăng ${sellerSku || p.name}: ${khongDuoc}`)
    if (!sellerSku) throw new ToolError(`«${p.name}» chưa có mã hàng (SKU) trong kho — Lazada cần SellerSku, đặt mã trước.`)
    const daCo = await listingDaCo(ctx.prisma, ch.id, p)
    if (daCo) throw new ToolError(`${sellerSku} ĐÃ CÓ trên gian "${ch.name}" (mã Lazada ${daCo.platformProductId}, giá ${vnd(Number(daCo.price) || 0)}) — đổi giá thay vì đăng lại.`)
    const trungKh = await lyDoDangTrungLazada(ctx, sellerSku, now, o)
    if (trungKh) throw new ToolError(trungKh)

    const goi = chuanGoiHangLazada(a)
    const vao = chuanDsThuocTinhLazada(a?.attributes)
    const ten = String(String(a?.title ?? '').trim() || p.name || '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!ten) throw new ToolError('Chưa có tên sản phẩm')
    if (ten.length > TEN_TOI_DA_LAZADA) throw new ToolError(`Tên dài ${ten.length} ký tự — Lazada nhận tối đa ${TEN_TOI_DA_LAZADA}, rút gọn tên.`)
    const moTa = chuThuanMoTa(a?.description !== undefined && a?.description !== null ? a.description : p.description)
    const giaVon = Number(p.costPrice) || 0
    if (!(giaVon > 0)) throw new ToolError(`${sellerSku} chưa có giá vốn trong kho — không đăng khi không biết lãi/lỗ.`)
    const anh = thuTuAnh(p.images || []).filter(u => !laDiaChiNoiBo(u)).slice(0, ANH_TOI_DA_LAZADA)
    if (!anh.length) throw new ToolError(`${sellerSku} chưa có ảnh — tải ảnh ở Thông tin sản phẩm (kengi.vn/dashboard-product-info) trước.`)
    const ton = await tonBanDuoc(ctx.prisma, p)
    if (ton.ton <= 0) throw new ToolError(`${sellerSku} hết hàng (${ton.nguon}) — không đăng.`)

    if (typeof fb.docCayNganh !== 'function' || typeof fb.docThuocTinhNganh !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ đăng sản phẩm Lazada.')
    const categoryId = String(a?.categoryId ?? '').trim()
    if (!/^\d+$/.test(categoryId)) throw new ToolError('Chọn ngành hàng Lazada (ngành cấp cuối)')
    let ban: BanDocLazada
    try { ban = await docSanLazada(ctx, ch, fb, TUOI_DOC_THUC_THI_MS) } catch (e: any) {
        if (laLoiTokenLazada(e)) throw e
        throw new ToolError(`Không đọc được danh sách sản phẩm trên Lazada để soát trùng mã — chưa đăng (${String(e?.message || e).slice(0, 200)}).`)
    }
    const trungSong = [...ban.theoMa.values()].flat().find(s => !!s.sellerSku && s.sellerSku.toLowerCase() === sellerSku.toLowerCase())
    if (trungSong) throw new ToolError(`SellerSku ${sellerSku} ĐÃ CÓ trên Lazada (mã ${trungSong.itemId}, trạng thái ${trungSong.trangThaiMa}) — bấm Đồng bộ sản phẩm ở Kênh bán online để nối, đừng đăng thêm mã trùng.`)
    const cay = await fb.docCayNganh(now)
    const nganh = cay.find(n => n.id === categoryId)
    if (!nganh) throw new ToolError(`Ngành ${categoryId} không có trong cây ngành Lazada VN — chọn lại ngành.`)
    if (!nganh.la) throw new ToolError(`«${nganh.duong}» không phải ngành cấp cuối — Lazada chỉ nhận ngành cấp cuối (4134).`)
    const tt = xuLyThuocTinhLazada(await fb.docThuocTinhNganh(categoryId, now), vao)
    if (tt.anh.length) throw new ToolError(`Ngành «${nganh.ten}» bắt buộc ${tt.anh.map(x => `«${x}»`).join(', ')} dạng ảnh — Kengi chưa gửi được loại này; chọn ngành khác hoặc đăng tay trên Lazada Seller Center.`)
    if (tt.thieu.length || tt.sai.length) {
        throw new ToolError(`Ngành «${nganh.ten}» bắt buộc: ${[...tt.thieu.map(x => `${x} (chưa nhập)`), ...tt.sai].join('; ')} — điền ở form đăng hoặc hồ sơ đăng hàng.`)
    }
    const brandId = String(a?.brandId ?? '').trim()
    let brand: SoatDangLazada['brand']
    if (/^\d+$/.test(brandId)) brand = { id: brandId, ten: String(a?.brandName ?? '').trim() || `Thương hiệu ${brandId}`, noBrand: false }
    else {
        const nb = await timNoBrandLazada(ctx)
        if (!nb) throw new ToolError('Chưa chọn thương hiệu, mà danh bạ thương hiệu Lazada chưa có «No Brand» — bấm «Quét danh bạ thương hiệu» (một lần, khoảng 5 phút) rồi chọn thương hiệu.')
        brand = { id: nb.id, ten: nb.ten, noBrand: true }
    }

    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    const mauPhi = bang.chon(categoryId)   // phí của ĐÚNG ngành sẽ đăng (chưa đo riêng ⇒ phí cả gian, ghi rõ trong ghi chú)
    if (mauPhi.chuaBiet) throw new ToolError(lyDoChuaBietPhi(mauPhi.soDon, ch.name))
    const polH = polCua(pol, khoaHangKho(p, sellerSku))   // lãi riêng theo mã / nhóm hàng kho
    const ts = thamSoTinh(polH, giaVon, mauPhi)
    const kq = tinhGiaDeXuat(ts)
    let gia: number
    if (o.giaDat != null) {
        gia = Math.round(Number(o.giaDat) || 0)
        if (!(gia > 0)) throw new ToolError('Kế hoạch không có giá đăng — lập lại.')
        const chan = chanGiaDuoiSan(gia, kq)
        if (chan) throw new ToolError(`Giá vốn / phí / chính sách đã đổi từ lúc lập kế hoạch: ${chan} — lập lại kế hoạch.`)
    } else {
        if (!kq.hopLe) throw new ToolError(`Không tính được giá đăng cho ${sellerSku}: ${kq.lyDo}`)
        gia = kq.giaDeXuat
        const chan = chanGiaDuoiSan(gia, kq)
        if (chan) throw new ToolError(chan)
    }
    const canhBao: string[] = []
    if (!moTa) canhBao.push('Chưa có mô tả — Lazada vẫn nhận, nhưng nên viết mô tả (ở form đăng hoặc trang Thông tin sản phẩm).')
    if (tt.boQua.length) canhBao.push(`Bỏ thuộc tính: ${tt.boQua.slice(0, 5).join('; ')}${tt.boQua.length > 5 ? '; …' : ''}`)
    if (ban.catTai) canhBao.push(`Bản đọc sản phẩm Lazada bị cắt (${ban.catTai}) — soát trùng SellerSku chỉ trên phần đọc được.`)
    if (brand.noBrand) canhBao.push('Thương hiệu: No Brand (chưa chọn) — gian LazMall không dùng được No Brand (Lazada từ chối 4156).')
    return {
        p, sellerSku, ten, moTa, nganh, brand, goi, tt, vao, gia, ton, anh, mauPhi, ts, kq, polH,
        feeWarning: lyDoPhiChuaDuTin(gia, mauPhi, polH.minMarginRate * 100), canhBao,
    }
}

/** Thân CreateProduct (JSON — mọi giá trị là CHUỖI; Images.Image / Skus.Sku là MẢNG kể cả một phần tử: tài liệu 120949). */
function dungPayloadDangLazada(sx: SoatDangLazada, anh: string[], moTa: string): any {
    const html = moTaHtmlLazada(moTa)
    return {
        Request: {
            Product: {
                PrimaryCategory: sx.nganh.id,
                Images: { Image: anh },
                Attributes: {
                    name: sx.ten,
                    ...(html ? { description: html } : {}),
                    ...(sx.tt.moTaNgan ? { short_description: moTaNganLazada(moTa, sx.ten) } : {}),
                    brand_id: sx.brand.id,
                    ...sx.tt.thuong,
                },
                Skus: {
                    Sku: [{
                        SellerSku: sx.sellerSku, quantity: String(sx.ton.ton), price: String(sx.gia),
                        package_weight: String(Math.max(0.01, lamTron2(sx.goi.weightGram / 1000))),
                        package_length: String(sx.goi.lengthCm), package_width: String(sx.goi.widthCm), package_height: String(sx.goi.heightCm),
                        ...sx.tt.sku,
                    }],
                },
            },
        },
    }
}

/** Dựng thân yêu cầu VỪA trần độ dài URL (LazadaService.TRAN_URL — tham số Lazada đi trên URL qua máy trung chuyển): dài quá ⇒ cắt mô
 *  tả dần (ranh giới từ). Bỏ hẳn mô tả vẫn quá ⇒ ToolError (chưa gửi gì). */
function vuaUrlDangLazada(sx: SoatDangLazada, anh: string[]): { payload: any; moTa: string; cat: boolean; dai: number } {
    let moTa = sx.moTa
    let payload = dungPayloadDangLazada(sx, anh, moTa)
    let dai = LazadaService.doDaiUrlTaoSanPham(payload)
    while (dai > LazadaService.TRAN_URL && moTa) {
        const n = Math.floor(moTa.length * 0.8)
        moTa = n >= 40 ? catChu(sx.moTa, n) : ''
        payload = dungPayloadDangLazada(sx, anh, moTa)
        dai = LazadaService.doDaiUrlTaoSanPham(payload)
    }
    if (dai > LazadaService.TRAN_URL) throw new ToolError(`Yêu cầu đăng dài ${dai} ký tự (trần ${LazadaService.TRAN_URL}) cả khi bỏ mô tả — rút gọn tên / bớt thuộc tính.`)
    return { payload, moTa, cat: moTa.length < sx.moTa.length, dai }
}

/**
 * Lập kế hoạch ĐĂNG MỘT mặt hàng kho (form «Đăng lên Lazada», chu kỳ theo hồ sơ). Soát đủ (soatDangLazada), cắt mô tả cho vừa đường
 * gửi (người duyệt thấy đúng mô tả sẽ gửi). `saveProfile` 'nhom' | 'sku' ⇒ lưu luôn ngành + gói + thuộc tính + thương hiệu làm hồ sơ
 * cho nhóm hàng / mã này. KHÔNG ghi gì lên Lazada.
 */
export async function taoKeHoachDangLazada(ctx: NgCanhLazada, b: any): Promise<KeHoachLazada> {
    const now = luc(ctx)
    const khoa = b?.idempotencyKey ? String(b.idempotencyKey).slice(0, 200) : null
    if (khoa) { const cu = await ctx.kho.timKeHoachTheoKhoa(khoa); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const fb = await dichVu(ctx, ch)
    if (typeof fb.taoSanPham !== 'function' || typeof fb.chuyenAnh !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ đăng sản phẩm Lazada.')
    if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
    const sx = await soatDangLazada(ctx, ch, cfg.policy, fb, b, { chanNhap: true })
    const vua = vuaUrlDangLazada(sx, sx.anh.map(() => ANH_GIU_CHO))
    const dk = danhGiaGia(sx.gia, sx.ts), xau = danhGiaGia(sx.gia, sx.ts, true)
    const args = {
        sku: sx.sellerSku, title: sx.ten, description: vua.moTa, categoryId: sx.nganh.id, categoryPath: sx.nganh.duong,
        ...(sx.brand.noBrand ? {} : { brandId: sx.brand.id, brandName: sx.brand.ten }),
        ...sx.goi, attributes: sx.vao,
    }
    const canhBao = [...sx.canhBao]
    if (b?.saveProfile === 'nhom' || b?.saveProfile === 'sku') {
        const key = b.saveProfile === 'sku' ? sx.sellerSku : sx.p.category?.name
        if (key) await luuHoSoLazada(ctx, { scope: b.saveProfile, key, ...args, sku: undefined, title: undefined, description: undefined })
        else canhBao.push('Mặt hàng không thuộc nhóm hàng nào — chưa lưu hồ sơ theo nhóm (lưu theo mã hàng thay thế).')
    }
    return ctx.kho.taoKeHoach(keHoachMoi({
        khoa: `listing:${sx.sellerSku.toLowerCase()}`, sku: sx.sellerSku, productId: sx.p.id, name: sx.ten, price: sx.gia,
        stock: sx.ton.ton, stockSource: sx.ton.nguon, category: { id: sx.nganh.id, path: sx.nganh.duong },
        brand: { id: sx.brand.id, name: sx.brand.ten, noBrand: sx.brand.noBrand }, package: sx.goi, images: sx.anh,
        attributes: { ...sx.tt.thuong, ...sx.tt.sku }, args,
        economics: {
            marginRate: dk.bienPct / 100, profit: dk.loiNhuan, floor: sx.kq.giaSan, suggested: sx.kq.hopLe ? sx.kq.giaDeXuat : null, cost: Number(sx.p.costPrice) || 0,
            fee: tomTatMauPhi(sx.mauPhi),
            ...(sx.kq.thamSo.phiAffiliatePct > 0 ? { affiliateProfit: xau.loiNhuan, affiliateMarginRate: xau.bienPct / 100 } : {}),
            ...(sx.polH.laiRieng ? { marginRule: sx.polH.laiRieng } : {}),
        },
        ...(sx.feeWarning ? { feeWarning: sx.feeWarning } : {}),
        ...(vua.cat ? {
            descriptionCut: { kept: vua.moTa.length, original: sx.moTa.length },
            urlWarning: `Mô tả cắt còn ${vua.moTa.length}/${sx.moTa.length} ký tự — đường gửi lên Lazada (qua máy trung chuyển) giới hạn độ dài yêu cầu. Bổ sung mô tả đầy đủ trên Lazada Seller Center sau khi đăng nếu cần.`,
        } : {}),
        ...(canhBao.length ? { warnings: canhBao } : {}),
        payloadPreview: vua.payload,
        ...(b?.reason && String(b.reason).trim() ? { reason: String(b.reason).trim().slice(0, 300) } : {}),
    }, khoa, ctx.nguoi, now, 'draft', 'listing'))
}

/** Lần đăng KHÔNG RÕ kết quả (đã gửi CreateProduct, không biết Lazada nhận chưa) ⇒ kế hoạch 'uncertain'. */
class LoiKhongRoDangLazada extends Error { }

/** Lỗi của lời gọi CreateProduct mà CHẮC CHẮN chưa tạo gì: chưa gửi (quá dài, ngắt mạch máy trung chuyển), Lazada TRẢ LỜI từ chối
 *  (có mã lỗi), HTTP 4xx. Còn lại (mất kết nối, quá hạn, HTTP 5xx, phản hồi không phải của Lazada) ⇒ KHÔNG RÕ. */
export function loiDangChacChuaTao(e: any): boolean {
    if (e instanceof LoiChuaGuiLazada || e instanceof ToolError || e?.chuaGui === true || e?.ngatMachProxy === true) return true
    const m = String(e?.message || e || '')
    if (/^Lazada (product\/create|từ chối kênh):/.test(m)) return true
    const h = /^HTTP (\d{3})\b/.exec(m)
    return !!h && Number(h[1]) >= 400 && Number(h[1]) < 500
}

/** THỰC THI kế hoạch đăng: soát LẠI từ đầu (giá đã duyệt so giá sàn hiện tại) → chuyển ảnh → CreateProduct MỘT lần → lưu mã mới
 *  vào danh mục (nối mã kho) → nhật ký 'listing' (một lượt ghi). Ảnh hỏng một phần ⇒ đăng với ảnh còn lại + ghi chú; hỏng hết ⇒
 *  không đăng. */
async function thucThiDangLazada(ctx: NgCanhLazada, plan: KeHoachLazada, pol: ChinhSachLazada, ch: any, tuDong: boolean): Promise<KeHoachLazada> {
    const d = plan.data || {}
    const a = d.args || {}
    const nkPayload = { sku: d.sku, price: d.price, categoryId: a.categoryId, brandId: a.brandId || null }
    let status = 'succeeded', result: any = null
    try {
        const fb = await dichVu(ctx, ch)
        if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
        if (typeof fb.taoSanPham !== 'function' || typeof fb.chuyenAnh !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ đăng sản phẩm Lazada.')
        const sx = await soatDangLazada(ctx, ch, pol, fb, a, { giaDat: Number(d.price), boQua: plan.id })
        // máy tự chạy + phí chưa đủ tin ⇒ không tự đăng (người duyệt thì được — kế hoạch đã ghi cảnh báo)
        if (tuDong && sx.feeWarning) throw new ToolError(`Không tự đăng: ${sx.feeWarning}`)
        const anhLaz: string[] = [], loiAnh: string[] = []
        for (const url of sx.anh) {
            try { anhLaz.push(await fb.chuyenAnh(url)) } catch (e: any) {
                if (laLoiTokenLazada(e)) throw e
                loiAnh.push(`…${url.slice(-40)}: ${String(e?.message || e).slice(0, 160)}`)
            }
        }
        if (!anhLaz.length) throw new ToolError(`Không chuyển được ảnh nào sang kho ảnh Lazada — chưa đăng: ${loiAnh.join(' | ')}`)
        const vua = vuaUrlDangLazada(sx, anhLaz)
        let tao: Awaited<ReturnType<NonNullable<DichVuLazada['taoSanPham']>>>
        try {
            tao = await fb.taoSanPham(vua.payload)
        } catch (e: any) {
            if (loiDangChacChuaTao(e)) throw e
            throw new LoiKhongRoDangLazada(`KHÔNG RÕ Lazada đã tạo sản phẩm ${sx.sellerSku} chưa (${String(e?.message || e).slice(0, 200)}). ĐỪNG đăng lại ngay: bấm Đồng bộ sản phẩm ở Kênh bán online rồi kiểm ${sx.sellerSku} trên Lazada Seller Center trước.`)
        }
        if (!tao.itemId) throw new LoiKhongRoDangLazada(`Lazada báo đăng xong nhưng không trả mã sản phẩm cho ${sx.sellerSku} — kiểm trên Lazada Seller Center trước khi đăng lại.`)
        const skuDau = tao.skus.find(s => s.sellerSku.toLowerCase() === sx.sellerSku.toLowerCase()) || tao.skus[0]
        await ctx.prisma.onlineProduct.upsert({
            where: { channelId_platformProductId: { channelId: ch.id, platformProductId: tao.itemId } },
            create: {
                channelId: ch.id, platform: 'lazada', platformProductId: tao.itemId, name: sx.ten, sku: sx.sellerSku, price: sx.gia, stock: sx.ton.ton,
                status: LazadaService.trangThaiMa(tao.trangThai), imageUrl: anhLaz[0], categoryId: sx.nganh.id, categoryName: sx.nganh.duong,
                localProductId: sx.p.id, syncedAt: new Date(),
            },
            update: { name: sx.ten, sku: sx.sellerSku, price: sx.gia, stock: sx.ton.ton, localProductId: sx.p.id, categoryId: sx.nganh.id, syncedAt: new Date() },
        }).catch((e: any) => console.error(`[LazadaPilot] đăng ${sx.sellerSku} xong (mã ${tao.itemId}) nhưng ghi danh mục hỏng — bấm Đồng bộ sản phẩm:`, e?.message || e))
        xoaBoNhoDocLazada(ctx.prisma)
        console.log(`[LazadaPilot] ĐĂNG ${sx.sellerSku} → ${ch.name} mã ${tao.itemId} giá ${sx.gia} (${tao.trangThai || '?'})`)
        result = {
            item_id: tao.itemId, sku_id: skuDau?.skuId || null, seller_sku: skuDau?.sellerSku || sx.sellerSku, item_status: tao.trangThai || null,
            price: sx.gia, stock: sx.ton.ton, images: anhLaz.length,
            message: `Đã đăng ${sx.sellerSku} lên Lazada — mã ${tao.itemId}${tao.trangThai ? `, trạng thái ${tao.trangThai}` : ''}`
                + `${/pending/i.test(tao.trangThai) ? ' (Lazada duyệt nội dung, thường trong 24 giờ, rồi mới hiện cho khách)' : ''}.`,
            ...(loiAnh.length ? { imageWarning: `${loiAnh.length} ảnh không chuyển được — đăng với ${anhLaz.length} ảnh: ${loiAnh.join(' | ')}` } : {}),
            ...(vua.cat ? { descriptionCut: { kept: vua.moTa.length, original: sx.moTa.length } } : {}),
        }
        await ctx.kho.ghiNhatKy({ action: 'listing', status, planId: plan.id, payload: nkPayload, response: result })
            .catch((e: any) => console.error(`[LazadaPilot] ghi nhật ký đăng ${plan.id} hỏng (không vào trần ghi / ngày):`, e?.message || e))
    } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 800)
        status = e instanceof LoiKhongRoDangLazada ? 'uncertain' : 'failed'
        result = { message: msg }
        if (laLoiTokenLazada(e)) { result.loiToken = true; result.lyDoToken = e instanceof LoiTokenLazada ? e.lyDo : msg.slice(0, 300) }
        await ctx.kho.ghiNhatKy({ action: 'listing', status, planId: plan.id, payload: nkPayload, response: result })
            .catch((e2: any) => console.error(`[LazadaPilot] ghi nhật ký đăng ${plan.id} hỏng:`, e2?.message || e2))
        if (!(e instanceof ToolError) && status !== 'uncertain') console.error(`[LazadaPilot] đăng ${plan.id} lỗi:`, e?.message || e)
    }
    await ctx.kho.capNhatKeHoach(plan.id, status, result)
    return (await ctx.kho.layKeHoach(plan.id)) || { ...plan, status, result }
}

/**
 * Dữ liệu cho form «Đăng lên Lazada» của MỘT mặt hàng kho — CHỈ ĐỌC: tên / mô tả / ảnh / tồn / giá vốn; hồ sơ đăng áp được; ngành
 * gợi ý (hồ sơ, Lazada gợi ý theo tên + ảnh — đường tiếng Anh đổi sang cây tiếng Việt —, ngành gian đang dùng, tìm theo từ khoá) kèm
 * GIÁ theo phí của từng ngành; thương hiệu gợi ý + tình trạng danh bạ; lý do chưa đăng được (nếu có).
 */
export async function tuyChonDangLazada(ctx: NgCanhLazada, b: { sku?: any; keyword?: any }): Promise<any> {
    const now = luc(ctx)
    const { cfg, ch } = await canGian(ctx)
    const p = await timHangKho(ctx.prisma, String(b?.sku || ''))
    const fb = await dichVu(ctx, ch)
    const chan: string[] = []
    const khongDuoc = lyDoKhongDangDuoc(p)
    if (khongDuoc) chan.push(khongDuoc)
    const daCo = await listingDaCo(ctx.prisma, ch.id, p)
    if (daCo) chan.push(`ĐÃ CÓ trên gian (mã Lazada ${daCo.platformProductId}) — đổi giá thay vì đăng lại.`)
    const trungKh = await lyDoDangTrungLazada(ctx, p.sku, now, { chanNhap: true })
    if (trungKh) chan.push(trungKh)
    const giaVon = Number(p.costPrice) || 0
    if (!(giaVon > 0)) chan.push('Mã kho chưa có giá vốn — không tính được giá đăng.')
    let ton = { ton: 0, nguon: '' }
    try { ton = await tonBanDuoc(ctx.prisma, p) } catch (e: any) { chan.push(`Không đọc được tồn bán được: ${String(e?.message || e).slice(0, 160)}`) }
    if (ton.nguon && ton.ton <= 0) chan.push(`Hết hàng (${ton.nguon}).`)
    const anh = thuTuAnh(p.images || []).filter(u => !laDiaChiNoiBo(u)).slice(0, ANH_TOI_DA_LAZADA)
    if (!anh.length) chan.push('Chưa có ảnh — tải ảnh ở Thông tin sản phẩm (kengi.vn/dashboard-product-info).')
    let ban: BanDocLazada | null = null, readError: string | undefined
    try { ban = await docSanLazada(ctx, ch, fb, TUOI_DOC_TRANG_MS) } catch (e: any) {
        readError = laLoiTokenLazada(e) ? cauUyQuyenLaiLazada(ch.name, String(e?.message || e)) : `Không đọc được sản phẩm trên Lazada: ${String(e?.message || e).slice(0, 200)}`
    }
    const trungSong = ban ? [...ban.theoMa.values()].flat().find(s => !!s.sellerSku && s.sellerSku.toLowerCase() === String(p.sku || '').toLowerCase()) : null
    if (trungSong) chan.push(`SellerSku ${p.sku} ĐÃ CÓ trên Lazada (mã ${trungSong.itemId}) — bấm Đồng bộ sản phẩm ở Kênh bán online để nối.`)
    const hoSo = timHoSoLazada(cfg.profiles, p.sku, p.category?.name)

    // ngành: hồ sơ → Lazada gợi ý → ngành gian đang dùng → tìm theo từ khoá; chỉ ngành LÁ có trong cây tiếng Việt
    let cay: NganhLazada[] = [], loiNganh: string | undefined
    if (typeof fb.docCayNganh === 'function') {
        try { cay = await fb.docCayNganh(now) } catch (e: any) { loiNganh = `Không đọc được cây ngành Lazada: ${String(e?.message || e).slice(0, 200)}` }
    } else loiNganh = 'Máy chủ chưa hỗ trợ đọc ngành Lazada.'
    const theoId = new Map(cay.map(n => [n.id, n]))
    const nganh = new Map<string, { id: string; path: string; source: string }>()
    const them = (id: any, nguon: string) => {
        const n = theoId.get(String(id ?? ''))
        if (n && n.la && !nganh.has(n.id)) nganh.set(n.id, { id: n.id, path: n.duong, source: nguon })
    }
    if (hoSo) them(hoSo.categoryId, 'profile')
    if (cay.length && typeof fb.goiYNganh === 'function') {
        try { for (const g of await fb.goiYNganh(String(b?.keyword || p.name), anh[0] || null)) them(g.id, 'suggest') } catch (e: any) {
            loiNganh = `Lazada không gợi ý được ngành: ${String(e?.message || e).slice(0, 200)}`
        }
    }
    const dsNganhGian: any[] = await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id }, select: { categoryId: true }, take: 2000 }).catch(() => [])
    const demNganh = new Map<string, number>()
    for (const l of dsNganhGian) { const k = String(l.categoryId ?? '').trim(); if (k) demNganh.set(k, (demNganh.get(k) || 0) + 1) }
    for (const [id] of [...demNganh].sort((x, y) => y[1] - x[1]).slice(0, 8)) them(id, 'shop')
    if (String(b?.keyword || '').trim()) for (const c of (await timNganhLazada(ctx, { keyword: b.keyword })).categories) them(c.id, 'search')

    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    const polH = polCua(cfg.policy, khoaHangKho(p, p.sku))
    const giaTheo = (mp: MauPhi) => {
        const ts = thamSoTinh(polH, giaVon, mp)
        return { ...giaUi(tinhGiaDeXuat(ts), ts, mp), fee: tomTatMauPhi(mp, bang) }
    }
    return {
        sku: p.sku, productId: p.id, title: String(p.name || '').replace(/[<>]/g, ' ').replace(/\s+/g, ' ').trim(),
        description: chuThuanMoTa(p.description), category: p.category?.name || null,
        stock: ton.ton, stockSource: ton.nguon || null, costPrice: giaVon || null, images: anh,
        imageGuide: goiYAnh({ ten: p.name, nhomHang: p.category?.name ?? null, nhomCha: [p.category?.parent?.name, p.category?.parent?.parent?.name], soAnh: Array.isArray(p.images) ? p.images.length : 0, san: 'lazada' }),
        profile: hoSo,
        categories: [...nganh.values()].map(n => ({ ...n, pricing: giaTheo(bang.chon(n.id)) })),
        ...(loiNganh ? { categoryError: loiNganh } : {}),
        pricing: giaTheo(bang.toanGian),
        ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
        brand: { suggestions: await thuongHieuGoiYLazada(ctx, ban), directory: await docTinhTrangDanhBa(ctx) },
        blocked: chan.length ? chan : null,
        ...(readError ? { readError } : {}),
        limits: { titleMax: TEN_TOI_DA_LAZADA, imagesMax: ANH_TOI_DA_LAZADA, weightMaxGram: CAN_TOI_DA_GRAM, sidesMaxCm: TONG_CANH_TOI_DA_CM },
    }
}

/** Thuộc tính BẮT BUỘC người phải điền của MỘT ngành (bỏ thuộc tính hệ thống tự điền) — CHỈ ĐỌC. Lựa chọn: `value` = en_name (gửi
 *  Lazada), `label` = tên tiếng Việt. Ngành không phải lá / bắt buộc thuộc tính dạng ảnh ⇒ `blocked`. */
export async function thuocTinhNganhLazada(ctx: NgCanhLazada, b: { categoryId?: any }): Promise<any> {
    const now = luc(ctx)
    const { ch } = await canGian(ctx)
    const id = String(b?.categoryId ?? '').trim()
    if (!/^\d+$/.test(id)) throw new ToolError('Chọn ngành hàng Lazada')
    const fb = await dichVu(ctx, ch)
    if (typeof fb.docThuocTinhNganh !== 'function') throw new ToolError('Máy chủ chưa hỗ trợ đọc thuộc tính ngành Lazada.')
    let nut: NganhLazada | undefined
    if (typeof fb.docCayNganh === 'function') { try { nut = (await fb.docCayNganh(now)).find(n => n.id === id) } catch { /* không có đường ngành thì thôi */ } }
    const ds = await fb.docThuocTinhNganh(id, now)
    const canHoi = ds.filter(t => t.batBuoc && !laThuocTinhHeThongLazada(t.ten))
    const anh = canHoi.filter(laKieuAnh)
    const chan = nut && !nut.la ? 'Không phải ngành cấp cuối — Lazada chỉ nhận ngành cấp cuối (4134).'
        : anh.length ? `Ngành này bắt buộc ${anh.map(t => `«${t.nhan}»`).join(', ')} dạng ảnh — Kengi chưa gửi được loại này; chọn ngành khác hoặc đăng tay trên Lazada Seller Center.` : null
    return {
        categoryId: id, ...(nut ? { path: nut.duong, leaf: nut.la } : {}),
        attributes: canHoi.filter(t => !laKieuAnh(t)).map(t => ({
            name: t.ten, label: t.nhan, type: t.loai, input: t.kieuNhap, saleProp: t.laPhanLoai,
            options: t.luaChon.map(o => ({ value: o.tenEn || o.ten, label: o.ten || o.tenEn })),
            ...(t.donVi ? { units: t.donVi } : {}),
        })),
        ...(chan ? { blocked: chan } : {}),
    }
}

/** Tìm ngành LÁ trong cây ngành Lazada VN theo từ khoá (không cần dấu, mọi từ đều có trong đường ngành) — tối đa 25, CHỈ ĐỌC. */
export async function timNganhLazada(ctx: NgCanhLazada, b: { keyword?: any }): Promise<{ categories: { id: string; path: string; leaf: true }[]; categoryError?: string }> {
    const tk = boDauLazada(String(b?.keyword ?? '').trim()).replace(/\s+/g, ' ').slice(0, 80)
    if (tk.length < 2) return { categories: [] }
    const { ch } = await canGian(ctx)
    const fb = await dichVu(ctx, ch)
    if (typeof fb.docCayNganh !== 'function') return { categories: [], categoryError: 'Máy chủ chưa hỗ trợ đọc ngành Lazada.' }
    try {
        const tu = tk.split(' ').filter(Boolean)
        const ra = (await fb.docCayNganh(luc(ctx))).filter(n => n.la)
            .map(n => ({ n, k: boDauLazada(n.duong), kt: boDauLazada(n.ten) }))
            .filter(x => tu.every(w => x.k.includes(w)))
            .sort((x, y) => Number(y.kt.includes(tk)) - Number(x.kt.includes(tk)) || x.n.duong.length - y.n.duong.length)
            .slice(0, 25)
            .map(x => ({ id: x.n.id, path: x.n.duong, leaf: true as const }))
        return { categories: ra }
    } catch (e: any) {
        return { categories: [], categoryError: `Không đọc được cây ngành Lazada: ${String(e?.message || e).slice(0, 200)}` }
    }
}

/** Ảnh cần chụp cho MỘT mặt hàng kho (lib/goiYAnhSanPham, bản Lazada: tối đa 8 ảnh, lời dặn không nhắc Shopee) — đọc thuần, không
 *  gọi Lazada. Kengi gửi 8 ảnh đầu (ảnh chính trước). */
export async function goiYAnhChoSkuLazada(ctx: NgCanhLazada, b: { sku?: any }): Promise<any> {
    const p = await timHangKho(ctx.prisma, String(b?.sku || ''))
    return {
        sku: p.sku, productId: p.id, ten: p.name,
        ...goiYAnh({ ten: p.name, nhomHang: p.category?.name ?? null, nhomCha: [p.category?.parent?.name, p.category?.parent?.parent?.name], soAnh: Array.isArray(p.images) ? p.images.length : 0, san: 'lazada' }),
    }
}

// ─── Chu kỳ ─────────────────────────────────────────────────────────────────────

/** Nháp CHỜ NGƯỜI DUYỆT mới tối đa mỗi chu kỳ — nháp không ăn trần đổi giá. */
const TRAN_NHAP_MOI_CHU_KY = 20
const HAN_NHAP_MS = 3 * 86400_000
const KET_THUC_THI_MS = 3600_000
const TUOI_DANH_MUC_MS = 2 * 3600_000

/**
 * Kế hoạch còn mở: 'running' quá 1 giờ ⇒ 'uncertain' (máy chết giữa lượt ghi — báo chủ shop kiểm Seller Center); nháp máy lập quá
 * 3 ngày, hoặc nháp của lượt Xem trước khi đã sang Tự động ⇒ huỷ. Trả KHOÁ SKU:
 *  - `gia`: đang có nháp (giá HAY khuyến mãi) chờ duyệt / người vừa huỷ kế hoạch GIÁ (14 ngày) ⇒ chu kỳ không đổi giá gốc SKU đó
 *    (đổi giá gốc lúc kế hoạch khuyến mãi chờ duyệt là làm hỏng kế hoạch đó — thực thi so lại giá gốc);
 *  - `km`: đang có kế hoạch khuyến mãi mở / người vừa huỷ kế hoạch KHUYẾN MÃI (14 ngày) ⇒ chu kỳ không lập lại nháp nâng giá KM.
 *  Người huỷ kế hoạch khuyến mãi KHÔNG chặn đổi giá gốc (và ngược lại) — hai việc khác nhau.
 *  - `dang`: MÃ KHO (chữ thường) có kế hoạch ĐĂNG SẢN PHẨM (kind 'listing') đang chờ duyệt / đang chạy / đã đăng / không rõ, hoặc
 *    người vừa huỷ (14 ngày) ⇒ chu kỳ không lập lại kế hoạch đăng mã đó. Đăng HỎNG (Lazada từ chối) thì không chặn — lượt sau thử lại.
 */
async function donKeHoachMoLazada(ctx: NgCanhLazada, tuDong: boolean, results: any[], now: number): Promise<{ gia: Set<string>; km: Set<string>; dang: Set<string> }> {
    const gia = new Set<string>(), km = new Set<string>(), dang = new Set<string>()
    let soHuy = 0
    for (const k of await ctx.kho.dsKeHoachTu(now - 30 * 86400_000)) {
        // combo: chu kỳ không lập / ghi combo — chỉ đánh dấu lượt tạo / dừng combo kẹt giữa chừng là KHÔNG RÕ (giữ giá SKU combo do
        // skuTrongComboLazada lo: kế hoạch 'uncertain' vẫn giữ)
        if (k.kind === 'combo') {
            if (k.status === 'running' && now - k.updatedAt > KET_THUC_THI_MS) {
                const ten = String(k.data?.name || '')
                const message = k.data?.op === 'ket-thuc'
                    ? `Lượt dừng combo «${ten}» dừng giữa chừng (máy chủ khởi động lại?) — KHÔNG RÕ Lazada đã dừng combo chưa. Kiểm trên Lazada Seller Center → Khuyến mãi → Flexi Combo.`
                    : `Lượt tạo combo «${ten}» dừng giữa chừng (máy chủ khởi động lại?) — KHÔNG RÕ Lazada đã tạo combo chưa. Kiểm trên Lazada Seller Center → Khuyến mãi → Flexi Combo trước khi lập lại.`
                await ctx.kho.capNhatKeHoach(k.id, 'uncertain', { message })
                results.push({ action: 'combo', status: 'uncertain', sku: ten, planId: k.id, canNguoi: true, message })
            }
            continue
        }
        if (k.kind === 'listing') {
            const ma = String(k.data?.sku ?? '').trim().toLowerCase()
            if (k.status === 'cancelled') {
                if (!k.result?.tuHuy && now - k.updatedAt < 14 * 86400_000 && ma) dang.add(ma)
                continue
            }
            if (k.status === 'running' && now - k.updatedAt > KET_THUC_THI_MS) {
                const message = `Lượt đăng ${k.data?.sku || ''} dừng giữa chừng (máy chủ khởi động lại?) — KHÔNG RÕ Lazada đã tạo sản phẩm chưa. Bấm Đồng bộ sản phẩm ở Kênh bán online rồi kiểm trên Lazada Seller Center trước khi đăng lại.`
                await ctx.kho.capNhatKeHoach(k.id, 'uncertain', { message })
                results.push({ action: 'listing', status: 'uncertain', sku: k.data?.sku, planId: k.id, canNguoi: true, message })
                if (ma) dang.add(ma)
                continue
            }
            if (k.status === 'running' || k.status === 'succeeded' || k.status === 'uncertain') { if (ma) dang.add(ma); continue }
            if (k.status !== 'draft') continue   // 'failed' ⇒ lượt sau được thử lại (khoá chu kỳ theo NGÀY nên hôm sau)
            if (String(k.idempotencyKey || '').startsWith('cycle:')) {
                const quaHan = now - k.createdAt > HAN_NHAP_MS
                // nháp đăng chờ người (phí chưa đủ tin) giữ tới hạn 3 ngày; nháp của lượt Xem trước / chưa kịp ghi thì Tự động lập lại
                if (quaHan || (tuDong && !k.data?.feeWarning)) {
                    if (await ctx.kho.huyKeHoach(k.id)) {
                        const lyDo = quaHan ? 'Nháp đăng máy lập quá 3 ngày chưa duyệt — tự huỷ.'
                            : String(k.idempotencyKey).startsWith('cycle:xem:') ? 'Nháp đăng của lượt Xem trước — chế độ Tự động lập lại theo số liệu hiện tại.'
                                : 'Nháp đăng máy lập chưa kịp ghi (hết lượt ghi hôm nay / lượt trước dừng giữa chừng) — tự huỷ, lập lại theo số liệu hiện tại.'
                        await ctx.kho.capNhatKeHoach(k.id, 'cancelled', { tuHuy: true, message: lyDo })
                        soHuy++
                    }
                    continue
                }
            }
            if (ma) dang.add(ma)
            continue
        }
        const laKm = k.kind === 'promo'
        const khoas: string[] = laKm
            ? (Array.isArray(k.data?.lines) ? k.data.lines : []).map((d: any) => String(d?.khoa ?? '')).filter(Boolean)
            : k.data?.khoa ? [String(k.data.khoa)] : []
        // người huỷ (14 ngày) ⇒ né; máy tự huỷ (quá hạn / Xem trước) thì lượt sau được lập lại
        if (k.status === 'cancelled') {
            if (!k.result?.tuHuy && now - k.updatedAt < 14 * 86400_000) for (const x of khoas) (laKm ? km : gia).add(x)
            continue
        }
        if (k.status === 'running') {
            if (now - k.updatedAt > KET_THUC_THI_MS) {
                const message = `Lượt thực thi dừng giữa chừng (máy chủ khởi động lại?) — không rõ Lazada đã nhận ${laKm ? 'giá khuyến mãi' : 'giá mới'} chưa. Kiểm trên Lazada Seller Center rồi lập lại nếu cần.`
                await ctx.kho.capNhatKeHoach(k.id, 'uncertain', { message })
                results.push({ action: laKm ? 'promo' : 'price', status: 'uncertain', sku: laKm ? k.data?.name : k.data?.sku || k.data?.itemId, planId: k.id, message })
            } else if (laKm) for (const x of khoas) { gia.add(x); km.add(x) }
            continue
        }
        if (k.status !== 'draft') continue
        if (String(k.idempotencyKey || '').startsWith('cycle:')) {
            const quaHan = now - k.createdAt > HAN_NHAP_MS
            // nháp khuyến mãi máy lập (nâng giá KM dưới sàn) LUÔN chờ người — Tự động cũng không tự ghi khuyến mãi; nháp HẠ giá chờ
            // người (phí chưa đủ tin) — máy không tự huỷ, người duyệt / huỷ / hết 3 ngày
            const canDuyet = laKm || (!!k.data?.feeWarning && !(Number(k.data?.price) > Number(k.data?.snapshot?.price)))
            if (quaHan || (tuDong && !canDuyet)) {
                if (await ctx.kho.huyKeHoach(k.id)) {
                    const lyDo = quaHan ? 'Nháp máy lập quá 3 ngày chưa duyệt — tự huỷ.'
                        : String(k.idempotencyKey).startsWith('cycle:xem:') ? 'Nháp của lượt Xem trước — chế độ Tự động lập lại theo giá hiện tại.'
                            : 'Nháp máy lập chưa kịp ghi (hết lượt ghi hôm nay / lượt trước dừng giữa chừng) — tự huỷ, lập lại theo giá hiện tại.'
                    await ctx.kho.capNhatKeHoach(k.id, 'cancelled', { tuHuy: true, message: lyDo })
                    soHuy++
                }
                continue
            }
        }
        for (const x of khoas) { gia.add(x); if (laKm) km.add(x) }
    }
    if (soHuy) results.push({ action: 'plan', status: 'skipped', message: `Huỷ ${soHuy} nháp cũ của máy (quá 3 ngày chưa duyệt / còn từ lượt Xem trước / chưa kịp ghi).` })
    return { gia, km, dang }
}

/** Danh mục cũ hơn 2 giờ ⇒ đồng bộ lại (cùng đường ghi với nút "Đồng bộ": upsert theo kênh + mã, không xoá, giữ mã kho đã nối).
 *  Lazada trả luôn ngành (primary_category) nên khỏi bước hỏi ngành từng mã như TikTok. Dịch vụ không có fetchProducts ⇒ bỏ qua. */
async function lamMoiDanhMucLazada(ctx: NgCanhLazada, ch: any, now: number, baoToken: (lyDo: string, e?: any) => void): Promise<any | null> {
    const moi = await ctx.prisma.onlineProduct.findFirst({ where: { channelId: ch.id, syncedAt: { not: null } }, orderBy: { syncedAt: 'desc' }, select: { syncedAt: true } }).catch(() => null)
    const t = moi?.syncedAt ? new Date(moi.syncedAt).getTime() : 0
    if (now - t < TUOI_DANH_MUC_MS) return null
    try {
        const fb = await dichVu(ctx, ch)
        if (typeof fb.fetchProducts !== 'function') return null
        const { products } = await fb.fetchProducts()
        if (!products?.length) return { action: 'catalog', status: 'failed', message: 'Lazada trả danh mục rỗng — giữ bản cũ (kiểm uỷ quyền API của gian).' }
        const n = await luuDanhMucSan(ctx.prisma, ch, products)
        return { action: 'catalog', status: 'succeeded', message: `Đồng bộ lại ${n} mã từ Lazada (bản trước: ${t ? new Date(t + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : 'chưa có'}).` }
    } catch (e: any) {
        if (laLoiTokenLazada(e)) { baoToken(String(e?.message || e), e); return null }
        return { action: 'catalog', status: 'failed', message: `Không đồng bộ được danh mục từ Lazada: ${String(e?.message || e).slice(0, 200)}` }
    }
}

/**
 * Bước ĐĂNG MỚI của chu kỳ (chủ shop bật «Tự đăng hàng mới» — mặc định TẮT). CHỈ hàng kho có HỒ SƠ ĐĂNG (ngành + gói hàng + thuộc
 * tính + thương hiệu chủ shop khai theo nhóm hàng / mã): không đoán ngành, không đoán cân nặng. Ứng viên = còn tồn, có giá vốn, có ảnh,
 * chưa có trên gian (danh mục đã đồng bộ + SellerSku đọc THẲNG từ Lazada), không có kế hoạch đăng đang mở (`moDang`). Mỗi chu kỳ tối
 * đa maxPublishPerCycle; Tự động + phí chưa đủ tin ⇒ nháp CHỜ NGƯỜI DUYỆT (máy không tự đăng); Xem trước ⇒ nháp. Mỗi lần đăng MỘT
 * lượt ghi (thucThiLazada soát lại từ đầu trước khi gửi).
 */
async function buocDangMoiLazada(ctx: NgCanhLazada, o: {
    ch: any; cfg: CauHinhLazada; tuDong: boolean; moDang: Set<string>; now: number; results: any[]
    tokenHong: () => boolean; baoToken: (lyDo: string, e?: any) => void
}): Promise<void> {
    const { ch, cfg, tuDong, moDang, now, results, tokenHong, baoToken } = o
    const pol = cfg.policy
    if (tokenHong()) { results.push({ action: 'listing', status: 'skipped', message: 'Không đăng mới lượt này — token Lazada của gian cần uỷ quyền lại (xem dòng token).' }); return }
    if (!(pol.maxPublishPerCycle > 0)) { results.push({ action: 'listing', status: 'skipped', message: 'Tự đăng hàng mới đang bật nhưng «Đăng mới tối đa mỗi chu kỳ» = 0 — không đăng mặt hàng nào.' }); return }
    // SellerSku đang có trên Lazada (đọc thẳng) — mã chưa đồng bộ về danh mục, hay SKU phân loại của mã khác, cũng không bị đăng trùng
    let ban: BanDocLazada
    try { ban = await docSanLazada(ctx, ch, await dichVu(ctx, ch), TUOI_DOC_THUC_THI_MS) } catch (e: any) {
        if (laLoiTokenLazada(e)) baoToken(String(e?.message || e), e)
        else results.push({ action: 'listing', status: 'failed', message: `Không đọc được danh sách sản phẩm trên Lazada để soát trùng — chu kỳ không đăng mặt hàng nào (${String(e?.message || e).slice(0, 200)}).` })
        return
    }
    const daCoSong = new Set<string>()
    for (const ds of ban.theoMa.values()) for (const s of ds) if (s.sellerSku) daCoSong.add(s.sellerSku.trim().toLowerCase())
    const ma = (u: { sku?: any }) => String(u.sku ?? '').trim().toLowerCase()
    const uv = await timUngVien(ctx.prisma, ch.id, { lim: 100, chiDuDieuKien: true })
    const conLai = uv.ungVien.filter(u => !daCoSong.has(ma(u)))
    const coHoSo = conLai.map(u => ({ u, hs: timHoSoLazada(cfg.profiles, u.sku, u.nhomHang) })).filter(x => !!x.hs) as { u: typeof conLai[number]; hs: HoSoDangLazada }[]
    const xet = coHoSo.filter(x => !moDang.has(ma(x.u)))
    const chuaHoSo = conLai.filter(u => !timHoSoLazada(cfg.profiles, u.sku, u.nhomHang))
    let daDang = 0, soNhapDang = 0, hetLuot = false, i = 0
    for (; i < xet.length; i++) {
        if (daDang >= pol.maxPublishPerCycle || tokenHong()) break
        const { u, hs } = xet[i]
        const nhan = `Theo hồ sơ ${hs.scope === 'sku' ? 'mã' : 'nhóm'} «${hs.key}»`
        try {
            let plan: any = await taoKeHoachDangLazada(ctx, {
                sku: u.sku, categoryId: hs.categoryId, categoryPath: hs.categoryPath, brandId: hs.brandId, brandName: hs.brandName,
                weightGram: hs.weightGram, lengthCm: hs.lengthCm, widthCm: hs.widthCm, heightCm: hs.heightCm, attributes: hs.attributes,
                idempotencyKey: `${tuDong ? 'cycle' : 'cycle:xem'}:listing:${ch.id}:${u.sku}:${ngayVN(now)}`,
            })
            if (plan.status !== 'draft') continue   // cùng khoá hôm nay đã đăng / hỏng / huỷ — đã báo ở lượt đó
            const choDuyet = tuDong ? (plan.data?.feeWarning as string | undefined) : undefined
            if (choDuyet) { if (soNhapDang >= TRAN_NHAP_MOI_CHU_KY) continue; soNhapDang++ } else daDang++
            if (tuDong && !choDuyet) plan = await thucThiLazada(ctx, plan.id, { tuDong: true })
            const kh = plan.plan || plan
            // Lazada báo token hỏng lúc đăng ⇒ MỘT dòng 'token' thay cho dòng đăng này, dừng ghi cả lượt
            if (kh.result?.loiToken) { baoToken(String(kh.result.lyDoToken || kh.result.message || '')); break }
            results.push({
                action: 'listing', status: kh.status, sku: u.sku, planId: kh.id,
                ...(choDuyet || kh.status === 'uncertain' || kh.status === 'failed' ? { canNguoi: true } : {}),
                message: `${nhan} · ngành ${hs.categoryPath || hs.categoryId} · giá ${vnd(Number(kh.data?.price) || 0)}`
                    + `${kh.result?.message ? ` — ${kh.result.message}` : ''}${choDuyet ? ` — CHỜ NGƯỜI DUYỆT: ${choDuyet}` : ''}`,
            })
        } catch (e: any) {
            if (e instanceof LoiHetLuotGhi) { hetLuot = true; break }
            if (laLoiTokenLazada(e)) { baoToken(String(e?.message || e), e); break }
            daDang++   // lỗi lập kế hoạch cũng tính một suất — chu kỳ không quay mãi trên mặt hàng hỏng
            results.push({ action: 'listing', status: 'failed', sku: u.sku, canNguoi: true, message: `${nhan}: ${String(e?.message || e).slice(0, 300)}` })
        }
    }
    const con = xet.length - i
    if (hetLuot) {
        const daGhi = await ctx.kho.demGhiTuLuc(dauNgayVN(now))
        results.push({ action: 'listing', status: 'skipped', message: `Đã hết lượt ghi hôm nay (${daGhi}/${pol.maxWritesPerDay} theo chính sách) — còn ${con} mặt hàng có hồ sơ để mai đăng.` })
    } else if (!tokenHong() && con > 0) {
        results.push({ action: 'listing', status: 'skipped', message: `Còn ${con} mặt hàng có hồ sơ chờ chu kỳ sau — mỗi chu kỳ đăng tối đa ${pol.maxPublishPerCycle}.` })
    }
    const dangMo = coHoSo.length - xet.length
    if (dangMo) results.push({ action: 'listing', status: 'skipped', message: `${dangMo} mặt hàng có hồ sơ đang có kế hoạch đăng (chờ duyệt / vừa đăng / không rõ kết quả / người vừa huỷ) — không lập thêm.` })
    if (chuaHoSo.length) {
        const theoNhom = new Map<string, number>()
        for (const u of chuaHoSo) { const n = u.nhomHang || '(không nhóm)'; theoNhom.set(n, (theoNhom.get(n) || 0) + 1) }
        results.push({
            action: 'listing', status: 'skipped', canNguoi: true,
            message: `${chuaHoSo.length}${uv.ungVien.length >= 100 ? '+' : ''} mặt hàng đủ điều kiện nhưng CHƯA CÓ HỒ SƠ ĐĂNG (ngành + gói hàng): `
                + `${[...theoNhom].sort((x, y) => y[1] - x[1]).slice(0, 8).map(([n, c]) => `${n} (${c})`).join(', ')}. Khai ở Lazada Pilot → Tự động hóa → Hồ sơ đăng hàng, `
                + 'hoặc bấm «Đăng lên Lazada» một mã rồi chọn lưu làm hồ sơ.',
        })
    }
    if (!uv.ungVien.length) results.push({ action: 'listing', status: 'unchanged', message: 'Không còn mặt hàng kho đủ điều kiện (còn tồn, có giá vốn, có ảnh) mà chưa có trên gian.' })
    else if (!conLai.length) results.push({ action: 'listing', status: 'unchanged', message: 'Mọi mặt hàng kho đủ điều kiện đều đã có SellerSku trên Lazada — bấm Đồng bộ sản phẩm ở Kênh bán online để nối mã.' })
}

export async function chayChuKyLazada(ctx0: NgCanhLazada): Promise<any> {
    // dịch vụ Lazada mở MỘT lần cho cả lượt — cả thực thi từng kế hoạch bên trong
    const ctx: NgCanhLazada = { ...ctx0, _dichVu: new Map() }
    const now = luc(ctx)
    const { cfg, ch } = await canGian(ctx)
    const pol = cfg.policy
    /* Trung tâm Pilot (05/12/2026): DỪNG KHẨN CẤP cả cửa hàng hoặc gian TẠM DỪNG (tay / cầu dao) ⇒ lượt này như Xem trước — đọc và
     * lập nháp, không ghi gì lên Lazada. Đọc trạng thái hỏng cũng vậy (an toàn trước). Lịch gặp gian tạm dừng thì bỏ hẳn lượt. */
    const may = await docTrangThaiMay(khoDoiCua(ctx), 'lazada', ch.id, ch.name)
    if (may.gian?.tamDung && ctx.nguoi === 'lich') {
        return { executionMode: cfg.executionMode, results: [{ action: 'cycle', status: 'skipped', message: `${may.chanMay} Lịch bỏ lượt này — bấm «Chạy lại» ở Trung tâm Pilot.` }] }
    }
    const tuDong = cfg.executionMode === 'auto' && !may.chanMay
    const results: any[] = []
    if (cfg.executionMode === 'auto' && may.chanMay) results.push({ action: 'cycle', status: 'skipped', message: `${may.chanMay} Lượt này chạy như Xem trước — chỉ lập nháp, không ghi lên Lazada.` })
    /* TOKEN HỎNG: làm mới token lúc mở dịch vụ hỏng, hoặc Lazada trả IllegalAccessToken / InvalidToken / AccessTokenExpire ⇒ MỘT
     * dòng action 'token' (lib/pilotBaoChuShop bắt: chủ shop được báo đúng việc — uỷ quyền lại) và KHÔNG ghi gì thêm lượt này. */
    let loiToken: string | null = null
    const baoToken = (lyDo: string, e?: any) => {
        if (loiToken) return
        loiToken = e instanceof LoiTokenLazada ? e.lyDo : lyDo
        results.push({ action: 'token', status: 'failed', canNguoi: true, message: cauUyQuyenLaiLazada(ch.name, loiToken) })
    }
    const { gia: moNhap, km: moKm, dang: moDang } = await donKeHoachMoLazada(ctx, tuDong, results, now)
    const fb0 = await dichVu(ctx, ch)
    if (fb0.loiLamMoiToken) baoToken(fb0.loiLamMoiToken)
    const danhMuc = loiToken ? null : await lamMoiDanhMucLazada(ctx, ch, now, baoToken)
    if (danhMuc) results.push(danhMuc)

    if (pol.automation.syncStock) {
        if (loiToken && tuDong) {
            results.push({ action: 'stock', status: 'skipped', message: 'Không đẩy tồn lượt này — token Lazada của gian cần uỷ quyền lại (xem dòng token).' })
        } else {
            // chạy thử trước — cầu dao (lib/dayTonLenSan.cauDaoTon, đếm trên toàn bộ listing) nhảy thì không đẩy
            const ton = await dayTonChuKy({ tuDong, san: 'Lazada', gian: ch.name, day: o => dayTon(ctx, ch.id, o), conLuot: () => conLuotGhi(ctx, pol), ghi: w => ctx.kho.ghiNhatKy(w) })
            results.push(ton)
            if (tuDong && (ton?.status === 'failed' || ton?.status === 'partial') && laLoiTokenLazada(ton?.message)) baoToken(String(ton.message))
        }
    }

    /* CHƯA BIẾT PHÍ sàn của gian (chưa đủ đơn để đo, chưa khai phí — KHÔNG mượn số đo gian khác) ⇒ không giá nào tính / ghi được:
     * MỘT dòng kèm đường khai phí, khỏi đọc Lazada vô ích. Đẩy tồn vẫn chạy. */
    const lamGia = pol.automation.reprice && pol.maxRepricePerCycle > 0
    const lamDang = pol.automation.publishNewProducts
    const bangPhiGian = lamGia || lamDang ? await docMauPhiTheoNganh(ctx.prisma, ch) : null
    const chuaBietPhi = !!bangPhiGian?.toanGian.chuaBiet && !bangPhiGian.theoNganh.size
    if (chuaBietPhi) {
        const viec = [lamGia && 'chưa đổi giá SKU nào', lamDang && 'chưa đăng mặt hàng mới nào'].filter(Boolean).join(', ')
        results.push({ action: 'cycle', status: 'skipped', canNguoi: true, message: dongChuKyChuaBietPhi(bangPhiGian!.toanGian.soDon, ch.name, viec) })
    }
    const bangPhi = lamGia ? bangPhiGian : null

    if (bangPhi && !chuaBietPhi && loiToken) {
        results.push({ action: 'price', status: 'skipped', message: 'Không đổi giá lượt này — token Lazada của gian cần uỷ quyền lại (xem dòng token).' })
    } else if (bangPhi && !chuaBietPhi) {
        /* Bước 1 — GIÁ SỐNG cả gian (1–2 lời gọi): quyết theo giá đang bán THẬT, không theo bản lưu. Đọc hỏng ⇒ không đổi giá SKU
         * nào, MỘT dòng lý do. Đọc không phải lệnh ghi ⇒ không ăn trần ghi / ngày (đọc cả khi hết lượt: còn phải soát mã dưới sàn). */
        let ban: BanDocLazada | null = null
        try { ban = await docSanLazada(ctx, ch, await dichVu(ctx, ch), 0) } catch (e: any) {
            if (laLoiTokenLazada(e)) baoToken(String(e?.message || e), e)
            else results.push({ action: 'price', status: 'failed', message: `Không đọc được giá đang bán trên Lazada — chu kỳ không đổi giá SKU nào (${String(e?.message || e).slice(0, 200)}).` })
        }
        if (ban) {
            const listing: any[] = await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id }, take: 2000 })
            const theoMa = new Map<string, any>(listing.map(l => [String(l.platformProductId), l]))
            let soChoDuyet = 0, soVuaDoi = 0, soChuaBietPhi = 0, soSkuBan = 0
            const bo = { chuaDongBo: 0, khongGia: 0, nguoiSua: 0, nguoiSuaDuoiSan: 0, khuyenMai: 0, combo: 0 }
            // combo Pilot còn hiệu lực giữ giá (khoá chéo): không HẠ giá gốc SKU trong combo; đọc hỏng ⇒ lượt này không hạ giá SKU nào
            const comboGiu = await skuTrongComboLazada(ctx, now).catch((e: any) => {
                console.error('[LazadaPilot] chu kỳ: đọc kế hoạch combo hỏng — lượt này không hạ giá SKU nào:', e?.message || e)
                return null
            })
            let denNguoiSua = 0
            const vdKm: string[] = [], duoiSanKm: string[] = []
            // giá khuyến mãi DƯỚI GIÁ SÀN còn nâng được (sàn < giá gốc) ⇒ nháp nâng lên sàn cho NGƯỜI duyệt (bước 4)
            const kmNang: { s: SkuSongLazada; gia: number; giaSan: number }[] = []
            // Bước 2 — lọc bằng dữ liệu trong hệ thống: SKU đang bán, mã đã đồng bộ, nháp chờ duyệt
            const dong: { l: any; s: SkuSongLazada }[] = []
            for (const [itemId, ds] of ban.theoMa) {
                for (const s of ds) {
                    if (!skuDangBanLazada(s)) continue   // mã / SKU chủ shop tắt trên Lazada — không phải việc của Pilot, khỏi báo mỗi lượt
                    soSkuBan++
                    const l = theoMa.get(itemId)
                    if (!l) { bo.chuaDongBo++; continue }
                    if (moNhap.has(s.khoa)) { soChoDuyet++; continue }
                    dong.push({ l, s })
                }
            }
            const von = await giaVonHangLoat(ctx.prisma, dong.map(d => ({ id: d.s.khoa, localProductId: laSkuDaiDien(d.l, d.s) ? d.l.localProductId ?? null : null, sku: d.s.sellerSku || null })))
            // đọc hỏng ⇒ null ⇒ luật bán chậm nghỉ lượt này (Map rỗng sẽ coi mọi SKU "14 ngày không bán" ⇒ hạ giá cả hàng bán chạy)
            const daBan = await soBan14Ngay(ctx.prisma, ch.id).catch((e: any) => {
                console.error('[LazadaPilot] chu kỳ: đọc số bán 14 ngày hỏng:', e?.message || e)
                return null
            })
            if (!daBan) results.push({ action: 'price', status: 'skipped', message: 'Không đọc được số đã bán 14 ngày — lượt này KHÔNG hạ giá hàng "bán chậm"; SKU dưới giá sàn / lãi dưới mục tiêu vẫn xét như thường.' })
            const daThucThi = await ctx.kho.dsKeHoachTheoTrangThai(['succeeded', 'uncertain'], now - CUA_SO_GIA_PILOT_MS)
            // máy đổi giá cùng SKU cách nhau ≥ 24 giờ tính từ lúc THỰC THI — trừ SKU đang dưới giá sàn
            const vuaDoi = new Set(daThucThi.filter(k => now - k.updatedAt < NGHI_DOI_GIA_MS).map(k => String(k.data?.khoa)))
            const giaPilot = giaPilotDaGhi(daThucThi)
            const deYen = await maDangDeYen(ctx, now)
            const uv: { l: any; s: SkuSongLazada; mauPhi: MauPhi; polH: ChinhSachLazada & { laiRieng?: LaiRieng }; giaSan: number; giaCu: number; quyet: { gia: number; lyDo: string }; uu: number }[] = []
            for (const { l, s } of dong) {
                const v = von.get(s.khoa)
                if (!v || !(v.giaVon > 0)) continue
                const mauPhi = bangPhi.chon(l.categoryId || s.nganh)   // phí ĐÚNG ngành
                // chưa biết phí (ngành chưa đo trong gian chưa khai phí) ⇒ quyetDinhGia sẽ im lặng "giữ nguyên" — đếm ra để nói
                if (mauPhi.chuaBiet) { soChuaBietPhi++; continue }
                const nhan = s.sellerSku || s.skuId
                const polH = polSku(pol, s, v)   // lãi riêng theo mã / nhóm hàng của SKU — mục tiêu, sàn, quyết định giá
                const ts = thamSoTinh(polH, v.giaVon, mauPhi)
                const kq = tinhGiaDeXuat(ts)
                /* GIÁ KHUYẾN MÃI (special_price đang / sắp chạy) ⇒ máy để yên GIÁ GỐC cả hai chiều. Giá KM dưới giá sàn ⇒ nháp NÂNG giá KM
                 * lên sàn cho người duyệt (máy không tự ghi khuyến mãi); sàn ≥ giá gốc (nâng KM không đủ) hoặc người vừa huỷ nháp đó
                 * (14 ngày) ⇒ chỉ báo chủ shop (dòng riêng, cần người). */
                if (s.giaKm > 0) {
                    bo.khuyenMai++
                    if (vdKm.length < 3) vdKm.push(`${nhan} ${vnd(giaKhachTra(s))}`)
                    if (kq.giaSan > 0 && s.giaKm < kq.giaSan) {
                        const giaNang = Math.ceil(kq.giaSan / polH.priceStep) * polH.priceStep
                        if (giaNang < s.giaGoc && !moKm.has(s.khoa)) kmNang.push({ s, gia: giaNang, giaSan: kq.giaSan })
                        else duoiSanKm.push(`${nhan} KM ${vnd(s.giaKm)} < sàn ${vnd(kq.giaSan)}${giaNang >= s.giaGoc ? ` (giá gốc ${vnd(s.giaGoc)} cũng không trên sàn)` : ''}`)
                    }
                    continue
                }
                if (!(s.giaGoc > 0) || (!s.skuId && !s.sellerSku)) { bo.khongGia++; continue }
                const giaCu = s.giaGoc
                const quyet = quyetDinhGia({
                    giaCu, ton: s.ton,
                    daBan14: daBan ? daBanCuaListing(daBan, { sku: s.sellerSku, localProductId: v.productId || (laSkuDaiDien(l, s) ? l.localProductId : null) }) : null,
                    kq, bienHienTaiPct: danhGiaGia(giaCu, ts).bienPct, pol: chuanHoaChinhSach(polH),
                })
                /* GIÁ NGƯỜI VỪA SỬA: giá gốc đang bán ≠ giá Pilot ghi lần cuối ⇒ người vừa sửa (Seller Center, nút Đẩy giá…) ⇒ máy để
                 * yên 7 ngày kể từ lúc PHÁT HIỆN — cả khi máy chưa định đổi SKU đó. SKU Pilot chưa ghi (30 ngày) thì xét như cũ. */
                const g = giaPilot.get(s.khoa)
                if (g && !g.gia.some(y => Math.abs(giaCu - y) < 1)) {
                    const khoa = `skip:nguoi-sua:${s.khoa}:${g.cuoi.id}:${Math.round(giaCu)}`
                    const giu = deYen.theoKhoa.get(khoa) || await ctx.kho.taoKeHoach(keHoachMoi(
                        { khoa: s.khoa, itemId: s.itemId, skuId: s.skuId || null, sku: nhan, name: s.ten, nguoiSua: { gia: giaCu, giaPilot: g.gia[0], planId: g.cuoi.id } },
                        khoa, ctx.nguoi, now, 'skipped')).catch(() => null)
                    // listing lưu giá SKU đại diện — trang hiện đúng giá đang bán
                    if (laSkuDaiDien(l, s) && Math.abs((Number(l.price) || 0) - giaCu) >= 1) await ctx.prisma.onlineProduct.update({ where: { id: l.id }, data: { price: giaCu } }).catch(() => { })
                    const den = giu ? giu.createdAt + GIU_GIA_NGUOI_SUA_MS : now + GIU_GIA_NGUOI_SUA_MS
                    if (den > now) {
                        if (quyet) { bo.nguoiSua++; denNguoiSua = Math.max(denNguoiSua, den); if (giaCu < kq.giaSan) bo.nguoiSuaDuoiSan++ }
                        continue
                    }
                }
                if (!quyet) continue
                if (quyet.gia < giaCu && (!comboGiu || comboGiu.has(s.khoa))) { bo.combo++; continue }
                const uu = giaCu < kq.giaSan ? 0 : quyet.gia > giaCu ? 1 : 2
                if (uu > 0 && vuaDoi.has(s.khoa)) { soVuaDoi++; continue }
                uv.push({ l, s, mauPhi, polH, giaSan: kq.giaSan, giaCu, quyet, uu })
            }
            // đang dưới giá sàn trước, rồi tăng, hạ giá sau cùng
            uv.sort((a, b) => a.uu - b.uu)

            /* Bước 3 — TRẦN GHI CÒN LẠI hôm nay, tính TRƯỚC vòng lặp, sau đẩy tồn (đẩy tồn cũng ăn một lượt ghi). Xem trước không ghi
             * gì lên Lazada ⇒ chỉ trần mỗi chu kỳ. */
            const daGhiHomNay = tuDong ? await ctx.kho.demGhiTuLuc(dauNgayVN(now)) : 0
            const tranGhi = tuDong ? Math.min(pol.maxRepricePerCycle, pol.maxWritesPerDay - daGhiHomNay) : pol.maxRepricePerCycle
            const hetTranNgay = tuDong && tranGhi < pol.maxRepricePerCycle
            const cauDuoi = (ds: typeof uv) => ds.filter(u => u.uu === 0).map(u => `${u.s.sellerSku || u.s.skuId} ${vnd(u.giaCu)} < sàn ${vnd(u.giaSan)}`)
            let soGhi = 0, soNhap = 0, soHoi = 0, hetLuot = false, i = 0
            if (tranGhi <= 0) {
                // HẾT TRẦN NGÀY mà còn SKU bán DƯỚI GIÁ SÀN (giá SỐNG vừa đọc) ⇒ máy không nâng được tới mai ⇒ chủ shop phải biết
                const duoi = cauDuoi(uv)
                results.push({
                    action: 'price', status: 'skipped', ...(duoi.length ? { canNguoi: true } : {}),
                    message: `Đã hết lượt ghi hôm nay (${daGhiHomNay}/${pol.maxWritesPerDay} theo chính sách) — ${duoi.length ? cauConDuoiSan('Lazada', duoi) : 'đổi giá để mai, hoặc nâng «Thao tác ghi mỗi ngày» ở Sửa chính sách.'}`,
                })
                i = uv.length
            } else {
                for (; i < uv.length; i++) {
                    const u = uv[i]
                    if (loiToken || soGhi >= tranGhi || soHoi >= tranGhi * 3 + TRAN_NHAP_MOI_CHU_KY) break
                    const ha = !(u.quyet.gia > u.giaCu)
                    // Phí chưa đủ tin ⇒ máy KHÔNG tự HẠ giá: để nháp chờ người duyệt. TĂNG giá thì được.
                    const chuaTin = tuDong ? lyDoPhiChuaDuTin(u.quyet.gia, u.mauPhi, u.polH.minMarginRate * 100) : null
                    if (chuaTin && ha && soNhap >= TRAN_NHAP_MOI_CHU_KY) continue
                    soHoi++
                    const nhan = u.s.sellerSku || u.s.skuId
                    try {
                        let plan: any = await taoKeHoachGiaLazada(ctx, {
                            itemId: u.s.itemId, skuId: u.s.skuId, sellerSku: u.s.sellerSku, price: u.quyet.gia, song: u.s,
                            idempotencyKey: `${tuDong ? 'cycle' : 'cycle:xem'}:price:${u.s.khoa}:${ngayVN(now)}:${u.quyet.gia}`,
                        })
                        if (plan.status !== 'draft') continue   // cùng khoá trong ngày đã thực thi / hỏng — đã báo ở lượt đó
                        const choDuyet = chuaTin && !(u.quyet.gia > (Number(plan.data?.snapshot?.price) || u.giaCu)) ? chuaTin : null
                        if (tuDong && !choDuyet) {
                            plan = await thucThiLazada(ctx, plan.id, { tuDong: true })
                            soGhi++
                            const xong = plan.plan || plan
                            // Lazada báo token hỏng ngay lúc ghi ⇒ MỘT dòng 'token' thay cho dòng giá này, dừng ghi cả lượt
                            if (xong.result?.loiToken) { baoToken(String(xong.result.lyDoToken || xong.result.message || '')); break }
                        }
                        else if (choDuyet) soNhap++
                        else soGhi++   // Xem trước: nháp thay cho lần ghi
                        const p = plan.plan || plan
                        results.push({
                            action: 'price', status: p.status, sku: nhan, planId: p.id,
                            ...(choDuyet ? { canNguoi: true } : {}),
                            message: `${vnd(Number(p.data?.snapshot?.price) || u.giaCu)} → ${vnd(u.quyet.gia)}: ${u.quyet.lyDo}${p.result?.message ? ` — ${p.result.message}` : ''}${p.result?.warning ? ` — ${p.result.warning}` : ''}${choDuyet ? ` — CHỜ NGƯỜI DUYỆT: ${choDuyet}` : ''}`,
                        })
                    } catch (e: any) {
                        if (e instanceof LoiHetLuotGhi) { hetLuot = true; break }
                        if (laLoiTokenLazada(e)) { baoToken(String(e?.message || e), e); break }
                        if (e instanceof LoiKhuyenMaiLazada) { bo.khuyenMai++; continue }
                        soGhi++   // lỗi lập kế hoạch cũng tính một lượt — chu kỳ không quay mãi trên SKU hỏng
                        results.push({ action: 'price', status: 'failed', sku: nhan, message: String(e?.message || e).slice(0, 300) })
                    }
                }
            }
            /* Bước 4 — NHÁP NÂNG GIÁ KHUYẾN MÃI dưới sàn (Xem trước lẫn Tự động: khuyến mãi luôn chờ NGƯỜI duyệt — tab Khuyến mãi /
             * Kế hoạch). Mỗi SKU một nháp / ngày / mức giá; đang có nháp ⇒ không lập thêm (moNhap đã loại); tối đa TRAN_NHAP_MOI_CHU_KY. */
            let soNhapKm = 0
            for (const u of kmNang) {
                const nhan = u.s.sellerSku || u.s.skuId
                if (loiToken || soNhapKm >= TRAN_NHAP_MOI_CHU_KY) { duoiSanKm.push(`${nhan} KM ${vnd(u.s.giaKm)} < sàn ${vnd(u.giaSan)}`); continue }
                try {
                    const p = await taoKeHoachSuaKmLazada(ctx, {
                        song: u.s, salePrice: u.gia, bang: bangPhi,
                        idempotencyKey: `cycle:km:${u.s.khoa}:${ngayVN(now)}:${u.gia}`,
                        lyDo: `Giá khuyến mãi ${vnd(u.s.giaKm)} dưới giá sàn ${vnd(u.giaSan)} — chu kỳ đề xuất nâng lên sàn.`,
                    })
                    if (p.status !== 'draft') continue   // cùng khoá trong ngày đã duyệt / huỷ — đã báo ở lượt đó
                    soNhapKm++
                    results.push({
                        action: 'promo', status: 'draft', sku: nhan, planId: p.id, canNguoi: true,
                        message: `Giá khuyến mãi ${vnd(u.s.giaKm)} DƯỚI GIÁ SÀN ${vnd(u.giaSan)} — nháp nâng lên ${vnd(u.gia)} (${hanKmLazada(u.s)}), CHỜ NGƯỜI DUYỆT ở tab Khuyến mãi.`,
                    })
                } catch (e: any) {
                    if (laLoiTokenLazada(e)) { baoToken(String(e?.message || e), e); duoiSanKm.push(`${nhan} KM ${vnd(u.s.giaKm)} < sàn ${vnd(u.giaSan)}`); continue }
                    results.push({ action: 'promo', status: 'failed', sku: nhan, canNguoi: true, message: `Giá khuyến mãi ${vnd(u.s.giaKm)} dưới giá sàn ${vnd(u.giaSan)} — không lập được nháp nâng: ${String(e?.message || e).slice(0, 240)}` })
                }
            }
            const con = uv.length - i   // ứng viên chưa tới lượt
            if (soVuaDoi) results.push({ action: 'price', status: 'skipped', message: `${soVuaDoi} SKU vừa đổi giá trong 24 giờ — chờ xem đơn rồi mới đổi tiếp.` })
            if (soChoDuyet) results.push({ action: 'price', status: 'skipped', message: `${soChoDuyet} SKU đang có nháp chờ duyệt / người vừa huỷ — duyệt hoặc huỷ trên Lazada Pilot (nháp máy lập tự huỷ sau 3 ngày, SKU người huỷ thì 14 ngày không đề xuất lại).` })
            if (soChuaBietPhi) results.push({ action: 'price', status: 'skipped', canNguoi: true, message: `${soChuaBietPhi} SKU CHƯA BIẾT PHÍ sàn (ngành chưa đủ đơn để đo, gian chưa khai phí) — không tính được giá. Khai phí sàn của gian ở Kênh bán online.` })
            if (bo.nguoiSua) {
                results.push({ action: 'price', status: 'skipped', message: `${bo.nguoiSua} SKU chủ shop vừa sửa giá tay trên Lazada — Pilot để yên tới ${ngayThangVN(denNguoiSua)}`
                    + `${bo.nguoiSuaDuoiSan ? ` (trong đó ${bo.nguoiSuaDuoiSan} SKU đang dưới giá sàn — xem lại giá trên Lazada Seller Center)` : ''}.` })
            }
            // SKU DƯỚI GIÁ SÀN kẹt giá khuyến mãi — dòng RIÊNG, việc nói trước (tin báo chỉ giữ 180 ký tự đầu mỗi dòng)
            if (duoiSanKm.length) {
                results.push({
                    action: 'price', status: 'skipped', canNguoi: true,
                    message: `${duoiSanKm.length} SKU có giá khuyến mãi DƯỚI GIÁ SÀN — Pilot không tự ghi khuyến mãi; sửa / kết thúc ở tab Khuyến mãi (hoặc Lazada Seller Center): ${duoiSanKm.slice(0, 3).join('; ')}${duoiSanKm.length > 3 ? '; …' : ''}.`,
                })
            }
            if (bo.khuyenMai) {
                results.push({
                    action: 'price', status: 'skipped',
                    message: `${bo.khuyenMai} SKU đang có giá khuyến mãi Lazada — Pilot để yên giá gốc (khách trả giá khuyến mãi; giá khuyến mãi sửa ở tab Khuyến mãi): ${vdKm.join('; ')}${bo.khuyenMai > vdKm.length ? '; …' : ''}.`,
                })
            }
            if (bo.combo) {
                results.push({
                    action: 'price', status: 'skipped',
                    message: comboGiu
                        ? `${bo.combo} SKU đang trong combo Pilot còn hiệu lực — máy không hạ giá gốc (combo đã tính lãi theo giá lúc lập; tăng giá vẫn chạy).`
                        : `Không đọc được kế hoạch combo Pilot — lượt này không hạ giá ${bo.combo} SKU (tăng giá vẫn chạy).`,
                })
            }
            const boQua = [bo.khongGia && `${bo.khongGia} SKU Lazada trả giá gốc 0 / rỗng`, bo.chuaDongBo && `${bo.chuaDongBo} SKU của mã chưa đồng bộ vào hệ thống`].filter(Boolean).join(', ')
            if (boQua) results.push({ action: 'price', status: 'skipped', message: `Bỏ qua theo giá đọc thẳng từ Lazada: ${boQua} — không đổi giá các SKU này.` })
            if (!loiToken && tranGhi > 0) {
                if (hetLuot || (hetTranNgay && soGhi >= tranGhi && con > 0)) {
                    const daGhi = await ctx.kho.demGhiTuLuc(dauNgayVN(now))
                    // SKU chưa tới lượt mà giá SỐNG dưới giá sàn ⇒ chờ tới mai là bán dưới mức lãi tối thiểu ⇒ cần người
                    const duoi = cauDuoi(uv.slice(i))
                    results.push({
                        action: 'price', status: 'skipped', ...(duoi.length ? { canNguoi: true } : {}),
                        message: `Đã hết lượt ghi hôm nay (${daGhi}/${pol.maxWritesPerDay} theo chính sách)${con > 0 ? ` — còn ${con} SKU để mai` : ''}${duoi.length ? `; ${cauConDuoiSan('Lazada', duoi)}` : '.'}`,
                    })
                } else if (!soGhi && !soNhap) {
                    // còn SKU bị giữ / chưa biết phí / không đọc được giá thì không biết có cần đổi hay không — đừng nói "không SKU nào cần đổi"
                    const chua = soChuaBietPhi || bo.nguoiSua || bo.khuyenMai || bo.combo || boQua
                    results.push({ action: 'price', status: 'unchanged', message: `Soát ${soSkuBan} SKU đang bán: ${chua ? 'chưa đổi giá SKU nào' : 'không SKU nào cần đổi giá'}.` })
                } else if (soGhi >= tranGhi && con > 0) {
                    results.push({ action: 'price', status: 'skipped', message: `Mỗi chu kỳ đổi tối đa ${tranGhi} SKU — còn ${con} SKU chờ chu kỳ sau.` })
                }
            }
        }
    }
    // Bước 5 — ĐĂNG HÀNG MỚI theo hồ sơ đăng (chủ shop tự bật; mặc định TẮT). Chưa biết phí ⇒ đã có MỘT dòng ở trên.
    if (lamDang && !chuaBietPhi) await buocDangMoiLazada(ctx, { ch, cfg, tuDong, moDang, now, results, tokenHong: () => !!loiToken, baoToken })
    if (!results.length) results.push({ action: 'cycle', status: 'unchanged', message: 'Chính sách đang tắt cả đổi giá lẫn đẩy tồn.' })
    // dừng khẩn cấp / gian tạm dừng: lượt chạy như Xem trước ⇒ báo như Xem trước (không ghi gì lên sàn)
    return { executionMode: tuDong ? 'auto' : 'preview', results }
}

// ─── Kiểm tra kết nối (chỉ đọc) ─────────────────────────────────────────────────

export async function kiemKetNoiLazada(ctx: NgCanhLazada): Promise<any> {
    const now = luc(ctx)
    const { ch } = await canGian(ctx)
    const fb = await dichVu(ctx, ch)
    const buoc: { ten: string; ok: boolean; chiTiet: string }[] = []
    const thu = async (ten: string, f: () => Promise<string>) => {
        try { buoc.push({ ten, ok: true, chiTiet: await f() }) } catch (e: any) { buoc.push({ ten, ok: false, chiTiet: String(e?.message || e).slice(0, 300) }) }
    }
    if (fb.loiLamMoiToken) buoc.push({ ten: 'Làm mới token', ok: false, chiTiet: cauUyQuyenLaiLazada(ch.name, fb.loiLamMoiToken) })
    await thu('Thông tin gian (seller/get)', async () => { const r = await fb.testConnection(); if (!r.success) throw new Error(r.error || 'không rõ'); return r.shopName || 'OK' })
    // đọc MỚI — làm mới luôn bản đọc trang / thực thi dùng chung
    await thu('Sản phẩm + giá từng SKU (products/get)', async () => {
        const ban = await docSanLazada(ctx, ch, fb, 0)
        const skus = [...ban.theoMa.values()].flat()
        const ban2 = skus.filter(skuDangBanLazada)
        const km = ban2.filter(s => s.giaKm > 0).length
        const nhieu = [...ban.theoMa.values()].filter(ds => ds.length > 1).length
        return `${ban.soMa} mã / ${ban.soSku} SKU (${ban2.length} đang bán, ${nhieu} mã nhiều phân loại) · ${km} SKU có giá khuyến mãi — Pilot để yên`
            + (ban.catTai ? ` · ${ban.catTai}` : '')
    })
    if (typeof fb.docGiaoDichTaiChinh === 'function') {
        await thu('Giao dịch tài chính 7 ngày (finance/transaction/details)', async () => {
            const den = ngayVN(now), tu = ngayVN(now - 7 * 86400_000)
            const r = await fb.docGiaoDichTaiChinh!({ tu, den, toiDaTrang: 1 })
            const n = r?.dong?.length || 0
            return `${n}${r?.catTai ? '+' : ''} dòng giao dịch ${tu} → ${den} — đọc được API tài chính (phí THẬT từng đơn ghi mỗi 6 giờ).`
        })
    }
    // đăng sản phẩm mới: cây ngành (đọc nhớ 24 giờ) + danh bạ thương hiệu (bảng của cửa hàng) — chưa quét danh bạ không phải lỗi
    if (typeof fb.docCayNganh === 'function') {
        await thu('Cây ngành hàng Lazada VN (category/tree/get)', async () => {
            const cay = await fb.docCayNganh!(now)
            return `${cay.length} ngành (${cay.filter(n => n.la).length} ngành cấp cuối) — dùng khi «Đăng lên Lazada».`
        })
    }
    await thu('Danh bạ thương hiệu (brands/query)', async () => {
        const d = await docTinhTrangDanhBa(ctx)
        if (d.error) throw new Error(d.error)
        if (d.done) return `${d.count.toLocaleString('vi-VN')} thương hiệu — quét xong lúc ${gioVN(d.doneAt!)}.`
        if (d.doneAt) return `${d.count.toLocaleString('vi-VN')} thương hiệu — quét lần cuối lúc ${gioVN(d.doneAt)} (quá 30 ngày, vẫn dùng được; quét lại ở form «Đăng lên Lazada» để có thương hiệu mới).`
        if (d.startedAt != null) return `Đang quét dở: ${d.count.toLocaleString('vi-VN')}${d.total ? `/${d.total.toLocaleString('vi-VN')}` : ''} thương hiệu${d.percent != null ? ` (${d.percent}%)` : ''} — mở form «Đăng lên Lazada» để quét tiếp.`
        return 'Chưa quét — chỉ cần khi đăng sản phẩm mới (form «Đăng lên Lazada» → «Quét danh bạ thương hiệu», một lần khoảng 5 phút).'
    })
    // combo & quà tặng: ĐỌC danh sách combo — thiếu nhóm quyền «Flexicombo API» thì nói đường xin quyền ngay ở đây
    if (typeof fb.dsFlexiCombo === 'function') {
        await thu('Quyền combo & quà tặng (promotion/flexicombo/list)', async () => {
            try {
                const r = await fb.dsFlexiCombo!({ trang: 1, kichThuoc: 10 })
                const n = r.tong ?? r.ds.length
                return `Đọc được combo của gian (${n} combo) — lập combo ở tab Khuyến mãi → «Combo & quà tặng».`
            } catch (e: any) {
                if (e instanceof LoiQuyenApiLazada || e?.quyenApi === true) throw new Error(cauQuyenComboLazada(ch.name, String(e?.message || e), 'Đổi giá / khuyến mãi / đăng hàng vẫn chạy bình thường.'))
                throw e
            }
        })
    }
    const het = ch.tokenExpiresAt ? new Date(ch.tokenExpiresAt).getTime() : null
    buoc.push({
        ten: 'Token API', ok: !!ch.accessToken && !fb.loiLamMoiToken,
        chiTiet: (het ? `access token tới ${new Date(het + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')} (giờ VN) — Kengi tự làm mới bằng refresh token` : 'không ghi hạn')
            + (fb.loiLamMoiToken ? ' · lần làm mới vừa rồi HỎNG — xem bước «Làm mới token»' : ''),
    })
    const soListing = await ctx.prisma.onlineProduct.count({ where: { channelId: ch.id } }).catch(() => 0)
    return { gian: ch.name, shopId: ch.shopId, soSanPhamTrongHeThong: soListing, dat: buoc.filter(x => x.ok).length, tong: buoc.length, buoc }
}

// ─── Cấu hình ───────────────────────────────────────────────────────────────────

export async function luuCauHinhLazada(ctx: NgCanhLazada, b: any): Promise<CauHinhLazada> {
    const { cfg, kenh } = await docCauHinhLazada(ctx)
    let channelId = cfg.channelId
    if (b?.channelId !== undefined) {
        if (b.channelId && !kenh.some(c => c.id === b.channelId)) throw new ToolError('Gian Lazada không thuộc cửa hàng này')
        channelId = b.channelId || null
    }
    const executionMode = b?.executionMode === 'auto' ? 'auto' : b?.executionMode === 'preview' ? 'preview' : cfg.executionMode
    // lãi riêng theo nhóm / mã CHỈ đổi qua margin-rule-save / margin-rule-delete — form chính sách mở từ trước (giữ bản đọc cũ)
    // gửi lại cả policy thì không được đè mất quy tắc vừa thêm ở tab khác (cùng luật Shopee Pilot)
    const { marginRules: _boQua, ...polGui } = (b?.policy && typeof b.policy === 'object' ? b.policy : {}) as any
    const policy = chuanHoaChinhSachLazada({ ...cfg.policy, ...polGui, automation: { ...cfg.policy.automation, ...(b?.policy?.automation || {}) } })
    const schedule = b?.schedule ? chuanHoaLichLazada({ ...cfg.schedule, ...b.schedule }) : cfg.schedule
    const doiLich = schedule.enabled !== cfg.schedule.enabled || schedule.intervalMinutes !== cfg.schedule.intervalMinutes
    const nextRunAt = !schedule.enabled ? null : (!doiLich && cfg.nextRunAt) ? cfg.nextRunAt : luc(ctx) + schedule.intervalMinutes * 60_000
    const moi: CauHinhLazada = { ...cfg, channelId, executionMode, policy, schedule, nextRunAt, updatedAt: Date.now() }
    await ctx.kho.luuCauHinh(moi)
    // ai đổi gì — dòng sổ 'config' (không tính vào trần ghi / ngày)
    await ghiDoiCauHinh(ctx.kho, {
        nguoi: ctx.nguoi, nhan: NHAN_LAZADA, docRieng: { channelId: v => kenh.find(c => c.id === v)?.name || String(v) },
        cu: { channelId: cfg.channelId, executionMode: cfg.executionMode, policy: cfg.policy, schedule: cfg.schedule },
        moi: { channelId, executionMode, policy, schedule },
    })
    return moi
}

// ─── Lãi riêng theo nhóm hàng / mã hàng (08/12/2026) ────────────────────────────

const khoaLai = (scope: unknown, key: unknown) => `${String(scope ?? '')}:${String(key ?? '').trim().toLowerCase()}`
const pctLai = (r: number) => `${(Math.round(r * 1000) / 10).toLocaleString('vi-VN')}%`

/**
 * Thêm / sửa MỘT quy tắc lãi riêng (lib/laiRiengPilot — cùng luật Shopee Pilot): mã thắng nhóm, nhóm gần thắng nhóm cha, nhóm thắng
 * mức chung. Trùng phạm vi + khoá ⇒ thay; đổi cả phạm vi / khoá ⇒ gửi kèm oldScope + oldKey. Form chính sách chung KHÔNG đổi được
 * danh sách này. Sổ "Đổi cấu hình" ghi đúng MỘT quy tắc trước → sau.
 */
export async function luuLaiRiengLazada(ctx: NgCanhLazada, b: any): Promise<{ rule: LaiRieng; rules: LaiRieng[]; warning?: string }> {
    const { cfg } = await docCauHinhLazada(ctx)
    const rule = chuanHoaLaiRieng(b?.rule ?? b)
    const dsCu = cfg.policy.marginRules || []
    const kMoi = khoaLai(rule.scope, rule.key)
    const kCu = b?.oldScope && b?.oldKey ? khoaLai(b.oldScope, b.oldKey) : null
    const truoc = dsCu.find(r => khoaLai(r.scope, r.key) === (kCu || kMoi)) || dsCu.find(r => khoaLai(r.scope, r.key) === kMoi) || null
    const con = dsCu.filter(r => { const k = khoaLai(r.scope, r.key); return k !== kMoi && k !== kCu })
    if (con.length >= TRAN_LAI_RIENG) throw new ToolError(`Tối đa ${TRAN_LAI_RIENG} quy tắc lãi riêng — xoá bớt quy tắc cũ.`)
    const policy = chuanHoaChinhSachLazada({ ...cfg.policy, marginRules: [...con, rule] })
    await ctx.kho.luuCauHinh({ ...cfg, policy, updatedAt: Date.now() })
    await ghiDoiCauHinh(ctx.kho, {
        nguoi: ctx.nguoi, nhan: NHAN_LAZADA,
        cu: { policy: { marginRules: truoc ? moTaLaiRieng(truoc) : null } }, moi: { policy: { marginRules: moTaLaiRieng(rule) } },
    })
    // sàn riêng THẤP hơn sàn chung là cho phép (hàng xả, hàng kéo khách) nhưng phải nói ra — máy sẽ hạ mã đó sâu hơn mã khác
    const warning = rule.minMarginRate + 1e-9 < cfg.policy.minMarginRate
        ? `Giá sàn của quy tắc (${pctLai(rule.minMarginRate)}) THẤP hơn biên tối thiểu chung (${pctLai(cfg.policy.minMarginRate)}) — Pilot được hạ giá ${rule.scope === 'sku' ? 'mã' : 'nhóm'} «${rule.key}» sâu hơn các mặt hàng khác.`
        : undefined
    return { rule, rules: policy.marginRules || [], ...(warning ? { warning } : {}) }
}

/** Xoá MỘT quy tắc lãi riêng (theo phạm vi + khoá) — mặt hàng đó về lại lãi mục tiêu / biên tối thiểu chung. */
export async function xoaLaiRiengLazada(ctx: NgCanhLazada, b: any): Promise<{ daXoa: boolean; rules: LaiRieng[] }> {
    const { cfg } = await docCauHinhLazada(ctx)
    const dsCu = cfg.policy.marginRules || []
    const k = khoaLai(b?.scope, b?.key)
    const truoc = dsCu.find(r => khoaLai(r.scope, r.key) === k)
    if (!truoc) return { daXoa: false, rules: dsCu }
    const policy = chuanHoaChinhSachLazada({ ...cfg.policy, marginRules: dsCu.filter(r => r !== truoc) })
    await ctx.kho.luuCauHinh({ ...cfg, policy, updatedAt: Date.now() })
    await ghiDoiCauHinh(ctx.kho, {
        nguoi: ctx.nguoi, nhan: NHAN_LAZADA,
        cu: { policy: { marginRules: moTaLaiRieng(truoc) } }, moi: { policy: { marginRules: null } },
    })
    return { daXoa: true, rules: policy.marginRules || [] }
}

/**
 * Tìm mã hàng trong KHO (tên / SKU / mã vạch) — bộ chọn «Một mã hàng» của lãi riêng. CHỈ ĐỌC, không gọi Lazada. Tồn = tồn bán lên
 * sàn được (nhiều chi nhánh ⇒ chi nhánh chính, lib/daChiNhanh). `listed` = mã kho đã nối / SKU lưu của một mã trên gian (phân loại
 * không phải SKU đại diện thì không biết từ bản lưu ⇒ không gắn — thiếu nhãn chứ không nói sai).
 */
export async function timHangKhoLazada(ctx: NgCanhLazada, b: { keyword?: string }): Promise<{ products: any[] }> {
    const tk = String(b?.keyword || '').trim().slice(0, 100)
    if (!tk) return { products: [] }
    const { ch } = await docCauHinhLazada(ctx)
    const ds: any[] = await apTonBanOnline(ctx.prisma, await ctx.prisma.product.findMany({
        where: {
            productType: 'goods', mergedIntoId: null, bundleId: null,
            OR: [{ name: { contains: tk, mode: 'insensitive' } }, { sku: { contains: tk, mode: 'insensitive' } }, { barcode: tk }],
        },
        select: { id: true, sku: true, name: true, stock: true, costPrice: true, category: { select: { name: true } }, _count: { select: { images: true } } },
        orderBy: [{ stock: 'desc' }, { updatedAt: 'desc' }],
        take: 30,
    }))
    const daCo: any[] = ch ? await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id }, select: { localProductId: true, sku: true } }).catch(() => []) : []
    const daCoId = new Set(daCo.map(l => l.localProductId).filter(Boolean))
    const daCoSku = new Set(daCo.map(l => String(l.sku || '').trim().toLowerCase()).filter(Boolean))
    return {
        products: ds.map(p => ({
            sku: p.sku, name: p.name, category: p.category?.name || null, stock: Number(p.stock) || 0,
            hasCost: Number(p.costPrice) > 0, hasImage: (p._count?.images || 0) > 0,
            listed: daCoId.has(p.id) || daCoSku.has(String(p.sku || '').trim().toLowerCase()),
        })),
    }
}

// ─── Trợ lý AI: cửa của tool lazada_* (08/12/2026) ──────────────────────────────
/*
 * Chủ shop: "làm hết đi" — Lazada Pilot chưa có tool cho trợ lý AI như Shopee (routes/mcpLazadaTools.ts). Trợ lý AI là MỘT người
 * lập kế hoạch như chủ shop / chu kỳ: người 'ai:<nguồn>', khoá idempotency tiền tố 'ai:' (KHÔNG 'cycle:' — chu kỳ tự huỷ nháp tiền
 * tố đó). Cùng luật cửa Shopee Pilot (lib/shopeePilot.doiGiaQuaPilot):
 *   - Xem trước, hoặc Trung tâm Pilot đang dừng máy (dừng khẩn cấp / gian tạm dừng) ⇒ chỉ lập NHÁP cho chủ shop duyệt;
 *   - Tự động ⇒ trần ghi / ngày CHUNG rồi thucThiLazada (đọc sống, giá sàn đọc lại, biên độ, khuyến mãi, sổ ghi);
 *   - như chu kỳ: SKU đang có nháp chờ duyệt / người vừa huỷ (14 ngày) / giá chủ shop vừa sửa tay (7 ngày) / vừa đổi trong 24 giờ
 *     (trừ đang dưới giá sàn được nâng lên) ⇒ TỪ CHỐI kèm lý do; phí chưa đủ tin mà không phải TĂNG giá ⇒ nháp chờ người duyệt;
 *   - rào đoán trước được từ chối TRƯỚC khi lập kế hoạch ⇒ AI thử đi thử lại không làm rác sổ kế hoạch, không ăn trần ghi ngày.
 * Tool đọc chỉ đọc (Lazada ≤ 5 phút như trang), không ghi gì.
 */

/** Cùng một việc (cùng SKU + giá) AI được thử lại tối đa chừng này lần một ngày khi lần trước hỏng / máy tự huỷ. */
const LAN_THU_AI_MOI_NGAY = 5
const DUONG_DUYET_LAZADA = 'chủ shop duyệt ở Lazada Pilot (kengi.vn/pilot-lazada → Kế hoạch)'
/** Người huỷ kế hoạch một SKU ⇒ máy (chu kỳ, trợ lý AI) không đề xuất lại SKU đó chừng này — cùng luật donKeHoachMoLazada. */
const NE_NGUOI_HUY_MS = 14 * 86400_000
/** "HH:mm dd/mm" giờ VN */
const gioVN = (ms: number) => { const d = new Date(ms + 7 * 3600_000).toISOString(); return `${d.slice(11, 16)} ${d.slice(8, 10)}/${d.slice(5, 7)}` }
const pctAi = (r: any) => Math.round((Number(r) || 0) * 10000) / 100

/** KHÔNG RÕ Lazada đã nhận chưa (mất mạng giữa lúc ghi) — tool báo AI đừng làm lại, kiểm trên Seller Center. */
export class LoiKhongRoLazada extends ToolError { }

/** canGian cho tool AI: đọc cấu hình HỎNG ⇒ từ chối bằng câu rõ ràng — không rơi về mặc định (có thể lỏng hơn mức chủ shop đặt,
 *  và không biết Pilot đang Xem trước hay Tự động). */
async function canGianAi(ctx: NgCanhLazada) {
    try {
        return await canGian(ctx)
    } catch (e: any) {
        if (e instanceof ToolError) throw e
        console.error('[LazadaPilot] tool AI không đọc được cấu hình:', e?.message || e)
        throw new ToolError('Không đọc được chính sách / chế độ Lazada Pilot của cửa hàng — trợ lý AI không ghi gì lên Lazada khi chưa biết giá sàn và chế độ chủ shop đặt. Thử lại sau.')
    }
}

/** Khoá idempotency cho việc của AI: gọi lại cùng việc trong ngày ⇒ cùng kế hoạch (không nháp trùng). Lần trước HỎNG hoặc máy tự
 *  huỷ ⇒ lượt thử mới (khoá thêm đuôi :2…); người huỷ / đã xong / không rõ / đang chạy / bỏ qua ⇒ trả kế hoạch đó, KHÔNG lập lại. */
async function khoaViecAi(ctx: NgCanhLazada, goc: string): Promise<{ khoa: string; cu: KeHoachLazada | null }> {
    for (let i = 1; i <= LAN_THU_AI_MOI_NGAY; i++) {
        const khoa = i === 1 ? goc : `${goc}:${i}`
        const cu = await ctx.kho.timKeHoachTheoKhoa(khoa)
        if (!cu) return { khoa, cu: null }
        if (cu.status === 'failed' || (cu.status === 'cancelled' && cu.result?.tuHuy)) continue
        return { khoa, cu }
    }
    throw new ToolError(`Việc này đã thử ${LAN_THU_AI_MOI_NGAY} lần hôm nay đều không thành — dừng, báo chủ shop xem Nhật ký trên Lazada Pilot.`)
}

/** Kế hoạch cùng việc đã có mà không còn nháp, chưa xong ⇒ báo AI vì sao không làm lại. */
function baoKeHoachCu(k: KeHoachLazada, viec: string): never {
    if (k.status === 'uncertain') throw new LoiKhongRoLazada(`${viec}: lần trước KHÔNG RÕ đã lên Lazada chưa (kế hoạch ${k.id}) — kiểm trên Lazada Seller Center, đừng làm lại.`)
    if (k.status === 'running') throw new ToolError(`${viec}: đang thực hiện (kế hoạch ${k.id}) — đợi xong, đừng gọi lại.`)
    if (k.status === 'cancelled') throw new ToolError(`${viec}: chủ shop đã huỷ việc này hôm nay (kế hoạch ${k.id}) — không lập lại.`)
    if (k.status === 'skipped') throw new ToolError(`${viec}: lần trước bị bỏ qua (kế hoạch ${k.id}) — ${k.result?.message || 'SKU không đổi giá được'}. Không lập lại.`)
    throw new ToolError(`${viec}: kế hoạch ${k.id} đang ở trạng thái ${k.status} — không lập lại.`)
}

/**
 * SKU sống AI chỉ tới: item_id (+ sku_id / seller_sku khi mã nhiều phân loại), hoặc CHỈ seller_sku (tìm cả gian). Không soát trạng
 * thái / khuyến mãi ở đây — tool đọc báo nguyên trạng, tool ghi soát qua skuDuyTu. Đọc Lazada hỏng ⇒ ném (token ⇒ câu uỷ quyền lại).
 */
async function timSkuChoAi(ctx: NgCanhLazada, ch: any, a: any, tuoi: number): Promise<SkuSongLazada> {
    const itemId = String(a?.item_id ?? '').trim()
    const skuId = String(a?.sku_id ?? '').trim()
    const sellerSku = String(a?.seller_sku ?? a?.sku ?? '').trim()
    if (!itemId && !sellerSku) throw new ToolError('Cần item_id (mã sản phẩm Lazada) hoặc seller_sku.')
    const fb = await dichVu(ctx, ch)
    if (fb.loiLamMoiToken) throw new LoiTokenLazada(fb.loiLamMoiToken, ch.name)
    let ban: BanDocLazada
    try { ban = await docSanLazada(ctx, ch, fb, tuoi) } catch (e: any) {
        const loi = String(e?.message || e).slice(0, 200)
        if (laLoiTokenLazada(e)) throw new LoiTokenLazada(e instanceof LoiTokenLazada ? e.lyDo : loi, ch.name)
        throw new ToolError(`Không đọc được giá đang bán trên Lazada (${loi}) — thử lại sau.`)
    }
    if (itemId) {
        const ds = ban.theoMa.get(itemId) || []
        if (!ds.length) throw new ToolError(`Lazada không trả mã ${itemId} lúc đọc (sai mã / đã xoá${ban.catTai ? ` / ${ban.catTai}` : ''}).`)
        if (ds.length > 1 && !skuId && !sellerSku) {
            throw new ToolError(`Mã ${itemId} có ${ds.length} SKU (phân loại): ${ds.slice(0, 12).map(s => `${s.sellerSku || s.skuId}${s.phanLoai ? ` (${s.phanLoai})` : ''}`).join(', ')}${ds.length > 12 ? ', …' : ''} — truyền seller_sku hoặc sku_id của SKU cần làm.`)
        }
        const s = timSkuTrongBan(ban, itemId, { skuId, sellerSku })
        if (!s) throw new ToolError(`Mã ${itemId} không có SKU ${skuId || sellerSku} trên Lazada.`)
        return s
    }
    const thay = [...ban.theoMa.values()].flat().filter(s => s.sellerSku.toLowerCase() === sellerSku.toLowerCase())
    if (!thay.length) throw new ToolError(`Không thấy SellerSku "${sellerSku}" trên gian${ban.catTai ? ` (${ban.catTai})` : ''} — kiểm lại mã, hoặc dùng item_id từ lazada_review_skus.`)
    if (thay.length > 1) throw new ToolError(`SellerSku "${sellerSku}" có ở ${thay.length} mã (${thay.slice(0, 5).map(s => s.itemId).join(', ')}) — truyền thêm item_id.`)
    return thay[0]
}

/** Giá vốn + phí ĐÚNG ngành + chính sách RIÊNG (lãi riêng) của MỘT SKU ⇒ giá sàn / đề xuất — cùng phép tính lúc lập kế hoạch. */
async function kinhTeSkuLazada(prisma: any, ch: any, l: any, s: SkuSongLazada, pol: ChinhSachLazada, bang?: Awaited<ReturnType<typeof docMauPhiTheoNganh>>) {
    const v = await vonSku(prisma, l, s)
    // `bang`: bảng phí đã đọc một lần cho cả lượt (khuyến mãi nhiều SKU) — khỏi đọc lại phí cả gian từng SKU
    const mauPhi = bang ? bang.chon(l.categoryId || s.nganh) : await docMauPhiSanPham(prisma, ch, l.categoryId || s.nganh)
    const polH = polSku(pol, s, v)
    const ts = thamSoTinh(polH, v && v.giaVon > 0 ? v.giaVon : 0, mauPhi)
    return { v, mauPhi, polH, ts, kq: tinhGiaDeXuat(ts) }
}

/** Kế hoạch giá đang mở / mới chạy của MỘT SKU — các rào như chu kỳ. Chỉ đọc. */
async function viecGanDaySku(ctx: NgCanhLazada, khoa: string, now: number) {
    const cua = (k: KeHoachLazada) => String(k.data?.khoa || '') === khoa
    const nhap = (await ctx.kho.dsKeHoachTheoTrangThai(['draft'], 0)).filter(cua)
    const nguoiHuy = (await ctx.kho.dsKeHoachTu(now - 30 * 86400_000))
        .find(k => k.status === 'cancelled' && !k.result?.tuHuy && now - k.updatedAt < NE_NGUOI_HUY_MS && cua(k)) || null
    const daThucThi = await ctx.kho.dsKeHoachTheoTrangThai(['succeeded', 'uncertain'], now - CUA_SO_GIA_PILOT_MS)
    const vuaDoi = daThucThi.find(k => now - k.updatedAt < NGHI_DOI_GIA_MS && cua(k)) || null
    const giaPilot = giaPilotDaGhi(daThucThi).get(khoa) || null
    const deYen = await maDangDeYen(ctx, now)
    return { nhap, nguoiHuy, vuaDoi, giaPilot, deYen }
}

/** Lý do chu kỳ sẽ KHÔNG đụng SKU này (cũng là lý do tool ghi từ chối) — null khi không có. `khoaViec`: nháp của chính việc này. */
function lyDoRaoSku(r: Awaited<ReturnType<typeof viecGanDaySku>>, s: SkuSongLazada, gia: number | null, giaSan: number, now: number, khoaViec?: string): string | null {
    const nhan = s.sellerSku || s.skuId
    const mo = r.nhap.find(k => k.idempotencyKey !== khoaViec)
    if (mo) return `${nhan} đang có nháp chờ duyệt (kế hoạch ${mo.id}: ${vnd(Number(mo.data?.snapshot?.price) || 0)} → ${vnd(Number(mo.data?.price) || 0)}) — ${DUONG_DUYET_LAZADA} hoặc huỷ nháp đó trước; không lập chồng.`
    if (r.nguoiHuy) return `Chủ shop đã huỷ kế hoạch đổi giá ${nhan} lúc ${gioVN(r.nguoiHuy.updatedAt)} — 14 ngày máy (cả trợ lý AI) không đề xuất lại SKU này. Báo chủ shop nếu thật cần đổi.`
    const hold = lyDoDeYen(r.deYen, s.khoa, s.giaGoc)
    if (hold) return `${hold.message} Trợ lý AI cũng để yên — báo chủ shop nếu cần đổi.`
    if (r.giaPilot && !r.giaPilot.gia.some(y => Math.abs(s.giaGoc - y) < 1)) {
        return `Giá đang bán ${vnd(s.giaGoc)} khác giá Pilot ghi lần cuối (${vnd(r.giaPilot.gia[0])}) — chủ shop vừa sửa tay trên Lazada, máy (cả trợ lý AI) để yên SKU này 7 ngày. Báo chủ shop nếu cần đổi.`
    }
    if (r.vuaDoi) {
        const nangLenSan = giaSan > 0 && s.giaGoc < giaSan && (gia == null || gia > s.giaGoc)
        if (!nangLenSan) return `${nhan} vừa đổi giá lúc ${gioVN(r.vuaDoi.updatedAt)} — mỗi SKU máy đổi tối đa 1 lần / 24 giờ (chờ xem đơn), trừ SKU đang dưới giá sàn. Thử lại sau ${gioVN(r.vuaDoi.updatedAt + NGHI_DOI_GIA_MS)}.`
    }
    return null
}

/** thucThi cho tool AI: ném TRƯỚC khi giành kế hoạch (trần vừa chạm vì lượt khác, Trung tâm Pilot vừa dừng máy…) ⇒ nháp vừa lập
 *  không dùng nữa — máy tự huỷ (lượt thử sau được lập lại). */
async function thucThiChoAi(ctx: NgCanhLazada, plan: KeHoachLazada): Promise<KeHoachLazada> {
    let kq: any
    try {
        kq = await thucThiLazada(ctx, plan.id, { tuDong: true })
    } catch (e: any) {
        if (await ctx.kho.huyKeHoach(plan.id).catch(() => false)) {
            await ctx.kho.capNhatKeHoach(plan.id, 'cancelled', { tuHuy: true, message: `Không thực thi được: ${String(e?.message || e).slice(0, 300)}` }).catch(() => { })
        }
        throw e
    }
    return kq?.plan ? kq.plan : kq
}

const nhapGiaAi = (p: KeHoachLazada, ghiChu = '') => ({
    daDoi: false, nhap: true, cheDo: 'Xem trước', planId: p.id, itemId: p.data?.itemId, sellerSku: p.data?.sellerSku ?? null, sku: p.data?.sku,
    giaCu: p.data?.snapshot?.price, giaMoi: p.data?.price, giaSan: p.data?.economics?.floor,
    thongBao: `Lazada Pilot đang ở chế độ Xem trước — đã lập nháp, ${DUONG_DUYET_LAZADA}. CHƯA ghi lên Lazada: đừng báo là đã đổi giá.${ghiChu ? ` ${ghiChu}` : ''}`,
    ...(p.data?.feeWarning ? { canhBaoPhi: p.data.feeWarning } : {}),
})

const ketQuaGiaAi = (p: KeHoachLazada, ghiChu = '') => {
    const e = p.data?.economics || {}
    return {
        daDoi: true, planId: p.id, itemId: p.data?.itemId, sellerSku: p.data?.sellerSku ?? null, sku: p.data?.sku,
        giaCu: p.result?.old_price ?? p.data?.snapshot?.price, giaMoi: p.result?.new_price ?? p.data?.price, giaSan: e.floor,
        sau: { loiNhuan: e.profit, bienPct: pctAi(e.marginRate) },
        ...(e.affiliateProfit !== undefined ? { sauQuaAffiliate: { loiNhuan: e.affiliateProfit, bienPct: pctAi(e.affiliateMarginRate) } } : {}),
        ...(p.result?.warning ? { canhBao: p.result.warning } : {}),
        ghiSo: 'Đã ghi vào Nhật ký Lazada Pilot — máy không đổi giá SKU này lần nữa trong 24 giờ.', ...(ghiChu ? { ghiChu } : {}),
    }
}

/**
 * Tool AI lazada_update_price. Tham số theo tool (gia_moi, item_id | seller_sku, sku_id, ly_do). Xem trước / máy đang dừng ⇒ nháp;
 * Tự động ⇒ rào như chu kỳ → trần ngày → kế hoạch (giá sống, giá sàn theo lãi riêng, biên độ, khuyến mãi) → thucThiLazada. Vượt
 * biên độ ⇒ từ chối, nói khoảng được phép — KHÔNG tự kẹp âm thầm. SKU đang khuyến mãi ⇒ từ chối (Kengi chưa ghi giá khuyến mãi qua
 * đường đổi giá gốc).
 */
export async function doiGiaLazadaQuaPilot(ctx: NgCanhLazada, a: any): Promise<any> {
    const now = luc(ctx)
    const { cfg, ch } = await canGianAi(ctx)
    const gia = Math.round(num(a?.gia_moi, 0))
    if (!(gia > 0)) throw new ToolError('gia_moi không hợp lệ')
    // dừng khẩn cấp / gian tạm dừng (Trung tâm Pilot) — đọc hỏng cũng tính là dừng ⇒ AI chỉ lập nháp như Xem trước
    const may = await docTrangThaiMay(khoDoiCua(ctx), 'lazada', ch.id, ch.name)
    const tuDong = cfg.executionMode === 'auto' && !may.chanMay
    const s = skuDuyTu(await timSkuChoAi(ctx, ch, a, TUOI_DOC_THUC_THI_MS))
    const l = await timListingLazada(ctx.prisma, ch.id, s.itemId)
    const nhan = s.sellerSku || s.skuId
    const viec = `Đổi giá ${nhan} → ${vnd(gia)}`
    const { khoa, cu } = await khoaViecAi(ctx, `ai:price:${ch.id}:${s.khoa}:${gia}:${ngayVN(now)}`)
    if (cu?.status === 'succeeded') return ketQuaGiaAi(cu, 'Giá này đã đổi xong trước đó trong ngày.')
    if (cu && cu.status !== 'draft') baoKeHoachCu(cu, viec)
    if (!cu || tuDong) {
        const r = await viecGanDaySku(ctx, s.khoa, now)
        const giaSan = r.vuaDoi ? (await kinhTeSkuLazada(ctx.prisma, ch, l, s, cfg.policy)).kq.giaSan : 0
        const lyDo = lyDoRaoSku(r, s, gia, giaSan, now, khoa)
        if (lyDo) throw new ToolError(lyDo)
    }
    // Tự động: trần ghi ngày CHUNG với chu kỳ / người — hết lượt thì từ chối trước khi lập gì
    if (tuDong) await conLuotGhi(ctx, cfg.policy)
    let plan: KeHoachLazada
    try {
        plan = cu || await taoKeHoachGiaLazada(ctx, { itemId: s.itemId, skuId: s.skuId, sellerSku: s.sellerSku, price: gia, idempotencyKey: khoa, song: s, lyDo: a?.ly_do ? String(a.ly_do) : null })
    } catch (e: any) {
        if (e instanceof ToolError && /vượt biên độ/.test(e.message)) throw new ToolError(`${e.message} Muốn đổi xa hơn thì chia nhiều bước — mỗi SKU máy đổi tối đa 1 lần / 24 giờ.`)
        throw e
    }
    if (!tuDong) {
        const dungMay = cfg.executionMode === 'auto' && may.chanMay ? `${may.chanMay} — lượt này chỉ lập nháp.` : ''
        return nhapGiaAi(plan, [cu ? 'Nháp này đã có từ trước.' : '', dungMay].filter(Boolean).join(' '))
    }
    // phí chưa đủ tin mà không phải TĂNG giá ⇒ máy không tự làm: nháp chờ người duyệt (như chu kỳ)
    const choDuyet = plan.data?.feeWarning && !(gia > (Number(plan.data?.snapshot?.price) || 0)) ? String(plan.data.feeWarning) : null
    if (choDuyet) throw new ToolError(`Không tự đổi giá ${nhan}: ${choDuyet} — đã để nháp chờ ${DUONG_DUYET_LAZADA}.`)
    const p = await thucThiChoAi(ctx, plan)
    if (p.status === 'succeeded') return ketQuaGiaAi(p)
    if (p.status === 'draft') return nhapGiaAi(p, 'Pilot vừa chuyển sang Xem trước.')
    if (p.status === 'uncertain') throw new LoiKhongRoLazada(`${viec}: ${p.result?.message || 'KHÔNG RÕ Lazada đã nhận chưa'} — kiểm trên Lazada Seller Center, đừng làm lại.`)
    if (p.result?.loiToken) throw new LoiTokenLazada(String(p.result.lyDoToken || p.result.message || ''), ch.name)
    throw new ToolError(`Không đổi giá ${nhan}: ${p.result?.message || p.status}`)
}

/** Tool lazada_shop_info: gian, chế độ, chính sách, phí sàn, lịch, số SKU / nháp / lượt ghi — CHỈ ĐỌC (cùng trạng thái trang). */
export async function thongTinLazadaChoAi(ctx: NgCanhLazada): Promise<any> {
    const st = await xayTrangThaiLazada(ctx)
    const t = st.status, pol: ChinhSachLazada = t.policy, phi = t.feeModel
    const sp: any[] = st.products || []
    return {
        gian: t.shop ? {
            ten: t.shop.name, shopId: t.shop.shopId, daUyQuyen: t.shop.authorized,
            ...(t.shop.tokenExpiresAt ? { tokenHetHanLuc: gioVN(t.shop.tokenExpiresAt) } : {}),
        } : null,
        ...(t.channels.length > 1 ? { cacGianLazada: t.channels.map((c: any) => c.name) } : {}),
        ...(t.notice ? { thongBao: t.notice } : {}),
        cheDo: t.executionMode === 'auto'
            ? 'Tự động — lazada_update_price ghi THẬT lên Lazada (trong rào của Pilot, tính vào trần ghi / ngày)'
            : 'Xem trước — lazada_update_price chỉ lập NHÁP cho chủ shop duyệt, KHÔNG ghi gì lên Lazada',
        chinhSach: {
            laiMucTieuPct: pctAi(pol.targetMarginRate), bienToiThieuPct: pctAi(pol.minMarginRate), bienDoMoiLanDoiGiaPct: pctAi(pol.maxPriceChangeRate),
            lamTronGia: pol.priceStep, phiDongGoiMoiDon: pol.packagingCost, quangCaoPct: pctAi(pol.adsRate), affiliatePct: pctAi(pol.affiliateRate),
            thueGtgtPct: pctAi(pol.vatRate), thaoTacGhiMoiNgay: pol.maxWritesPerDay, daGhiHomNay: st.todayWrites,
            conLuotGhiHomNay: Math.max(0, pol.maxWritesPerDay - st.todayWrites),
            chuKy: { tuDoiGia: pol.automation.reprice, toiDaSkuMoiLuot: pol.maxRepricePerCycle, dayTon: pol.automation.syncStock },
        },
        ...(pol.marginRules?.length ? { laiRieng: `Chủ shop khai lãi riêng theo nhóm / mã: ${docDsLaiRieng(pol.marginRules)} — giá sàn / đề xuất của các SKU đó tính theo quy tắc riêng.` } : {}),
        ...(phi ? {
            phiSan: {
                tyLePct: phi.unknown ? null : pctAi(phi.rate), coDinhMoiDon: phi.fixedPerOrder, soDonDaDo: phi.orders, nguon: phi.source,
                chiTiet: phi.detail, duTinChoMayTuHaGia: phi.trusted, ...(phi.warning ? { canhBao: phi.warning } : {}),
            },
        } : {}),
        lich: {
            bat: t.schedule.enabled, moiPhut: t.schedule.intervalMinutes,
            ...(t.schedule.nextRunAt ? { lanToi: gioVN(t.schedule.nextRunAt) } : {}), ...(t.schedule.lastRunAt ? { lanTruoc: gioVN(t.schedule.lastRunAt) } : {}),
        },
        ...(t.readError ? { loiDocLazada: t.readError } : {}),
        soSku: sp.length, soSkuDoiDuocGia: sp.filter(p => p.enabled).length, soSkuKhuyenMai: sp.filter(p => p.promoPrice).length,
        soNhapChoDuyet: st.draftsTotal,
        hangKhoConTonChuaCoTrenGian: (st.unlisted || []).slice(0, 10).map((u: any) => ({ sku: u.sku, ten: u.name, ton: u.stock, giaVon: u.costPrice })),
        ...(t.taxNote ? { thue: t.taxNote } : {}),
        ghiChu: st.catalogNote,
        buocTiep: 'lazada_review_skus để soát giá từng SKU → lazada_suggest_price (thử một giá) → lazada_update_price (đổi qua Lazada Pilot).',
    }
}

/** Tool lazada_review_skus: SKU đang bán vs giá vốn → lãi / biên ở giá khách trả, cờ DƯỚI GIÁ SÀN / dưới mục tiêu / bán chậm /
 *  khuyến mãi / thiếu vốn / để yên. CHỈ ĐỌC. Số đếm tính trên mọi SKU đã đọc, danh sách cắt `limit`. */
export async function soatSkuLazadaChoAi(ctx: NgCanhLazada, a: any): Promise<any> {
    const st = await xayTrangThaiLazada(ctx)
    if (!st.status.shop) throw new ToolError(st.status.notice || 'Chưa chọn gian Lazada cho Pilot.')
    const lim = Math.min(Math.max(Math.floor(num(a?.limit, 30)), 1), 100)
    const chiVanDe = a?.chi_van_de !== false
    const tk = String(a?.tu_khoa ?? '').trim().toLowerCase()
    const pol: ChinhSachLazada = st.status.policy
    const dem = { duoiGiaSan: 0, duoiMucTieu: 0, thieuGiaVon: 0, chuaNoiMaKho: 0, khuyenMai: 0, chuaBietPhi: 0, banCham: 0, dangBanMaKhongDoiDuocGia: 0 }
    const ra: any[] = []
    for (const p of st.products as any[]) {
        if (tk && !`${p.name} ${p.sellerSku || ''} ${p.variant || ''} ${p.itemId}`.toLowerCase().includes(tk)) continue
        const pr = p.pricing || {}
        const vanDe: string[] = []
        const chuaBiet = pr.fee?.scope === 'chua-biet'
        const muc = Number(p.marginRule?.targetMarginRate ?? pol.targetMarginRate)
        if (p.active) {
            if (chuaBiet) { vanDe.push('CHƯA BIẾT PHÍ SÀN — không tính được lãi / giá sàn'); dem.chuaBietPhi++ }
            else if (!p.mapped) { vanDe.push('chưa nối mã kho — không có giá vốn'); dem.chuaNoiMaKho++ }
            else if (!(p.costPrice > 0)) { vanDe.push('thiếu giá vốn — không biết lãi / lỗ'); dem.thieuGiaVon++ }
            if (pr.floor > 0 && p.customerPrice > 0 && p.customerPrice < pr.floor) { vanDe.push('DƯỚI GIÁ SÀN'); dem.duoiGiaSan++ }
            else if (p.currentMarginRate != null && p.currentMarginRate + 1e-9 < muc) { vanDe.push('dưới biên mục tiêu'); dem.duoiMucTieu++ }
            if (p.promoPrice) { vanDe.push('đang có giá khuyến mãi Lazada — Pilot để yên giá gốc'); dem.khuyenMai++ }
            if (p.sold14 === 0 && p.stock > 0) { vanDe.push('14 ngày không bán được'); dem.banCham++ }
            if (p.hold) vanDe.push(p.hold.message)
            if (!p.enabled) dem.dangBanMaKhongDoiDuocGia++
        }
        // chỉ vấn đề: bỏ SKU chủ shop tắt trên Lazada (không phải việc của Pilot) và SKU đang bán không có gì đáng nói
        if (chiVanDe && (!p.active || (!vanDe.length && p.enabled))) continue
        if (ra.length >= lim) continue
        ra.push({
            itemId: p.itemId, skuId: p.skuId, sellerSku: p.sellerSku, ten: p.name, ...(p.variant ? { phanLoai: p.variant } : {}),
            trangThai: p.active ? 'đang bán' : p.status, giaGoc: p.currentPrice, ...(p.promoPrice ? { giaKhuyenMai: p.promoPrice } : {}),
            giaKhachTra: p.customerPrice, ton: p.stock, daBan14: p.sold14, giaVon: p.costPrice,
            ...(p.currentProfit != null ? { laiMoiDonHienTai: p.currentProfit, bienHienTaiPct: pctAi(p.currentMarginRate) } : {}),
            giaSan: pr.floor ?? null, giaDeXuat: pr.price ?? null,
            ...(p.marginRule ? { laiRieng: moTaLaiRieng(p.marginRule) } : {}),
            doiGiaDuoc: !!p.enabled, ...(p.error ? { viSaoKhongDoi: p.error } : {}),
            ...(pr.autoBlocked ? { mayKhongTuHa: pr.autoBlocked } : {}),
            vanDe,
        })
    }
    return {
        gian: st.status.shop.name, cheDo: st.status.executionMode === 'auto' ? 'Tự động' : 'Xem trước',
        soSkuDaDoc: st.products.length, ...dem,
        ...(st.status.readError ? { loiDocLazada: st.status.readError } : {}),
        ...(ra.length >= lim ? { ghiChuDanhSach: `Chỉ liệt kê ${lim} dòng; các con số đếm tính trên toàn bộ ${st.products.length} SKU đã đọc.` } : {}),
        ...(st.status.feeModel?.warning ? { canhBaoPhi: st.status.feeModel.warning } : {}),
        ghiChu: 'Lãi / biên tính ở giá KHÁCH TRẢ (khuyến mãi thì giá khuyến mãi), sau phí Lazada đo từ đơn + đóng gói + quảng cáo + affiliate + thuế khai. ' +
            'Đổi giá: lazada_suggest_price để thử trước, rồi lazada_update_price. Số bán 14 ngày đếm từ đơn còn trong hệ thống.',
        sku: ra,
    }
}

/** Tool lazada_suggest_price: giá sàn / đề xuất / hoà vốn của MỘT SKU theo giá vốn + phí ngành + lãi riêng; `gia_thu` ⇒ lãi ở giá đó
 *  và lazada_update_price có ghi được không (rào giá sàn, biên độ, khuyến mãi, nháp chờ, nghỉ 24 giờ, giá người sửa). CHỈ ĐỌC. */
export async function tinhGiaSkuLazadaChoAi(ctx: NgCanhLazada, a: any): Promise<any> {
    const now = luc(ctx)
    const { cfg, ch } = await canGianAi(ctx)
    const s = await timSkuChoAi(ctx, ch, a, TUOI_DOC_TRANG_MS)
    const l = await timListingLazada(ctx.prisma, ch.id, s.itemId)
    const { v, mauPhi, polH, ts, kq } = await kinhTeSkuLazada(ctx.prisma, ch, l, s, cfg.policy)
    const khach = giaKhachTra(s)
    const dau = {
        itemId: s.itemId, skuId: s.skuId || null, sellerSku: s.sellerSku || null, ten: s.ten, ...(s.phanLoai ? { phanLoai: s.phanLoai } : {}),
        trangThai: skuDangBanLazada(s) ? 'đang bán' : `${s.trangThaiMa}${s.trangThaiSku ? ` / ${s.trangThaiSku}` : ''}`,
        giaGoc: s.giaGoc || null, ...(s.giaKm > 0 ? { giaKhuyenMai: s.giaKm } : {}), giaKhachTra: khach || null, ton: s.ton,
        giaVon: v && v.giaVon > 0 ? Math.round(v.giaVon) : null, ...(v?.sku ? { maKho: v.sku } : {}),
        phiSan: tomTatMauPhi(mauPhi).detail, ...(polH.laiRieng ? { laiRieng: moTaLaiRieng(polH.laiRieng) } : {}),
    }
    if (!kq.hopLe && !(kq.giaSan > 0)) return { ...dau, tinhDuoc: false, lyDo: kq.lyDo || 'Không tính được giá' }
    const hienTai = khach > 0 ? danhGiaGia(khach, ts) : null
    const ra: any = {
        ...dau, tinhDuoc: true,
        giaSan: kq.giaSan, giaHoaVon: kq.giaHoaVon || null, giaDeXuat: kq.hopLe ? kq.giaDeXuat : null,
        laiMucTieuPct: pctAi(polH.targetMarginRate), bienToiThieuPct: pctAi(polH.minMarginRate),
        ...(hienTai ? { oGiaKhachTra: { loiNhuan: hienTai.loiNhuan, bienPct: hienTai.bienPct } } : {}),
        bienDoMoiLan: s.giaGoc > 0 ? { pct: pctAi(cfg.policy.maxPriceChangeRate), tu: Math.ceil(s.giaGoc * (1 - cfg.policy.maxPriceChangeRate)), den: Math.floor(s.giaGoc * (1 + cfg.policy.maxPriceChangeRate)) } : null,
    }
    const giaThu = Math.round(num(a?.gia_thu, 0))
    if (giaThu > 0) {
        const dk = danhGiaGia(giaThu, ts)
        const rao: string[] = []
        if (!skuDangBanLazada(s)) rao.push('SKU không ở trạng thái đang bán')
        if (s.giaKm > 0) rao.push(lyDoKhuyenMaiLazada(s))
        if (!(v && v.giaVon > 0)) rao.push('thiếu giá vốn')
        const san = chanGiaDuoiSan(giaThu, kq)
        if (san) rao.push(san)
        const bien = vuotBienDong(s.giaGoc, giaThu, cfg.policy.maxPriceChangeRate, kq.giaSan)
        if (bien) rao.push(bien)
        const may = await docTrangThaiMay(khoDoiCua(ctx), 'lazada', ch.id, ch.name)
        const tuDong = cfg.executionMode === 'auto' && !may.chanMay
        const raoSku = lyDoRaoSku(await viecGanDaySku(ctx, s.khoa, now), s, giaThu, kq.giaSan, now)
        if (raoSku) rao.push(raoSku)
        const phiChuaTin = lyDoPhiChuaDuTin(giaThu, mauPhi, polH.minMarginRate * 100)
        ra.thuGia = {
            gia: giaThu, loiNhuan: dk.loiNhuan, bienPct: dk.bienPct,
            ...(kq.thamSo.phiAffiliatePct > 0 ? { quaAffiliate: (({ loiNhuan, bienPct }) => ({ loiNhuan, bienPct }))(danhGiaGia(giaThu, ts, true)) } : {}),
            ghiDuoc: !rao.length,
            ...(rao.length ? { viSaoKhong: rao } : {}),
            sauKhiGoiUpdate: rao.length ? 'lazada_update_price sẽ TỪ CHỐI giá này.'
                : !tuDong ? `Pilot ${cfg.executionMode === 'auto' ? `đang dừng máy (${may.chanMay})` : 'đang Xem trước'} — lazada_update_price chỉ lập NHÁP cho chủ shop duyệt.`
                    : phiChuaTin && !(giaThu > s.giaGoc) ? `Phí chưa đủ tin (${phiChuaTin}) — hạ giá thành NHÁP chờ chủ shop duyệt, máy không tự ghi.`
                        : 'Pilot Tự động — lazada_update_price sẽ ghi THẬT lên Lazada (tính 1 lượt ghi / ngày).',
        }
    }
    return ra
}

// ─── Chạy theo lịch (gọi từ cron/aiAgentCron) ───────────────────────────────────

/** Lỗi "bảng chưa có": P2021 (truy vấn model) / 42P01 (Postgres — SQL thô ra P2010 kèm meta.code). Lỗi khác KHÔNG phải "chưa dùng". */
function laThieuBangLazada(e: any): boolean {
    const ma = String(e?.meta?.code || e?.code || '')
    return ma === '42P01' || ma === 'P2021' || /relation "[^"]+" does not exist/i.test(String(e?.meta?.message || e?.message || ''))
}

/* Cửa hàng được bật tiện ích lazada_pilot nhưng CHƯA ai mở trang ⇒ bảng LazadaPilotConfig chưa có (bảng chỉ tạo khi mở trang
 * hoặc /admin/migrate). 17/11/2026 đo log prod: KENGISTORE in "Raw query failed … 42P01 relation "LazadaPilotConfig" does not
 * exist" MỖI PHÚT (~1.440 dòng/ngày) — mã đã bắt lỗi êm, nhưng client Prisma (log 'error') tự in mọi câu hỏng TRƯỚC khi ném.
 * Nên dò bằng to_regclass (không bao giờ lỗi, phân giải theo cùng search_path với câu SELECT) RỒI mới đọc. "Có bảng" nhớ theo
 * client (bảng không tự mất); "chưa có" KHÔNG nhớ — mở trang ở bản máy nào thì nhịp kế ở mọi bản thấy ngay. */
const coBangCauHinh = new WeakSet<object>()
/** schema đã ghi dòng "chưa cấu hình" — tối đa MỘT dòng / cửa hàng / tiến trình */
const daBaoChuaCauHinh = new Set<string>()

async function coBangCauHinhLazada(prisma: any): Promise<boolean> {
    if (daTaoBang.has(prisma) || coBangCauHinh.has(prisma)) return true
    const [r] = await prisma.$queryRawUnsafe(`SELECT to_regclass('"LazadaPilotConfig"') IS NOT NULL AS co`)
    // chỉ `false` mới là "chưa có"; kết quả lạ ⇒ cứ đọc như cũ (lỗi thiếu bảng vẫn được nhận ra ở câu đọc) — bỏ nhầm lịch chủ
    // shop đã bật là hỏng IM LẶNG, còn đọc thừa một lần chỉ tốn một dòng log
    if (r?.co === false) return false
    if (r?.co === true) coBangCauHinh.add(prisma)
    return true
}

function chuaCauHinhLazada(prisma: any): 'chua-cau-hinh' {
    const schema = String(prisma?.__schema || '')
    if (!daBaoChuaCauHinh.has(schema)) {
        daBaoChuaCauHinh.add(schema)
        console.log(`[LazadaPilot] lịch ${schema || '(không rõ schema)'}: chưa cấu hình — bảng LazadaPilotConfig chưa có (chưa ai mở trang Lazada Pilot) ⇒ bỏ qua, không tạo bảng hộ`)
    }
    return 'chua-cau-hinh'
}

/** Chạy MỘT chu kỳ nếu tới hẹn. Chưa từng mở trang Pilot ⇒ bảng không có ⇒ 'chua-cau-hinh', êm (KHÔNG tạo bảng hộ, KHÔNG đụng lịch).
 *  Đọc cấu hình hỏng vì lý do KHÁC ⇒ ném (cron ghi kèm mã cửa hàng) — không giả làm "chưa dùng". */
export async function chayTheoLichLazada(prisma: any, kho?: KhoLazadaPilot, ngoai: Partial<NgCanhLazada> = {}): Promise<'khong-dung' | 'chua-cau-hinh' | 'chua-toi' | 'bi-gianh' | 'da-chay' | 'loi'> {
    const now = ngoai.bayGio ? ngoai.bayGio() : Date.now()
    let den: number, lich: LichLazada
    if (kho) {
        const c = await kho.docCauHinh()
        if (!c || c.nextRunAt == null) return 'khong-dung'
        den = c.nextRunAt; lich = c.schedule
    } else {
        if (!(await coBangCauHinhLazada(prisma))) return chuaCauHinhLazada(prisma)
        let r: any
        try {
            [r] = await prisma.$queryRawUnsafe(`SELECT "nextRunAt"::float8 AS "nextRunAt", schedule FROM "LazadaPilotConfig" WHERE id = 'default'`)
        } catch (e: any) {
            // dò thấy bảng mà đọc lại ra thiếu bảng (vừa bị xoá / kết quả dò lạ) ⇒ vẫn là "chưa cấu hình"; quên "có bảng" để dò lại
            if (laThieuBangLazada(e)) { coBangCauHinh.delete(prisma); return chuaCauHinhLazada(prisma) }
            throw e
        }
        if (!r || r.nextRunAt == null) return 'khong-dung'
        den = Number(r.nextRunAt); lich = chuanHoaLichLazada(docJson(r.schedule, {}))
    }
    if (!lich.enabled) return 'khong-dung'
    if (den > now) return 'chua-toi'
    const k = kho || khoSqlLazada(prisma)
    if (!(await k.gianhLich(den, now + lich.intervalMinutes * 60_000))) return 'bi-gianh'
    const truoc = (await k.docCauHinh().catch(() => null))?.lastResult?.baoChuShop
    let ketQua: any
    try {
        const kq = await chayChuKyLazada({ ...ngoai, prisma, kho: k, nguoi: 'lich' })
        ketQua = { ok: true, executionMode: kq.executionMode, results: kq.results }
    } catch (e: any) {
        ketQua = { ok: false, message: String(e?.message || e).slice(0, 500) }
    }
    // Xem trước chưa ghi gì lên sàn ⇒ chỉ chu kỳ gãy + token hỏng mới báo (ketQuaDeBao); Tự động ⇒ mọi việc cần người
    const bao = await baoChuShop(prisma, 'Lazada Pilot', ketQuaDeBao(ketQua, ketQua.executionMode !== 'auto'), truoc, now).catch(() => truoc)
    await k.ghiKetQuaLich(now, { ...ketQua, ...(bao ? { baoChuShop: bao } : {}) }).catch(() => { })
    return ketQua.ok ? 'da-chay' : 'loi'
}

export const HUONG_DAN_LAZADA_PILOT = `LAZADA PILOT TRÊN KENGI

Pilot chạy trên máy chủ Kengi, dữ liệu lấy thẳng từ kho của cửa hàng, đơn Lazada và giao dịch tài chính Lazada.

1. Kết nối
   - Mở kengi.vn → Bán Hàng Online → Lazada Pilot (https://kengi.vn/pilot-lazada/), đăng nhập bằng tài khoản Kengi.
   - Gian Lazada lấy từ Kênh bán online của Kengi (đã uỷ quyền API). Cửa hàng có nhiều gian thì chọn gian ở Tự động hóa → Sửa chính sách.
   - Lập kế hoạch, thực thi, đổi chính sách chỉ quản lý / chủ cửa hàng.

2. Sản phẩm — TỪNG SKU
   - Lazada đặt giá theo từng SKU (phân loại), nên Pilot làm việc theo SKU: mỗi dòng là một SKU đọc THẲNG từ Lazada (giá gốc,
     giá khuyến mãi, tồn, trạng thái). Hàng nhiều phân loại đổi giá được — mỗi phân loại một giá vốn.
   - Giá vốn: SKU đại diện của mã (mã một SKU, hoặc SKU trùng SKU lưu của mã) theo mã kho đã nối; các phân loại khác theo mã kho
     TRÙNG SellerSku (cả ánh xạ SKU, mã gộp). Chưa nối thì không có giá vốn, không đổi giá.

3. Định giá
   - Phí Lazada đo từ chính các đơn của gian — phí THẬT từng đơn lấy từ giao dịch tài chính Lazada (ghi mỗi 6 giờ). KHÔNG lấy số
     đo của gian khác. Mỗi chỗ hiện phí đều ghi rõ nguồn: đo từ bao nhiêu đơn, của ngành nào / cả gian, hay số khai.
   - Gian chưa đủ 8 đơn đo được phí: dùng phí sàn chủ shop KHAI cho gian (Đơn Hàng Online → nút «Kênh bán hàng» → nút «Key» ở
     dòng của gian → ô «Phí sàn (%)») — người duyệt được, máy không tự hạ giá theo số khai. Ô phí còn để mặc định 6% (chưa
     khai) thì CHƯA BIẾT PHÍ: không tính được giá, không đổi được giá nào cho tới khi khai phí; chu kỳ báo một dòng.
   - Giá đề xuất = đạt lãi mục tiêu sau phí Lazada, đóng gói, quảng cáo, thuế GTGT (nếu khai). Giá sàn = lãi tối thiểu NGAY CẢ KHI
     đơn đi qua affiliate (cộng trọn "Hoa hồng affiliate"). Máy chủ từ chối mọi giá dưới giá sàn.
   - Đổi giá ở đây là GIÁ GỐC (Price). SKU đang (hoặc sắp) chạy GIÁ KHUYẾN MÃI thì giá gốc để yên cả hai chiều — khách trả giá
     khuyến mãi; nâng giá gốc lên trên giá khuyến mãi đang tắt là bật lại nó. Giá khuyến mãi làm ở tab Khuyến mãi (mục 6).
     Khuyến mãi đã hết hạn thì khách trả giá gốc — Pilot đổi giá gốc như thường.
   - Giá đang bán luôn đọc THẲNG từ Lazada (trang: bản đọc ≤ 5 phút; chu kỳ: đọc mới; thực thi: bản đọc ≤ 60 giây). Lazada trả giá
     0 / rỗng hoặc đọc hỏng ⇒ không đổi giá SKU đó; chu kỳ đọc hỏng ⇒ không đổi giá SKU nào, báo một dòng lý do.
   - Máy (chu kỳ Tự động) chỉ tự HẠ giá khi phí đã đo từ ≥ 30 đơn và đủ chắc ở mức giá đó. TĂNG giá thì máy vẫn tự làm.
   - Lãi riêng theo nhóm hàng / mã hàng: đặt ở Tự động hóa → «Lãi riêng» (hoặc nút «Đặt lãi riêng cho mã này» ở chi tiết SKU).
     Mã hàng thắng nhóm hàng; nhóm cha phủ cả nhóm con. SKU theo mã kho đã nối của nó — chưa nối thì theo mức chung. Giá đề xuất,
     giá sàn, kế hoạch và chu kỳ đều tính theo quy tắc của chính SKU; lúc thực thi đọc lại quy tắc HIỆN TẠI (vừa nâng sàn thì sàn
     mới thắng). Form chính sách không đè quy tắc lãi riêng.

4. Kế hoạch → thực thi
   - Mọi thao tác ghi tạo KẾ HOẠCH trước. Chế độ Xem trước: thực thi không gọi Lazada. Chế độ Tự động: thực thi ghi lên Lazada thật.
   - Giới hạn: đổi giá tối đa X% mỗi lần, số thao tác ghi mỗi ngày, số SKU đổi giá mỗi chu kỳ.

5. Chu kỳ
   - Đẩy tồn từ kho Kengi lên gian (nếu bật — cùng đường nút "Đẩy tồn"), soát và đổi giá tối đa N SKU.
   - Chạy theo lịch: bật ở Sửa chính sách (mỗi 30–1440 phút), máy chủ tự chạy, không cần mở trang.
   - Mỗi SKU máy đổi giá tối đa 1 lần / 24 giờ tính từ lúc GHI lên Lazada (trừ SKU đang dưới giá sàn); SKU đang lỗ được xét trước.
   - Giá chủ shop SỬA TAY (Seller Center, nút Đẩy giá…): giá đang bán khác giá Pilot ghi lần cuối ⇒ máy để yên SKU đó 7 ngày kể từ
     lúc thấy. SKU Pilot chưa từng ghi thì xét như thường.
   - Hết lượt ghi trong ngày (Thao tác ghi mỗi ngày): chu kỳ dừng ghi, báo MỘT dòng — không phải lỗi; mai làm tiếp.
   - Danh mục trong hệ thống cũ hơn 2 giờ thì chu kỳ tự đồng bộ lại. Đẩy tồn có cầu dao: nhiều mã đang có hàng sẽ về 0 ⇒ không đẩy.
   - Nháp chờ duyệt không chiếm lượt đổi giá; máy lập tự huỷ sau 3 ngày; Huỷ = 14 ngày không đề xuất lại.
     Có việc cần người (nháp chờ duyệt, ghi hỏng, cầu dao, chưa biết phí, token hỏng): báo trên chuông web + app Android (nhóm
     «Pilot tự động») khi danh sách đổi (cách nhau ≥ 3 giờ); chu kỳ lỗi báo ngay; việc còn nguyên sau 24 giờ thì nhắc lại.
   - Token Lazada hỏng (làm mới không được, Lazada báo token sai / hết hạn): Pilot DỪNG ghi lên Lazada lượt đó, báo "Cần uỷ quyền
     lại gian Lazada" — Đơn Hàng Online → nút «Kênh bán hàng» → nút «Cấp lại quyền» ở dòng của gian.

6. Khuyến mãi (giá giảm có hạn ngày)
   - Tab Khuyến mãi: đặt giá khuyến mãi (special price) cho SKU, sửa giá khuyến mãi đang chạy, kết thúc sớm. Mọi việc lập KẾ HOẠCH
     trước, người duyệt rồi mới ghi lên Lazada (chế độ Xem trước: không ghi). Máy không bao giờ tự ghi khuyến mãi.
   - Đặt khuyến mãi: chọn SKU đang KHÔNG có giá khuyến mãi, mức giảm %, ngày bắt đầu (từ hôm nay) và ngày kết thúc. Giảm tối đa và
     số ngày tối đa đặt ở Sửa chính sách (mặc định 30%, 7 ngày); Lazada không nhận giá khuyến mãi dưới 20% giá gốc. Giá khuyến mãi
     dưới giá sàn của SKU thì tự nâng lên giá sàn; giá sàn không thấp hơn giá gốc thì SKU đó bị loại, có ghi lý do.
   - Sửa giá khuyến mãi: giữ nguyên hạn (khuyến mãi không hạn vẫn không hạn). Giá mới phải ≥ giá sàn và < giá gốc; HẠ thì theo mức
     giảm tối đa + biên độ mỗi lần như đổi giá gốc, NÂNG thì luôn được.
   - Kết thúc sớm: Lazada không có lệnh gỡ giá khuyến mãi, nên Kengi đặt ngày kết thúc là HÔM NAY. Lazada chưa nói rõ cắt lúc 0 giờ
     hay hết ngày — chậm nhất hết hôm nay khách trả giá gốc. Khuyến mãi chưa bắt đầu thì huỷ trên Lazada Seller Center.
   - Lúc ghi, Pilot đọc lại giá trên Lazada: giá gốc / giá khuyến mãi / hạn đã khác lúc lập (sửa ở nơi khác) thì SKU đó không ghi —
     lập lại. Mỗi SKU tính một thao tác ghi; kế hoạch chỉ chạy khi còn đủ lượt ghi cho mọi SKU trong đó.
   - Chu kỳ thấy giá khuyến mãi DƯỚI GIÁ SÀN: lập nháp nâng lên giá sàn, báo chủ shop duyệt (Huỷ nháp = 14 ngày không đề xuất lại).

7. Trợ lý AI
   - Trợ Lý AI (và AI ngoài nối bằng API key qua MCP) quản được giá gian Lazada qua Pilot: xem gian + chính sách, soát giá từng
     SKU, tính giá sàn / đề xuất, đổi giá. Tài khoản không có quyền «Giá vốn» hoặc «Lợi nhuận» thì Trợ Lý AI không làm được việc này.
   - AI đổi giá đi đúng cửa Pilot: Xem trước (hoặc Trung tâm Pilot đang dừng máy) ⇒ AI chỉ lập NHÁP, chủ shop duyệt ở Kế hoạch;
     Tự động ⇒ AI ghi thật nhưng đủ rào như chu kỳ: giá sàn, biên độ mỗi lần, mỗi SKU 1 lần / 24 giờ, giá chủ shop sửa tay để yên
     7 ngày, SKU chủ shop vừa huỷ kế hoạch để yên 14 ngày, tính chung trần thao tác ghi mỗi ngày. Kế hoạch AI lập ghi người lập «ai:…».

8. Đăng sản phẩm mới
   - Tab Sản phẩm → bảng «Hàng kho chưa có trên gian»: bấm «Đăng lên Lazada →». Form lấy tên, mô tả, ảnh (8 ảnh đầu, ảnh chính
     trước), tồn bán được và giá vốn từ kho. Chọn NGÀNH (Lazada gợi ý theo tên + ảnh, ngành gian đang dùng, hoặc gõ tìm không cần
     dấu — chỉ ngành cấp cuối), điền thuộc tính BẮT BUỘC của ngành, THƯƠNG HIỆU và GÓI HÀNG (cân nặng gram; dài, rộng, cao cm —
     Lazada nhận tối đa 40 kg, dài + rộng + cao ≤ 300 cm). Giá đăng = giá đề xuất theo phí của ĐÚNG ngành đó (muốn khác thì đặt
     lãi riêng cho mã / nhóm).
   - Thương hiệu: Lazada không cho tìm thương hiệu theo tên, nên Kengi quét DANH BẠ THƯƠNG HIỆU của Lazada một lần (khoảng 5 phút;
     form tự quét tiếp tới khi xong; 30 ngày quét lại). Không chọn ⇒ No Brand — gian LazMall không dùng được No Brand.
   - «Lập kế hoạch đăng» chỉ tạo KẾ HOẠCH, chưa gửi gì lên Lazada. Duyệt ở Kế hoạch (chế độ Tự động) thì Pilot soát lại từ đầu (giá
     vốn, phí, tồn, mã trùng trên Lazada), chuyển ảnh sang kho ảnh Lazada rồi tạo sản phẩm ĐÚNG MỘT lần. Mã mới vào danh mục gian và
     nối luôn mã kho — đổi giá, đẩy tồn dùng được ngay. Sản phẩm mới ở trạng thái Pending QC: Lazada duyệt nội dung (thường trong 24
     giờ) rồi mới hiện cho khách.
   - Chống trùng: mã kho đã có trên gian, hoặc SellerSku đã có trên Lazada (đọc thẳng — Lazada không chặn SellerSku trùng giữa hai
     mã) ⇒ không lập được. Mất kết nối lúc tạo ⇒ KẾT QUẢ KHÔNG RÕ: đừng đăng lại ngay — bấm Đồng bộ sản phẩm rồi kiểm trên Lazada
     Seller Center; 2 giờ sau Pilot mới cho đăng lại mã đó (soát bằng danh sách đọc thẳng từ Lazada).
   - Hồ sơ đăng hàng (Tự động hóa → «Hồ sơ đăng hàng», hoặc chọn «lưu làm hồ sơ» ở form): ngành + gói hàng + thuộc tính + thương hiệu
     theo NHÓM HÀNG kho hoặc theo MÃ. Bật «Tự đăng hàng mới» ở Sửa chính sách (mặc định TẮT) thì chu kỳ đăng tối đa N mặt hàng mỗi
     lượt — chỉ hàng CÓ HỒ SƠ, còn tồn, có giá vốn, có ảnh; hàng chưa có hồ sơ được báo theo nhóm. Ngành chưa đủ đơn để đo phí riêng
     ⇒ máy không tự đăng, lập nháp chờ người duyệt. Mỗi lần đăng tính một thao tác ghi.
   - Mô tả quá dài cho đường gửi (máy trung chuyển giới hạn độ dài yêu cầu) thì Kengi cắt bớt và ghi rõ trong kế hoạch — bổ sung trên
     Seller Center sau nếu cần. Ngành đòi thuộc tính dạng ẢNH (giấy chứng nhận…): Kengi chưa gửi được — đăng tay trên Seller Center.

9. Combo & quà tặng (Flexi Combo)
   - Tab Khuyến mãi → «Combo & quà tặng»: chọn SKU, điều kiện theo SỐ MÓN (mua từ N món) hoặc TIỀN ĐƠN (đơn từ A đồng), rồi một
     trong hai kiểu: GIẢM TIỀN (1–3 bậc, bậc sau ngưỡng cao hơn thì giảm nhiều hơn) hoặc TẶNG QUÀ (một bậc, quà là MỘT SKU của gian
     còn hàng, có giá vốn). Đặt số đơn tối đa dùng combo, ngày bắt đầu (hôm nay → 60 ngày) và kết thúc (dài tối đa như khuyến mãi).
   - Rào lãi tính ĐƠN XẤU NHẤT cho từng SKU: theo số món ⇒ đơn có SKU đó cùng các món RẺ NHẤT combo; theo tiền đơn ⇒ đơn vừa đủ
     ngưỡng. Giá sau combo phải ≥ giá sàn của SKU và mức giảm ≤ giảm tối đa của chính sách; quà thì lãi sau khi trừ phần giá vốn quà
     phải ≥ lãi ở giá sàn. Giả định Lazada chia tiền giảm theo tỷ lệ giá các món (Lazada chưa nói rõ); phí vận chuyển thêm của quà
     KHÔNG tính. SKU trượt bị loại, có ghi lý do. SKU đang có khuyến mãi thì tính trên giá khuyến mãi (khách được giảm chồng).
   - «Lập kế hoạch combo» chỉ tạo KẾ HOẠCH. Duyệt (chế độ Tự động) thì Pilot đọc lại giá, vốn, phí — SKU đổi giá hoặc không còn qua
     rào bị bỏ — rồi tạo combo ĐÚNG MỘT lần, thêm SKU, đọc lại combo trên Lazada. Tạo combo = 2 thao tác ghi, kết thúc = 1.
   - Trong thời gian combo, Pilot (chu kỳ, trợ lý AI, người) KHÔNG hạ giá gốc, không đặt / hạ giá khuyến mãi các SKU trong combo —
     nâng giá thì được. Kết thúc sớm: nút «Kết thúc» ở danh sách combo (Lazada không xoá combo, chỉ dừng).
   - Mất kết nối lúc tạo ⇒ Pilot dò lại theo tên + giờ; không thấy ⇒ KẾT QUẢ KHÔNG RÕ: đừng lập lại ngay — kiểm trên Lazada Seller
     Center → Khuyến mãi → Flexi Combo.
   - Cần quyền: app của gian phải có nhóm quyền «Flexicombo API» (open.lazada.com → App → API Permission), được duyệt rồi chủ shop
     uỷ quyền lại gian (Đơn Hàng Online → «Kênh bán hàng» → «Cấp lại quyền»). Tab Kết nối có bước «Quyền combo & quà tặng» để kiểm.

10. Chưa làm
   - Combo giảm theo % (Lazada không nói rõ con số gửi lên được hiểu thế nào), flash sale, voucher người bán.
`
