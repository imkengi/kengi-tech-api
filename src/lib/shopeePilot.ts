/* ═══════════════════════════════════════════════════════════════════════════════
 *  SHOPEE PILOT — bảng điều khiển bán hàng Shopee chạy TRÊN KENGI (31/10/2026)
 *
 *  Chủ shop có sẵn giao diện "Shopee Pilot" (chatbot/mcp/shopee/web, trước chạy bằng
 *  backend riêng trên máy Windows + catalog.local.json + worker). Chủ shop chọn: giữ giao
 *  diện, nối vào kengi. File này là phần máy chủ mà giao diện đó gọi
 *  (routes/shopeePilot.ts → /api/shopee-pilot/*), dữ liệu lấy từ KHO THẬT:
 *    - sản phẩm = listing của gian Shopee đã chọn + hàng kho chưa đăng (lib/shopeeThaoTac.timUngVien)
 *    - giá vốn, tồn bán được, phí sàn đo từ đơn đã đối soát (lib/giaShopee)
 *    - đăng / đổi giá đi ĐÚNG đường của tool MCP (dangSanPhamShopee / doiGiaShopee) ⇒ cùng rào giá sàn.
 *
 *  Mô hình của Pilot giữ nguyên: mọi thao tác ghi đi qua KẾ HOẠCH (draft) → THỰC THI.
 *  Chế độ 'preview' (mặc định) thì thực thi chỉ trả lại kế hoạch, không gọi Shopee.
 *  Rào của chính sách Pilot, máy chủ chặn chứ không dựa vào giao diện:
 *    - giá dưới giá sàn (biên tối thiểu sau phí sàn) — từ lib/giaShopee
 *    - đổi giá quá maxPriceChangeRate mỗi lần (trừ khi đang nâng lên giá sàn)
 *    - quá maxWritesPerDay lần ghi/ngày (giờ VN, tính cả lần hỏng)
 *    - khuyến mãi: giảm quá maxDiscountRate, dài quá maxCampaignDays, giá KM dưới sàn,
 *      mã vừa TĂNG giá trong promotionCooldownHoursAfterIncrease giờ; lúc THỰC THI soát lại
 *      từng dòng với giá vốn / phí / chính sách HIỆN TẠI (kế hoạch cũ không lọt giá dưới sàn)
 *    - giá sàn tính như mọi đơn đều qua affiliate (affiliateRate) và trừ thuế GTGT đầu ra (vatRate)
 *    - máy tự chạy (chu kỳ Tự động) KHÔNG đăng mới / hạ giá khi phí sàn chưa đủ tin (lib/giaShopee.lyDoPhiChuaDuTin):
 *      kế hoạch để nháp chờ người duyệt. TĂNG giá thì vẫn tự làm — lãi mỗi đơn tăng theo giá, không bao giờ lỗ thêm
 *    - CHƯA BIẾT PHÍ sàn của gian (09/11/2026: chưa đủ đơn để đo, chưa khai phí — không mượn số đo gian khác) ⇒ không
 *      giá nào tính / ghi được, người lẫn máy; chu kỳ báo MỘT dòng kèm đường khai phí (lib/giaShopee.dongChuKyChuaBietPhi)
 *    - khoá idempotency từ giao diện: bấm hai lần không ra hai kế hoạch; thực thi giành
 *      kế hoạch nguyên tử (draft → running) nên hai tab không chạy đúp.
 * ═══════════════════════════════════════════════════════════════════════════════ */

import crypto from 'crypto'
import { ToolError } from './mcpTypes'
import { tinhGiaDeXuat, danhGiaGia, chanGiaDuoiSan, lyDoPhiChuaDuTin, lyDoChuaBietPhi, dongChuKyChuaBietPhi, phiDuTinChoMay, type ThamSoGia, type KetQuaGia, type MauPhi } from './giaShopee'
import { doBieuPhiGianCuNhat } from './bieuPhiShopee'
import { moDichVuShopee, docMauPhiSanPham, docMauPhiTheoNganh, tomTatMauPhi, timHangKho, duongNganh, luuDanhMucSan } from './shopeeTuQuan'
import {
    num, giaVonHangLoat, soBan14Ngay, daBanCuaListing, timUngVien, dangSanPhamShopee, doiGiaShopee, timListing, LoiKhongRo, THIEU_MO_TA,
    chinhSachGia, giaSongShopee, maDangKhuyenMai, lyDoKhongHienLai, type ChinhSachGia, type GiaSongShopee, type UngVien,
} from './shopeeThaoTac'
import { baoChuShop, ketQuaDeBao } from './pilotBaoChuShop'
import { ghiDoiCauHinh, NHAN_SHOPEE } from './pilotDoiCauHinh'
import { cauDaoTon } from './dayTonLenSan'
import { apTonBanOnline } from './daChiNhanh'
import {
    chuanHoaDsLaiRieng, chuanHoaLaiRieng, polCua, khoaListing, khoaPhanLoai, khoaHangKho, moTaLaiRieng, TRAN_LAI_RIENG, type LaiRieng,
} from './laiRiengPilot'
import { goiYAnh, tomTatAnh, type GoiYAnh } from './goiYAnhSanPham'
import { khoDoiCua, khoDoiSql, docTrangThaiMay, chayDoi, cauTamDung, NHIP_GAC_DOI_MS, type KhoDoi, type TrangThaiMay } from './pilotDoi'

// ─── Chính sách ─────────────────────────────────────────────────────────────────

export interface ChinhSachPilot {
    targetMarginRate: number
    minMarginRate: number
    maxPriceChangeRate: number
    maxDiscountRate: number
    maxWritesPerDay: number
    maxCampaignDays: number
    priceStep: number
    packagingCost: number
    adsRate: number
    /** hoa hồng affiliate, tỷ lệ giá bán — CHỈ vào giá sàn: sàn tính như mọi đơn đều qua affiliate (01/11/2026) */
    affiliateRate: number
    /** thuế suất GTGT đầu ra (doanh nghiệp khấu trừ) — 0 với hộ kinh doanh vì Shopee đã khấu trừ trong tiền về */
    vatRate: number
    promotionCooldownHoursAfterIncrease: number
    /** chu kỳ tự đăng tối đa bao nhiêu mặt hàng (chỉ hàng có hồ sơ đăng) */
    maxPublishPerCycle: number
    /** Combo & quà tặng (05/12/2026, lib/comboPilot): chương trình dài tối đa bao nhiêu ngày */
    maxComboDays: number
    /** combo.enabled = mỗi chu kỳ soát combo / mua kèm / quà tặng do Pilot tạo (món nào xuống dưới giá sàn ⇒ gỡ — Tự động gỡ luôn,
     *  Xem trước để nháp); combo.tuLap = mỗi chu kỳ lập kế hoạch từ gợi ý tốt nhất — Tự động + phí đủ tin + gian còn dưới 5 chương
     *  trình Pilot thì TẠO LUÔN trên Shopee (qua rào lỗ từng món), còn lại để nháp chờ người. Cả hai mặc định TẮT. */
    automation: { publishNewProducts: boolean; reprice: boolean; campaign: { enabled: boolean }; syncStock: boolean; combo: { enabled: boolean; tuLap: boolean } }
    /** Lãi riêng theo nhóm hàng / mã hàng (12/11/2026, lib/laiRiengPilot) — vắng = mọi mặt hàng theo hai biên lãi chung ở trên.
     *  Tính giá cho MỘT mặt hàng thì lấy chính sách qua polCua(pol, khoa), đừng đọc thẳng targetMarginRate / minMarginRate. */
    marginRules?: LaiRieng[]
}

export const CHINH_SACH_MAC_DINH: ChinhSachPilot = {
    targetMarginRate: 0.15,
    minMarginRate: 0.05,
    maxPriceChangeRate: 0.1,
    maxDiscountRate: 0.3,
    maxWritesPerDay: 50,
    maxCampaignDays: 7,
    priceStep: 1000,
    packagingCost: 0,
    adsRate: 0,
    affiliateRate: 0,
    vatRate: 0,
    promotionCooldownHoursAfterIncrease: 24,
    maxPublishPerCycle: 3,
    maxComboDays: 30,
    automation: { publishNewProducts: true, reprice: true, campaign: { enabled: false }, syncStock: false, combo: { enabled: false, tuLap: false } },
}

const kep = (v: any, d: number, min: number, max: number) => Math.min(Math.max(num(v, d), min), max)

/** Chuẩn hoá chính sách người gửi lên — số lạ thì về mặc định, kẹp trong khoảng an toàn. */
export function chuanHoaChinhSach(x: any): ChinhSachPilot {
    const m = CHINH_SACH_MAC_DINH
    const minMargin = kep(x?.minMarginRate, m.minMarginRate, 0, 0.8)
    const tu = x?.automation || {}
    const laiRieng = chuanHoaDsLaiRieng(x?.marginRules)
    return {
        // chỉ mang trường khi có quy tắc — chính sách chưa khai giữ đúng hình cũ (so sánh / sổ đổi cấu hình không đổi)
        ...(laiRieng.length ? { marginRules: laiRieng } : {}),
        minMarginRate: minMargin,
        targetMarginRate: Math.max(minMargin, kep(x?.targetMarginRate, m.targetMarginRate, 0, 0.8)),
        maxPriceChangeRate: kep(x?.maxPriceChangeRate, m.maxPriceChangeRate, 0.01, 1),
        maxDiscountRate: kep(x?.maxDiscountRate, m.maxDiscountRate, 0.01, 0.9),
        maxWritesPerDay: Math.floor(kep(x?.maxWritesPerDay, m.maxWritesPerDay, 1, 1000)),
        maxCampaignDays: Math.floor(kep(x?.maxCampaignDays, m.maxCampaignDays, 1, 180)),
        priceStep: Math.floor(kep(x?.priceStep, m.priceStep, 1, 100000)),
        packagingCost: kep(x?.packagingCost, m.packagingCost, 0, 1e7),
        adsRate: kep(x?.adsRate, m.adsRate, 0, 0.5),
        affiliateRate: kep(x?.affiliateRate, m.affiliateRate, 0, 0.5),
        vatRate: kep(x?.vatRate, m.vatRate, 0, 0.1),
        promotionCooldownHoursAfterIncrease: kep(x?.promotionCooldownHoursAfterIncrease, m.promotionCooldownHoursAfterIncrease, 0, 24 * 30),
        maxPublishPerCycle: Math.floor(kep(x?.maxPublishPerCycle, m.maxPublishPerCycle, 0, 20)),
        maxComboDays: Math.floor(kep(x?.maxComboDays, m.maxComboDays, 1, 180)),
        automation: {
            publishNewProducts: typeof tu.publishNewProducts === 'boolean' ? tu.publishNewProducts : m.automation.publishNewProducts,
            reprice: typeof tu.reprice === 'boolean' ? tu.reprice : m.automation.reprice,
            campaign: { enabled: typeof tu?.campaign?.enabled === 'boolean' ? tu.campaign.enabled : m.automation.campaign.enabled },
            syncStock: typeof tu.syncStock === 'boolean' ? tu.syncStock : m.automation.syncStock,
            combo: {
                enabled: typeof tu?.combo?.enabled === 'boolean' ? tu.combo.enabled : m.automation.combo.enabled,
                tuLap: typeof tu?.combo?.tuLap === 'boolean' ? tu.combo.tuLap : m.automation.combo.tuLap,
            },
        },
    }
}

/** Chính sách Pilot → tham số giá kiểu tool (lib/shopeeThaoTac.chinhSachGia). */
export function thamSoGia(p: ChinhSachPilot) {
    return {
        bien_loi_nhuan: p.targetMarginRate * 100,
        bien_toi_thieu: p.minMarginRate * 100,
        phi_dong_goi: p.packagingCost,
        phi_quang_cao: p.adsRate * 100,
        hoa_hong_affiliate: p.affiliateRate * 100,
        thue_gtgt: p.vatRate * 100,
        lam_tron: p.priceStep,
    }
}

/** Chính sách Pilot làm `nen` cho thao tác ghi (lib/shopeeThaoTac): tham số truyền vào chỉ được chặt hơn. */
export function nenGia(p: ChinhSachPilot): ChinhSachGia {
    return chinhSachGia(thamSoGia(p))
}

/** Tham số rào giá AI truyền vào tool ghi (bien_toi_thieu, phi_dong_goi, phi_quang_cao, hoa_hong_affiliate, thue_gtgt) — tool
 *  AI đi qua kế hoạch Pilot từ 09/11/2026 (X-03/SP-02) mà vẫn giữ quy ước cũ: tham số AI chỉ được CHẶT hơn chính sách
 *  (lib/shopeeThaoTac.chinhSachGia với nền = chính sách). Kế hoạch lưu tham số GỐC, lúc thực thi chặt lại theo chính sách HIỆN
 *  TẠI. Biên mục tiêu / bước làm tròn không phải rào nên không đè. */
export function chinhSachChatHon<T extends ChinhSachPilot>(pol: T, thamSo: any): T {
    // generic để giữ `laiRieng` (quy tắc lãi riêng đang áp — polCua) cho kế hoạch nói ra
    if (!thamSo || typeof thamSo !== 'object') return pol
    const cs = chinhSachGia(thamSo, nenGia(pol))
    const san = cs.bienToiThieuPct / 100
    return {
        ...pol, minMarginRate: san, targetMarginRate: Math.max(pol.targetMarginRate, san), packagingCost: cs.phiDongGoi,
        adsRate: cs.phiQuangCaoPct / 100, affiliateRate: cs.phiAffiliatePct / 100, vatRate: cs.thueGtgtPct / 100,
    }
}

/** Lọc tham số rào giá AI thật sự truyền (bỏ trống thì không lưu vào kế hoạch). */
export function thamSoRaoAi(a: any): Record<string, number> | null {
    const ra: Record<string, number> = {}
    for (const k of ['bien_toi_thieu', 'phi_dong_goi', 'phi_quang_cao', 'hoa_hong_affiliate', 'thue_gtgt']) {
        if (a?.[k] !== undefined && a?.[k] !== null && a?.[k] !== '' && Number.isFinite(Number(a[k]))) ra[k] = Number(a[k])
    }
    return Object.keys(ra).length ? ra : null
}

/**
 * Chính sách Pilot của cửa hàng cho tool AI (routes/mcpShopeeTools) — đọc thẳng, KHÔNG tạo bảng hộ.
 * Chưa từng dùng Pilot (chưa có bảng / chưa lưu) ⇒ mặc định (đúng mức tool vẫn dùng: mục tiêu 15%, sàn 5%).
 * Đọc HỎNG vì lý do khác ⇒ ném lỗi: rơi về mặc định có thể LỎNG hơn mức chủ shop đặt — rào an toàn không mở khi hỏng.
 */
export async function docChinhSachPilot(prisma: any): Promise<ChinhSachPilot> {
    let r: any
    try {
        [r] = await prisma.$queryRawUnsafe(`SELECT policy FROM "ShopeePilotConfig" WHERE id = 'default'`)
    } catch (e: any) {
        const loi = `${e?.message || e} ${JSON.stringify(e?.meta || {})}`
        if (/42P01|does not exist|không tồn tại/i.test(loi)) return chuanHoaChinhSach({})
        throw new ToolError('Không đọc được chính sách Shopee Pilot của cửa hàng — không ghi giá khi chưa biết giá sàn chủ shop đặt. Thử lại sau.')
    }
    return chuanHoaChinhSach(docJson(r?.policy, {}))
}

/** Chính sách → tham số tính giá (lib/giaShopee). Chỉ đọc các trường giá — chính sách TikTok Pilot cùng tên trường; nút tay
 *  "Đẩy giá lên sàn" (lib/dayGiaLenSan, 09/11/2026) dùng chung để giá sàn ở đó đúng bằng giá sàn Pilot tính. */
export function thamSoTinh(p: Pick<ChinhSachPilot, 'targetMarginRate' | 'minMarginRate' | 'packagingCost' | 'adsRate' | 'affiliateRate' | 'vatRate' | 'priceStep'>, giaVon: number, phi: MauPhi): ThamSoGia {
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

/**
 * HỒ SƠ ĐĂNG HÀNG (01/11/2026): kho Kengi không có ngành Shopee, cân nặng, thuộc tính — chủ shop khai
 * MỘT lần cho cả NHÓM HÀNG (theo tên nhóm trong kho) hoặc cho MỘT MÃ; chu kỳ dùng hồ sơ để tự đăng.
 * Hồ sơ theo mã thắng hồ sơ theo nhóm.
 */
export interface HoSoDang {
    id: string
    scope: 'nhom' | 'sku'
    key: string
    categoryId: number
    categoryPath?: string
    weightGram: number
    attributes: { attribute_id: number; value_id?: number; gia_tri?: string; don_vi?: string }[]
    brandId?: number
    brandName?: string
    hidden?: boolean
    updatedAt?: number
}

/** `allChannels` (03/11/2026): lượt theo lịch chạy chu kỳ cho MỌI gian Shopee của cửa hàng (cùng chính sách) —
 *  trước chỉ chạy được gian đang chọn, cửa hàng ba gian thì hai gian không bao giờ tự động. */
export interface LichPilot { enabled: boolean; intervalMinutes: number; allChannels?: boolean }

export interface CauHinhPilot {
    channelId: string | null
    executionMode: 'preview' | 'auto'
    policy: ChinhSachPilot
    updatedAt: number
    profiles: HoSoDang[]
    schedule: LichPilot
    nextRunAt: number | null
    lastRunAt: number | null
    lastResult: any
}

export const LICH_MAC_DINH: LichPilot = { enabled: false, intervalMinutes: 180 }

export function chuanHoaLich(x: any): LichPilot {
    return {
        enabled: x?.enabled === true, intervalMinutes: Math.floor(kep(x?.intervalMinutes, LICH_MAC_DINH.intervalMinutes, 30, 24 * 60)),
        ...(x?.allChannels === true ? { allChannels: true } : {}),
    }
}

/** Chuẩn hoá một hồ sơ người gửi lên. Ném ToolError nếu thiếu thứ bắt buộc. */
export function chuanHoaHoSo(x: any): HoSoDang {
    const scope = x?.scope === 'sku' ? 'sku' : 'nhom'
    const key = String(x?.key || '').trim()
    if (!key) throw new ToolError(scope === 'sku' ? 'Nhập mã hàng cho hồ sơ' : 'Chọn nhóm hàng cho hồ sơ')
    const categoryId = Math.floor(num(x?.categoryId, 0))
    if (!(categoryId > 0)) throw new ToolError('Chọn ngành hàng Shopee cho hồ sơ')
    const weightGram = Math.round(num(x?.weightGram, 0))
    if (!(weightGram > 0) || weightGram > 300000) throw new ToolError('Cân nặng đã đóng gói phải là số gram thật (> 0)')
    const attributes = (Array.isArray(x?.attributes) ? x.attributes : [])
        .map((a: any) => ({
            attribute_id: Math.floor(num(a?.attribute_id, 0)),
            ...(num(a?.value_id, 0) > 0 ? { value_id: Math.floor(num(a.value_id, 0)) } : {}),
            ...(String(a?.gia_tri ?? '').trim() ? { gia_tri: String(a.gia_tri).trim().slice(0, 200) } : {}),
            ...(a?.don_vi ? { don_vi: String(a.don_vi).slice(0, 20) } : {}),
        }))
        .filter((a: any) => a.attribute_id > 0 && (a.value_id || a.gia_tri))
    return {
        id: String(x?.id || crypto.randomUUID()),
        scope, key: key.slice(0, 120), categoryId,
        ...(x?.categoryPath ? { categoryPath: String(x.categoryPath).slice(0, 300) } : {}),
        weightGram, attributes,
        ...(num(x?.brandId, 0) > 0 ? { brandId: Math.floor(num(x.brandId, 0)), brandName: String(x?.brandName || '').slice(0, 100) } : {}),
        hidden: x?.hidden === true,
        updatedAt: Date.now(),
    }
}

/** Hồ sơ áp cho một mặt hàng: theo mã trước, rồi theo nhóm (so tên không phân biệt hoa thường). */
export function timHoSo(profiles: HoSoDang[], sku: string, nhom?: string | null): HoSoDang | null {
    const t = (v: any) => String(v || '').trim().toLowerCase()
    return profiles.find(h => h.scope === 'sku' && t(h.key) === t(sku))
        || (nhom ? profiles.find(h => h.scope === 'nhom' && t(h.key) === t(nhom)) : undefined)
        || null
}

/** Chính sách cho MỘT mặt hàng kho theo SKU (đăng mới — chưa có listing): lãi riêng theo mã / nhóm hàng của nó (lib/laiRiengPilot).
 *  Chưa khai quy tắc nào ⇒ khỏi tra kho. Không thấy hàng (ToolError) ⇒ chỉ khớp được quy tắc theo đúng mã gửi lên — đường đăng tự
 *  dừng ở bước tra hàng với lý do của nó. Đọc CSDL hỏng ⇒ NÉM (không lặng lẽ tính theo mức chung: sàn nhóm 20% thành sàn chung 5%). */
async function polMaKho(prisma: any, pol: ChinhSachPilot, sku: unknown): Promise<ChinhSachPilot & { laiRieng?: LaiRieng }> {
    if (!pol.marginRules?.length) return pol
    const s = String(sku ?? '').trim()
    if (!s) return pol
    let p: any = null
    try { p = await timHangKho(prisma, s) } catch (e: any) { if (!(e instanceof ToolError)) throw e }
    return polCua(pol, khoaHangKho(p, s))
}

function cauHinhMacDinh(): CauHinhPilot {
    return { channelId: null, executionMode: 'preview', policy: chuanHoaChinhSach({}), updatedAt: 0, profiles: [], schedule: { ...LICH_MAC_DINH }, nextRunAt: null, lastRunAt: null, lastResult: null }
}

// ─── Kho lưu (kế hoạch, nhật ký ghi, cấu hình) ──────────────────────────────────

export interface KeHoach {
    id: string
    /** combo = Bundle Deal, addon = Mua kèm deal sốc / Quà tặng kèm, combo-sua = kết thúc / xoá / gỡ món (lib/comboPilot, 05/12/2026) */
    kind: 'publish' | 'price' | 'campaign' | 'combo' | 'addon' | 'combo-sua'
    status: string
    idempotencyKey: string | null
    data: any
    result: any
    createdBy: string | null
    createdAt: number
    updatedAt: number
}
export interface NhatKy { id: string; action: string; status: string; planId: string | null; payload: any; response: any; createdAt: number }

export interface KhoPilot {
    docCauHinh(): Promise<CauHinhPilot | null>
    luuCauHinh(c: CauHinhPilot): Promise<void>
    taoKeHoach(k: KeHoach): Promise<KeHoach>
    timKeHoachTheoKhoa(khoa: string): Promise<KeHoach | null>
    layKeHoach(id: string): Promise<KeHoach | null>
    /** draft → running, nguyên tử. false = bản khác đã giành / không còn là draft. */
    gianhKeHoach(id: string): Promise<boolean>
    capNhatKeHoach(id: string, status: string, result: any): Promise<void>
    dsKeHoach(lim: number): Promise<KeHoach[]>
    /** kế hoạch còn MỞ (nháp chờ duyệt / đang chạy) + kế hoạch huỷ từ mốc `huyTuLuc` — chu kỳ né mã đang chờ duyệt / người
     *  vừa huỷ, huỷ nháp quá hạn, bắt lượt kẹt */
    dsKeHoachMo(huyTuLuc: number): Promise<KeHoach[]>
    /** draft → cancelled (kèm result), nguyên tử. false = không còn là nháp. */
    huyKeHoach(id: string, result: any): Promise<boolean>
    /** Kế hoạch các loại `kinds` lập từ mốc `tuLuc`, mới nhất trước (≤ 1000) — Combo & Quà tặng tìm deal Pilot đã tạo
     *  (05/12/2026; dsKeHoach chỉ có N kế hoạch MỚI NHẤT mọi loại — gian đổi giá nhiều thì deal 3 tuần trước đã trôi khỏi đó). */
    dsKeHoachTheoLoai(kinds: string[], tuLuc: number): Promise<KeHoach[]>
    ghiNhatKy(w: Omit<NhatKy, 'id' | 'createdAt'>): Promise<void>
    dsNhatKy(lim: number): Promise<NhatKy[]>
    /** Số lệnh ghi lên sàn từ mốc `ms` (không tính dòng 'config'). `channelId` = chỉ đếm lệnh của MỘT gian (payload.channelId) —
     *  chế độ đội (chạy nhiều gian, 05/12/2026) tính trần ghi / ngày RIÊNG từng gian. */
    demGhiTuLuc(ms: number, channelId?: string | null): Promise<number>
    /** Lần gần nhất (ms) đổi giá TĂNG thành công cho SKU này qua Pilot, null nếu chưa có. */
    lanTangGiaCuoi(sku: string): Promise<number | null>
    /** Lần gần nhất (ms, từ mốc `tuLuc`) MỘT mã Shopee được đổi giá qua Pilot — người, chu kỳ hay tool AI; tính cả lần KHÔNG RÕ đã
     *  lên Shopee chưa (có thể đã lên). Cho khoảng nghỉ 24 giờ của máy (X-03/SP-02, 09/11/2026). null = chưa đổi lần nào. */
    lanDoiGiaCuoi(itemId: string, tuLuc: number): Promise<number | null>
    /** Số thao tác `action` đã lên (hoặc không rõ đã lên) Shopee của MỘT gian từ mốc `tuLuc` — trần ẩn hàng của tool AI. */
    demThaoTacGian(action: string, channelId: string, tuLuc: number): Promise<number>
    /** Giành lượt chạy theo lịch: dời nextRunAt từ `cu` sang `moi` — chỉ một bản máy giành được. */
    gianhLich(cu: number, moi: number): Promise<boolean>
    ghiKetQuaLich(luc: number, ketQua: any): Promise<void>
    /** Con trỏ soát xoay vòng của chu kỳ đổi giá, MỖI GIAN một con trỏ (SP-07, 09/11/2026) — null = chưa soát lô nào. */
    docConTro(channelId: string): Promise<ConTroSoat | null>
    /** Ghi con trỏ của MỘT gian, nguyên tử, không đụng cấu hình người sửa (chế độ, chính sách, lịch). */
    luuConTro(channelId: string, v: ConTroSoat): Promise<void>
}

/** Vị trí soát xoay vòng (SP-07, 09/11/2026): `sau` = mã Shopee (platformProductId) CUỐI của lô vừa soát xong — lô kế bắt đầu
 *  ở mã đứng sau nó theo thứ tự ổn định (soThuTuMa). Lưu theo mã chứ không theo số thứ tự: listing thêm / bớt giữa hai chu kỳ
 *  thì lô kế vẫn nối đúng chỗ, không nhảy cóc qua mã nào. Nằm trong cột JSON `schedule` (khoá `conTro`) của dòng cấu hình —
 *  KHÔNG đổi schema, KHÔNG migration. */
export interface ConTroSoat { sau: string; luc: number }

const docJson = (s: any, d: any = null) => { try { return s ? JSON.parse(s) : d } catch { return d } }

/** Ba bảng của Pilot — tạo lười lần đầu dùng (và trong /admin/migrate). Cột thời gian là epoch ms (BIGINT)
 *  để khỏi lệch múi giờ giữa timestamp không múi giờ của Prisma và giờ phiên Postgres. */
export const SQL_TAO_BANG_PILOT = [
    `CREATE TABLE IF NOT EXISTS "ShopeePilotConfig" (
        "id" TEXT NOT NULL, "channelId" TEXT, "executionMode" TEXT NOT NULL DEFAULT 'preview',
        "policy" TEXT NOT NULL DEFAULT '{}', "updatedAt" BIGINT NOT NULL DEFAULT 0,
        CONSTRAINT "ShopeePilotConfig_pkey" PRIMARY KEY ("id"))`,
    `ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "profiles" TEXT NOT NULL DEFAULT '[]'`,
    `ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "schedule" TEXT NOT NULL DEFAULT '{}'`,
    `ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "nextRunAt" BIGINT`,
    `ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "lastRunAt" BIGINT`,
    `ALTER TABLE "ShopeePilotConfig" ADD COLUMN IF NOT EXISTS "lastResult" TEXT`,
    `CREATE TABLE IF NOT EXISTS "ShopeePilotPlan" (
        "id" TEXT NOT NULL, "kind" TEXT NOT NULL, "status" TEXT NOT NULL, "idempotencyKey" TEXT,
        "data" TEXT NOT NULL DEFAULT '{}', "result" TEXT, "createdBy" TEXT,
        "createdAt" BIGINT NOT NULL, "updatedAt" BIGINT NOT NULL,
        CONSTRAINT "ShopeePilotPlan_pkey" PRIMARY KEY ("id"))`,
    `CREATE UNIQUE INDEX IF NOT EXISTS "ShopeePilotPlan_idempotencyKey_key" ON "ShopeePilotPlan"("idempotencyKey")`,
    `CREATE INDEX IF NOT EXISTS "ShopeePilotPlan_createdAt_idx" ON "ShopeePilotPlan"("createdAt")`,
    `CREATE TABLE IF NOT EXISTS "ShopeePilotWrite" (
        "id" TEXT NOT NULL, "action" TEXT NOT NULL, "status" TEXT NOT NULL, "planId" TEXT,
        "payload" TEXT NOT NULL DEFAULT '{}', "response" TEXT, "createdAt" BIGINT NOT NULL,
        CONSTRAINT "ShopeePilotWrite_pkey" PRIMARY KEY ("id"))`,
    `CREATE INDEX IF NOT EXISTS "ShopeePilotWrite_createdAt_idx" ON "ShopeePilotWrite"("createdAt")`,
]

const daTaoBang = new WeakSet<object>()

const COT_KH = `id, kind, status, "idempotencyKey", data, result, "createdBy", "createdAt"::float8 AS "createdAt", "updatedAt"::float8 AS "updatedAt"`
function hangKeHoach(r: any): KeHoach {
    return {
        id: r.id, kind: r.kind, status: r.status, idempotencyKey: r.idempotencyKey ?? null,
        data: docJson(r.data, {}), result: docJson(r.result, null), createdBy: r.createdBy ?? null,
        createdAt: Number(r.createdAt), updatedAt: Number(r.updatedAt),
    }
}

/** Kho lưu trên schema của cửa hàng (raw SQL — không phụ thuộc client Prisma sinh lại). */
export function khoSql(prisma: any): KhoPilot {
    const chacBang = async () => {
        if (daTaoBang.has(prisma)) return
        for (const sql of SQL_TAO_BANG_PILOT) await prisma.$executeRawUnsafe(sql)
        daTaoBang.add(prisma)
    }
    const q = async (sql: string, ...v: any[]) => { await chacBang(); return prisma.$queryRawUnsafe(sql, ...v) as Promise<any[]> }
    const x = async (sql: string, ...v: any[]) => { await chacBang(); return prisma.$executeRawUnsafe(sql, ...v) as Promise<number> }
    return {
        async docCauHinh() {
            const [r] = await q(`SELECT "channelId", "executionMode", policy, profiles, schedule, "updatedAt"::float8 AS "updatedAt",
                                        "nextRunAt"::float8 AS "nextRunAt", "lastRunAt"::float8 AS "lastRunAt", "lastResult"
                                   FROM "ShopeePilotConfig" WHERE id = 'default'`)
            if (!r) return null
            const hs = docJson(r.profiles, [])
            return {
                channelId: r.channelId ?? null, executionMode: r.executionMode === 'auto' ? 'auto' : 'preview',
                policy: chuanHoaChinhSach(docJson(r.policy, {})), updatedAt: Number(r.updatedAt) || 0,
                profiles: Array.isArray(hs) ? hs : [], schedule: chuanHoaLich(docJson(r.schedule, {})),
                nextRunAt: r.nextRunAt == null ? null : Number(r.nextRunAt), lastRunAt: r.lastRunAt == null ? null : Number(r.lastRunAt),
                lastResult: docJson(r.lastResult, null),
            }
        },
        async luuCauHinh(c) {
            // KHÔNG ghi lastRunAt / lastResult ở đây — đó là việc của lượt chạy theo lịch (ghiKetQuaLich)
            /* Con trỏ soát (SP-07, 09/11/2026) ở chung cột `schedule` nhưng KHÔNG thuộc cấu hình người sửa (chuanHoaLich bỏ nó
             * đi) ⇒ đọc lại rồi giữ, kẻo mỗi lần chủ shop lưu chính sách là chu kỳ quay về lô đầu. Đọc lỏng (docJson): cột hỏng
             * thì vẫn lưu được cấu hình. Chu kỳ ghi con trỏ chen giữa lúc đọc và lúc ghi ⇒ mất một bước, lô đó soát lại — không sót. */
            const [cu] = await q(`SELECT schedule FROM "ShopeePilotConfig" WHERE id = 'default'`)
            const conTro = docJson(cu?.schedule, {})?.conTro
            const lich = { ...(c.schedule || LICH_MAC_DINH), ...(conTro && typeof conTro === 'object' && !Array.isArray(conTro) ? { conTro } : {}) }
            await x(`INSERT INTO "ShopeePilotConfig" (id, "channelId", "executionMode", policy, profiles, schedule, "nextRunAt", "updatedAt")
                     VALUES ('default', $1, $2, $3, $4, $5, $6, $7)
                     ON CONFLICT (id) DO UPDATE SET "channelId" = EXCLUDED."channelId", "executionMode" = EXCLUDED."executionMode",
                     policy = EXCLUDED.policy, profiles = EXCLUDED.profiles, schedule = EXCLUDED.schedule,
                     "nextRunAt" = EXCLUDED."nextRunAt", "updatedAt" = EXCLUDED."updatedAt"`,
                c.channelId, c.executionMode, JSON.stringify(c.policy), JSON.stringify(c.profiles || []), JSON.stringify(lich), c.nextRunAt, Date.now())
        },
        async docConTro(channelId) {
            const [r] = await q(`SELECT schedule FROM "ShopeePilotConfig" WHERE id = 'default'`)
            const v = docJson(r?.schedule, {})?.conTro?.[channelId]
            return v && typeof v.sau === 'string' ? { sau: v.sau, luc: Number(v.luc) || 0 } : null
        },
        async luuConTro(channelId, v) {
            /* MỘT câu, nguyên tử: chỉ thay schedule.conTro[gian] — không ghi đè chế độ / chính sách chủ shop vừa đổi giữa chu kỳ.
             * Chưa có dòng cấu hình (chu kỳ tay khi cửa hàng một gian chưa lưu chính sách) ⇒ thêm dòng mặc định chỉ mang con trỏ:
             * mọi cột khác lấy DEFAULT của bảng = y như cauHinhMacDinh (Xem trước, lịch tắt). */
            await x(`INSERT INTO "ShopeePilotConfig" (id, schedule) VALUES ('default', $3)
                     ON CONFLICT (id) DO UPDATE SET schedule = (
                         jsonb_set(
                             COALESCE(NULLIF("ShopeePilotConfig".schedule, '')::jsonb, '{}'::jsonb)
                                 || jsonb_build_object('conTro', CASE WHEN jsonb_typeof(COALESCE(NULLIF("ShopeePilotConfig".schedule, '')::jsonb, '{}'::jsonb)->'conTro') = 'object'
                                                                      THEN COALESCE(NULLIF("ShopeePilotConfig".schedule, '')::jsonb, '{}'::jsonb)->'conTro' ELSE '{}'::jsonb END),
                             ARRAY['conTro', $1::text], $2::jsonb, true)
                     )::text`,
                channelId, JSON.stringify(v), JSON.stringify({ conTro: { [channelId]: v } }))
        },
        async gianhLich(cu, moi) {
            return (await x(`UPDATE "ShopeePilotConfig" SET "nextRunAt" = $2 WHERE id = 'default' AND "nextRunAt" = $1`, cu, moi)) === 1
        },
        async ghiKetQuaLich(luc, ketQua) {
            await x(`UPDATE "ShopeePilotConfig" SET "lastRunAt" = $1, "lastResult" = $2 WHERE id = 'default'`, luc, JSON.stringify(ketQua).slice(0, 20000))
        },
        async taoKeHoach(k) {
            const rs = await q(`INSERT INTO "ShopeePilotPlan" (id, kind, status, "idempotencyKey", data, result, "createdBy", "createdAt", "updatedAt")
                                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT ("idempotencyKey") DO NOTHING RETURNING ${COT_KH}`,
                k.id, k.kind, k.status, k.idempotencyKey, JSON.stringify(k.data), k.result == null ? null : JSON.stringify(k.result), k.createdBy, k.createdAt, k.updatedAt)
            if (rs[0]) return hangKeHoach(rs[0])
            const cu = k.idempotencyKey ? await this.timKeHoachTheoKhoa(k.idempotencyKey) : null
            if (!cu) throw new Error('Không lưu được kế hoạch')
            return cu
        },
        async timKeHoachTheoKhoa(khoa) {
            const [r] = await q(`SELECT ${COT_KH} FROM "ShopeePilotPlan" WHERE "idempotencyKey" = $1`, khoa)
            return r ? hangKeHoach(r) : null
        },
        async layKeHoach(id) {
            const [r] = await q(`SELECT ${COT_KH} FROM "ShopeePilotPlan" WHERE id = $1`, id)
            return r ? hangKeHoach(r) : null
        },
        async gianhKeHoach(id) {
            return (await x(`UPDATE "ShopeePilotPlan" SET status = 'running', "updatedAt" = $2 WHERE id = $1 AND status = 'draft'`, id, Date.now())) === 1
        },
        async capNhatKeHoach(id, status, result) {
            await x(`UPDATE "ShopeePilotPlan" SET status = $2, result = $3, "updatedAt" = $4 WHERE id = $1`, id, status, result == null ? null : JSON.stringify(result), Date.now())
        },
        async dsKeHoach(lim) {
            return (await q(`SELECT ${COT_KH} FROM "ShopeePilotPlan" ORDER BY "createdAt" DESC LIMIT $1`, lim)).map(hangKeHoach)
        },
        async dsKeHoachMo(huyTuLuc) {
            return (await q(`SELECT ${COT_KH} FROM "ShopeePilotPlan" WHERE status IN ('draft', 'running') OR (status = 'cancelled' AND "updatedAt" >= $1)
                             ORDER BY "createdAt" DESC LIMIT 2000`, huyTuLuc)).map(hangKeHoach)
        },
        async huyKeHoach(id, result) {
            return (await x(`UPDATE "ShopeePilotPlan" SET status = 'cancelled', result = $2, "updatedAt" = $3 WHERE id = $1 AND status = 'draft'`,
                id, result == null ? null : JSON.stringify(result), Date.now())) === 1
        },
        async dsKeHoachTheoLoai(kinds, tuLuc) {
            return (await q(`SELECT ${COT_KH} FROM "ShopeePilotPlan" WHERE kind = ANY($1::text[]) AND "createdAt" >= $2 ORDER BY "createdAt" DESC LIMIT 1000`,
                kinds, tuLuc)).map(hangKeHoach)
        },
        async ghiNhatKy(w) {
            await x(`INSERT INTO "ShopeePilotWrite" (id, action, status, "planId", payload, response, "createdAt") VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                crypto.randomUUID(), w.action, w.status, w.planId, JSON.stringify(w.payload ?? {}), w.response == null ? null : JSON.stringify(w.response).slice(0, 20000), Date.now())
        },
        async dsNhatKy(lim) {
            const rs = await q(`SELECT id, action, status, "planId", payload, response, "createdAt"::float8 AS "createdAt" FROM "ShopeePilotWrite" ORDER BY "createdAt" DESC LIMIT $1`, lim)
            return rs.map(r => ({ id: r.id, action: r.action, status: r.status, planId: r.planId ?? null, payload: docJson(r.payload, {}), response: docJson(r.response, null), createdAt: Number(r.createdAt) }))
        },
        async demGhiTuLuc(ms, channelId) {
            // dòng 'config' (ai đổi cấu hình, X-14) không phải lệnh ghi lên Shopee — không tính trần ghi / ngày
            const [r] = channelId
                ? await q(`SELECT COUNT(*)::int AS n FROM "ShopeePilotWrite" WHERE "createdAt" >= $1 AND action <> 'config' AND payload::jsonb->>'channelId' = $2`, ms, String(channelId))
                : await q(`SELECT COUNT(*)::int AS n FROM "ShopeePilotWrite" WHERE "createdAt" >= $1 AND action <> 'config'`, ms)
            return Number(r?.n) || 0
        },
        async lanTangGiaCuoi(sku) {
            const [r] = await q(`SELECT MAX("updatedAt")::float8 AS t FROM "ShopeePilotPlan"
                                 WHERE kind = 'price' AND status = 'succeeded' AND LOWER(data::jsonb->>'sku') = LOWER($1)
                                   AND (data::jsonb->>'price')::float8 > (data::jsonb->'snapshot'->>'price')::float8`, sku)
            return r?.t ? Number(r.t) : null
        },
        async lanDoiGiaCuoi(itemId, tuLuc) {
            const [r] = await q(`SELECT MAX("updatedAt")::float8 AS t FROM "ShopeePilotPlan"
                                 WHERE kind = 'price' AND status IN ('succeeded', 'uncertain') AND "updatedAt" >= $2 AND data::jsonb->>'itemId' = $1`, String(itemId), tuLuc)
            return r?.t ? Number(r.t) : null
        },
        async demThaoTacGian(action, channelId, tuLuc) {
            const [r] = await q(`SELECT COUNT(*)::int AS n FROM "ShopeePilotWrite"
                                 WHERE "createdAt" >= $3 AND action = $1 AND status IN ('succeeded', 'uncertain') AND payload::jsonb->>'channelId' = $2`, action, channelId, tuLuc)
            return Number(r?.n) || 0
        },
    }
}

/** Kho trong bộ nhớ — cho bộ kiểm (cùng hợp đồng với khoSql). */
export function khoBoNho(): KhoPilot & { _keHoach: KeHoach[]; _nhatKy: NhatKy[] } {
    let cfg: CauHinhPilot | null = null
    const keHoach: KeHoach[] = []
    const nhatKy: NhatKy[] = []
    // con trỏ soát theo gian — tách khỏi cfg như bản SQL: lưu cấu hình không xoá con trỏ
    const conTro: Record<string, ConTroSoat> = {}
    const sao = <T>(v: T): T => JSON.parse(JSON.stringify(v))
    return {
        _keHoach: keHoach, _nhatKy: nhatKy,
        async docCauHinh() { return cfg ? sao(cfg) : null },
        async luuCauHinh(c) { cfg = sao({ ...c, lastRunAt: cfg?.lastRunAt ?? null, lastResult: cfg?.lastResult ?? null, updatedAt: Date.now() }) },
        async docConTro(channelId) { return conTro[channelId] ? sao(conTro[channelId]) : null },
        async luuConTro(channelId, v) { conTro[channelId] = sao(v) },
        async gianhLich(cu, moi) { if (!cfg || cfg.nextRunAt !== cu) return false; cfg.nextRunAt = moi; return true },
        async ghiKetQuaLich(luc, ketQua) { if (cfg) { cfg.lastRunAt = luc; cfg.lastResult = sao(ketQua) } },
        async taoKeHoach(k) {
            const cu = k.idempotencyKey ? keHoach.find(x => x.idempotencyKey === k.idempotencyKey) : null
            if (cu) return sao(cu)
            keHoach.push(sao(k)); return sao(k)
        },
        async timKeHoachTheoKhoa(khoa) { const k = keHoach.find(x => x.idempotencyKey === khoa); return k ? sao(k) : null },
        async layKeHoach(id) { const k = keHoach.find(x => x.id === id); return k ? sao(k) : null },
        async gianhKeHoach(id) { const k = keHoach.find(x => x.id === id); if (!k || k.status !== 'draft') return false; k.status = 'running'; return true },
        async capNhatKeHoach(id, status, result) { const k = keHoach.find(x => x.id === id); if (k) { k.status = status; k.result = sao(result); k.updatedAt = Date.now() } },
        async dsKeHoach(lim) { return sao([...keHoach].sort((a, b) => b.createdAt - a.createdAt).slice(0, lim)) },
        async dsKeHoachMo(huyTuLuc) {
            return sao(keHoach.filter(k => k.status === 'draft' || k.status === 'running' || (k.status === 'cancelled' && k.updatedAt >= huyTuLuc)).sort((a, b) => b.createdAt - a.createdAt))
        },
        async huyKeHoach(id, result) {
            const k = keHoach.find(x => x.id === id)
            if (!k || k.status !== 'draft') return false
            k.status = 'cancelled'; k.result = result == null ? null : sao(result); k.updatedAt = Date.now(); return true
        },
        async dsKeHoachTheoLoai(kinds, tuLuc) {
            return sao(keHoach.filter(k => kinds.includes(k.kind) && k.createdAt >= tuLuc).sort((a, b) => b.createdAt - a.createdAt).slice(0, 1000))
        },
        async ghiNhatKy(w) { nhatKy.push({ ...sao(w), id: crypto.randomUUID(), createdAt: Date.now() }) },
        async dsNhatKy(lim) { return sao([...nhatKy].sort((a, b) => b.createdAt - a.createdAt).slice(0, lim)) },
        async demGhiTuLuc(ms, channelId) { return nhatKy.filter(w => w.createdAt >= ms && w.action !== 'config' && (!channelId || w.payload?.channelId === channelId)).length },
        async lanTangGiaCuoi(sku) {
            const ds = keHoach.filter(k => k.kind === 'price' && k.status === 'succeeded' && String(k.data?.sku).toLowerCase() === sku.toLowerCase() && k.data.price > k.data?.snapshot?.price)
            return ds.length ? Math.max(...ds.map(k => k.updatedAt)) : null
        },
        async lanDoiGiaCuoi(itemId, tuLuc) {
            const ds = keHoach.filter(k => k.kind === 'price' && (k.status === 'succeeded' || k.status === 'uncertain') && k.updatedAt >= tuLuc && String(k.data?.itemId) === String(itemId))
            return ds.length ? Math.max(...ds.map(k => k.updatedAt)) : null
        },
        async demThaoTacGian(action, channelId, tuLuc) {
            return nhatKy.filter(w => w.createdAt >= tuLuc && w.action === action && (w.status === 'succeeded' || w.status === 'uncertain') && w.payload?.channelId === channelId).length
        },
    }
}

// ─── Ngữ cảnh ───────────────────────────────────────────────────────────────────

export interface NgCanh {
    prisma: any; kho: KhoPilot; nguoi?: string | null
    /** gian làm việc của lượt này, thắng gian chọn trong cấu hình — lịch chạy mọi gian, thực thi theo gian của kế hoạch */
    kenhId?: string | null
    /** đẩy tồn giả cho bộ kiểm; bỏ trống ⇒ lib/dayTonLenSan */
    dayTon?: (prisma: any, channelId: string, o: { dryRun?: boolean; docSanTruoc?: any }) => Promise<any>
    /** kho Đội Pilot giả cho bộ kiểm (lib/pilotDoi); bỏ trống ⇒ bảng PilotGian / PilotDoi của cửa hàng */
    doi?: KhoDoi
}

/** 0h hôm nay giờ VN, epoch ms. */
export function dauNgayVN(now = Date.now()): number {
    const VN = 7 * 3600_000
    return Math.floor((now + VN) / 86400_000) * 86400_000 - VN
}
const ngayVN = (now = Date.now()) => new Date(now + 7 * 3600_000).toISOString().slice(0, 10)
const vnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`
const pct = (r: number) => `${(Math.round(r * 1000) / 10).toLocaleString('vi-VN')}%`

/**
 * Cấu hình + gian làm việc. Thêm (05/12/2026, Đội Pilot — lib/pilotDoi):
 *  - `may`   = dừng khẩn cấp / gian tạm dừng ở Trung tâm Pilot (đọc MỚI mỗi lần — bấm dừng giữa chu kỳ là lần thực thi kế đã thấy);
 *  - `cheDo` = chế độ HIỆU LỰC của gian: ghi đè theo gian (Trung tâm Pilot) thắng chế độ chung. `cfg.executionMode` giữ nguyên là
 *    chế độ CHUNG — luuCauHinh lưu lại cfg, đè chế độ chung bằng chế độ riêng của một gian là sai.
 */
export async function docCauHinh(ctx: NgCanh): Promise<{ cfg: CauHinhPilot; kenh: any[]; ch: any | null; may: TrangThaiMay; cheDo: 'preview' | 'auto' }> {
    const cfg = (await ctx.kho.docCauHinh()) || cauHinhMacDinh()
    const kenh: any[] = await ctx.prisma.onlineChannel.findMany({ where: { platform: 'shopee' }, orderBy: { createdAt: 'asc' } })
    const id = ctx.kenhId || cfg.channelId
    const ch = (id && kenh.find(c => c.id === id)) || (!ctx.kenhId && kenh.length === 1 ? kenh[0] : null)
    const may = await docTrangThaiMay(khoDoiCua(ctx), 'shopee', ch?.id || null, ch?.name)
    const cheDo = may.gian?.rieng.cheDo || cfg.executionMode
    return { cfg, kenh, ch, may, cheDo }
}

/** Trần ghi / ngày áp cho gian: chế độ đội (lịch «cả các gian») ⇒ đếm RIÊNG gian, trần = ghi đè của gian hoặc trần chung;
 *  một gian ⇒ đếm cả cửa hàng như trước. */
function tranGhiCua(cfg: CauHinhPilot, ch: any, may?: TrangThaiMay | null): { theoGian: boolean; tran: number } {
    return { theoGian: cfg.schedule.allChannels === true && !!ch, tran: may?.gian?.rieng.tranGhiNgay ?? cfg.policy.maxWritesPerDay }
}

export async function canGian(ctx: NgCanh) {
    const r = await docCauHinh(ctx)
    if (!r.ch) {
        if (ctx.kenhId) throw new ToolError('Gian Shopee của kế hoạch này không còn trong cửa hàng (đã ngắt kết nối?).')
        throw new ToolError(r.kenh.length
            ? `Cửa hàng có ${r.kenh.length} gian Shopee — chọn gian cho Pilot ở Tự động hóa → Sửa chính sách.`
            : 'Cửa hàng chưa kết nối gian Shopee nào — kết nối ở Kênh bán online trên kengi.vn trước.')
    }
    if (!r.ch.accessToken || !r.ch.shopId) throw new ToolError(`Gian "${r.ch.name}" chưa uỷ quyền API Shopee.`)
    return r as { cfg: CauHinhPilot; kenh: any[]; ch: any; may: TrangThaiMay; cheDo: 'preview' | 'auto' }
}

/** canGian cho tool AI ghi: đọc cấu hình HỎNG ⇒ từ chối bằng câu rõ ràng — không rơi về mặc định (có thể lỏng hơn mức chủ shop
 *  đặt, và không biết Pilot đang Xem trước hay Tự động). */
async function canGianAi(ctx: NgCanh) {
    try {
        return await canGian(ctx)
    } catch (e: any) {
        if (e instanceof ToolError) throw e
        console.error('[ShopeePilot] tool AI không đọc được cấu hình:', e?.message || e)
        throw new ToolError('Không đọc được chính sách / chế độ Shopee Pilot của cửa hàng — tool AI không ghi gì lên Shopee khi chưa biết giá sàn và chế độ chủ shop đặt. Thử lại sau.')
    }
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
        // đơn đi qua affiliate (trọn hoa hồng, max mức khai / mức đo cao nhất) — trường hợp xấu nhất giá sàn phải giữ
        affiliateProfit: xau && kq.thamSo.phiAffiliatePct ? xau.loiNhuan : null,
        affiliateMarginRate: xau && kq.thamSo.phiAffiliatePct ? xau.bienPct / 100 : null,
        ...(kq.hopLe ? {} : { reason: kq.lyDo }),
        ...(chuaTin ? { autoBlocked: chuaTin } : {}),
    }
}

/** Nhóm hàng trong kho kèm số mã (hàng hoá, chưa gộp, không combo) và số mã còn tồn — cho bộ chọn hồ sơ. */
/** Nhóm hàng kho cho bộ chọn (hồ sơ đăng, lãi riêng). `parent` = nhóm cha gần nhất; `totalTree` = số mặt hàng kể cả mọi nhóm con
 *  (tới hai cấp — cây KiotViet 3 cấp): quy tắc lãi riêng đặt ở nhóm cha áp cho cả nhóm con (lib/laiRiengPilot). */
export async function nhomHangKho(prisma: any): Promise<{ name: string; total: number | null; inStock: number | null; parent?: string | null; parents?: string[]; totalTree?: number | null }[]> {
    const rs: any[] | null = await prisma.$queryRawUnsafe(
        `SELECT c.name, c1.name AS "cha1", c2.name AS "cha2", COUNT(p.id)::int AS total, (COUNT(p.id) FILTER (WHERE p.stock > 0))::int AS "inStock"
           FROM "Category" c
           LEFT JOIN "Category" c1 ON c1.id = c."parentId"
           LEFT JOIN "Category" c2 ON c2.id = c1."parentId"
           LEFT JOIN "Product" p ON p."categoryId" = c.id AND p."productType" = 'goods' AND p."mergedIntoId" IS NULL AND p."bundleId" IS NULL
          GROUP BY c.name, c1.name, c2.name ORDER BY c.name LIMIT 1500`,
    ).catch(() => null)
    if (rs && rs.length) {
        type Nhom = { name: string; total: number; inStock: number; parent: string | null; parents?: string[]; totalTree: number }
        const theoTen = new Map<string, Nhom>()
        for (const r of rs) {
            if (!r.name) continue
            const ten = String(r.name)
            const g = theoTen.get(ten) || { name: ten, total: 0, inStock: 0, parent: r.cha1 ? String(r.cha1) : null, totalTree: 0 }
            g.total += Number(r.total) || 0
            g.inStock += Number(r.inStock) || 0
            theoTen.set(ten, g)
        }
        // totalTree = số mặt hàng một quy tắc lãi riêng theo nhóm này sẽ phủ: hàng của nhóm + nhóm con + nhóm cháu, và của MỌI nhóm
        // TRÙNG TÊN (không phân biệt hoa thường — laiRiengCho / timHoSo so tên như vậy). Đo 12/11/2026: HUTI có 8 tên nhóm nằm ở
        // nhiều nhánh (vd "Máy nước nóng" dưới hai hãng) ⇒ `parents` liệt kê các nhánh để người chọn biết quy tắc áp cả hai.
        const thuong = (s: unknown) => String(s ?? '').trim().toLowerCase()
        const phu = new Map<string, number>()
        const nhanh = new Map<string, Set<string>>()
        for (const r of rs) {
            for (const t of new Set([r.name, r.cha1, r.cha2].filter(Boolean).map(thuong))) phu.set(t, (phu.get(t) || 0) + (Number(r.total) || 0))
            if (r.name) {
                const s = nhanh.get(thuong(r.name)) || new Set<string>()
                s.add(r.cha1 ? String(r.cha1) : '(nhóm gốc)')
                nhanh.set(thuong(r.name), s)
            }
        }
        for (const g of theoTen.values()) {
            g.totalTree = phu.get(thuong(g.name)) || 0
            const s = nhanh.get(thuong(g.name))
            if (s && s.size > 1) g.parents = [...s]
        }
        return [...theoTen.values()].slice(0, 500)
    }
    const ten: any[] = await prisma.category.findMany({ select: { name: true }, orderBy: { name: 'asc' }, take: 500 }).catch(() => [])
    return [...new Set(ten.map(c => c.name).filter(Boolean))].map(name => ({ name, total: null, inStock: null }))
}

/** Lời nhắc thuế theo loại hình khai ở Cài đặt cửa hàng (StoreSettings.businessType). */
async function nhacThue(prisma: any, pol: ChinhSachPilot): Promise<string | null> {
    const s = await prisma.storeSettings?.findFirst?.({ select: { businessType: true } }).catch(() => null)
    const loai = String(s?.businessType || 'company')
    if (loai === 'company' && !(pol.vatRate > 0)) {
        return 'Cửa hàng khai là DOANH NGHIỆP: nếu nộp thuế GTGT theo phương pháp khấu trừ, nhập "Thuế GTGT trên giá bán" ở Sửa chính sách — ' +
            'tiền Shopee chuyển về không trừ thuế đầu ra, chưa khai thì biên lãi thật thấp hơn số Pilot tính.'
    }
    if (loai !== 'company' && pol.vatRate > 0) {
        return 'Cửa hàng khai là HỘ / CÁ NHÂN KINH DOANH: Shopee đã khấu trừ thuế ngay trong tiền về (nằm trong phí đo được) — ' +
            'thuế GTGT trong chính sách đang làm giá sàn cao hơn cần.'
    }
    return null
}

// ─── Trạng thái cho giao diện (GET /state) ─────────────────────────────────────

const TRAN_LISTING = 100
const TRAN_LISTING_TOI_DA = 200
const TRAN_UNG_VIEN = 30
/** Số nháp tối đa /state trả cho khối "Chờ duyệt" — kèm `draftsTotal` để giao diện nói còn bao nhiêu nháp nữa. */
export const TRAN_NHAP_UI = 300

/** Nháp chờ duyệt cho giao diện — MỌI nháp đang mở, mới nhất trước (TT-13 / SP-20, 10/11/2026). Trước chỉ có nháp lọt vào 60 kế
 *  hoạch mới nhất: nháp cũ bị kế hoạch mới đẩy khuất thì không ai thấy để duyệt ⇒ tự huỷ sau 3 ngày, chu kỳ lập lại, vòng lặp không
 *  bao giờ xong. Dùng lại dsKeHoachMo (mốc huỷ ở tương lai ⇒ không kéo kế hoạch đã huỷ). */
async function dsNhapChoDuyet(kho: KhoPilot): Promise<{ drafts: KeHoach[]; draftsTotal: number }> {
    const ds = (await kho.dsKeHoachMo(Number.MAX_SAFE_INTEGER)).filter(k => k.status === 'draft')
    return { drafts: ds.slice(0, TRAN_NHAP_UI), draftsTotal: ds.length }
}

/** chữ để tìm: thường, bỏ dấu tiếng Việt — gõ "binh" ra "Bình giữ nhiệt" như ô tìm cũ phía trình duyệt */
const chuTim = (s: any) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[đĐ]/g, 'd').toLowerCase().trim()

/**
 * Trạng thái cho trang Pilot. `o` (SP-07, 09/11/2026): phân trang + tìm PHÍA MÁY CHỦ trên MỌI listing của gian — trước chỉ trả
 * 100 mã `updatedAt` mới nhất, gian ~709 mã không xem / tìm được phần còn lại. Không truyền gì ⇒ trang đầu, cùng hình dữ liệu
 * cũ (+ `tong`). `q` khớp mã (SKU) / tên / item_id; `offset` / `lim` đếm trên listing (hàng kho chưa đăng chỉ ở trang đầu).
 */
export async function xayTrangThai(ctx: NgCanh, o: { q?: any; offset?: any; lim?: any } = {}): Promise<any> {
    const { cfg, kenh, ch, may, cheDo } = await docCauHinh(ctx)
    const pol = cfg.policy
    // chế độ đội: "đã ghi hôm nay" + trần là của RIÊNG gian đang xem (lib/pilotDoi)
    const tranG = tranGhiCua(cfg, ch, may)
    const [plans, audit, todayWrites] = await Promise.all([ctx.kho.dsKeHoach(60), ctx.kho.dsNhatKy(100), ctx.kho.demGhiTuLuc(dauNgayVN(), tranG.theoGian ? ch.id : null)])
    const nhap = await dsNhapChoDuyet(ctx.kho)
    const channels = kenh.map(c => ({ id: c.id, name: c.name, shopId: c.shopId, authorized: !!(c.accessToken && c.shopId) }))
    const [nhomKho, thue] = await Promise.all([nhomHangKho(ctx.prisma), nhacThue(ctx.prisma, pol)])
    const status: any = {
        mode: 'live', environment: 'production', executionMode: cfg.executionMode, policy: pol,
        /* Đội Pilot (05/12/2026): chế độ HIỆU LỰC của gian đang xem (ghi đè ở Trung tâm Pilot), trần ghi đang áp + phạm vi đếm,
         * và lý do máy đang KHÔNG được tự ghi (dừng khẩn cấp / gian tạm dừng / đọc trạng thái hỏng) — trang Pilot hiện băng cảnh báo */
        fleet: {
            effectiveMode: cheDo, channelOverride: may.gian?.rieng || null, writeCap: tranG.tran, writeScope: tranG.theoGian ? 'channel' : 'store',
            machineBlocked: may.chanMay, emergencyStop: may.khanCap, channelPaused: may.gian?.tamDung === true,
        },
        channels, shop: ch ? { id: ch.id, name: ch.name, shopId: ch.shopId, authorized: !!(ch.accessToken && ch.shopId) } : null,
        profiles: cfg.profiles,
        schedule: { ...cfg.schedule, nextRunAt: cfg.nextRunAt, lastRunAt: cfg.lastRunAt, lastResult: cfg.lastResult },
        khoCategories: nhomKho.map(c => c.name),
        khoGroups: nhomKho,
        ...(thue ? { taxNote: thue } : {}),
    }
    const goc = { csrfToken: 'kengi', now: Date.now(), todayWrites, plans, audit, status, ...nhap }
    if (!ch) {
        status.notice = kenh.length ? `Cửa hàng có ${kenh.length} gian Shopee — chọn một gian ở Tự động hóa → Sửa chính sách.` : 'Cửa hàng chưa kết nối gian Shopee nào.'
        return { ...goc, products: [], tong: 0 }
    }

    const q = String(o.q ?? '').trim().slice(0, 100)
    const offset = Math.max(0, Math.floor(num(o.offset, 0)))
    const lim = Math.min(TRAN_LISTING_TOI_DA, Math.max(1, Math.floor(num(o.lim, TRAN_LISTING))))
    const tatCa: any[] = (await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id, status: { in: ['NORMAL', 'UNLIST'] } } })) || []
    const tim = chuTim(q)
    const khop = tim ? tatCa.filter(l => [l.sku, l.name, l.platformProductId].some(x => chuTim(x).includes(tim))) : [...tatCa]
    // mã Shopee giảm dần ≈ listing đăng gần đây trước. Thứ tự ỔN ĐỊNH (không theo updatedAt — đồng bộ 2 giờ một lần xáo hết)
    // ⇒ "Tải thêm" giữa hai lần đồng bộ không trùng, không sót
    khop.sort((a, b) => soThuTuMa(String(b.platformProductId), String(a.platformProductId)))
    const listing = khop.slice(offset, offset + lim)
    const [von, daBan, bang, uv] = await Promise.all([
        giaVonHangLoat(ctx.prisma, listing),
        // đọc hỏng ⇒ null: cột "đã bán 14 ngày" hiện "—", KHÔNG hiện 0 (TT-18, 10/11/2026)
        soBan14Ngay(ctx.prisma, ch.id, { theoMaSan: true }).catch((e: any) => { console.error('[ShopeePilot] đọc số bán 14 ngày hỏng:', e?.message || e); return null }),
        docMauPhiTheoNganh(ctx.prisma, ch),
        // hàng kho chưa đăng chỉ ở trang đầu (Tải thêm chỉ nối thêm listing); có từ khoá thì tìm cả trong kho
        offset === 0 ? timUngVien(ctx.prisma, ch.id, { lim: TRAN_UNG_VIEN, ...(q ? { query: q } : {}) }) : Promise.resolve({ ungVien: [] as UngVien[] }),
    ])
    // phí cả gian (số tổng quan); từng sản phẩm tính theo phí NGÀNH của nó (bang.chon) — mỗi ngành Shopee thu một khác
    const mauPhi = bang.toanGian
    // phí công thức (18/11/2026): đủ tin theo biểu phí, không theo 30 đơn — phiDuTinChoMay; phí đo từ sổ: như trước
    const chuaTuGhi = !phiDuTinChoMay(mauPhi)
    const tomTatGian = tomTatMauPhi(mauPhi, bang)
    const congThuc = mauPhi.nguon === 'cong-thuc' && mauPhi.congThuc ? mauPhi.congThuc : null
    const soNganhChuaDo = [...bang.viDuNganh.keys()].filter(k => !bang.theoNganh.has(k)).length
    const aff = mauPhi.affiliate
    const affSan = Math.max(pol.affiliateRate, Math.min(aff?.tyLeMax ?? 0, 0.5))
    status.feeModel = {
        rate: mauPhi.tyLe, fixedPerOrder: mauPhi.coDinh, source: mauPhi.nguon, orders: mauPhi.soDon, note: mauPhi.ghiChu,
        minOrderPrice: mauPhi.giaBanMin ?? null,
        // Hoa hồng affiliate đo từng đơn (OnlineOrder.affiliateFee) — separated: `rate` là phí KHÔNG gồm hoa hồng.
        // floorAffiliateRate = hoa hồng giá sàn đang dùng = max(mức khai, mức cao nhất đo được ở một đơn).
        affiliate: aff ? { separated: aff.tachRieng, avgRate: aff.tyLeTB, maxRate: aff.tyLeMax, ordersKnown: aff.soDonBiet, ordersWithAffiliate: aff.soDonCo } : null,
        floorAffiliateRate: affSan,
        ...(aff && aff.tyLeMax > pol.affiliateRate + 0.0005 ? {
            affiliateWarning: `Có đơn trả hoa hồng affiliate tới ${Math.round(aff.tyLeMax * 1000) / 10}% giá bán — cao hơn mức khai ` +
                `${Math.round(pol.affiliateRate * 1000) / 10}% trong chính sách, nên giá sàn đang tính theo ${Math.round(affSan * 1000) / 10}% để đơn affiliate không lỗ. ` +
                'Mức đo tự hạ khi những đơn đó ra khỏi dữ liệu đo (tối đa 90 ngày).',
        } : {}),
        trusted: !chuaTuGhi,
        // 09/11/2026 (chủ shop: "xem phí phải ghi rõ ra không thể mượn được"): bỏ `borrowed` — không còn mượn số đo gian khác.
        // declared = phí KHAI ở kênh (chưa đủ đơn để đo); unknown = CHƯA BIẾT PHÍ (chưa đủ đơn, chưa khai) ⇒ không giá nào
        // tính / ghi được; detail = câu nguồn phí hiện THẲNG trên giao diện (cùng khuôn tomTatMauPhi), scope cùng bộ giá trị.
        declared: !!mauPhi.khai, unknown: !!mauPhi.chuaBiet, scope: tomTatGian.scope, detail: tomTatGian.detail,
        byCategory: [...bang.theoNganh.values()].sort((a, b) => b.soDon - a.soDon).slice(0, 30).map(m => tomTatMauPhi(m, bang)),
        // ngành có hàng trên gian mà chưa đủ đơn đo riêng — sản phẩm các ngành này dùng phí cả gian, máy không tự hạ giá
        unmeasuredCategories: soNganhChuaDo,
        /* Phí theo CÔNG THỨC (18/11/2026): biểu phí đọc thẳng escrow — lúc đọc, số đơn mẫu, số đơn công thức khớp phí thật; và câu
         * thay cho chữ "cần ít nhất 8 đơn" dưới bảng phí ngành (ngành chưa có đơn mẫu thì một đơn đã hoàn tất là đủ). */
        ...(congThuc ? {
            formula: { readAt: congThuc.doLuc, samples: congThuc.soMauGian, matched: congThuc.soKhop, averageCategoryRate: congThuc.phiNganh },
            ...(soNganhChuaDo ? {
                unmeasuredNote: `Còn ${soNganhChuaDo} ngành có hàng trên gian nhưng chưa có đơn đã hoàn tất (90 ngày) chỉ có hàng của ngành đó để đọc ` +
                    `% phí cố định — sản phẩm các ngành này tạm tính theo % trung bình các ngành, máy không tự hạ giá / đăng mới. ` +
                    'Ngành có một đơn hoàn tất là đọc được (biểu phí đọc lại mỗi ngày).',
            } : {}),
        } : {}),
        // từ giá này trở lên máy mới tự ghi (dưới đó: kế hoạch để nháp chờ người duyệt); null = máy chưa tự ghi giá nào
        autoFromPrice: chuaTuGhi ? null : mauPhi.nguon === 'ty-le-don' ? Math.ceil(mauPhi.giaBanTB || 0) : Math.ceil(mauPhi.giaBanMin || 0),
        ...(mauPhi.chuaBiet ? { warning: lyDoChuaBietPhi(mauPhi.soDon, ch.name) }
            : chuaTuGhi ? { warning: lyDoPhiChuaDuTin(0, mauPhi) }
            : mauPhi.nguon === 'ty-le-don' && mauPhi.giaBanTB ? { warning: `Phí đo là tỷ lệ trung bình (chưa tách được phí cố định mỗi đơn) — giá dưới ${vnd(mauPhi.giaBanTB)} (giá trung bình các đơn đã đo) chu kỳ Tự động và AI không tự đăng / hạ giá về đó, chờ người duyệt.` }
                : mauPhi.giaBanMin ? { warning: `Giá dưới ${vnd(mauPhi.giaBanMin)} (đơn rẻ nhất đã đo phí) chu kỳ Tự động và AI không tự đăng / hạ giá về đó, chờ người duyệt.` } : {}),
    }

    const products: any[] = []
    for (const l of listing) {
        const v = von.get(l.id)
        const giaVon = v && v.giaVon > 0 ? v.giaVon : 0
        const mp = bang.chon(l.categoryId)
        // lãi riêng theo mã / nhóm hàng kho của listing (12/11/2026) — không có thì mức chung
        const polH = polCua(pol, khoaListing(l, v))
        const ts = thamSoTinh(polH, giaVon, mp)
        const kq = tinhGiaDeXuat(ts)
        const coPhanLoai = !(Number(l.price) > 0)
        products.push({
            sku: l.sku || v?.sku || `ITEM-${l.platformProductId}`,
            itemId: l.platformProductId,
            category: v?.nhomHang || null,
            ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
            enabled: giaVon > 0 && !coPhanLoai,
            listingStatus: l.status,
            costPrice: giaVon || null,
            currentPrice: Number(l.price) || null,
            stock: Number(l.stock) || 0,
            sold14: daBan ? daBanCuaListing(daBan, l) : null,
            imageUrl: l.imageUrl || null,
            listing: { item_name: l.name, description: v?.moTa || '' },
            pricing: { ...giaUi(kq, ts, mp), fee: tomTatMauPhi(mp, bang), snapshot: { price: Number(l.price) || 0, stock: Number(l.stock) || 0 } },
            hasModels: coPhanLoai,
            ...(coPhanLoai ? { error: 'Sản phẩm có phân loại — giá từng phân loại sửa trên Shopee (khuyến mãi theo phân loại thì làm được ở trang Khuyến mãi).' }
                : !giaVon ? { error: 'Chưa có giá vốn trong kho — không tính được lãi, không đổi giá.' } : {}),
        })
    }
    for (const u of uv.ungVien) {
        const hoSo = timHoSo(cfg.profiles, u.sku, u.nhomHang)
        // hàng chưa đăng: ngành Shopee sẽ đăng vào là ngành của hồ sơ — chưa có hồ sơ thì chưa rõ ngành
        const mp = bang.chon(hoSo?.categoryId)
        const polH = polCua(pol, { skus: [u.sku], nhom: u.nhomHang, nhomCha: u.nhomCha })
        const ts = thamSoTinh(polH, u.giaVon || 0, mp)
        const kq = tinhGiaDeXuat(ts)
        const thieu = u.thieu.filter(t => t !== THIEU_MO_TA)
        products.push({
            sku: u.sku, itemId: null, enabled: thieu.length === 0, category: u.nhomHang || null,
            ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
            // ảnh cần chụp trước khi đăng (12/11/2026, lib/goiYAnhSanPham) — bản gọn; đủ danh sách: thao tác image-guide
            imageNeed: tomTatAnh({ ten: u.ten, nhomHang: u.nhomHang, nhomCha: u.nhomCha, soAnh: u.soAnh }),
            profile: hoSo ? { id: hoSo.id, scope: hoSo.scope, key: hoSo.key, categoryPath: hoSo.categoryPath || `Ngành ${hoSo.categoryId}`, weightGram: hoSo.weightGram } : null,
            costPrice: u.giaVon || null, currentPrice: u.giaBanLe || null, stock: u.tonBanDuoc,
            imageUrl: u.anhDau, sold14: 0,
            listing: { item_name: u.ten, description: u.moTa },
            pricing: { ...giaUi(kq, ts, mp), fee: tomTatMauPhi(mp, bang) },
            ...(thieu.length ? { error: `Thiếu ${thieu.join(', ')} trong kho — bổ sung trên kengi.vn rồi mới đăng được.` } : {}),
        })
    }
    const daHien = Math.min(khop.length, offset + listing.length)
    // SP-20 (10/11/2026): thẻ tổng quan từng ghi "Tổng tồn kho — Số lượng từ kho Kengi" mà cộng tồn LISTING của trang đầu lẫn tồn kho
    // hàng chưa đăng ⇒ trả tồn TRÊN SHOPEE của CẢ gian (listing đang bán, theo lần đồng bộ gần nhất) để nhãn nói đúng nguồn
    const dangBan = tatCa.filter(l => l.status === 'NORMAL')
    const stockOnShop = { total: dangBan.reduce((n, l) => n + Math.max(0, Number(l.stock) || 0), 0), listings: dangBan.length }
    return {
        ...goc, products, stockOnShop,
        // tong = số listing KHỚP (cả gian khi không tìm) — giao diện so với số đã tải để hiện "Tải thêm"
        tong: khop.length, offset, lim, ...(q ? { q } : {}),
        catalogNote: `${q ? `${khop.length}/${tatCa.length} sản phẩm trên gian khớp "${q}"` : `${tatCa.length} sản phẩm trên gian`}${daHien < khop.length ? ` (đang hiện ${daHien})` : ''} · ${uv.ungVien.length} mặt hàng kho còn tồn chưa đăng${q ? ' khớp' : ''}`
            + (tatCa.length === 0 ? ' · Gian chưa có sản phẩm nào trong hệ thống — nếu gian đã bán trên Shopee, bấm Đồng bộ ở kengi.vn trước để tránh đăng trùng.' : ''),
    }
}

// ─── Kế hoạch ───────────────────────────────────────────────────────────────────

export function keHoachMoi(kind: KeHoach['kind'], data: any, khoa: string | null, nguoi?: string | null): KeHoach {
    const t = Date.now()
    return { id: crypto.randomUUID(), kind, status: 'draft', idempotencyKey: khoa ? String(khoa).slice(0, 200) : null, data, result: null, createdBy: nguoi ?? null, createdAt: t, updatedAt: t }
}

/** Đang bán DƯỚI giá sàn thì được nâng thẳng lên giá sàn trong một lần. Nói ra thành câu (29/12/2026): AI chạy thử chỉ thấy "mỗi lần 10%" cạnh
 *  "giá sàn cao hơn 16%" nên bỏ cuộc với đúng món đang bán lỗ. null = giá không dưới sàn. */
export const cauNangLenSan = (giaCu: number, giaSan: number): string | null => giaCu > 0 && giaCu < giaSan
    ? `Giá đang bán ${vnd(giaCu)} THẤP HƠN giá sàn: được nâng thẳng lên đúng giá sàn ${vnd(giaSan)} trong một lần, dù vượt biên độ.` : null

/** Đổi giá có vượt biên độ mỗi lần không. Ngoại lệ: đang DƯỚI giá sàn thì được nâng thẳng lên tới giá sàn. */
export function vuotBienDong(giaCu: number, giaMoi: number, maxRate: number, giaSan: number): string | null {
    if (!(giaCu > 0)) return null
    const doi = Math.abs(giaMoi - giaCu) / giaCu
    if (doi <= maxRate + 1e-9) return null
    if (giaCu < giaSan && giaMoi > giaCu && giaMoi <= giaSan) return null
    const den = Math.floor(giaCu * (1 + maxRate))
    return `Đổi ${pct(doi)} so với giá đang bán ${vnd(giaCu)} — vượt biên độ ${pct(maxRate)} mỗi lần theo chính sách. ` +
        // Dưới sàn: phần thấp hơn giá sàn của khoảng biên độ cũng không ghi được, đưa ra là chỉ sai đường
        (!(giaCu < giaSan) ? `Lần này chỉ được trong khoảng ${vnd(Math.ceil(giaCu * (1 - maxRate)))}–${vnd(den)}.`
            : giaSan < den ? `Lần này chỉ được trong khoảng ${vnd(giaSan)} (giá sàn)–${vnd(den)}.` : cauNangLenSan(giaCu, giaSan))
}

/** ShopeeService của gian, mở MỘT lần mỗi lượt (chu kỳ / thực thi) — mỗi lần mở có thể làm mới token. */
export async function dichVuCuaLuot(ctx: NgCanh, ch: any): Promise<any> {
    const bo: Map<string, Promise<any>> = ((ctx as any)._dichVu ||= new Map())
    if (!bo.has(ch.id)) bo.set(ch.id, moDichVuShopee(ctx.prisma, ch))
    return bo.get(ch.id)
}

/* ─── Token hỏng (10/11/2026, SP-13 — cùng khuôn TikTok Pilot TT-20) ─────────────────────────────────────────────
 * Trước: làm mới token hỏng chỉ console.warn (lib/shopeeTuQuan.moDichVuShopee), chu kỳ chạy tiếp bằng token chết ⇒ mỗi bước hỏng một
 * dòng khó hiểu ("Không đọc được giá…", "Không đồng bộ được danh mục…"), ở Xem trước thì KHÔNG báo ai (chỉ dòng 'token' được báo ở
 * Xem trước). Giờ: MỘT dòng action 'token' + đường uỷ quyền lại, lượt đó không ghi gì thêm lên Shopee. */

/** Lỗi Shopee của token hết hạn / bị thu hồi — cần chủ shop uỷ quyền lại, thử lại không ích gì. Shopee viết sai chính tả
 *  "invalid_acceess_token" (sự cố flash sale 15/10/2026, routes/flashSales.bocTuLamMoi) ⇒ bắt mọi biến thể. error_auth CHỈ khi lời kèm
 *  nói tới access token: error_auth "no permission" (gian chưa được bật nhóm API), error_permission, source_ip_undeclared (IP máy chủ
 *  chưa khai) KHÔNG phải token — uỷ quyền lại không chữa được, báo nhầm là chỉ sai đường (ShopeeService.isChannelAuthError gộp cả
 *  mấy thứ đó, không dùng được ở đây). */
export function laLoiTokenShopee(e: any): boolean {
    if (e instanceof LoiTokenShopee) return true
    const m = String(e?.message || e || '')
    return /invalid_ac+e+s+_token/i.test(m) || (/\berror_auth\b/i.test(m) && /access[_\s-]?token/i.test(m))
}

/** Token Shopee hỏng — `lyDo` = lời gốc (Shopee / lỗi làm mới), message = câu chỉ đường. */
export class LoiTokenShopee extends ToolError {
    constructor(readonly lyDo: string, tenGian?: string | null) { super(cauUyQuyenLaiShopee(tenGian, lyDo)) }
}

/** Câu báo uỷ quyền lại — ĐƯỜNG BẤM đứng đầu (thông báo chủ shop cắt 180 ký tự / việc), lý do kỹ thuật để cuối. Nút «Cấp lại quyền»
 *  hiện cho mọi gian đã kết nối (FE ChannelManagerModal: supported && hasToken). Mất mạng giữa lúc làm mới thì chưa chắc token hỏng —
 *  vẫn dừng ghi lượt này (token có thể đã hết hạn), nói đúng mức. */
export function cauUyQuyenLaiShopee(tenGian: string | null | undefined, lyDo: string): string {
    const gian = tenGian ? `gian Shopee "${tenGian}"` : 'gian Shopee'
    const duong = 'Đơn Hàng Online → nút «Kênh bán hàng» → nút «Cấp lại quyền» ở dòng của gian'
    const ly = String(lyDo || 'không rõ').slice(0, 200)
    return /fetch failed|network|ECONNRESET|ETIMEDOUT|socket|aborted|EAI_AGAIN|timeout/i.test(ly) && !laLoiTokenShopee(ly)
        ? `Không làm mới được token ${gian} (mất kết nối?) — lặp lại thì uỷ quyền lại: ${duong}. Pilot dừng ghi lên Shopee lượt này. (${ly})`
        : `Cần uỷ quyền lại ${gian} — ${duong}. Pilot dừng ghi lên Shopee lượt này. (${ly})`
}

/** Hàng đang chạy KM: giá đang bán < giá gốc. update_price đổi giá GỐC ⇒ đổi luôn mức giảm của chương trình. */
const dangGiamGia = (s: GiaSongShopee | null | undefined) => !!s && s.giaBan > 0 && s.giaBan < s.giaGoc

/**
 * Rào riêng của MÁY khi đổi giá một mã (chu kỳ Tự động, tool AI) — ngoài rào tiền của doiGiaShopee (X-03/SP-02, 09/11/2026):
 *   - sản phẩm phải đang bán (NORMAL) trên Shopee;
 *   - nghỉ 24 giờ: mã vừa đổi giá (người / chu kỳ / AI, kể cả lần KHÔNG RÕ đã lên chưa) chờ xem đơn phản ứng — trừ mã đang DƯỚI
 *     giá sàn mà nâng lên (dừng lỗ trước), đúng như chu kỳ;
 *   - chương trình khuyến mãi ĐANG / SẮP chạy (get_item_promotion): đổi giá gốc là đổi luôn mức giảm. Đọc lịch hỏng thì KHÔNG chặn
 *     (như chu kỳ, bộ kiểm C7: Shopee có thể không cấp quyền marketing) — giá sống vẫn bắt được chương trình đang chạy; trả
 *     `canhBao` để người gọi nói ra. `soatKhuyenMai` = false khi người gọi đã đọc lịch cho cả lô.
 * null ở `chan` = được đổi.
 */
async function lyDoMayKhongDoiGia(ctx: NgCanh, o: { svc: any; itemId: string; song: GiaSongShopee; gia: number; giaSan: number; soatKhuyenMai: boolean }): Promise<{ chan: string | null; canhBao?: string }> {
    const s = o.song
    if (s.trangThai && s.trangThai !== 'NORMAL') return { chan: `Sản phẩm đang ở trạng thái ${s.trangThai} trên Shopee — máy không đổi giá.` }
    if (!(s.giaGoc < o.giaSan && o.gia > s.giaGoc)) {
        const lan = await ctx.kho.lanDoiGiaCuoi(o.itemId, Date.now() - NGHI_DOI_GIA_MS)
        if (lan) return { chan: `Mã vừa đổi giá lúc ${gioVN(lan)} — máy đổi giá mỗi mã tối đa 1 lần / 24 giờ để xem đơn phản ứng với giá mới; để sau ${gioVN(lan + NGHI_DOI_GIA_MS)}.` }
    }
    if (!o.soatKhuyenMai) return { chan: null }
    let km: Map<string, string>
    try { km = await maDangKhuyenMai(o.svc, [o.itemId]) } catch (e: any) {
        return { chan: null, canhBao: `Chưa kiểm được chương trình sắp chạy trên mã (${String(e?.message || e).slice(0, 120)}) — chỉ né được chương trình đang chạy.` }
    }
    const loai = km.get(String(o.itemId))
    if (loai) return { chan: `Mã đang có ${loai} — đổi giá gốc lúc này là đổi luôn mức giảm (tăng ngay trước đợt giảm còn dính luật "tăng giá ảo"); đợi chương trình kết thúc.` }
    return { chan: null }
}

/** `tuDong` (09/11/2026, tool AI khi Pilot Tự động): kế hoạch máy lập để chạy NGAY — giá trên Shopee BẮT BUỘC đọc được, cộng rào
 *  riêng của máy (lyDoMayKhongDoiGia) — từ chối TRƯỚC khi có kế hoạch nên không ăn trần ghi ngày. `thamSo` = tham số rào giá AI
 *  truyền, chỉ chặt hơn chính sách (chinhSachChatHon) — lưu vào kế hoạch, lúc thực thi soát lại theo chính sách hiện tại. */
export async function taoKeHoachGia(ctx: NgCanh, b: {
    sku?: string; itemId?: string; price: number; idempotencyKey?: string; giaSong?: GiaSongShopee
    tuDong?: boolean; thamSo?: Record<string, number> | null; lyDo?: string | null
}): Promise<KeHoach> {
    if (b.idempotencyKey) { const cu = await ctx.kho.timKeHoachTheoKhoa(b.idempotencyKey); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const gia = Math.round(num(b.price, 0))
    if (!(gia > 0)) throw new ToolError('Giá mới không hợp lệ')
    // theo item_id khi có (chu kỳ biết đúng listing đã soát) — SKU có thể trùng giữa hai listing hoặc trống
    const l = await timListing(ctx.prisma, ch.id, b.itemId ? { item_id: b.itemId } : { sku: b.sku })
    const mauPhi = await docMauPhiSanPham(ctx.prisma, ch, l.categoryId)   // phí ĐÚNG ngành của sản phẩm
    // Chưa biết phí sàn của gian ⇒ không giá nào ghi được (tinhGiaDeXuat hỏng, chanGiaDuoiSan chặn) — nói ngay đường khai phí,
    // khỏi đọc giá trên Shopee cho một kế hoạch chắc chắn không lập được (09/11/2026)
    if (mauPhi.chuaBiet) throw new ToolError(lyDoChuaBietPhi(mauPhi.soDon, ch.name))
    // Giá GỐC đang để trên Shopee: chu kỳ đọc sẵn cả lô; người / AI lập lẻ thì đọc ở đây, đọc hỏng mới dùng bản lưu (máy thì không)
    let song: GiaSongShopee | null = b.giaSong || null
    if (!song) {
        try { song = (await giaSongShopee(await dichVuCuaLuot(ctx, ch), [l.platformProductId])).get(String(l.platformProductId)) || null } catch (e: any) {
            if (b.tuDong) throw new ToolError(`Không đọc được giá đang để trên Shopee (${String(e?.message || e).slice(0, 160)}) — máy không đổi giá khi không thấy giá hiện tại.`)
            song = null
        }
    }
    if (b.tuDong && !song) throw new ToolError('Shopee không trả thông tin sản phẩm này (đã xoá / bị khoá?) — máy không đổi giá.')
    if (song?.coPhanLoai) throw new ToolError('Sản phẩm có phân loại — giá từng phân loại sửa trên Shopee.')
    if (dangGiamGia(song)) throw new ToolError(`Sản phẩm đang chạy khuyến mãi (giá gốc ${vnd(song!.giaGoc)}, đang bán ${vnd(song!.giaBan)}) — đổi giá gốc lúc này là đổi luôn mức giảm; đợi chương trình kết thúc.`)
    const giaCu = song?.giaGoc || Number(l.price) || 0
    if (!(giaCu > 0)) throw new ToolError('Sản phẩm có phân loại — giá từng phân loại sửa trên Shopee.')
    const v = (await giaVonHangLoat(ctx.prisma, [l])).get(l.id)
    if (!v || !(v.giaVon > 0)) throw new ToolError(`${l.sku || b.sku || l.platformProductId} chưa có giá vốn trong kho — không đổi giá khi không biết lãi/lỗ.`)
    // lãi riêng của mã / nhóm hàng (12/11/2026) trước, rồi tham số rào AI chỉ được CHẶT hơn
    const pol = chinhSachChatHon(polCua(cfg.policy, khoaListing(l, v)), b.thamSo)
    const ts = thamSoTinh(pol, v.giaVon, mauPhi)
    const kq = tinhGiaDeXuat(ts)
    const chan = chanGiaDuoiSan(gia, kq) || vuotBienDong(giaCu, gia, pol.maxPriceChangeRate, kq.giaSan)
    if (chan) throw new ToolError(chan)
    let canhBaoMay: string | undefined
    if (b.tuDong) {
        const may = await lyDoMayKhongDoiGia(ctx, { svc: await dichVuCuaLuot(ctx, ch), itemId: String(l.platformProductId), song: song!, gia, giaSan: kq.giaSan, soatKhuyenMai: true })
        if (may.chan) throw new ToolError(may.chan)
        canhBaoMay = may.canhBao
    }
    const dk = danhGiaGia(gia, ts), xau = danhGiaGia(gia, ts, true)
    const phiChuaTin = lyDoPhiChuaDuTin(gia, mauPhi, pol.minMarginRate * 100)
    const nhac = [phiChuaTin, canhBaoMay].filter(Boolean).join(' · ')
    return ctx.kho.taoKeHoach(keHoachMoi('price', {
        sku: l.sku || b.sku || null, itemId: l.platformProductId, price: gia, channelId: ch.id, channelName: ch.name,
        snapshot: { price: giaCu, stock: Number(l.stock) || 0, source: song ? 'shopee' : 'kengi' },
        economics: {
            marginRate: dk.bienPct / 100, profit: dk.loiNhuan, floor: kq.giaSan, suggested: kq.hopLe ? kq.giaDeXuat : null,
            fee: tomTatMauPhi(mauPhi),
            ...(pol.laiRieng ? { marginRule: pol.laiRieng } : {}),
            // hoa hồng giá sàn dùng = max(mức khai, mức đo cao nhất) — đo được mà chưa khai vẫn phải hiện
            ...(kq.thamSo.phiAffiliatePct > 0 ? { affiliateProfit: xau.loiNhuan, affiliateMarginRate: xau.bienPct / 100 } : {}),
        },
        ...(phiChuaTin ? { feeWarning: phiChuaTin } : {}),
        ...(nhac ? { warning: nhac } : {}),
        // lịch khuyến mãi đọc hỏng lúc lập — thucThi không đọc lại (daSoatKhuyenMai) nhưng kết quả vẫn phải nói ra
        ...(canhBaoMay ? { canhBaoKhuyenMai: canhBaoMay } : {}),
        ...(b.thamSo ? { thamSo: b.thamSo } : {}),
        ...(b.lyDo ? { lyDo: String(b.lyDo).slice(0, 300) } : {}),
    }, b.idempotencyKey || null, ctx.nguoi))
}

export interface DauVaoDang {
    sku: string; title?: string; description?: string; categoryId: number; weightGram: number
    attributes?: { attribute_id: number; value_id?: number; gia_tri?: string; don_vi?: string }[]
    brandId?: number; brandName?: string; hidden?: boolean; idempotencyKey?: string
    /** Lưu ngành + cân nặng + thuộc tính này làm hồ sơ đăng cho nhóm hàng của mã / cho riêng mã */
    saveProfile?: 'nhom' | 'sku' | null
    categoryPath?: string
}

export async function taoKeHoachDang(ctx: NgCanh, b: DauVaoDang): Promise<KeHoach> {
    if (b.idempotencyKey) { const cu = await ctx.kho.timKeHoachTheoKhoa(b.idempotencyKey); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    // lãi riêng của mã / nhóm hàng kho (12/11/2026) — giá đăng và giá sàn của mặt hàng này theo quy tắc đó
    const polH = await polMaKho(ctx.prisma, cfg.policy, b.sku)
    const args = {
        sku: b.sku, ten: b.title, mo_ta: b.description, category_id: num(b.categoryId, 0), can_nang_gram: num(b.weightGram, 0),
        thuoc_tinh: Array.isArray(b.attributes) ? b.attributes : [], brand_id: num(b.brandId, 0), ten_thuong_hieu: b.brandName || '',
        an_sau_khi_dang: b.hidden === true, ...thamSoGia(polH),
    }
    // Soát đủ mọi rào bằng chính đường đăng thật (chạy thử): trùng, giá sàn, tồn, tên/mô tả, ảnh, vận chuyển
    const thu = await dangSanPhamShopee(ctx.prisma, { ...args, chay_thu: true }, { ch, nen: nenGia(polH), tuDong: false })
    if (b.saveProfile === 'nhom' || b.saveProfile === 'sku') {
        const p = await timHangKho(ctx.prisma, b.sku)
        const key = b.saveProfile === 'sku' ? p.sku : p.category?.name
        if (key) {
            await luuHoSo(ctx, {
                scope: b.saveProfile, key, categoryId: args.category_id, categoryPath: b.categoryPath, weightGram: args.can_nang_gram,
                attributes: args.thuoc_tinh, brandId: args.brand_id, brandName: args.ten_thuong_hieu, hidden: args.an_sau_khi_dang,
            })
        }
    }
    return ctx.kho.taoKeHoach(keHoachMoi('publish', duLieuKeHoachDang(b.sku, args, ch, thu, polH.laiRieng), b.idempotencyKey || null, ctx.nguoi))
}

/** Dữ liệu kế hoạch đăng từ tham số kiểu tool (`args` của dangSanPhamShopee) + kết quả chạy thử — dùng chung cho form Đăng hàng,
 *  chu kỳ tự đăng và tool AI shopee_create_listing (09/11/2026). Lúc thực thi đăng lại bằng `args` với giá của bản chạy thử. */
function duLieuKeHoachDang(sku: string, args: any, ch: any, thu: any, laiRieng?: LaiRieng) {
    return {
        sku, args, channelId: ch.id, channelName: ch.name,
        payload: thu.thanYeuCau,
        images: thu.anhSeNap,
        economics: {
            ...(laiRieng ? { marginRule: laiRieng } : {}),
            marginRate: thu.phanTichGia.duKien.bienPct / 100, profit: thu.phanTichGia.duKien.loiNhuan, floor: thu.phanTichGia.giaSan, suggested: thu.phanTichGia.giaDeXuat,
            ...(thu.phanTichGia.duKienAffiliate.hoaHongAffiliate > 0 ? { affiliateProfit: thu.phanTichGia.duKienAffiliate.loiNhuan, affiliateMarginRate: thu.phanTichGia.duKienAffiliate.bienPct / 100 } : {}),
        },
        feeNote: thu.phanTichGia.mauPhi,
        ...(thu.phanTichGia.canhBaoPhi ? { feeWarning: thu.phanTichGia.canhBaoPhi, warning: thu.phanTichGia.canhBaoPhi } : {}),
    }
}

/** Thêm / sửa hồ sơ đăng (trùng phạm vi + khoá thì thay). */
export async function luuHoSo(ctx: NgCanh, b: any): Promise<HoSoDang> {
    const { cfg } = await docCauHinh(ctx)
    const moi = chuanHoaHoSo(b)
    const t = (v: string) => v.trim().toLowerCase()
    const con = cfg.profiles.filter(h => h.id !== moi.id && !(h.scope === moi.scope && t(h.key) === t(moi.key)))
    if (con.length >= 300) throw new ToolError('Tối đa 300 hồ sơ đăng')
    await ctx.kho.luuCauHinh({ ...cfg, profiles: [...con, moi] })
    return moi
}

export async function xoaHoSo(ctx: NgCanh, id: string): Promise<{ daXoa: boolean }> {
    const { cfg } = await docCauHinh(ctx)
    const con = cfg.profiles.filter(h => h.id !== id)
    if (con.length === cfg.profiles.length) return { daXoa: false }
    await ctx.kho.luuCauHinh({ ...cfg, profiles: con })
    return { daXoa: true }
}

const khoaLai = (scope: unknown, key: unknown) => `${String(scope ?? '')}:${String(key ?? '').trim().toLowerCase()}`

/**
 * Thêm / sửa MỘT quy tắc lãi riêng theo nhóm hàng / mã hàng (12/11/2026, lib/laiRiengPilot). Trùng phạm vi + khoá ⇒ thay.
 * Sửa đổi cả phạm vi / khoá (đổi nhóm khác) ⇒ gửi kèm oldScope + oldKey để bỏ dòng cũ. Form chính sách chung (config) KHÔNG đổi
 * được danh sách này — tránh trang mở từ trước gửi lại bản cũ đè mất quy tắc người khác vừa thêm.
 * Sổ "Đổi cấu hình" ghi đúng MỘT quy tắc trước → sau (không chép cả danh sách).
 */
export async function luuLaiRieng(ctx: NgCanh, b: any): Promise<{ rule: LaiRieng; rules: LaiRieng[]; warning?: string }> {
    const { cfg } = await docCauHinh(ctx)
    const rule = chuanHoaLaiRieng(b?.rule ?? b)
    const dsCu = cfg.policy.marginRules || []
    const kMoi = khoaLai(rule.scope, rule.key)
    const kCu = b?.oldScope && b?.oldKey ? khoaLai(b.oldScope, b.oldKey) : null
    const truoc = dsCu.find(r => khoaLai(r.scope, r.key) === (kCu || kMoi)) || dsCu.find(r => khoaLai(r.scope, r.key) === kMoi) || null
    const con = dsCu.filter(r => { const k = khoaLai(r.scope, r.key); return k !== kMoi && k !== kCu })
    if (con.length >= TRAN_LAI_RIENG) throw new ToolError(`Tối đa ${TRAN_LAI_RIENG} quy tắc lãi riêng — xoá bớt quy tắc cũ.`)
    const policy = chuanHoaChinhSach({ ...cfg.policy, marginRules: [...con, rule] })
    await ctx.kho.luuCauHinh({ ...cfg, policy, updatedAt: Date.now() })
    await ghiDoiCauHinh(ctx.kho, {
        nguoi: ctx.nguoi, nhan: NHAN_SHOPEE,
        cu: { policy: { marginRules: truoc ? moTaLaiRieng(truoc) : null } }, moi: { policy: { marginRules: moTaLaiRieng(rule) } },
    })
    // sàn riêng THẤP hơn sàn chung là cho phép (hàng xả, hàng kéo khách) nhưng phải nói ra — máy sẽ hạ mã đó sâu hơn mã khác
    const warning = rule.minMarginRate + 1e-9 < cfg.policy.minMarginRate
        ? `Giá sàn của quy tắc (${pct(rule.minMarginRate)}) THẤP hơn biên tối thiểu chung (${pct(cfg.policy.minMarginRate)}) — Pilot được hạ giá ${rule.scope === 'sku' ? 'mã' : 'nhóm'} «${rule.key}» sâu hơn các mặt hàng khác.`
        : undefined
    return { rule, rules: policy.marginRules || [], ...(warning ? { warning } : {}) }
}

/** Xoá MỘT quy tắc lãi riêng (theo phạm vi + khoá) — mặt hàng đó về lại lãi mục tiêu / biên tối thiểu chung. */
export async function xoaLaiRieng(ctx: NgCanh, b: any): Promise<{ daXoa: boolean; rules: LaiRieng[] }> {
    const { cfg } = await docCauHinh(ctx)
    const dsCu = cfg.policy.marginRules || []
    const k = khoaLai(b?.scope, b?.key)
    const truoc = dsCu.find(r => khoaLai(r.scope, r.key) === k)
    if (!truoc) return { daXoa: false, rules: dsCu }
    const policy = chuanHoaChinhSach({ ...cfg.policy, marginRules: dsCu.filter(r => r !== truoc) })
    await ctx.kho.luuCauHinh({ ...cfg, policy, updatedAt: Date.now() })
    await ghiDoiCauHinh(ctx.kho, {
        nguoi: ctx.nguoi, nhan: NHAN_SHOPEE,
        cu: { policy: { marginRules: moTaLaiRieng(truoc) } }, moi: { policy: { marginRules: null } },
    })
    return { daXoa: true, rules: policy.marginRules || [] }
}

/** Tìm ngành Shopee theo từ khoá (Shopee gợi ý + tìm trong cây ngành) — cho trình sửa hồ sơ. */
export async function timNganh(ctx: NgCanh, b: { keyword: string }): Promise<{ categories: { id: number; path: string }[]; categoryError?: string }> {
    const { ch } = await canGian(ctx)
    const tk = String(b?.keyword || '').trim()
    if (!tk) throw new ToolError('Nhập từ khoá ngành')
    const svc = await moDichVuShopee(ctx.prisma, ch)
    const cay = await svc.getCategories('vi').catch(() => [] as any[])
    const theoId = new Map(cay.map((c: any) => [c.id, c]))
    const ra: { id: number; path: string }[] = []
    let loi: string | undefined
    try {
        for (const id of await svc.categoryRecommend(tk)) {
            const c: any = theoId.get(id)
            if (c && c.coCon) continue
            ra.push({ id, path: duongNganh(cay, id) || `Ngành ${id}` })
        }
    } catch (e: any) { loi = String(e?.message || e).slice(0, 200) }
    const thuong = tk.toLowerCase()
    for (const c of cay.filter((c: any) => !c.coCon)) {
        if (ra.length >= 25) break
        const path = duongNganh(cay, c.id)
        if (path.toLowerCase().includes(thuong) && !ra.some(r => r.id === c.id)) ra.push({ id: c.id, path })
    }
    return { categories: ra, ...(loi ? { categoryError: loi } : {}) }
}

export interface DauVaoKhuyenMai {
    name: string; skus: string[]; discountRate: number; startTime: number; endTime: number; purchaseLimit: number; idempotencyKey?: string
    /** SP-11 (10/11/2026): mã sản phẩm Shopee của từng dòng đã chọn — có thì chọn THEO ĐÂY (SKU có thể trùng giữa hai listing),
     *  `skus` chỉ còn để trang cũ / máy chủ cũ hiểu nhau. */
    itemIds?: string[]
}

export async function taoKeHoachKhuyenMai(ctx: NgCanh, b: DauVaoKhuyenMai): Promise<KeHoach> {
    if (b.idempotencyKey) { const cu = await ctx.kho.timKeHoachTheoKhoa(b.idempotencyKey); if (cu) return cu }
    const { cfg, ch } = await canGian(ctx)
    const pol = cfg.policy
    const ten = String(b.name || '').trim()
    if (!ten || ten.length > 100) throw new ToolError('Tên chương trình 1–100 ký tự')
    const giam = num(b.discountRate, 0)
    if (!(giam > 0) || giam > pol.maxDiscountRate + 1e-9) throw new ToolError(`Mức giảm phải trong khoảng 1%–${pct(pol.maxDiscountRate)} theo chính sách`)
    const batDau = Math.floor(num(b.startTime, 0)), ketThuc = Math.floor(num(b.endTime, 0))
    const bayGio = Math.floor(Date.now() / 1000)
    if (batDau < bayGio + 5 * 60) throw new ToolError('Giờ bắt đầu phải sau thời điểm hiện tại ít nhất 5 phút')
    if (ketThuc - batDau < 3600) throw new ToolError('Chương trình phải dài ít nhất 1 giờ')
    if (ketThuc - batDau > pol.maxCampaignDays * 86400) throw new ToolError(`Chương trình dài tối đa ${pol.maxCampaignDays} ngày theo chính sách`)
    const gioiHanMua = Math.floor(num(b.purchaseLimit, 0))
    if (!(gioiHanMua >= 1)) throw new ToolError('Giới hạn mua mỗi sản phẩm phải ≥ 1')
    const skus = [...new Set((b.skus || []).map(s => String(s).trim()).filter(Boolean))]
    const itemIds = [...new Set((Array.isArray(b.itemIds) ? b.itemIds : []).map(s => String(s).trim()).filter(Boolean))]
    if (!skus.length && !itemIds.length) throw new ToolError('Chọn ít nhất một sản phẩm')

    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)   // giá sàn KM theo phí NGÀNH của từng mã
    // Cả gian chưa biết phí ⇒ không mã nào có giá sàn: nói MỘT lần, không lặp lý do theo từng mã, khỏi gọi Shopee (09/11/2026)
    if (bang.toanGian.chuaBiet && !bang.theoNganh.size) throw new ToolError(lyDoChuaBietPhi(bang.toanGian.soDon, ch.name))
    const phiDong = new Map<any, MauPhi>()
    const lines: any[] = [], tuChoi: { sku: string; reason: string }[] = []
    const listings: any[] = []
    // SP-11: chọn theo mã sản phẩm Shopee khi trang gửi kèm; theo SKU thì SKU trùng giữa hai listing bị từ chối (nói rõ), không lấy bừa.
    // Chỉ lỗi nghiệp vụ (ToolError) mới thành một dòng bị loại; đọc CSDL hỏng thì ném tiếp — "không đọc được" ≠ "không có trên gian".
    const lyDoLoai = (e: any): string => { if (!(e instanceof ToolError)) throw e; return (e as any).skuTrung ? e.message : 'Không có trên gian' }
    if (itemIds.length) {
        for (const id of itemIds) {
            try { listings.push(await timListing(ctx.prisma, ch.id, { item_id: id })) } catch (e: any) { tuChoi.push({ sku: id, reason: lyDoLoai(e) }) }
        }
    } else {
        for (const sku of skus) {
            try { listings.push(await timListing(ctx.prisma, ch.id, { sku })) } catch (e: any) { tuChoi.push({ sku, reason: lyDoLoai(e) }) }
        }
    }
    const von = await giaVonHangLoat(ctx.prisma, listings)
    // Chương trình khác đang chạy / sắp chạy trên mã (Shopee từ chối mã đã trong chương trình khác)
    const dangKm = new Map<string, string>()
    let canhBao: string | undefined
    const svc = await moDichVuShopee(ctx.prisma, ch)
    try {
        const ids = listings.map(l => Number(l.platformProductId)).filter(n => n > 0)
        for (let i = 0; i < ids.length; i += 50) {
            for (const x of await svc.getItemPromotion(ids.slice(i, i + 50))) {
                const p = (x?.promotion || []).find((p: any) => /ongoing|upcoming/i.test(String(p?.promotion_staging || '')))
                if (p) dangKm.set(String(x.item_id), String(p.promotion_type || 'chương trình khác'))
            }
        }
    } catch (e: any) {
        canhBao = `Chưa kiểm được chương trình đang chạy trên các mã (${String(e?.message || e).slice(0, 120)}) — Shopee sẽ tự từ chối mã trùng lúc thực thi.`
    }
    /* Giá GỐC ĐỌC SỐNG (SP-04, 09/11/2026): trước đây giá KM tính từ l.price — giá lưu lần đồng bộ cuối (có thể đã cũ, lại là giá
     * ĐANG BÁN, có thể đã trừ một khuyến mãi khác); chủ shop vừa sửa giá gốc trên Seller Center thì giá KM lệch hẳn mức giảm đã
     * chọn. Có / không phân loại cũng theo bản sống. Đọc hỏng ⇒ không lập (không tính giá KM theo bản lưu). */
    let song: Map<string, GiaSongShopee>
    try { song = await giaSongShopee(svc, listings.map(l => l.platformProductId)) } catch (e: any) {
        throw new ToolError(`Không đọc được giá gốc đang để trên Shopee (${String(e?.message || e).slice(0, 160)}) — không tính giá khuyến mãi theo giá lưu lần đồng bộ trước. Thử lại sau.`)
    }
    const lechLuu: string[] = []
    const buoc = pol.priceStep
    /** Biên tối thiểu (%) của từng dòng — lãi riêng theo mã / nhóm (12/11/2026) làm mỗi dòng một giá sàn riêng. */
    const bienDong = new Map<any, number>()
    /** Giá khuyến mãi của MỘT mức giá với MỘT giá vốn: giảm theo %, không dưới sàn (của chính mặt hàng — `polH`), phải thấp hơn giá đang bán. */
    const tinhKm = (giaCu: number, giaVon: number, mauPhi: MauPhi, polH: ChinhSachPilot): { ok: true; price: number; floor: number; profit: number; marginRate: number; adjusted?: string } | { ok: false; reason: string } => {
        const ts = thamSoTinh(polH, giaVon, mauPhi)
        const kq = tinhGiaDeXuat(ts)
        // không tính được giá sàn (chưa biết phí sàn, biên + phí ≥ 100%…) ⇒ giaSan = 0: trước 09/11/2026 dòng đó lọt vào kế hoạch
        // như "giảm được" với sàn 0 (tới lúc thực thi soatLaiDongKhuyenMai mới bỏ, lại ghi nhầm lý do "không còn tra ra giá vốn")
        if (!kq.hopLe && !(kq.giaSan > 0)) return { ok: false, reason: kq.lyDo || 'Không tính được giá sàn' }
        let giaKm = Math.ceil((giaCu * (1 - giam)) / buoc) * buoc
        let dieuChinh = false
        if (giaKm < kq.giaSan) { giaKm = Math.ceil(kq.giaSan / buoc) * buoc; dieuChinh = true }
        if (giaKm >= giaCu) return { ok: false, reason: `Giá sàn ${vnd(kq.giaSan)} không thấp hơn giá đang bán ${vnd(giaCu)} — không giảm được` }
        const dk = danhGiaGia(giaKm, ts)
        return { ok: true, price: giaKm, floor: kq.giaSan, profit: dk.loiNhuan, marginRate: dk.bienPct / 100, ...(dieuChinh ? { adjusted: 'Nâng lên giá sàn' } : {}) }
    }
    for (const l of listings) {
        const sku = l.sku || l.platformProductId
        const mp = bang.chon(l.categoryId)
        if (dangKm.has(String(l.platformProductId))) { tuChoi.push({ sku, reason: `Đang/sắp có ${dangKm.get(String(l.platformProductId))}` }); continue }
        const lanTang = await ctx.kho.lanTangGiaCuoi(sku)
        if (lanTang && Date.now() - lanTang < pol.promotionCooldownHoursAfterIncrease * 3600_000) {
            tuChoi.push({ sku, reason: `Vừa tăng giá lúc ${new Date(lanTang + 7 * 3600_000).toISOString().slice(11, 16)} — chờ đủ ${pol.promotionCooldownHoursAfterIncrease} giờ` }); continue
        }
        const s = song.get(String(l.platformProductId))
        if (!s) { tuChoi.push({ sku, reason: 'Shopee không trả thông tin sản phẩm (đã xoá / bị khoá?)' }); continue }
        // lịch khuyến mãi đọc hỏng thì giá sống vẫn bắt được chương trình ĐANG chạy
        if (dangGiamGia(s)) { tuChoi.push({ sku, reason: `Đang chạy khuyến mãi khác (giá gốc ${vnd(s.giaGoc)}, đang bán ${vnd(s.giaBan)})` }); continue }
        if (s.coPhanLoai) {
            /* CÓ PHÂN LOẠI (01/11/2026): giá KM từng phân loại, giá vốn theo SKU của phân loại đó (model_sku → kho). Phân loại
             * không tra ra giá vốn hoặc không giảm được thì để ngoài chương trình, KHÔNG đoán vốn theo phân loại khác. */
            let models: any[] = []
            try { models = await svc.getModelList(Number(l.platformProductId)) } catch (e: any) { tuChoi.push({ sku, reason: `Không đọc được phân loại: ${String(e?.message || e).slice(0, 120)}` }); continue }
            const vonMd = await giaVonHangLoat(ctx.prisma, models.map(m => ({ id: String(m.model_id), sku: m.sku || null })))
            const mdOk: any[] = [], mdLoai: string[] = []
            let bienMd = 0
            for (const m of models) {
                const tenMd = m.name || m.sku || String(m.model_id)
                const giaMd = Number(m.price) || 0
                const vm = vonMd.get(String(m.model_id))
                if (!(giaMd > 0)) { mdLoai.push(`${tenMd}: không đọc được giá`); continue }
                if (!vm || !(vm.giaVon > 0)) { mdLoai.push(`${tenMd}: chưa có giá vốn (SKU "${m.sku || ''}")`); continue }
                // phân loại: SKU của phân loại trước, rồi SKU listing; nhóm theo hàng kho của phân loại (rồi của listing)
                const polMd = polCua(pol, khoaPhanLoai(m.sku, vm, l, von.get(l.id)))
                const r = tinhKm(giaMd, vm.giaVon, mp, polMd)
                if (!r.ok) { mdLoai.push(`${tenMd}: ${r.reason}`); continue }
                bienMd = Math.max(bienMd, polMd.minMarginRate)
                mdOk.push({ modelId: Number(m.model_id), name: tenMd, sku: m.sku || null, originalPrice: giaMd, price: r.price, floor: r.floor, profit: r.profit, marginRate: r.marginRate, ...(r.adjusted ? { adjusted: r.adjusted } : {}), ...(polMd.laiRieng ? { marginRule: polMd.laiRieng } : {}) })
            }
            if (!mdOk.length) { tuChoi.push({ sku, reason: `Không phân loại nào giảm được — ${mdLoai.join('; ').slice(0, 300)}` }); continue }
            const dong = {
                sku, itemId: l.platformProductId, models: mdOk, ...(mdLoai.length ? { skippedModels: mdLoai } : {}),
                originalPrice: Math.min(...mdOk.map(m => m.originalPrice)), price: Math.min(...mdOk.map(m => m.price)),
                profit: Math.min(...mdOk.map(m => m.profit)), marginRate: Math.min(...mdOk.map(m => m.marginRate)),
                feeRate: mp.tyLe,
            }
            lines.push(dong); phiDong.set(dong, mp); bienDong.set(dong, bienMd * 100)
            continue
        }
        const giaCu = s.giaGoc
        if (!(giaCu > 0)) { tuChoi.push({ sku, reason: 'Shopee không trả giá gốc của sản phẩm' }); continue }
        const v = von.get(l.id)
        if (!v || !(v.giaVon > 0)) { tuChoi.push({ sku, reason: 'Chưa có giá vốn' }); continue }
        const polH = polCua(pol, khoaListing(l, v))
        const r = tinhKm(giaCu, v.giaVon, mp, polH)
        if (!r.ok) { tuChoi.push({ sku, reason: r.reason }); continue }
        const { ok: _ok, ...km } = r
        const dong = { sku, itemId: l.platformProductId, originalPrice: giaCu, discountRate: 1 - km.price / giaCu, ...km, feeRate: mp.tyLe, ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}) }
        lines.push(dong); phiDong.set(dong, mp); bienDong.set(dong, polH.minMarginRate * 100)
        if (giaCu !== (Number(l.price) || 0)) lechLuu.push(`${sku}: ${vnd(Number(l.price) || 0)} → ${vnd(giaCu)}`)
    }
    if (!lines.length) throw new ToolError(`Không mã nào đủ điều kiện: ${tuChoi.map(t => `${t.sku} (${t.reason})`).join('; ')}`)
    // mỗi dòng soát theo phí NGÀNH + biên tối thiểu (lãi riêng) của chính nó — dòng đầu tiên chưa đủ tin là đủ để không tự chạy
    const phiChuaTin = lines.map(l => lyDoPhiChuaDuTin(l.price, phiDong.get(l)!, bienDong.get(l) ?? pol.minMarginRate * 100)).find(Boolean) || null
    const lech = lechLuu.length ? `Tính theo giá gốc đang để trên Shopee — khác giá lưu lần đồng bộ trước ở ${lechLuu.length} mã (${lechLuu.slice(0, 5).join('; ')}${lechLuu.length > 5 ? '; …' : ''}).` : null
    const nhac = [canhBao, lech, phiChuaTin].filter(Boolean).join(' · ')
    return ctx.kho.taoKeHoach(keHoachMoi('campaign', {
        name: ten, startTime: batDau, endTime: ketThuc, purchaseLimit: gioiHanMua, discountRate: giam, lines, rejected: tuChoi,
        channelId: ch.id, channelName: ch.name,
        ...(nhac ? { warning: nhac } : {}),
        ...(phiChuaTin ? { feeWarning: phiChuaTin } : {}),
    }, b.idempotencyKey || null, ctx.nguoi))
}

// ─── Thực thi ───────────────────────────────────────────────────────────────────

/** Kế hoạch Combo & Quà tặng (lib/comboPilot): Bundle Deal, Mua kèm / Quà tặng kèm, sửa (kết thúc / xoá / gỡ món) deal của Pilot. */
export const LOAI_COMBO: ReadonlySet<string> = new Set(['combo', 'addon', 'combo-sua'])

/** `o.theoGian` (chế độ đội, 05/12/2026): đếm lệnh ghi của RIÊNG gian `o.ch`, trần `o.tran` (ghi đè theo gian hoặc trần chung). */
async function conLuotGhi(ctx: NgCanh, pol: ChinhSachPilot, o: { ch?: any; theoGian?: boolean; tran?: number } = {}): Promise<void> {
    const theoGian = !!(o.theoGian && o.ch)
    const tran = o.tran ?? pol.maxWritesPerDay
    const dem = await ctx.kho.demGhiTuLuc(dauNgayVN(), theoGian ? String(o.ch.id) : null)
    if (dem >= tran) throw new ToolError(`Đã đạt giới hạn ${tran} thao tác ghi hôm nay${theoGian ? ` của gian "${o.ch.name}"` : ''} theo chính sách — để mai hoặc nâng giới hạn.`)
}

/** Người huỷ một kế hoạch còn nháp (03/11/2026) — chu kỳ nhớ 14 ngày, không đề xuất lại mã đó (huỷ = "đừng làm"). */
export async function huyKeHoach(ctx: NgCanh, id: string): Promise<KeHoach> {
    const message = `Người huỷ${ctx.nguoi ? ` (${String(ctx.nguoi).slice(0, 80)})` : ''} — chu kỳ không đề xuất lại mã này trong 14 ngày.`
    if (!(await ctx.kho.huyKeHoach(String(id || ''), { message }))) throw new ToolError('Kế hoạch không còn là bản nháp — không huỷ được.')
    return (await ctx.kho.layKeHoach(String(id)))!
}

/** `tuDong` = máy gọi (chu kỳ Tự động, tool AI) — phí sàn chưa đủ tin thì thao tác ghi tự từ chối (lớp rào thứ hai sau chayChuKy),
 *  đổi giá còn qua rào riêng của máy (lyDoMayKhongDoiGia: đang bán, nghỉ 24 giờ, khuyến mãi sắp chạy). `daSoatKhuyenMai` = người
 *  gọi đã đọc lịch khuyến mãi của mã (chu kỳ đọc cả lô, tool AI đọc lúc lập) — khỏi đọc lại. */
export async function thucThi(ctx: NgCanh, planId: string, tuyChon: { tuDong?: boolean; daSoatKhuyenMai?: boolean } = {}): Promise<any> {
    const plan = await ctx.kho.layKeHoach(planId)
    if (!plan) throw new ToolError('Không thấy kế hoạch — tải lại trang.')
    if (plan.status !== 'draft') return plan
    // kế hoạch ghi lên ĐÚNG gian nó được lập (lịch chạy mọi gian) — kế hoạch cũ chưa mang gian thì theo gian đang chọn
    const { cfg, ch, may, cheDo } = await canGian(plan.data?.channelId ? { ...ctx, kenhId: String(plan.data.channelId) } : ctx)
    // chế độ HIỆU LỰC của gian (ghi đè ở Trung tâm Pilot thắng chế độ chung)
    if (cheDo !== 'auto') return { executed: false, plan }
    /* Đội Pilot (05/12/2026): dừng khẩn cấp / gian tạm dừng ⇒ MÁY (chu kỳ, tool AI) không ghi; người bấm tay vẫn duyệt được — kế
     * hoạch đã qua mắt người. Ném TRƯỚC khi giành kế hoạch ⇒ kế hoạch còn nháp, bỏ dừng là chạy được. */
    if (tuyChon.tuDong === true && may.chanMay) throw new ToolError(may.chanMay)
    // gỡ món / kết thúc chương trình Pilot (combo-sua) là RÀO BẢO VỆ — hết lượt ghi trong ngày vẫn phải chạy được, không thì combo
    // dưới giá sàn chạy tiếp tới mai
    if (plan.kind !== 'combo-sua') await conLuotGhi(ctx, cfg.policy, { ch, ...tranGhiCua(cfg, ch, may) })
    if (!(await ctx.kho.gianhKeHoach(plan.id))) return (await ctx.kho.layKeHoach(plan.id)) || plan

    const d = plan.data || {}
    const tuDong = tuyChon.tuDong === true
    /* ai làm (người bấm / 'lich' / 'ai:<nguồn>') + ai lập kế hoạch — sổ ghi tách được AI khỏi chủ shop (09/11/2026); gian của lệnh
     * (05/12/2026) — chế độ đội đếm trần ghi / ngày theo gian bằng payload.channelId */
    const dau = { actor: ctx.nguoi ?? null, channelId: ch.id, ...(plan.createdBy && plan.createdBy !== ctx.nguoi ? { plan_by: plan.createdBy } : {}) }
    let status = 'succeeded', result: any = null
    try {
        // làm mới token hỏng lúc mở dịch vụ ⇒ không ghi (10/11/2026, SP-13) — kể cả người bấm tay: đường uỷ quyền lại nằm ngay trong câu
        const svc0 = await dichVuCuaLuot(ctx, ch)
        if (svc0?.loiLamMoiToken) throw new LoiTokenShopee(svc0.loiLamMoiToken, ch.name)
        if (plan.kind === 'publish') {
            // giá sàn theo chính sách HIỆN TẠI của chính mặt hàng (lãi riêng mã / nhóm) — chủ shop vừa nâng sàn nhóm thì vẫn thắng
            const polH = await polMaKho(ctx.prisma, cfg.policy, d.sku || d.args?.sku)
            const r = await dangSanPhamShopee(ctx.prisma, { ...d.args, gia: d.payload?.original_price, chay_thu: false }, { ch, nen: nenGia(polH), tuDong, svc: await dichVuCuaLuot(ctx, ch) })
            result = { item_id: r.itemId, link: r.link, ...(r.anhLoi ? { message: `Một số ảnh không nạp được: ${r.anhLoi.join(' | ')}` } : {}) }
            await ctx.kho.ghiNhatKy({ action: 'publish', status, planId: plan.id, payload: { item_sku: d.sku, item_id: r.itemId, ...dau }, response: r })
        } else if (plan.kind === 'price') {
            // Giá trên sàn có thể đã đổi từ lúc lập kế hoạch — soát lại biên độ với giá GỐC đang để trên Shopee
            const svc = await dichVuCuaLuot(ctx, ch)
            const l = await timListing(ctx.prisma, ch.id, { item_id: d.itemId })
            let song: GiaSongShopee | null = null
            try {
                song = (await giaSongShopee(svc, [d.itemId])).get(String(d.itemId)) || null
            } catch (e: any) {
                if (tuDong) throw new ToolError(`Không đọc được giá đang để trên Shopee (${String(e?.message || e).slice(0, 160)}) — máy không đổi giá khi không thấy giá hiện tại.`)
            }
            if (tuDong && !song) throw new ToolError('Shopee không trả thông tin sản phẩm này (đã xoá / bị khoá?) — máy không đổi giá.')
            if (song?.coPhanLoai) throw new ToolError('Sản phẩm giờ đã có phân loại — giá từng phân loại sửa trên Shopee.')
            if (dangGiamGia(song)) throw new ToolError(`Sản phẩm đang chạy khuyến mãi (giá gốc ${vnd(song!.giaGoc)}, đang bán ${vnd(song!.giaBan)}) — không đổi giá gốc giữa chương trình.`)
            if (tuDong && song?.trangThai && song.trangThai !== 'NORMAL') throw new ToolError(`Sản phẩm đang ở trạng thái ${song.trangThai} trên Shopee — máy không đổi giá.`)
            const v = (await giaVonHangLoat(ctx.prisma, [l])).get(l.id)
            // tham số rào AI truyền lúc lập (thamSo) chặt lại theo chính sách HIỆN TẠI của chính mặt hàng (lãi riêng mã / nhóm)
            // — chính sách vừa nâng thì vẫn thắng
            const polH = polCua(cfg.policy, khoaListing(l, v))
            const pol = chinhSachChatHon(polH, d.thamSo)
            const kq = tinhGiaDeXuat(thamSoTinh(pol, v?.giaVon || 0, await docMauPhiSanPham(ctx.prisma, ch, song?.nganh || l.categoryId)))
            const loiBien = vuotBienDong(song?.giaGoc || Number(l.price) || 0, d.price, pol.maxPriceChangeRate, kq.giaSan)
            if (loiBien) throw new ToolError(`Giá trên sàn đã đổi từ lúc lập kế hoạch. ${loiBien}`)
            // HẠ giá một mã đang nằm trong combo / quà tặng Pilot còn hiệu lực (05/12/2026): combo giảm % / giảm tiền tính trên giá
            // mới có thể xuống dưới sàn, món chính của quà tặng lãi mỏng đi có thể không gánh nổi quà ⇒ chặn, nói đường gỡ
            if (d.price < (song?.giaGoc || Number(l.price) || 0)) {
                const vuongCombo = await (await import('./comboPilot')).soatGiaMoiVoiCombo(ctx, ch, cfg.policy, String(d.itemId), d.price, kq.giaSan)
                if (vuongCombo) throw new ToolError(vuongCombo)
            }
            let canhBaoMay: string | undefined
            if (tuDong && song) {
                const may = await lyDoMayKhongDoiGia(ctx, { svc, itemId: String(d.itemId), song, gia: d.price, giaSan: kq.giaSan, soatKhuyenMai: !tuyChon.daSoatKhuyenMai })
                if (may.chan) throw new ToolError(may.chan)
                // người gọi đã đọc lịch khuyến mãi lúc lập kế hoạch (daSoatKhuyenMai) ⇒ cảnh báo của lần đọc đó
                canhBaoMay = may.canhBao || (tuyChon.daSoatKhuyenMai ? d.canhBaoKhuyenMai : undefined) || undefined
            }
            const r = await doiGiaShopee(ctx.prisma, { item_id: d.itemId, gia_moi: d.price, ...thamSoGia(polH), ...(d.thamSo || {}), ly_do: d.lyDo ? `Shopee Pilot · ${d.lyDo}` : 'Shopee Pilot' }, { ch, nen: nenGia(polH), tuDong, svc })
            const nhac = [r.canhBao, canhBaoMay].filter(Boolean).join(' · ')
            result = { item_id: r.itemId, old_price: r.giaCu, new_price: r.giaMoi, ...(nhac ? { warning: nhac } : {}) }
            await ctx.kho.ghiNhatKy({ action: 'price', status, planId: plan.id, payload: { item_sku: d.sku, item_id: d.itemId, price: d.price, ...dau }, response: r })
        } else if (plan.kind === 'campaign') {
            const r = await thucThiKhuyenMai(ctx, plan, ch, cfg.policy, dau)
            status = r.status; result = r.result
        } else if (LOAI_COMBO.has(plan.kind)) {
            // Combo (Bundle Deal) / Mua kèm / Quà tặng (05/12/2026) — lib/comboPilot tự ghi sổ từng lệnh lên Shopee như khuyến mãi
            const r = await (await import('./comboPilot')).thucThiCombo(ctx, plan, ch, cfg.policy, dau, { tuDong })
            status = r.status; result = r.result
        } else {
            throw new ToolError(`Loại kế hoạch lạ: ${plan.kind}`)
        }
    } catch (e: any) {
        status = e instanceof LoiKhongRo ? 'uncertain' : 'failed'
        result = { message: String(e?.message || e).slice(0, 800) }
        // token hỏng (SP-13): chu kỳ đọc cờ này ⇒ MỘT dòng 'token' rồi dừng ghi cả lượt
        if (laLoiTokenShopee(e)) { result.loiToken = true; result.lyDoToken = e instanceof LoiTokenShopee ? e.lyDo : result.message.slice(0, 300) }
        // khuyến mãi / combo tự ghi sổ từng lệnh đã gửi; lỗi trước lệnh đầu tiên = chưa gửi gì lên Shopee
        if (plan.kind !== 'campaign' && !LOAI_COMBO.has(plan.kind)) {
            await ctx.kho.ghiNhatKy({ action: plan.kind, status, planId: plan.id, payload: { item_sku: d.sku, item_id: d.itemId, ...dau }, response: result }).catch(() => { })
        }
        if (!(e instanceof ToolError)) console.error(`[ShopeePilot] thực thi ${plan.kind} ${plan.id} lỗi:`, e?.message || e)
    }
    await ctx.kho.capNhatKeHoach(plan.id, status, result)
    return (await ctx.kho.layKeHoach(plan.id)) || { ...plan, status, result }
}

/**
 * Soát lại từng dòng khuyến mãi với giá vốn / phí sàn / chính sách HIỆN TẠI (01/11/2026): kế hoạch có thể lập
 * từ hôm trước, giá vốn tăng sau lần nhập hàng mới hay chủ shop vừa nâng biên tối thiểu / affiliate ⇒ giá KM
 * trong kế hoạch có thể đã dưới giá sàn. Dòng (phân loại) như vậy bị BỎ, không gửi lên Shopee.
 * Giá GỐC ĐỌC SỐNG (SP-04, 09/11/2026): chủ shop sửa giá gốc trên Seller Center sau lúc lập ⇒ giá KM TÍNH LẠI từ giá gốc hiện tại
 * theo đúng công thức lúc lập (mức giảm đã duyệt, không dưới giá sàn LÚC LẬP) rồi mới soát giá sàn hiện tại như trên — gửi giá KM
 * cũ là giảm sâu / nông hơn hẳn mức đã duyệt. `doiGia` kể các dòng đã tính lại. Đọc giá sống hỏng ⇒ NÉM (chưa ghi gì lên Shopee).
 */
export async function soatLaiDongKhuyenMai(ctx: NgCanh, d: any, ch: any, pol: ChinhSachPilot, svc?: any): Promise<{ lines: any[]; boQua: string[]; doiGia: string[] }> {
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    // Cả gian chưa biết phí (kế hoạch lập lúc còn phí khai, chủ shop vừa trả ô phí về 6% mặc định…) ⇒ không dòng nào giữ được
    // giá sàn — nói MỘT lần lý do thật kèm đường khai phí, đừng liệt kê từng dòng "dưới giá sàn" (09/11/2026)
    if (bang.toanGian.chuaBiet && !bang.theoNganh.size) throw new ToolError(`Không tạo chương trình: ${lyDoChuaBietPhi(bang.toanGian.soDon, ch.name)}`)
    /** Giá sàn hiện tại; 0 kèm lý do khi không tính được — trước 09/11/2026 mọi ca 0 đều ghi "không còn tra ra giá vốn".
     *  `polH` = chính sách của CHÍNH mặt hàng / phân loại (lãi riêng mã / nhóm, 12/11/2026). */
    const giaSan = (giaVon: number, mauPhi: MauPhi, polH: ChinhSachPilot): { san: number; lyDo: string } => {
        if (!(giaVon > 0)) return { san: 0, lyDo: 'không còn tra ra giá vốn' }
        const kq = tinhGiaDeXuat(thamSoTinh(polH, giaVon, mauPhi))
        if (kq.giaSan > 0) return { san: kq.giaSan, lyDo: '' }
        return { san: 0, lyDo: mauPhi.chuaBiet ? 'chưa biết phí sàn của gian' : `không tính được giá sàn (${String(kq.lyDo || '').slice(0, 120)})` }
    }
    const dong: any[] = Array.isArray(d?.lines) ? d.lines : []
    const ids = dong.map(l => String(l.itemId))
    const ls: any[] = await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id, platformProductId: { in: ids } } })
    const theoItem = new Map<string, any>(ls.filter(l => ids.includes(String(l.platformProductId))).map(l => [String(l.platformProductId), l]))
    const von = await giaVonHangLoat(ctx.prisma, [...theoItem.values()])
    const coPL = dong.filter(l => Array.isArray(l.models) && l.models.length)
    const vonMd = await giaVonHangLoat(ctx.prisma, coPL.flatMap(l => l.models.map((m: any) => ({ id: String(m.modelId), sku: m.sku || null }))))
    // giá gốc sống: mã thường theo get_item_base_info (50 mã / lần), mã có phân loại theo get_model_list
    const dv = svc || await dichVuCuaLuot(ctx, ch)
    const loiDoc = (e: any) => String(e?.message || e).slice(0, 160)
    let song: Map<string, GiaSongShopee>
    try { song = await giaSongShopee(dv, dong.filter(l => !(Array.isArray(l.models) && l.models.length)).map(l => l.itemId)) } catch (e: any) {
        throw new ToolError(`Không đọc được giá gốc đang để trên Shopee (${loiDoc(e)}) — không tạo chương trình: giá khuyến mãi phải tính từ giá gốc hiện tại.`)
    }
    const mdSong = new Map<string, any[]>()
    for (const l of coPL) {
        try { mdSong.set(String(l.itemId), (await dv.getModelList(Number(l.itemId))) || []) } catch (e: any) {
            throw new ToolError(`Không đọc được giá từng phân loại của ${l.sku} trên Shopee (${loiDoc(e)}) — không tạo chương trình: giá khuyến mãi phải tính từ giá gốc hiện tại.`)
        }
    }
    const giam = num(d?.discountRate, 0), buoc = pol.priceStep
    /** Giá KM theo công thức lúc lập (giảm `giam`, không dưới giá sàn LÚC LẬP) cho giá gốc mới; null = không còn thấp hơn giá gốc. */
    const tinhLai = (goc: number, sanLucLap: number): number | null => {
        if (!(giam > 0)) return null
        let g = Math.ceil((goc * (1 - giam)) / buoc) * buoc
        if (sanLucLap > 0 && g < sanLucLap) g = Math.ceil(sanLucLap / buoc) * buoc
        return g < goc ? g : null
    }
    const lines: any[] = [], boQua: string[] = [], doiGia: string[] = []
    for (const l of dong) {
        const li = theoItem.get(String(l.itemId))
        const mp = bang.chon(li?.categoryId)   // phí ngành HIỆN TẠI của mã
        if (Array.isArray(l.models) && l.models.length) {
            const tren = new Map<number, any>((mdSong.get(String(l.itemId)) || []).map((x: any) => [Number(x.model_id), x]))
            const con: any[] = []
            for (const m0 of l.models) {
                const tenMd = `${l.sku} / ${m0.name || m0.modelId}`
                const x = tren.get(Number(m0.modelId))
                const goc = Number(x?.price) || 0
                if (!x) { boQua.push(`${tenMd}: phân loại không còn trên Shopee`); continue }
                if (!(goc > 0)) { boQua.push(`${tenMd}: Shopee không trả giá gốc của phân loại`); continue }
                let m = m0
                if (goc !== Number(m0.originalPrice)) {
                    const g = tinhLai(goc, Number(m0.floor) || 0)
                    if (g === null) { boQua.push(`${tenMd}: giá gốc trên Shopee giờ ${vnd(goc)} (lúc lập ${vnd(Number(m0.originalPrice) || 0)}) — không còn giảm được`); continue }
                    doiGia.push(`${tenMd}: giá gốc ${vnd(Number(m0.originalPrice) || 0)} → ${vnd(goc)}, giá KM ${vnd(m0.price)} → ${vnd(g)}`)
                    m = { ...m0, originalPrice: goc, price: g }
                }
                const vm = vonMd.get(String(m.modelId)), vl = li ? von.get(li.id) : undefined
                const polMd = polCua(pol, khoaPhanLoai(m.sku, vm, li || { sku: l.sku }, vl))
                const s = giaSan(vm?.giaVon || 0, mp, polMd)
                if (!s.san) boQua.push(`${tenMd}: ${s.lyDo}`)
                else if (m.price < s.san) boQua.push(`${tenMd}: giá KM ${vnd(m.price)} dưới giá sàn hiện tại ${vnd(s.san)}`)
                else con.push(m)
            }
            if (con.length) lines.push({ ...l, models: con })
            continue
        }
        const sg = song.get(String(l.itemId))
        if (!sg) { boQua.push(`${l.sku}: Shopee không trả thông tin sản phẩm (đã xoá / bị khoá?)`); continue }
        if (sg.coPhanLoai) { boQua.push(`${l.sku}: sản phẩm giờ đã có phân loại — lập lại chương trình`); continue }
        if (!(sg.giaGoc > 0)) { boQua.push(`${l.sku}: Shopee không trả giá gốc của sản phẩm`); continue }
        let l2 = l
        if (sg.giaGoc !== Number(l.originalPrice)) {
            const g = tinhLai(sg.giaGoc, Number(l.floor) || 0)
            if (g === null) { boQua.push(`${l.sku}: giá gốc trên Shopee giờ ${vnd(sg.giaGoc)} (lúc lập ${vnd(Number(l.originalPrice) || 0)}) — không còn giảm được`); continue }
            doiGia.push(`${l.sku}: giá gốc ${vnd(Number(l.originalPrice) || 0)} → ${vnd(sg.giaGoc)}, giá KM ${vnd(l.price)} → ${vnd(g)}`)
            l2 = { ...l, originalPrice: sg.giaGoc, price: g, discountRate: 1 - g / sg.giaGoc }
        }
        const vl = li ? von.get(li.id) : undefined
        const s = giaSan(vl?.giaVon || 0, mp, polCua(pol, khoaListing(li || { sku: l.sku }, vl)))
        if (!s.san) boQua.push(`${l.sku}: ${s.lyDo}`)
        else if (l2.price < s.san) boQua.push(`${l.sku}: giá KM ${vnd(l2.price)} dưới giá sàn hiện tại ${vnd(s.san)}`)
        else lines.push(l2)
    }
    return { lines, boQua, doiGia }
}

/**
 * Đối soát sau lần add_discount_item KHÔNG RÕ kết quả (SP-04, 09/11/2026): đọc lại chương trình trên Shopee (get_discount) xem mã
 * nào đã vào. Hàng có phân loại chỉ tính "đã vào" khi đủ các phân loại đã gửi (Shopee không trả danh sách phân loại thì theo mã).
 * Đọc hỏng ⇒ { loiDoc } — người gọi KHÔNG được xoá chương trình (Shopee có thể đã nhận mã).
 */
async function doiSoatThemMa(svc: any, discountId: number, items: any[]): Promise<{ loiDoc: string } | { daVao: number[]; thieu: { itemId: number; lyDo: string }[] }> {
    let tren: { itemId: number; modelIds: number[] }[]
    try { tren = (await svc.getDiscount(discountId))?.items || [] } catch (e: any) { return { loiDoc: String(e?.message || e).slice(0, 200) } }
    const theoMa = new Map(tren.map(x => [Number(x.itemId), x]))
    const daVao: number[] = [], thieu: { itemId: number; lyDo: string }[] = []
    for (const it of items) {
        const x = theoMa.get(Number(it.item_id))
        if (!x) { thieu.push({ itemId: it.item_id, lyDo: 'chưa thấy trong chương trình' }); continue }
        const can: number[] = (it.model_list || []).map((m: any) => Number(m.model_id))
        const thieuPl = x.modelIds?.length ? can.filter(id => !x.modelIds.includes(id)) : []
        if (thieuPl.length) thieu.push({ itemId: it.item_id, lyDo: `mới thấy ${can.length - thieuPl.length}/${can.length} phân loại` })
        else daVao.push(it.item_id)
    }
    return { daVao, thieu }
}

async function thucThiKhuyenMai(ctx: NgCanh, plan: KeHoach, ch: any, pol: ChinhSachPilot, dau: Record<string, any> = {}): Promise<{ status: string; result: any }> {
    const d = plan.data
    const svc = await dichVuCuaLuot(ctx, ch)
    const soat = await soatLaiDongKhuyenMai(ctx, d, ch, pol, svc)
    const boQua = soat.boQua.length ? ` Bỏ ${soat.boQua.length} dòng không còn đủ điều kiện lúc thực thi (giá vốn / phí / chính sách / giá trên Shopee đã đổi từ lúc lập kế hoạch): ${soat.boQua.join('; ').slice(0, 600)}.` : ''
    if (!soat.lines.length) throw new ToolError(`Không còn mã nào giữ được giá sàn lúc thực thi — không tạo chương trình.${boQua}`)
    const canhBao: string[] = []
    if (soat.doiGia.length) canhBao.push(`Giá gốc trên Shopee đã đổi từ lúc lập kế hoạch — giá KM tính lại theo đúng mức giảm đã duyệt: ${soat.doiGia.join('; ').slice(0, 400)}.`)
    let discountId: number
    try {
        discountId = await svc.addDiscount(d.name, d.startTime, d.endTime)
    } catch (e: any) {
        const loi = String(e?.message || e)
        const khongRo = !/^Shopee add_discount/.test(loi)
        await ctx.kho.ghiNhatKy({ action: 'campaign', status: khongRo ? 'uncertain' : 'failed', planId: plan.id, payload: { discount_name: d.name, ...dau }, response: { message: loi } })
        if (khongRo) throw new LoiKhongRo(`KHÔNG RÕ Shopee đã tạo chương trình "${d.name}" chưa (${loi.slice(0, 200)}) — kiểm tra trên Seller Center trước khi tạo lại.`)
        throw new ToolError(loi)
    }
    await ctx.kho.ghiNhatKy({ action: 'campaign', status: 'succeeded', planId: plan.id, payload: { discount_name: d.name, discount_id: discountId, ...dau }, response: { discount_id: discountId } })

    const items = soat.lines.map((l: any) => Array.isArray(l.models) && l.models.length
        ? { item_id: Number(l.itemId), purchase_limit: d.purchaseLimit, model_list: l.models.map((m: any) => ({ model_id: Number(m.modelId), model_promotion_price: m.price })) }
        : { item_id: Number(l.itemId), purchase_limit: d.purchaseLimit, item_promotion_price: l.price })
    const theoItem = new Map(soat.lines.map((l: any) => [Number(l.itemId), l.sku]))
    const tenMa = (id: number) => theoItem.get(Number(id)) || String(id)
    const ghiSo = { discount_name: d.name, discount_id: discountId, items: items.length, ...dau }
    const ketQua = (status: string, message: string, giuMa = true) => ({
        status, result: { discount_id: giuMa ? discountId : undefined, ...(message.trim() ? { message: message.trim().slice(0, 1200) } : {}), ...(canhBao.length ? { warning: canhBao.join(' · ') } : {}) },
    })
    let loi: { itemId: number; lyDo: string }[] = []
    let khongRo: string | null = null
    try {
        loi = (await svc.addDiscountItems(discountId, items)).loi
    } catch (e: any) {
        const m = String(e?.message || e)
        /* CHỈ lỗi Shopee trả rõ ("Shopee add_discount_item: …") là bị từ chối. Trước 09/11/2026 mọi lỗi — cả đứt mạng sau khi Shopee
         * đã nhận — đều bị coi là "Shopee từ chối hết" ⇒ 'failed' rồi XOÁ chương trình vừa thêm hàng. */
        if (e?.khongRo || !/^Shopee add_discount_item:/.test(m)) khongRo = m
        else loi = items.map((it: any) => ({ itemId: it.item_id, lyDo: m.slice(0, 200) }))
    }

    if (khongRo !== null) {
        // KHÔNG RÕ ⇒ đọc lại chương trình trên Shopee; chưa đối soát được thì KHÔNG xoá (xoá lúc này có thể xoá luôn mã Shopee vừa nhận)
        const ds = await doiSoatThemMa(svc, discountId, items)
        const lyDo = khongRo.replace(/^KHÔNG RÕ Shopee đã nhận add_discount_item chưa:\s*/, '').slice(0, 200)
        const dauCau = `Gửi ${items.length} mã vào chương trình "${d.name}" (mã ${discountId}) KHÔNG RÕ kết quả (${lyDo})`
        if ('loiDoc' in ds) {
            await ctx.kho.ghiNhatKy({ action: 'campaignItems', status: 'uncertain', planId: plan.id, payload: ghiSo, response: { khongRo, loiDoiSoat: ds.loiDoc } })
            return ketQua('uncertain', `${dauCau}; đọc lại chương trình để đối soát cũng hỏng (${ds.loiDoc}) — KHÔNG xoá chương trình. Kiểm trên Seller Center (Kênh Marketing → Khuyến mãi của Shop) mã nào đã vào; đừng tạo lại chương trình.${boQua}`)
        }
        const st = !ds.thieu.length ? 'succeeded' : ds.daVao.length ? 'partial' : 'uncertain'
        await ctx.kho.ghiNhatKy({ action: 'campaignItems', status: st, planId: plan.id, payload: ghiSo, response: { khongRo, doiSoat: ds } })
        if (st === 'succeeded') {
            canhBao.unshift(`Lỗi lúc gửi mã (${lyDo.slice(0, 160)}) nhưng đối soát trên Shopee: đủ ${items.length}/${items.length} mã đã vào chương trình.`)
            return ketQua(soat.boQua.length ? 'partial' : 'succeeded', boQua)
        }
        const chua = ds.thieu.map(x => x.lyDo === 'chưa thấy trong chương trình' ? tenMa(x.itemId) : `${tenMa(x.itemId)} (${x.lyDo})`).join(', ')
        return ketQua(st, st === 'partial'
            ? `${dauCau}. Đối soát trên Shopee: ${ds.daVao.length}/${items.length} mã đã vào; chưa vào: ${chua} — thêm lại các mã này trên Seller Center nếu cần.${boQua}`
            : `${dauCau}. Đối soát trên Shopee: chưa mã nào vào (${chua}) — Shopee có thể còn đang xử lý nên KHÔNG tự xoá chương trình: kiểm lại trên Seller Center rồi thêm mã hoặc xoá chương trình rỗng.${boQua}`)
    }

    const st = loi.length === 0 ? 'succeeded' : loi.length >= items.length ? 'failed' : 'partial'
    let xoa = '', xoaHong: string | null = null
    if (st === 'failed') {
        // Shopee từ chối RÕ mọi mã ⇒ chương trình rỗng — dọn đi cho khỏi rác trên Seller Center (chưa bắt đầu nên xoá được).
        // Xoá hỏng KHÔNG nuốt (trước 09/11/2026: .catch(() => {}) mà câu kết quả vẫn ghi "đã xoá chương trình rỗng").
        try {
            await svc.deleteDiscount(discountId)
            xoa = ' — đã xoá chương trình rỗng.'
        } catch (e: any) {
            xoaHong = String(e?.message || e).slice(0, 200)
            console.error(`[ShopeePilot] xoá chương trình rỗng ${discountId} hỏng:`, xoaHong)
            xoa = ` — KHÔNG xoá được chương trình rỗng (${xoaHong}).`
            canhBao.push(`CẦN NGƯỜI: xoá tay chương trình rỗng "${d.name}" (mã ${discountId}) trên Seller Center → Kênh Marketing → Khuyến mãi của Shop — máy xoá hỏng.`)
        }
    }
    await ctx.kho.ghiNhatKy({ action: 'campaignItems', status: st, planId: plan.id, payload: ghiSo, response: { loi, ...(st === 'failed' ? { xoaChuongTrinh: xoaHong ? `hỏng: ${xoaHong}` : 'đã xoá' } : {}) } })
    const tb = (loi.length ? `Shopee từ chối ${loi.length}/${items.length} mã: ${loi.map(x => `${tenMa(x.itemId)} (${x.lyDo})`).join('; ')}${xoa}` : '') + boQua
    // chương trình còn trên Shopee (kể cả xoá hỏng) ⇒ giữ mã chương trình cho người xoá / sửa tay
    return ketQua(st === 'succeeded' && soat.boQua.length ? 'partial' : st, tb, st !== 'failed' || !!xoaHong)
}

// ─── Tool AI đi qua cửa Pilot (X-03/SP-02, 09/11/2026) ──────────────────────────
/* Trước 09/11/2026 ba tool AI ghi Shopee (routes/mcpShopeeTools: shopee_update_price / shopee_toggle_listing /
 * shopee_create_listing) gọi thẳng lib/shopeeThaoTac: có rào tiền (giá sàn, thiếu vốn, phí chưa đủ tin) nhưng đi VÒNG mọi rào của
 * Pilot — Pilot đang Xem trước mà AI vẫn ghi thật, không trần ghi ngày, không biên độ, không né khuyến mãi, không nghỉ 24 giờ,
 * không sổ ShopeePilotWrite (chỉ console.log ⇒ chu kỳ không biết AI vừa đổi giá, đổi tiếp ngay); ẩn hàng không có rào nào.
 * Giờ AI là MỘT người lập kế hoạch như chủ shop / chu kỳ: người lập 'ai:<nguồn>', khoá idempotency tiền tố 'ai:' (KHÔNG 'cycle:' —
 * tiền tố đó là dấu "chu kỳ lập", chu kỳ tự huỷ nháp đó khi sang Tự động).
 *   - Xem trước ⇒ chỉ lập nháp, chủ shop duyệt ở Shopee Pilot;
 *   - Tự động ⇒ chạy đúng thucThi của kế hoạch (đọc sống, khuyến mãi, biên độ, trần ngày CHUNG, nghỉ 24 giờ, sổ ghi);
 *   - rào đoán trước được (trần ngày, giá sống, khuyến mãi, nghỉ 24 giờ, biên độ, giá sàn…) từ chối TRƯỚC khi có kế hoạch nên không
 *     ăn trần ghi ngày: AI thử đi thử lại không làm cạn lượt ghi chu kỳ cần để nâng giá mã đang lỗ. */

/** Ẩn hàng là tắt bán: AI ẩn nhầm hàng loạt thì gian mất doanh số cả ngày — trần riêng mỗi gian mỗi ngày (giờ VN). */
export const TRAN_AN_AI_MOI_NGAY = 5
/** Cùng một việc (cùng mã + giá / cùng thân đăng) AI được thử lại tối đa chừng này lần một ngày khi lần trước hỏng. */
const LAN_THU_AI_MOI_NGAY = 5
const DUONG_DUYET = 'chủ shop duyệt ở Shopee Pilot (kengi.vn/pilot-shopee → Nhật ký → Chờ duyệt)'
/** Xem trước thì nút Duyệt trên trang cũng KHÔNG ghi gì lên sàn (thucThi* trả executed: false, nút bị khoá). Phải nói ra (29/12/2026):
 *  trước đó câu trả cho AI chỉ bảo "chờ chủ shop duyệt", nháp nằm chờ mà duyệt không được. */
export const CAU_XEM_TRUOC = 'Đang Xem trước thì duyệt cũng chưa ghi lên sàn: muốn làm thật, chủ shop đổi Pilot sang Tự động (Tự động hóa → Sửa chính sách → Chế độ thực thi) rồi duyệt nháp.'
/** Vì sao AI chỉ lập được nháp: gian đang Xem trước, hay Tự động mà Trung tâm Pilot đang dừng máy (`dungMay`; người vẫn duyệt được) */
const viSaoChiNhap = (dungMay: string | null) => dungMay ? `${dungMay} Lượt này chỉ lập nháp.` : `Shopee Pilot đang ở chế độ Xem trước. ${CAU_XEM_TRUOC}`

/** Khoá idempotency cho việc của AI: gọi lại cùng việc trong ngày ⇒ cùng kế hoạch (không nháp trùng). Lần trước HỎNG hoặc bị rào
 *  tự huỷ ⇒ lượt thử mới (khoá thêm đuôi :2…); người huỷ / đã xong / không rõ / đang chạy ⇒ trả kế hoạch đó, KHÔNG lập lại. */
async function khoaViecAi(ctx: NgCanh, goc: string): Promise<{ khoa: string; cu: KeHoach | null }> {
    for (let i = 1; i <= LAN_THU_AI_MOI_NGAY; i++) {
        const khoa = i === 1 ? goc : `${goc}:${i}`
        const cu = await ctx.kho.timKeHoachTheoKhoa(khoa)
        if (!cu) return { khoa, cu: null }
        if (cu.status === 'failed' || (cu.status === 'cancelled' && cu.result?.tuHuy)) continue
        return { khoa, cu }
    }
    throw new ToolError(`Việc này đã thử ${LAN_THU_AI_MOI_NGAY} lần hôm nay đều không thành — dừng, báo chủ shop xem Nhật ký trên Shopee Pilot.`)
}

/** Kế hoạch cùng việc đã có mà không còn nháp, chưa xong ⇒ báo AI vì sao không làm lại. */
function baoKeHoachCu(k: KeHoach, viec: string): never {
    if (k.status === 'uncertain') throw new LoiKhongRo(`${viec}: lần trước KHÔNG RÕ đã lên Shopee chưa (kế hoạch ${k.id}) — kiểm trên Seller Center, đừng làm lại.`)
    if (k.status === 'running') throw new ToolError(`${viec}: đang thực hiện (kế hoạch ${k.id}) — đợi xong, đừng gọi lại.`)
    if (k.status === 'cancelled') throw new ToolError(`${viec}: chủ shop đã huỷ việc này hôm nay (kế hoạch ${k.id}) — không lập lại.`)
    throw new ToolError(`${viec}: kế hoạch ${k.id} đang ở trạng thái ${k.status} — không lập lại.`)
}

/** thucThi cho tool AI: ném TRƯỚC khi giành kế hoạch (trần vừa chạm vì lượt khác…) ⇒ nháp vừa lập không dùng nữa — máy tự huỷ. */
async function thucThiChoAi(ctx: NgCanh, plan: KeHoach, tuyChon: { tuDong: true; daSoatKhuyenMai?: boolean }): Promise<KeHoach & { executed?: boolean }> {
    let kq: any
    try {
        kq = await thucThi(ctx, plan.id, tuyChon)
    } catch (e: any) {
        await ctx.kho.huyKeHoach(plan.id, { message: `Không thực thi được: ${String(e?.message || e).slice(0, 300)}`, tuHuy: true }).catch(() => { })
        throw e
    }
    return kq.plan ? { ...kq.plan, executed: false } : kq
}

const nhapGiaAi = (p: KeHoach, ghiChu = '', dungMay: string | null = null) => ({
    daDoi: false, nhap: true, cheDo: dungMay ? 'Máy đang dừng' : 'Xem trước', planId: p.id, itemId: p.data?.itemId, sku: p.data?.sku,
    giaCu: p.data?.snapshot?.price, giaMoi: p.data?.price, giaSan: p.data?.economics?.floor,
    thongBao: `Đã lập nháp, ${DUONG_DUYET}. CHƯA ghi lên Shopee: đừng báo là đã đổi giá. ${viSaoChiNhap(dungMay)}${ghiChu ? ` ${ghiChu}` : ''}`,
    ...(p.data?.warning ? { canhBao: p.data.warning } : {}),
})

const ketQuaGiaAi = (p: KeHoach, ghiChu = '') => {
    const e = p.data?.economics || {}
    return {
        daDoi: true, planId: p.id, itemId: p.data?.itemId, sku: p.data?.sku,
        giaCu: p.result?.old_price ?? p.data?.snapshot?.price, giaMoi: p.result?.new_price ?? p.data?.price, giaSan: e.floor,
        sau: { loiNhuan: e.profit, bienPct: Math.round((Number(e.marginRate) || 0) * 10000) / 100 },
        ...(e.affiliateProfit !== undefined ? { sauQuaAffiliate: { loiNhuan: e.affiliateProfit, bienPct: Math.round((Number(e.affiliateMarginRate) || 0) * 10000) / 100 } } : {}),
        ...(p.result?.warning ? { canhBao: p.result.warning } : {}),
        ghiSo: 'Đã ghi vào Nhật ký Shopee Pilot — máy không đổi giá mã này lần nữa trong 24 giờ.', ...(ghiChu ? { ghiChu } : {}),
    }
}

/**
 * Tool AI shopee_update_price. Tham số theo tool (gia_moi, item_id | sku, ly_do, bien_toi_thieu…). Xem trước ⇒ nháp; Tự động ⇒
 * trần ngày → kế hoạch (giá sống bắt buộc, giá sàn, biên độ, khuyến mãi, nghỉ 24 giờ) → thucThi. Phí sàn chưa đủ tin mà không phải
 * TĂNG giá ⇒ để nháp chờ chủ shop duyệt (như chu kỳ). Vượt biên độ ⇒ từ chối, nói mức tối đa một lần — KHÔNG tự kẹp âm thầm.
 * Hàng có phân loại: không đổi (như kế hoạch Pilot) — trước 09/11/2026 tool đổi được khi đúng MỘT phân loại mang SKU.
 */
export async function doiGiaQuaPilot(ctx: NgCanh, a: any): Promise<any> {
    const { cfg, ch, may, cheDo } = await canGianAi(ctx)
    const gia = Math.round(num(a?.gia_moi, 0))
    if (!(gia > 0)) throw new ToolError('gia_moi không hợp lệ')
    const l = await timListing(ctx.prisma, ch.id, a)
    const itemId = String(l.platformProductId), ten = l.sku || itemId
    // dừng khẩn cấp / gian tạm dừng (Trung tâm Pilot) ⇒ AI chỉ lập nháp như Xem trước
    const tuDong = cheDo === 'auto' && !may.chanMay
    const { khoa, cu } = await khoaViecAi(ctx, `ai:price:${ch.id}:${itemId}:${gia}:${ngayVN()}`)
    if (cu?.status === 'succeeded') return ketQuaGiaAi(cu, 'Giá này đã đổi xong trước đó trong ngày.')
    if (cu && cu.status !== 'draft') baoKeHoachCu(cu, `Đổi giá ${ten} → ${vnd(gia)}`)
    // Tự động: trần ghi ngày CHUNG với chu kỳ / người — hết lượt thì từ chối trước khi lập gì
    if (tuDong) await conLuotGhi(ctx, cfg.policy, { ch, ...tranGhiCua(cfg, ch, may) })
    let plan: KeHoach
    try {
        plan = cu || await taoKeHoachGia(ctx, { itemId, price: gia, idempotencyKey: khoa, tuDong, thamSo: thamSoRaoAi(a), lyDo: a?.ly_do ? String(a.ly_do) : null })
    } catch (e: any) {
        if (e instanceof ToolError && /vượt biên độ/.test(e.message)) throw new ToolError(`${e.message} Muốn đổi xa hơn thì chia nhiều bước — mỗi mã máy đổi tối đa 1 lần / 24 giờ.`)
        throw e
    }
    if (!tuDong) return nhapGiaAi(plan, cu ? 'Nháp này đã có từ trước.' : '', cheDo === 'auto' ? may.chanMay : null)
    // phí sàn chưa đủ tin mà không phải TĂNG giá ⇒ máy không tự làm: nháp chờ người duyệt (như chu kỳ, laNhapChoDuyet)
    if (laNhapChoDuyet(plan)) throw new ToolError(`Không tự đổi giá ${ten}: ${plan.data.feeWarning} — đã để nháp chờ ${DUONG_DUYET}.`)
    // nháp lập trước đó (vd lúc còn Xem trước) chưa qua rào máy ⇒ thucThi tự đọc lịch khuyến mãi
    const p = await thucThiChoAi(ctx, plan, { tuDong: true, daSoatKhuyenMai: !cu })
    if (p.status === 'succeeded') return ketQuaGiaAi(p)
    if (p.status === 'draft') return nhapGiaAi(p, 'Pilot vừa chuyển sang Xem trước.')
    if (p.status === 'uncertain') throw new LoiKhongRo(`Đổi giá ${ten}: ${p.result?.message || 'KHÔNG RÕ Shopee đã nhận chưa'} — kiểm trên Seller Center, đừng làm lại.`)
    throw new ToolError(`Không đổi giá ${ten}: ${p.result?.message || p.status}`)
}

/** Số đã bán 14 ngày của MỘT listing — theo mã dòng hàng của sàn (externalItemId = item_id Shopee), SKU, hoặc hàng kho đã nối
 *  (productId — dòng không SKU được nối theo tên listing; TT-18, 10/11/2026); đơn huỷ / chưa thanh toán không tính. Đếm rộng là
 *  chiều an toàn của rào ẩn hàng (có bán ⇒ cần chủ shop duyệt). Đọc hỏng ⇒ NÉM: rào ẩn hàng không mở khi không kiểm được. */
async function soBan14NgayMa(prisma: any, channelId: string, itemId: string, sku: string | null, hangKho: string | null): Promise<number> {
    const [r] = await prisma.$queryRawUnsafe(
        `SELECT COALESCE(SUM(i.quantity), 0)::int AS sl
           FROM "OnlineOrderItem" i JOIN "OnlineOrder" o ON o.id = i."onlineOrderId"
          WHERE o."channelId" = $1 AND o."createdAt" >= NOW() - INTERVAL '14 days'
            AND o.status NOT IN ('CANCELLED','IN_CANCEL','UNPAID','cancelled','cancelling')
            AND (i."externalItemId" = $2 OR ($3 <> '' AND LOWER(i.sku) = $3) OR ($4 <> '' AND i."productId" = $4))`,
        channelId, itemId, String(sku || '').trim().toLowerCase(), String(hangKho || ''))
    return Number(r?.sl) || 0
}

/**
 * Tool AI shopee_toggle_listing. Ẩn / hiện là thao tác ghi KHÔNG qua kế hoạch (Pilot không có loại kế hoạch đó) nhưng chung rào:
 *   - Xem trước ⇒ không ghi: chỉ chủ shop ẩn / hiện (Pilot Xem trước = máy không ghi gì lên Shopee);
 *   - trần ghi ngày CHUNG; ẨN thêm trần riêng 5 mã / gian / ngày, và hàng CÒN TỒN + CÓ ĐƠN 14 ngày thì cần chủ shop duyệt;
 *   - HIỆN LẠI giữ rào giá cũ (lyDoKhongHienLai: giá sàn từng phân loại, thiếu vốn, phí chưa đủ tin);
 *   - mỗi lần lên (hoặc không rõ đã lên) Shopee ghi một dòng ShopeePilotWrite ('unlist' / 'relist') kèm người 'ai:…'.
 */
export async function anHienQuaPilot(ctx: NgCanh, a: any): Promise<any> {
    const { cfg, ch, may, cheDo } = await canGianAi(ctx)
    const itemId = String(a?.item_id ?? '').trim()
    if (!/^\d+$/.test(itemId)) throw new ToolError('item_id không hợp lệ')
    const an = a?.an === true
    if (cheDo !== 'auto') {
        throw new ToolError(`Shopee Pilot đang ở chế độ Xem trước — chỉ chủ shop ${an ? 'ẩn' : 'hiện lại'} được khi Pilot đang Xem trước (trên Seller Center, hoặc chuyển Pilot sang Tự động). Báo chủ shop mã ${itemId} và lý do.`)
    }
    if (may.chanMay) throw new ToolError(`${may.chanMay} Báo chủ shop mã ${itemId} và lý do muốn ${an ? 'ẩn' : 'hiện lại'}.`)
    await conLuotGhi(ctx, cfg.policy, { ch, ...tranGhiCua(cfg, ch, may) })
    const l = await ctx.prisma.onlineProduct.findFirst({ where: { channelId: ch.id, platformProductId: itemId } })
    const ten = l?.sku || itemId
    const svc = await dichVuCuaLuot(ctx, ch)
    if (an) {
        if (!l) throw new ToolError(`Không thấy mã ${itemId} trong danh mục đã đồng bộ của gian — không ẩn khi chưa kiểm được tồn / đơn (đồng bộ danh sách sản phẩm rồi thử lại).`)
        const daAn = await ctx.kho.demThaoTacGian('unlist', ch.id, dauNgayVN())
        if (daAn >= TRAN_AN_AI_MOI_NGAY) throw new ToolError(`Hôm nay trợ lý AI đã ẩn ${daAn} mã trên gian "${ch.name}" — tối đa ${TRAN_AN_AI_MOI_NGAY} mã / gian / ngày. Mã này cần chủ shop duyệt.`)
        const sp = l.localProductId ? await ctx.prisma.product.findFirst({ where: { id: l.localProductId }, select: { stock: true } }) : null
        const ton = Math.max(Number(l.stock) || 0, Number(sp?.stock) || 0)
        if (ton > 0) {
            let ban: number
            try { ban = await soBan14NgayMa(ctx.prisma, ch.id, itemId, l.sku || null, l.localProductId || null) } catch (e: any) {
                console.error('[ShopeePilot] rào ẩn hàng: đọc số bán 14 ngày hỏng:', e?.message || e)
                throw new ToolError(`Không đọc được số đã bán 14 ngày của ${ten} — không ẩn khi chưa kiểm được hàng còn bán được hay không. Thử lại sau hoặc báo chủ shop.`)
            }
            if (ban > 0) throw new ToolError(`${ten} còn tồn ${ton} và đã bán ${ban} trong 14 ngày — hàng đang bán được, cần chủ shop duyệt trước khi ẩn (AI không tự ẩn).`)
        }
    } else {
        // Hàng có thể bị ẩn CHÍNH VÌ giá lỗ — hiện lại là mở bán ở giá đang để. Giá sàn theo lãi riêng của mã / nhóm (theo listing;
        // hàng có phân loại cũng soát mọi phân loại theo quy tắc của listing — chấp nhận, chặt bằng hoặc lỏng hơn quy tắc riêng phân loại)
        const vl = l ? (await giaVonHangLoat(ctx.prisma, [l])).get(l.id) : undefined
        const lyDo = await lyDoKhongHienLai(ctx.prisma, ch, svc, itemId, chinhSachGia(a, nenGia(polCua(cfg.policy, khoaListing(l, vl)))), true)
        if (lyDo) throw new ToolError(lyDo)
    }
    const action = an ? 'unlist' : 'relist'
    const payload = { channelId: ch.id, item_id: itemId, item_sku: l?.sku || null, actor: ctx.nguoi ?? null, ...(a?.ly_do ? { ly_do: String(a.ly_do).slice(0, 300) } : {}) }
    try {
        await svc.unlistItem(itemId, an)
    } catch (e: any) {
        const loi = String(e?.message || e)
        const ro = /^Shopee unlist_item/.test(loi)   // Shopee trả lời từ chối rõ ràng ⇒ chắc chắn chưa đổi; còn lại (mạng…) ⇒ không rõ
        await ctx.kho.ghiNhatKy({ action, status: ro ? 'failed' : 'uncertain', planId: null, payload, response: { message: loi.slice(0, 500) } }).catch(() => { })
        if (ro) throw new ToolError(loi)
        throw new LoiKhongRo(`KHÔNG RÕ Shopee đã ${an ? 'ẩn' : 'hiện lại'} ${ten} chưa (${loi.slice(0, 200)}) — kiểm trên Seller Center trước khi thử lại.`)
    }
    let canhBao: string | undefined
    try {
        await ctx.kho.ghiNhatKy({ action, status: 'succeeded', planId: null, payload, response: { trangThai: an ? 'UNLIST' : 'NORMAL' } })
    } catch (e: any) {
        console.error('[ShopeePilot] ghi sổ ẩn/hiện của AI hỏng:', e?.message || e)
        canhBao = 'Shopee đã đổi nhưng KHÔNG ghi được Nhật ký Shopee Pilot — trần ẩn hôm nay có thể đếm thiếu; báo chủ shop.'
    }
    await ctx.prisma.onlineProduct.updateMany({ where: { channelId: ch.id, platformProductId: itemId }, data: { status: an ? 'UNLIST' : 'NORMAL' } }).catch(() => { })
    console.log(`[ShopeePilot] ${ctx.nguoi || 'AI'} ${an ? 'ẨN' : 'HIỆN'} ${ch.name} item ${itemId}${a?.ly_do ? ` — ${String(a.ly_do).slice(0, 200)}` : ''}`)
    return { daDoi: true, itemId, trangThai: an ? 'ĐÃ ẨN' : 'ĐANG BÁN', ghiSo: 'Đã ghi vào Nhật ký Shopee Pilot.', ...(canhBao ? { canhBao } : {}) }
}

/**
 * Tool AI shopee_create_listing — làm GIỐNG chu kỳ tự đăng (314d234): chạy thử soát đủ rào → kế hoạch đăng; Xem trước ⇒ chỉ nháp
 * (trả bản nháp đã soạn + đường duyệt), Tự động ⇒ trần ngày + thucThi (sổ ShopeePilotWrite); phí sàn chưa đủ tin ⇒ nháp chờ chủ
 * shop duyệt. `chay_thu` vẫn là đọc thuần (không kế hoạch, không ghi).
 */
export async function dangQuaPilot(ctx: NgCanh, a: any): Promise<any> {
    const { cfg, ch, may, cheDo } = await canGianAi(ctx)
    // giá sàn theo lãi riêng của mã / nhóm hàng (12/11/2026) — AI chỉ được chặt hơn, không lỏng hơn
    const polH = await polMaKho(ctx.prisma, cfg.policy, a?.sku)
    const nen = nenGia(polH)
    if (a?.chay_thu === true) return dangSanPhamShopee(ctx.prisma, a, { ch, nen, tuDong: true })
    // dừng khẩn cấp / gian tạm dừng ⇒ chỉ lập nháp như Xem trước
    const tuDong = cheDo === 'auto' && !may.chanMay
    if (tuDong) await conLuotGhi(ctx, cfg.policy, { ch, ...tranGhiCua(cfg, ch, may) })
    const { chay_thu: _thu, kenh: _kenh, ...args } = a || {}
    // soát đủ mọi rào bằng chính đường đăng thật (chạy thử): trùng, giá sàn, tồn, tên / mô tả, ảnh, vận chuyển
    const thu = await dangSanPhamShopee(ctx.prisma, { ...args, chay_thu: true }, { ch, nen, tuDong: false })
    const sku = String(args.sku || thu.thanYeuCau?.item_sku || '').trim()
    // cùng thân yêu cầu trong ngày ⇒ cùng kế hoạch; AI sửa tên / thuộc tính / giá ⇒ kế hoạch mới
    const bam = crypto.createHash('sha1').update(JSON.stringify(args)).digest('hex').slice(0, 10)
    const { khoa, cu } = await khoaViecAi(ctx, `ai:publish:${ch.id}:${sku.toLowerCase()}:${ngayVN()}:${bam}`)
    const nhap = (p: KeHoach, ghiChu = '', dungMay: string | null = null) => ({
        daDang: false, nhap: true, cheDo: dungMay ? 'Máy đang dừng' : 'Xem trước', planId: p.id, sku,
        thongBao: `Đã lập nháp đăng, ${DUONG_DUYET}. CHƯA đăng lên Shopee: đừng báo là đã đăng. ${viSaoChiNhap(dungMay)}${ghiChu ? ` ${ghiChu}` : ''}`,
        banNhap: { thanYeuCau: thu.thanYeuCau, anhSeNap: thu.anhSeNap, tonKhai: thu.tonKhai, nguonTon: thu.nguonTon, vanChuyen: thu.vanChuyen },
        phanTichGia: thu.phanTichGia,
    })
    if (cu?.status === 'succeeded') return { daDang: true, planId: cu.id, itemId: cu.result?.item_id, link: cu.result?.link, sku, ghiChu: 'Đã đăng xong trước đó trong ngày.' }
    if (cu && cu.status !== 'draft') baoKeHoachCu(cu, `Đăng ${sku}`)
    const plan = cu || await ctx.kho.taoKeHoach(keHoachMoi('publish', duLieuKeHoachDang(sku, args, ch, thu, polH.laiRieng), khoa, ctx.nguoi))
    if (!tuDong) return nhap(plan, cu ? 'Nháp này đã có từ trước.' : '', cheDo === 'auto' ? may.chanMay : null)
    if (plan.data?.feeWarning) throw new ToolError(`Không tự đăng ${sku}: ${plan.data.feeWarning} — đã để nháp chờ ${DUONG_DUYET}.`)
    const p = await thucThiChoAi(ctx, plan, { tuDong: true })
    if (p.status === 'succeeded') {
        return {
            daDang: true, planId: p.id, itemId: p.result?.item_id, link: p.result?.link, sku,
            trangThai: args.an_sau_khi_dang === true ? 'ẨN (chờ chủ shop duyệt rồi hiện)' : 'ĐANG BÁN',
            ...(p.result?.message ? { ghiChu: p.result.message } : {}), tonKhai: thu.tonKhai, phanTichGia: thu.phanTichGia,
            ghiSo: 'Đã ghi vào Nhật ký Shopee Pilot.',
        }
    }
    if (p.status === 'draft') return nhap(p, 'Pilot vừa chuyển sang Xem trước.')
    if (p.status === 'uncertain') throw new LoiKhongRo(`Đăng ${sku}: ${p.result?.message || 'KHÔNG RÕ Shopee đã nhận chưa'}`)
    throw new ToolError(`Không đăng ${sku}: ${p.result?.message || p.status}`)
}

// ─── Chu kỳ ─────────────────────────────────────────────────────────────────────

/** Quyết giá mới cho một listing đang bán. null = giữ nguyên. `daBan14` null = KHÔNG đọc được số bán ⇒ không xét luật bán chậm. */
export function quyetDinhGia(o: { giaCu: number; ton: number; daBan14: number | null; kq: KetQuaGia; bienHienTaiPct: number; pol: ChinhSachPilot }): { gia: number; lyDo: string } | null {
    const { giaCu, kq, pol } = o
    if (!(giaCu > 0) || !(kq.giaSan > 0)) return null
    const mucTieuPct = pol.targetMarginRate * 100
    let mucTieu = 0, lyDo = ''
    if (giaCu < kq.giaSan) { mucTieu = kq.hopLe ? kq.giaDeXuat : kq.giaSan; lyDo = `Đang dưới giá sàn ${vnd(kq.giaSan)}` }
    else if (kq.hopLe && o.bienHienTaiPct < mucTieuPct - 0.5) { mucTieu = kq.giaDeXuat; lyDo = `Lãi ${o.bienHienTaiPct.toLocaleString('vi-VN')}% dưới mục tiêu ${mucTieuPct.toLocaleString('vi-VN')}%` }
    else if (kq.hopLe && o.daBan14 === 0 && o.ton > 0 && o.bienHienTaiPct > mucTieuPct + 10 && kq.giaDeXuat < giaCu) { mucTieu = kq.giaDeXuat; lyDo = '14 ngày không bán được, lãi cao hơn mục tiêu trên 10 điểm' }
    if (!mucTieu) return null
    const buoc = pol.priceStep, m = pol.maxPriceChangeRate
    // Làm tròn theo bước giá có thể vượt qua giá đang bán (bước lớn hơn biên độ) ⇒ kẹp để chiều đổi không bao giờ ngược
    let gia = mucTieu > giaCu
        ? Math.min(mucTieu, Math.max(giaCu, Math.floor((giaCu * (1 + m)) / buoc) * buoc))
        : Math.max(mucTieu, Math.min(giaCu, Math.ceil((giaCu * (1 - m)) / buoc) * buoc))
    if (gia < kq.giaSan) { gia = kq.giaSan; lyDo += ' (nâng thẳng lên giá sàn, vượt biên độ mỗi lần)' }
    if (Math.abs(gia - giaCu) < Math.max(1, buoc / 2)) return null
    return { gia, lyDo }
}

const TRAN_DOI_GIA_MOI_CHU_KY = 10
/** Mỗi chu kỳ lập tối đa chừng này nháp CHỜ NGƯỜI DUYỆT mới. Nháp không ăn trần đổi giá: trước 03/11/2026 mười nháp lặp
 *  lại mỗi lượt chiếm trọn 10 chỗ ⇒ các mã sau không bao giờ tới lượt (đo TikTok KENGISTORE). Danh sách duyệt cũng không phình. */
const TRAN_NHAP_MOI_CHU_KY = 20
/** Nháp do MÁY lập quá hạn này chưa ai duyệt thì chu kỳ huỷ — giá vốn / phí / giá đang bán đã khác; lượt sau lập lại nếu vẫn cần. */
const HAN_NHAP_MS = 3 * 86400_000
/** Lượt thực thi 'running' lâu chừng này = máy chết giữa chừng — không ai biết đã ghi lên sàn chưa. */
const KET_THUC_THI_MS = 3600_000
/** Danh mục trong hệ thống cũ hơn chừng này thì chu kỳ tự đồng bộ lại (như bấm "Đồng bộ" ở trang Đơn online). */
const TUOI_DANH_MUC_MS = 2 * 3600_000
/** Máy đổi giá cùng một mã cách nhau ít nhất chừng này (03/11/2026) — đủ để thấy đơn phản ứng với mức giá mới. Bài thử trên
 *  KENGISTORE: không có khoảng nghỉ thì một mã bị nâng 2–3 nấc liền (+10% mỗi chu kỳ 30 phút). Mã đang DƯỚI giá sàn (lỗ) thì
 *  vẫn nâng ngay — dừng lỗ trước. */
export const NGHI_DOI_GIA_MS = 24 * 3600_000
const gioVN = (ms: number) => new Date(ms + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ')

/* ─── Soát xoay vòng (SP-07, 09/11/2026) ─────────────────────────────────────────
 * Trước: chu kỳ lấy 300 listing `updatedAt` mới nhất. luuDanhMucSan upsert TUẦN TỰ theo thứ tự Shopee trả ⇒ sau mỗi lần đồng
 * bộ (2 giờ) luôn đúng ~300 dòng upsert sau cùng; gian ~709 mã có ~400 mã KHÔNG BAO GIỜ được định giá, kết quả chỉ ghi
 * "Soát N sản phẩm" như thể đủ. Giờ: thứ tự ỔN ĐỊNH theo mã Shopee, mỗi chu kỳ một lô kế tiếp (con trỏ riêng từng gian), hết
 * danh sách thì quay về đầu; mã NGHI dưới giá sàn trên TOÀN gian được đưa thêm vào lô đang soát. */
/** Cỡ một lô soát đổi giá — giữ đúng cỡ cũ (300) để số lời gọi Shopee mỗi chu kỳ không tăng. */
export const LO_SOAT_GIA = 300
/** Mã nghi dưới giá sàn NGOÀI lô đưa thêm vào một chu kỳ (lỗ nặng nhất trước). Mỗi chu kỳ chỉ xét tối đa
 *  tranGhi × 3 + 20 = 50 mã cần đổi, nên đọc giá sống nhiều hơn chừng này chỉ tốn lời gọi; phần dư chu kỳ sau. */
const TRAN_NGHI_DUOI_SAN = 100

/** Thứ tự ổn định của mã Shopee (chuỗi số): so độ dài trước rồi so chữ — khỏi '9' đứng sau '10'. Không phụ thuộc
 *  updatedAt nên đồng bộ lại danh mục không xáo thứ tự. */
export function soThuTuMa(a: string, b: string): number {
    return a.length - b.length || (a < b ? -1 : a > b ? 1 : 0)
}

/** Lô soát kế tiếp theo con trỏ: các mã đứng SAU `conTro.sau` trong `ds` (đã xếp theo soThuTuMa); không còn mã nào ⇒ quay
 *  về đầu (vòng mới). Lô cuối vòng có thể thiếu (709 mã ⇒ 300 / 300 / 109) — KHÔNG lấy mã đầu vòng bù vào, kẻo trùng.
 *  `thu` / `soLo` để báo "lô 2/3": mã thêm / bớt giữa hai chu kỳ làm số thứ tự lệch một chút nhưng lô vẫn nối đúng mã. */
export function chonLoSoat(ds: any[], conTro: ConTroSoat | null, co = LO_SOAT_GIA): { lo: any[]; thu: number; soLo: number } {
    let dau = conTro ? ds.findIndex(l => soThuTuMa(String(l.platformProductId), conTro.sau) > 0) : 0
    if (dau < 0) dau = 0
    return { lo: ds.slice(dau, dau + co), thu: Math.floor(dau / co) + 1, soLo: Math.max(1, Math.ceil(ds.length / co)) }
}

/** Nháp máy lập mà CẦN người duyệt (phí chưa đủ tin ⇒ máy không tự hạ giá / tự đăng). Nháp khác của máy là của lượt Xem trước. */
function laNhapChoDuyet(k: KeHoach): boolean {
    if (!k.data?.feeWarning) return false
    return k.kind !== 'price' || !(Number(k.data.price) > Number(k.data?.snapshot?.price))
}

/** Người huỷ kế hoạch máy đề xuất ⇒ chu kỳ không đề xuất lại mã đó trong chừng này (khỏi ngày nào cũng hỏi lại). */
const NHO_NGUOI_HUY_MS = 14 * 86400_000

/**
 * Kế hoạch còn mở của gian (03/11/2026) — trước đây nằm im mãi, không ai biết:
 *   - 'running' quá 1 giờ ⇒ 'uncertain' (máy chết giữa lượt ghi; báo chủ shop kiểm Seller Center)
 *   - nháp máy lập quá 3 ngày ⇒ huỷ; chế độ Tự động mà còn nháp của lượt Xem trước ⇒ huỷ để lập lại theo giá hiện tại
 * Trả các mã đang có nháp chờ duyệt hoặc NGƯỜI vừa huỷ (14 ngày) — chu kỳ né: khỏi nháp trùng mỗi ngày, khỏi để nháp ăn trần.
 */
async function donKeHoachMo(ctx: NgCanh, cuaGian: (k: KeHoach) => boolean, tuDong: boolean, results: any[], now = Date.now()): Promise<Set<string>> {
    const choDuyet = new Set<string>()
    const ne = (k: KeHoach) => {
        if (k.kind === 'price' && k.data?.itemId) choDuyet.add(String(k.data.itemId))
        if (k.kind === 'publish' && k.data?.sku) choDuyet.add(`sku:${String(k.data.sku).toLowerCase()}`)
    }
    let soHuy = 0
    for (const k of await ctx.kho.dsKeHoachMo(now - NHO_NGUOI_HUY_MS)) {
        if (!cuaGian(k)) continue
        if (k.status === 'cancelled') {
            /* người huỷ — máy tự huỷ (quá hạn / Xem trước) thì lượt sau được lập lại. Người huỷ nháp của trợ lý AI ('ai:',
             * 09/11/2026) = bác đề xuất của AI, KHÔNG phải "máy đừng đụng mã này": chu kỳ vẫn soát mã đó (kẻo mã tụt dưới giá
             * sàn mà chu kỳ né 14 ngày); AI thì không lập lại đúng việc đó trong ngày (khoaViecAi). */
            if (!k.result?.tuHuy && !String(k.idempotencyKey || '').startsWith('ai:')) ne(k)
            continue
        }
        if (k.status === 'running') {
            if (now - k.updatedAt > KET_THUC_THI_MS) {
                const message = 'Lượt thực thi dừng giữa chừng (máy chủ khởi động lại?) — không rõ Shopee đã nhận chưa. Kiểm trên Seller Center rồi lập lại nếu cần.'
                await ctx.kho.capNhatKeHoach(k.id, 'uncertain', { message })
                results.push({ action: k.kind, status: 'uncertain', sku: k.data?.sku, planId: k.id, message })
            }
            continue
        }
        const khoa = String(k.idempotencyKey || '')
        /* nháp tool AI ('ai:', 09/11/2026) cũng hết hạn sau 3 ngày — không thì nháp AI để quên chặn chu kỳ đụng mã đó mãi. Nhưng
         * KHÔNG huỷ khi chuyển sang Tự động như nháp Xem trước của chu kỳ: chu kỳ không lập lại đề xuất của AI, chủ shop vẫn cần thấy. */
        if (khoa.startsWith('cycle:') || khoa.startsWith('ai:')) {
            const quaHan = now - k.createdAt > HAN_NHAP_MS
            if (quaHan || (khoa.startsWith('cycle:') && tuDong && !laNhapChoDuyet(k))) {
                const message = quaHan ? `Nháp ${khoa.startsWith('ai:') ? 'trợ lý AI' : 'máy'} lập quá 3 ngày chưa duyệt — tự huỷ; ${khoa.startsWith('ai:') ? 'AI lập lại theo giá hiện tại nếu vẫn cần.' : 'chu kỳ lập lại theo giá vốn / phí hiện tại nếu vẫn cần.'}`
                    : 'Nháp của lượt Xem trước — chế độ Tự động lập lại theo giá hiện tại.'
                if (await ctx.kho.huyKeHoach(k.id, { message, tuHuy: true })) soHuy++
                continue
            }
        }
        ne(k)
    }
    if (soHuy) results.push({ action: 'plan', status: 'skipped', message: `Huỷ ${soHuy} nháp cũ của máy (quá 3 ngày chưa duyệt / còn từ lượt Xem trước).` })
    return choDuyet
}

/** Danh mục cũ hơn 2 giờ ⇒ đồng bộ lại (cùng đường ghi với nút "Đồng bộ": lib/shopeeTuQuan.luuDanhMucSan — chỉ thêm / sửa,
 *  không đánh dấu ngừng bán). Hỏng thì báo, chu kỳ vẫn chạy: quyết giá đọc giá sống từ Shopee. null = còn tươi.
 *  Lỗi token (SP-13) ⇒ baoToken (MỘT dòng 'token' cho cả lượt), không thêm dòng 'catalog' hỏng cho cùng một việc. */
async function lamMoiDanhMuc(ctx: NgCanh, ch: any, baoToken: (lyDo: string, e?: any) => void): Promise<any | null> {
    const moi = await ctx.prisma.onlineProduct.findFirst({ where: { channelId: ch.id, syncedAt: { not: null } }, orderBy: { syncedAt: 'desc' }, select: { syncedAt: true } }).catch(() => null)
    const t = moi?.syncedAt ? new Date(moi.syncedAt).getTime() : 0
    if (Date.now() - t < TUOI_DANH_MUC_MS) return null
    try {
        const { products, canhBao } = await (await dichVuCuaLuot(ctx, ch)).fetchProducts()
        if (!products?.length) return { action: 'catalog', status: 'failed', message: 'Shopee trả danh mục rỗng — giữ bản cũ (kiểm token / quyền API của gian).' }
        const n = await luuDanhMucSan(ctx.prisma, ch, products)
        // tồn chưa đọc được / dừng giữa chừng (mã đó giữ số cũ) — nói ra, đừng báo xong trơn (14/11/2026)
        const them = canhBao?.length ? ` ${canhBao.join(' ')}` : ''
        return { action: 'catalog', status: 'succeeded', message: `Đồng bộ lại ${n} sản phẩm đang bán từ Shopee (bản trước: ${t ? gioVN(t) : 'chưa có'}).${them}` }
    } catch (e: any) {
        if (laLoiTokenShopee(e)) { baoToken(String(e?.message || e), e); return null }
        return { action: 'catalog', status: 'failed', message: `Không đồng bộ được danh mục từ Shopee: ${String(e?.message || e).slice(0, 200)}` }
    }
}

/** Câu "còn mã bán DƯỚI GIÁ SÀN mà hết trần ghi / ngày nên máy không nâng được" (10/11/2026, SP-13) — dùng chung Shopee / TikTok Pilot.
 *  `ds` = "SKU giá < sàn …" của các mã ĐÃ XÁC NHẬN bằng giá sống. Đường sửa đứng TRƯỚC ví dụ: thông báo cắt 180 ký tự / việc. */
export function cauConDuoiSan(san: 'Shopee' | 'TikTok' | 'Lazada', ds: string[]): string {
    return `${ds.length} mã đang bán DƯỚI GIÁ SÀN trên ${san} chưa được nâng — nâng «Thao tác ghi mỗi ngày» ở Tự động hóa → Sửa chính sách`
        + ` hoặc sửa giá trên ${san === 'TikTok' ? 'TikTok Seller Center' : san === 'Lazada' ? 'Lazada Seller Center' : 'Shopee'}: ${ds.slice(0, 3).join('; ')}${ds.length > 3 ? '; …' : ''}.`
}

/* Cầu dao đẩy tồn (03/11/2026) chuyển về lõi lib/dayTonLenSan (09/11/2026): lõi soát trên TOÀN BỘ listing trước khi gọi sàn,
 * nút tay "Đẩy tồn kho lên sàn" cũng qua đó. Re-export cho người gọi cũ (bộ kiểm check-pilot-tu-dong B1–B5). */
export { cauDaoTon }

/** Đẩy tồn trong chu kỳ — chạy thử trước, cầu dao nhảy thì KHÔNG đẩy. Dùng chung Shopee / TikTok Pilot.
 *  KHÔNG BAO GIỜ truyền chapNhanVeKhong cho lõi: chỉ người bấm nút tay được nhận rủi ro đưa mã đang có hàng về 0. */
export async function dayTonChuKy(o: {
    tuDong: boolean; san: string; gian: string
    day: (op: { dryRun?: boolean; docSanTruoc?: any }) => Promise<any>; conLuot: () => Promise<void>; ghi: (w: any) => Promise<void>
}): Promise<any> {
    const thu: any = await o.day({ dryRun: true }).catch((e: any) => ({ ok: false, loi: String(e?.message || e) }))
    if (!o.tuDong) {
        return { action: 'stock', status: 'preview', message: thu.ok ? `Xem trước: sẽ đẩy ${thu.data?.seDay ?? '?'} mã, giữ nguyên ${thu.data?.seBoQua ?? '?'}. Chưa gọi ${o.san}.` : String(thu.loi || 'không rõ') }
    }
    if (!thu.ok) return { action: 'stock', status: 'failed', message: `Không tính được tồn cần đẩy: ${String(thu.loi || 'không rõ').slice(0, 200)}` }
    // Lõi (09/11/2026) trả `cauDao` đếm trên TOÀN BỘ listing — `bang` chỉ có 300 dòng đầu. Lõi cũ / đẩy giả không có trường đó ⇒ như trước.
    const cauDao = thu.data && thu.data.cauDao !== undefined ? thu.data.cauDao : cauDaoTon(thu.data?.bang)
    if (cauDao) return { action: 'stock', status: 'skipped', canNguoi: true, message: `CẦU DAO — không đẩy tồn: ${cauDao} CHỜ NGƯỜI DUYỆT.` }
    /* KHÔNG MÃ NÀO LỆCH (10/11/2026, SP-13): chạy thử đã đọc sàn (banDocSan — lượt thật dùng lại ĐÚNG bản đọc đó, cùng phép so) mà
     * seDay = 0 ⇒ lượt thật chắc chắn đẩy 0 mã: khỏi gọi, khỏi ghi sổ. Trước: mỗi chu kỳ một dòng "Đẩy 0 mã" vào nhật ký ghi — ăn
     * một lượt của trần ghi / ngày (lịch 30 phút = 48 dòng / ngày, trần mặc định 50 ⇒ hết chỗ đổi giá). Chạy thử không đọc được
     * sàn (token sắp hết ⇒ không có banDocSan) thì seDay tính trên tồn LƯU — lượt thật tự đọc lại, nên vẫn chạy như cũ. */
    if (thu.banDocSan && thu.data?.seDay === 0) {
        return { action: 'stock', status: 'unchanged', message: `Tồn trên ${o.san} đã khớp kho — không mã nào cần đẩy (giữ nguyên ${thu.data?.seBoQua ?? 0} mã), không ghi gì lên ${o.san}.` }
    }
    /* Chạm trần thao tác ghi / ngày theo chính sách — không phải hỏng. Nhưng còn mã LỆCH kho mà không đẩy được tới mai là chủ shop
     * phải biết (SP-13): mã đã hết ở kho vẫn bán trên sàn ⇒ khách đặt là thiếu hàng giao ⇒ dòng cần người. Chạy thử không nói số mã
     * cần đẩy (đẩy giả cũ) ⇒ như trước: một dòng bỏ qua, không báo. */
    try { await o.conLuot() } catch (e: any) {
        const lyDo = String(e?.message || e).slice(0, 200)
        const n = Number(thu.data?.seDay), veKhong = Number(thu.data?.veKhong) || 0
        if (n > 0) {
            return {
                action: 'stock', status: 'skipped', canNguoi: true,
                // đường sửa đứng TRƯỚC số mã — thông báo chủ shop cắt 180 ký tự / việc
                message: `CHƯA ĐẨY TỒN — hết lượt ghi hôm nay (nâng «Thao tác ghi mỗi ngày» ở Tự động hóa → Sửa chính sách): ${n} mã trên ${o.san} lệch với kho${veKhong > 0 ? `, trong đó ${veKhong} mã đã HẾT ở kho mà ${o.san} vẫn bán (khách đặt là thiếu hàng giao)` : ''}. (${lyDo})`,
            }
        }
        return { action: 'stock', status: 'skipped', message: String(e?.message || e).slice(0, 300) }
    }
    try {
        // lượt thật dùng lại bản đọc sàn của lượt chạy thử vừa xong (10/11/2026) — khỏi đọc phân loại / tồn sàn lần hai
        const r = await o.day(thu?.banDocSan ? { docSanTruoc: thu.banDocSan } : {})
        /* Tồn đổi giữa lượt chạy thử và lượt thật ⇒ lõi tự chặn (409, chưa gọi sàn lần nào): đó là cầu dao, không phải hỏng —
         * 'skipped' + chữ CẦU DAO để chủ shop được báo đúng việc cần duyệt; không ghi nhật ký ghi (không có gì lên sàn). */
        if (!r?.ok && (r?.http === 409 || r?.data?.cauDao)) {
            return { action: 'stock', status: 'skipped', canNguoi: true, message: `CẦU DAO — không đẩy tồn: ${r.data?.cauDao || String(r.loi || '').replace(/^CẦU DAO — không đẩy tồn:\s*/, '')} CHỜ NGƯỜI DUYỆT.` }
        }
        const d = r.data || {}
        const st = !r.ok ? 'failed' : d.failed ? 'partial' : 'succeeded'
        const message = r.ok ? `Đẩy ${d.pushed ?? 0} mã, giữ nguyên ${d.skipped ?? 0}, lỗi ${d.failed ?? 0}${d.errors?.length ? `: ${d.errors.slice(0, 3).join('; ')}` : ''}` : String(r.loi || 'không rõ')
        await o.ghi({ action: 'stock', status: st, planId: null, payload: { channel: o.gian }, response: { message } })
        return { action: 'stock', status: st, message }
    } catch (e: any) {
        return { action: 'stock', status: 'failed', message: String(e?.message || e).slice(0, 300) }
    }
}

export async function chayChuKy(ctx: NgCanh): Promise<any> {
    const { cfg, ch, may, cheDo } = await canGian(ctx)
    const pol = cfg.policy
    /* Đội Pilot (05/12/2026): chế độ HIỆU LỰC của gian (ghi đè ở Trung tâm Pilot thắng chế độ chung). Dừng khẩn cấp / gian tạm dừng
     * ⇒ lượt này chạy như Xem trước (đọc, lập nháp, KHÔNG ghi lên Shopee) — bỏ dừng là lượt kế ghi lại như thường. */
    const tuDong = cheDo === 'auto' && !may.chanMay
    // trần ghi / ngày: chế độ đội đếm RIÊNG gian (payload.channelId), trần = ghi đè của gian hoặc trần chung
    const { theoGian: tranTheoGian, tran: tranNgay } = tranGhiCua(cfg, ch, may)
    const cauTran = `${tranNgay} theo chính sách${tranTheoGian ? ` của gian "${ch.name}"` : ''}`
    // khoá riêng cho lượt Xem trước — sang Tự động, nháp xem trước bị huỷ mà khoá không chặn lập lại trong ngày
    const tienTo = tuDong ? 'cycle' : 'cycle:xem'
    const results: any[] = []
    if (cheDo === 'auto' && may.chanMay) results.push({ action: 'cycle', status: 'skipped', message: `${may.chanMay} Lượt này chạy như Xem trước — chỉ lập nháp, không ghi lên Shopee.` })
    /* TOKEN HỎNG (10/11/2026, SP-13 — như TikTok Pilot TT-20): làm mới token lúc mở dịch vụ hỏng, hoặc Shopee trả invalid_access_token
     * giữa lượt ⇒ MỘT dòng action 'token' (lib/pilotBaoChuShop báo cả ở Xem trước) và KHÔNG ghi gì thêm lượt này. Dịch vụ mở ĐẦU
     * lượt (trước: mở lúc cần, lỗi làm mới chỉ console.warn) — đẩy tồn (lib/dayTonLenSan) đọc kênh lại từ CSDL nên dùng luôn token mới. */
    let loiToken: string | null = null
    const baoToken = (lyDo: string, e?: any) => {
        if (loiToken) return
        loiToken = e instanceof LoiTokenShopee ? e.lyDo : lyDo
        results.push({ action: 'token', status: 'failed', canNguoi: true, message: cauUyQuyenLaiShopee(ch.name, loiToken) })
    }
    const tokenHong = () => loiToken !== null
    // kế hoạch lập trước khi kế hoạch mang gian (03/11/2026) thuộc gian đang chọn
    const moNhap = await donKeHoachMo(ctx, k => String(k.data?.channelId || cfg.channelId || ch.id) === ch.id, tuDong, results)
    const svc0 = await dichVuCuaLuot(ctx, ch)
    if (svc0?.loiLamMoiToken) baoToken(svc0.loiLamMoiToken)
    // token đã hỏng thì khỏi đọc danh mục bằng nó (đọc hỏng chỉ thêm một dòng lỗi nữa cho cùng một việc)
    const danhMuc = tokenHong() ? null : await lamMoiDanhMuc(ctx, ch, baoToken)
    if (danhMuc) results.push(danhMuc)

    if (pol.automation.syncStock) {
        if (tokenHong() && tuDong) {
            results.push({ action: 'stock', status: 'skipped', message: 'Không đẩy tồn lượt này — token Shopee của gian cần uỷ quyền lại (xem dòng token).' })
        } else {
            const day = (o: { dryRun?: boolean }) => ctx.dayTon ? ctx.dayTon(ctx.prisma, ch.id, o) : import('./dayTonLenSan').then(m => m.dayTonLenSan(ctx.prisma, ch.id, o))
            const ton = await dayTonChuKy({
                tuDong, san: 'Shopee', gian: ch.name, day,
                conLuot: () => conLuotGhi(ctx, pol, { ch, theoGian: tranTheoGian, tran: tranNgay }),
                // gian vào sổ (05/12/2026) — chế độ đội đếm trần ghi / ngày theo gian
                ghi: w => ctx.kho.ghiNhatKy({ ...w, payload: { ...(w?.payload || {}), channelId: ch.id } }),
            })
            results.push(ton)
            // đẩy tồn (lần ghi đầu của lượt) gặp lỗi token ⇒ MỘT dòng 'token', không đổi giá / đăng lượt này — mỗi lần ghi sau cũng sẽ hỏng
            // y vậy, ăn trần ghi / ngày và thêm một dòng 'failed' khó hiểu
            if (tuDong && (ton?.status === 'failed' || ton?.status === 'partial') && laLoiTokenShopee(ton?.message)) baoToken(String(ton.message))
        }
    }

    /* CHƯA BIẾT PHÍ sàn của gian (09/11/2026, chủ shop: "xem phí phải ghi rõ ra không thể mượn được"): gian chưa đủ đơn đối soát
     * để đo phí, cũng chưa khai phí ⇒ không giá nào tính / ghi được. Bỏ cả đổi giá lẫn đăng mới, báo MỘT dòng: khỏi đọc giá sống
     * Shopee vô ích, khỏi lập rồi hỏng từng mã — mỗi mã một dòng "failed" là mỗi mã một việc trên chuông chủ shop. Đẩy tồn, đồng
     * bộ danh mục không cần phí nên vẫn chạy. */
    const bangPhiGian = pol.automation.reprice || pol.automation.publishNewProducts ? await docMauPhiTheoNganh(ctx.prisma, ch) : null
    const chuaBietPhi = !!bangPhiGian?.toanGian.chuaBiet && !bangPhiGian.theoNganh.size
    if (chuaBietPhi) {
        const viec = [pol.automation.reprice && 'đổi giá', pol.automation.publishNewProducts && 'đăng mới'].filter(Boolean).join(' / ')
        results.push({ action: 'cycle', status: 'skipped', canNguoi: true, message: dongChuKyChuaBietPhi(bangPhiGian!.toanGian.soDon, ch.name, `chưa ${viec} mã nào`) })
    }

    if (pol.automation.reprice && bangPhiGian && !chuaBietPhi && tokenHong()) {
        results.push({ action: 'price', status: 'skipped', message: 'Không đổi giá lượt này — token Shopee của gian cần uỷ quyền lại (xem dòng token).' })
    } else if (pol.automation.reprice && bangPhiGian && !chuaBietPhi) {
        const bangPhi = bangPhiGian
        const tranGhi = tuDong ? Math.min(TRAN_DOI_GIA_MOI_CHU_KY, tranNgay - await ctx.kho.demGhiTuLuc(dauNgayVN(), tranTheoGian ? ch.id : null)) : TRAN_DOI_GIA_MOI_CHU_KY
        // SP-07 (09/11/2026): MỌI listing đang bán, thứ tự ổn định theo mã Shopee — lô của chu kỳ này theo con trỏ của gian
        const tatCa: any[] = [...((await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id, status: 'NORMAL' } })) || [])]
            .sort((a, b) => soThuTuMa(String(a.platformProductId), String(b.platformProductId)))
        const { lo, thu, soLo } = chonLoSoat(tatCa, await ctx.kho.docConTro(ch.id))
        // TT-18 (10/11/2026): đọc hỏng số bán ⇒ null ⇒ luật "14 ngày không bán ⇒ hạ giá" KHÔNG chạy lượt này (trước: Map rỗng ⇒
        // mọi mã "không bán" ⇒ hạ giá cả hàng bán chạy). Các lý do khác (dưới sàn, lãi dưới mục tiêu) không cần số bán, vẫn xét.
        const [von, daBan] = await Promise.all([giaVonHangLoat(ctx.prisma, tatCa), soBan14Ngay(ctx.prisma, ch.id, { theoMaSan: true }).catch((e: any) => {
            console.error('[ShopeePilot] chu kỳ: đọc số bán 14 ngày hỏng:', e?.message || e)
            return null
        })])
        if (!daBan) results.push({ action: 'price', status: 'skipped', message: 'Không đọc được số đã bán 14 ngày — lượt này KHÔNG hạ giá hàng "bán chậm"; mã dưới giá sàn / lãi dưới mục tiêu vẫn xét như thường.' })
        /** chính sách của MỘT listing — lãi riêng theo mã / nhóm hàng (12/11/2026); trần ghi, biên độ… vẫn của cả gian */
        const polL = (l: any): ChinhSachPilot & { laiRieng?: LaiRieng } => polCua(pol, khoaListing(l, von.get(l.id)))
        /* NGHI dưới giá sàn NGOÀI lô: giá LƯU (lần đồng bộ cuối) dưới giá sàn tính từ giá vốn + phí NGÀNH — chỉ dữ liệu CSDL, không
         * gọi Shopee. Chỉ là sàng lọc: giá sống vẫn đọc lại trước khi quyết, và mã ngoài lô CHỈ được đổi khi giá sống dưới sàn
         * thật (các lý do đổi khác chờ tới lô của mã). Chưa biết phí ngành ⇒ không đoán được sàn ⇒ không nghi. */
        const trongLo = new Set(lo.map(l => l.id))
        // nghi trên CẢ gian (trong lô lẫn ngoài lô) — hết trần ngày thì cả danh sách này được soát lại bằng giá sống để báo (SP-13)
        const nghiCaGian = tatCa.flatMap(l => {
            const gv = von.get(l.id)?.giaVon || 0, gia = Number(l.price) || 0
            if (!(gv > 0) || !(gia > 0)) return []
            const mp = bangPhi.chon(l.categoryId)
            if (mp.chuaBiet) return []
            const san = tinhGiaDeXuat(thamSoTinh(polL(l), gv, mp)).giaSan
            return san > 0 && gia < san ? [{ l, thieu: 1 - gia / san }] : []
        }).sort((a, b) => b.thieu - a.thieu)
        const nghi = nghiCaGian.filter(x => !trongLo.has(x.l.id))
        const nghiXet = nghi.slice(0, TRAN_NGHI_DUOI_SAN).map(x => x.l)
        const ngoaiLo = new Set(nghiXet.map(l => l.id))
        const listing = [...lo, ...nghiXet]
        const coVon = listing.filter(l => (von.get(l.id)?.giaVon || 0) > 0)
        // phạm vi nói thẳng trong câu kết quả — trước chỉ ghi "Soát N sản phẩm" như thể đủ cả gian
        const phamVi = `Soát ${lo.length}/${tatCa.length} mã${soLo > 1 ? ` (lô ${thu}/${soLo}; vòng đủ sau ${soLo} chu kỳ)` : ''}`
            + (nghiXet.length ? ` + ${nghiXet.length} mã nghi dưới sàn ngoài lô${nghi.length > nghiXet.length ? ` (còn ${nghi.length - nghiXet.length} mã nghi chờ chu kỳ sau)` : ''}` : '')
        /** con trỏ chỉ tiến khi lô ĐÃ soát xong — chạm trần ngày / đọc giá sống hỏng ⇒ chu kỳ sau soát lại đúng lô này, không bỏ */
        const tienConTro = async () => {
            if (!lo.length) return
            try { await ctx.kho.luuConTro(ch.id, { sau: String(lo[lo.length - 1].platformProductId), luc: Date.now() }) } catch (e: any) {
                // im lặng ở đây = gian lớn lại kẹt mãi ở một lô (đúng lỗi SP-07) ⇒ báo thành việc cần người
                results.push({ action: 'price', status: 'failed', message: `Không lưu được vị trí soát giá (lô ${thu}/${soLo}) — chu kỳ sau soát lại lô này, các lô sau chưa tới lượt: ${String(e?.message || e).slice(0, 160)}` })
            }
        }
        // lần KHÔNG RÕ đã lên Shopee chưa cũng tính là vừa đổi (có thể đã lên) — cùng luật với thucThi / tool AI (kho.lanDoiGiaCuoi)
        const vuaDoi = new Set((await ctx.kho.dsKeHoach(500)).filter(k => k.kind === 'price' && (k.status === 'succeeded' || k.status === 'uncertain') && Date.now() - k.updatedAt < NGHI_DOI_GIA_MS)
            .map(k => String(k.data?.itemId)))
        /* GIÁ SỐNG (03/11/2026): quyết theo giá GỐC đang để trên Shopee, không theo bản lưu — bản lưu chỉ mới bằng lần Đồng bộ
         * cuối và là giá ĐANG BÁN (đã trừ KM). Hàng phân loại / đang KM / không còn bán: bỏ qua. Đọc hỏng ⇒ chu kỳ không đổi giá. */
        let song: Map<string, GiaSongShopee> | null = null
        const loNay = soLo > 1 ? ` (lô ${thu}/${soLo} soát lại ở chu kỳ sau)` : ''
        if (tranGhi <= 0) {
            /* HẾT TRẦN NGÀY mà còn mã bán DƯỚI GIÁ SÀN thật (10/11/2026, SP-13): máy không nâng được tới mai ⇒ chủ shop phải biết. Trước:
             * một dòng 'skipped' im lặng. Lọc bằng giá LƯU (CSDL), XÁC NHẬN bằng giá SỐNG — đọc không phải lệnh ghi, không ăn trần; bản lưu
             * là giá ĐANG BÁN (gồm giá khuyến mãi) và cũ tới 2 giờ nên không tự nó đủ để báo. Cùng luật bỏ qua với vòng đổi giá (phân
             * loại, đang khuyến mãi, không còn bán, nháp chờ duyệt). Đọc hỏng ⇒ im như cũ (thà im còn hơn báo sai); lỗi token ⇒ dòng 'token'. */
            const nghiXn = tuDong ? nghiCaGian.filter(x => !moNhap.has(String(x.l.platformProductId))).slice(0, TRAN_NGHI_DUOI_SAN).map(x => x.l) : []
            const duoi: string[] = []
            if (nghiXn.length) {
                try {
                    const s0 = await giaSongShopee(await dichVuCuaLuot(ctx, ch), nghiXn.map(l => l.platformProductId))
                    for (const l of nghiXn) {
                        const s = s0.get(String(l.platformProductId))
                        if (!s || s.coPhanLoai || (s.trangThai && s.trangThai !== 'NORMAL') || !(s.giaGoc > 0) || dangGiamGia(s)) continue
                        const mp = bangPhi.chon(s.nganh || l.categoryId)
                        if (mp.chuaBiet) continue
                        const san = tinhGiaDeXuat(thamSoTinh(polL(l), von.get(l.id)!.giaVon, mp)).giaSan
                        if (san > 0 && s.giaGoc < san) duoi.push(`${l.sku || l.platformProductId} ${vnd(s.giaGoc)} < sàn ${vnd(san)}`)
                    }
                } catch (e: any) {
                    if (laLoiTokenShopee(e)) baoToken(String(e?.message || e), e)
                }
            }
            results.push(duoi.length
                ? { action: 'price', status: 'skipped', canNguoi: true, message: `HẾT LƯỢT GHI hôm nay (${cauTran}) — ${cauConDuoiSan('Shopee', duoi)}` }
                : { action: 'price', status: 'skipped', message: `Đã đủ ${tranNgay} lần ghi hôm nay theo chính sách${tranTheoGian ? ` của gian "${ch.name}"` : ''} — đổi giá để mai${loNay}.` })
        } else if (coVon.length) {
            try { song = await giaSongShopee(await dichVuCuaLuot(ctx, ch), coVon.map(l => l.platformProductId)) } catch (e: any) {
                if (laLoiTokenShopee(e)) baoToken(String(e?.message || e), e)
                else results.push({ action: 'price', status: 'failed', message: `Không đọc được giá đang để trên Shopee — chu kỳ không đổi giá${loNay} (${String(e?.message || e).slice(0, 200)})` })
            }
        }
        if (song) {
            const bo = { phanLoai: 0, khuyenMai: 0, khongBan: 0, khongThay: 0, choDuyet: 0, vuaDoi: 0, chuaBietPhi: 0, ngoaiLoKhongDuoi: 0 }
            const uv: { l: any; v: any; s: GiaSongShopee; mauPhi: MauPhi; polH: ChinhSachPilot; quyet: { gia: number; lyDo: string }; uu: number }[] = []
            for (const l of coVon) {
                const s = song.get(String(l.platformProductId))
                if (!s) { bo.khongThay++; continue }
                if (s.coPhanLoai) { bo.phanLoai++; continue }
                if (s.trangThai && s.trangThai !== 'NORMAL') { bo.khongBan++; continue }
                if (!(s.giaGoc > 0)) { bo.khongThay++; continue }
                if (dangGiamGia(s)) { bo.khuyenMai++; continue }
                if (moNhap.has(String(l.platformProductId))) { bo.choDuyet++; continue }
                const v = von.get(l.id)!
                const mauPhi = bangPhi.chon(s.nganh || l.categoryId)   // phí ĐÚNG ngành — mỗi ngành Shopee thu một khác
                // chưa biết phí (ngành chưa đo trong gian chưa khai phí) ⇒ quyetDinhGia sẽ im lặng "giữ nguyên" — đếm ra để nói
                if (mauPhi.chuaBiet) { bo.chuaBietPhi++; continue }
                const polH = polL(l)   // lãi mục tiêu + giá sàn của CHÍNH mã này (mã / nhóm hàng), không phải mức chung
                const ts = thamSoTinh(polH, v.giaVon, mauPhi)
                const kq = tinhGiaDeXuat(ts)
                // mã nghi NGOÀI lô: chỉ dưới sàn THẬT (theo giá sống) mới tính — giá lưu cũ đã khác thì chờ tới lô của mã
                if (ngoaiLo.has(l.id) && !(s.giaGoc < kq.giaSan)) { bo.ngoaiLoKhongDuoi++; continue }
                const quyet = quyetDinhGia({
                    giaCu: s.giaGoc, ton: Number(l.stock) || 0, daBan14: daBan ? daBanCuaListing(daBan, l) : null,
                    kq, bienHienTaiPct: danhGiaGia(s.giaGoc, ts).bienPct, pol: polH,
                })
                if (!quyet) continue
                const uu = s.giaGoc < kq.giaSan ? 0 : quyet.gia > s.giaGoc ? 1 : 2
                if (uu > 0 && vuaDoi.has(String(l.platformProductId))) { bo.vuaDoi++; continue }
                uv.push({ l, v, s, mauPhi, polH, quyet, uu })
            }
            // đang dưới giá sàn (lỗ / sát lỗ qua affiliate) trước, rồi tăng, hạ giá sau cùng
            uv.sort((a, b) => a.uu - b.uu)
            const xet = uv.slice(0, tranGhi * 3 + TRAN_NHAP_MOI_CHU_KY)
            // chương trình đang / SẮP chạy: đổi giá gốc là đổi luôn mức giảm (tăng ngay trước đợt giảm còn dính luật "tăng giá ảo")
            let km = new Map<string, string>()
            if (xet.length) {
                try { km = await maDangKhuyenMai(await dichVuCuaLuot(ctx, ch), xet.map(u => u.l.platformProductId)) } catch (e: any) {
                    if (laLoiTokenShopee(e)) baoToken(String(e?.message || e), e)
                    else results.push({ action: 'price', status: 'skipped', message: `Chưa kiểm được chương trình sắp chạy trên các mã (${String(e?.message || e).slice(0, 120)}) — chỉ né được chương trình đang chạy.` })
                }
            }
            let soGhi = 0, soNhap = 0, iDung = xet.length
            for (let j = 0; j < xet.length; j++) {
                const u = xet[j]
                if (soGhi >= tranGhi || tokenHong()) { iDung = j; break }
                const id = String(u.l.platformProductId)
                if (km.has(id)) { bo.khuyenMai++; continue }
                const sku = u.l.sku || u.v.sku
                // Phí sàn chưa đủ tin ⇒ máy KHÔNG tự HẠ giá: để nháp chờ người duyệt. TĂNG giá thì được (lãi mỗi đơn tăng
                // theo giá — không bao giờ lỗ thêm); doiGiaShopee soát lại chiều tăng với giá đọc thẳng từ Shopee.
                const chuaTin = tuDong ? lyDoPhiChuaDuTin(u.quyet.gia, u.mauPhi, u.polH.minMarginRate * 100) : null
                const choDuyet = chuaTin && !(u.quyet.gia > u.s.giaGoc) ? chuaTin : null
                if (choDuyet && soNhap >= TRAN_NHAP_MOI_CHU_KY) continue
                try {
                    let plan: any = await taoKeHoachGia(ctx, { sku, itemId: id, price: u.quyet.gia, giaSong: u.s, idempotencyKey: `${tienTo}:price:${id}:${ngayVN()}:${u.quyet.gia}` })
                    // cùng khoá trong ngày đã thực thi / hỏng (đã báo ở lượt đó) — không ăn trần, không báo lặp
                    if (plan.status !== 'draft') continue
                    if (tuDong && !choDuyet) {
                        plan = await thucThi(ctx, plan.id, { tuDong: true, daSoatKhuyenMai: true }); soGhi++
                        const xong = plan.plan || plan
                        // Shopee báo token hỏng ngay lúc ghi ⇒ MỘT dòng 'token' thay cho dòng giá này, dừng ghi cả lượt
                        if (xong.result?.loiToken) { baoToken(String(xong.result.lyDoToken || xong.result.message || '')); break }
                    }
                    else if (choDuyet) soNhap++
                    else soGhi++   // Xem trước: nháp thay cho lần ghi
                    const p = plan.plan || plan
                    results.push({
                        action: 'price', status: p.status, sku, planId: p.id,
                        ...(choDuyet ? { canNguoi: true } : {}),
                        message: `${vnd(u.s.giaGoc)} → ${vnd(u.quyet.gia)}: ${u.quyet.lyDo}${p.result?.message ? ` — ${p.result.message}` : ''}${p.result?.warning ? ` — ${p.result.warning}` : ''}${choDuyet ? ` — CHỜ NGƯỜI DUYỆT: ${choDuyet}` : ''}`,
                    })
                } catch (e: any) {
                    if (laLoiTokenShopee(e)) { baoToken(String(e?.message || e), e); break }
                    soGhi++   // lỗi lập kế hoạch cũng tính một lượt — chu kỳ không quay mãi trên mã hỏng
                    results.push({ action: 'price', status: 'failed', sku, message: String(e?.message || e).slice(0, 300) })
                }
            }
            const boQua = [bo.chuaBietPhi && `${bo.chuaBietPhi} CHƯA BIẾT PHÍ sàn (khai phí ở Kênh bán online)`,
                bo.choDuyet && `${bo.choDuyet} đang chờ duyệt / người vừa huỷ`, bo.vuaDoi && `${bo.vuaDoi} vừa đổi giá trong 24 giờ (chờ xem đơn)`, bo.khuyenMai && `${bo.khuyenMai} đang / sắp chạy khuyến mãi`,
                bo.phanLoai && `${bo.phanLoai} có phân loại (sửa giá từng phân loại trên Shopee)`, bo.khongBan && `${bo.khongBan} không còn bán trên Shopee`,
                bo.khongThay && `${bo.khongThay} Shopee không trả giá`,
                bo.ngoaiLoKhongDuoi && `${bo.ngoaiLoKhongDuoi} mã nghi ngoài lô không còn dưới sàn theo giá trên Shopee`].filter(Boolean).join(', ')
            // MỘT dòng tóm tắt có phạm vi (x/N, lô k/K) — kể cả khi đã đổi giá, để biết chu kỳ soát tới đâu của gian
            const tomTat = `${phamVi}: ${coVon.length} mã có giá vốn`
            // token gãy giữa lô (SP-13) ⇒ lô CHƯA soát xong: không tóm tắt "không mã nào cần đổi", không tiến con trỏ (chu kỳ sau soát lại lô này)
            const gayToken = tokenHong()
            // mã chưa biết phí thì không biết có cần đổi hay không — đừng nói "không mã nào cần đổi giá"
            if (gayToken) { /* dòng 'token' đã nói lý do */ }
            else if (!soGhi && !soNhap) results.push({ action: 'price', status: 'unchanged', message: `${tomTat} — ${bo.chuaBietPhi ? 'chưa đổi giá mã nào' : 'không mã nào cần đổi giá'}.${boQua ? ` Bỏ qua: ${boQua}.` : ''}`, ...(bo.chuaBietPhi ? { canNguoi: true } : {}) })
            else if (boQua) results.push({ action: 'price', status: 'skipped', message: `${tomTat}. Bỏ qua: ${boQua}.`, ...(bo.chuaBietPhi ? { canNguoi: true } : {}) })
            else results.push({ action: 'price', status: 'unchanged', message: `${tomTat} — mã còn lại giữ nguyên.` })
            /* chu kỳ sau là lô KHÁC ⇒ mã dư của lô này chờ tới khi vòng quay lại (soLo chu kỳ); mã có giá lưu dưới sàn thì mỗi
             * chu kỳ đều được nghi lại trên toàn gian. Gian một lô (≤ 300 mã) thì như cũ: chu kỳ sau soát lại cả gian. */
            if (!gayToken && soGhi >= tranGhi && uv.length > soGhi + soNhap) {
                /* trần NGÀY chặn trước trần chu kỳ (SP-13): trước câu vẫn nói "mỗi chu kỳ đổi tối đa <số còn lại hôm nay> mã" — sai lý do, và mã
                 * dưới giá sàn còn lại phải chờ tới mai mà không ai được báo. Mã chưa tới lượt = phần còn lại của xet + ứng viên ngoài xet;
                 * uu 0 = giá GỐC sống dưới giá sàn (đã đọc ở lượt này). */
                const con = uv.length - soGhi - soNhap
                if (tuDong && tranGhi < TRAN_DOI_GIA_MOI_CHU_KY) {
                    const duoi = [...xet.slice(iDung), ...uv.slice(xet.length)].filter(u => u.uu === 0)
                        .map(u => `${u.l.sku || u.l.platformProductId} ${vnd(u.s.giaGoc)} < sàn ${vnd(tinhGiaDeXuat(thamSoTinh(u.polH, u.v.giaVon, u.mauPhi)).giaSan)}`)
                    results.push(duoi.length
                        ? { action: 'price', status: 'skipped', canNguoi: true, message: `HẾT LƯỢT GHI hôm nay (${cauTran}) — còn ${con} mã để mai; ${cauConDuoiSan('Shopee', duoi)}` }
                        : { action: 'price', status: 'skipped', message: `Đã đủ ${tranNgay} lần ghi hôm nay theo chính sách${tranTheoGian ? ` của gian "${ch.name}"` : ''} — còn ${con} mã để mai.` })
                } else {
                    results.push({ action: 'price', status: 'skipped', message: `Mỗi chu kỳ đổi tối đa ${tranGhi} mã — còn ${con} mã chờ ${soLo > 1 ? `vòng soát sau (${soLo} chu kỳ; mã nghi dưới sàn được xét lại mỗi chu kỳ)` : 'chu kỳ sau'}.` })
                }
            }
            if (!gayToken) await tienConTro()
        } else if (!coVon.length && tranGhi > 0) {
            results.push({ action: 'price', status: 'unchanged', message: `${phamVi}: không mã nào có giá vốn để tính giá.` })
            await tienConTro()
        }
    }

    if (pol.automation.publishNewProducts && !chuaBietPhi && tokenHong()) {
        results.push({ action: 'publish', status: 'skipped', message: 'Không đăng mới lượt này — token Shopee của gian cần uỷ quyền lại (xem dòng token).' })
    } else if (pol.automation.publishNewProducts && !chuaBietPhi) {
        /* TỰ ĐĂNG (01/11/2026): chỉ hàng có HỒ SƠ ĐĂNG (ngành + cân nặng + thuộc tính do chủ shop khai theo nhóm/mã).
         * Hàng chưa có hồ sơ thì báo theo nhóm để chủ shop khai — không đoán ngành, không đoán cân nặng. */
        const uv = await timUngVien(ctx.prisma, ch.id, { lim: 100, chiDuDieuKien: true })
        const coHoSo = uv.ungVien.map(u => ({ u, hs: timHoSo(cfg.profiles, u.sku, u.nhomHang) })).filter(x => x.hs && !moNhap.has(`sku:${String(x.u.sku).toLowerCase()}`))
        const chuaHoSo = uv.ungVien.filter(u => !timHoSo(cfg.profiles, u.sku, u.nhomHang))
        let daDang = 0, soNhapDang = 0
        for (const { u, hs } of coHoSo) {
            if (daDang >= pol.maxPublishPerCycle || tokenHong()) break
            try {
                let plan: any = await taoKeHoachDang(ctx, {
                    sku: u.sku, categoryId: hs!.categoryId, weightGram: hs!.weightGram, attributes: hs!.attributes,
                    brandId: hs!.brandId, brandName: hs!.brandName, hidden: hs!.hidden === true,
                    idempotencyKey: `${tienTo}:publish:${ch.id}:${u.sku}:${ngayVN()}`,
                })
                if (plan.status !== 'draft') continue   // đã đăng / hỏng hôm nay — đã báo ở lượt đó
                const choDuyet = tuDong ? (plan.data?.feeWarning as string | undefined) : undefined
                if (choDuyet) { if (soNhapDang >= TRAN_NHAP_MOI_CHU_KY) continue; soNhapDang++ } else daDang++
                if (tuDong && !choDuyet) plan = await thucThi(ctx, plan.id, { tuDong: true })
                const kh = plan.plan || plan
                // Shopee báo token hỏng lúc đăng ⇒ MỘT dòng 'token' thay cho dòng đăng này, dừng ghi cả lượt (SP-13)
                if (kh.result?.loiToken) { baoToken(String(kh.result.lyDoToken || kh.result.message || '')); break }
                results.push({
                    action: 'publish', status: kh.status, sku: u.sku, planId: kh.id,
                    ...(choDuyet ? { canNguoi: true } : {}),
                    message: `Theo hồ sơ ${hs!.scope === 'sku' ? 'mã' : 'nhóm'} "${hs!.key}" · giá ${vnd(kh.data?.payload?.original_price || 0)}${kh.result?.message ? ` — ${kh.result.message}` : ''}${choDuyet ? ` — CHỜ NGƯỜI DUYỆT: ${choDuyet}` : ''}`,
                })
            } catch (e: any) {
                if (laLoiTokenShopee(e)) { baoToken(String(e?.message || e), e); break }
                daDang++
                results.push({ action: 'publish', status: 'failed', sku: u.sku, message: `Theo hồ sơ "${hs!.key}": ${String(e?.message || e).slice(0, 300)}` })
            }
        }
        if (!tokenHong() && coHoSo.length > daDang) results.push({ action: 'publish', status: 'skipped', message: `Còn ${coHoSo.length - daDang} mặt hàng có hồ sơ — mỗi chu kỳ đăng tối đa ${pol.maxPublishPerCycle}.` })
        if (chuaHoSo.length) {
            const theoNhom = new Map<string, number>()
            for (const u of chuaHoSo) theoNhom.set(u.nhomHang || '(không nhóm)', (theoNhom.get(u.nhomHang || '(không nhóm)') || 0) + 1)
            results.push({
                action: 'publish', status: 'skipped', canNguoi: true,
                message: `${chuaHoSo.length}${uv.ungVien.length >= 100 ? '+' : ''} mặt hàng đủ điều kiện nhưng CHƯA CÓ HỒ SƠ ĐĂNG (ngành + cân nặng): ${[...theoNhom].slice(0, 8).map(([n, c]) => `${n} (${c})`).join(', ')}. Khai hồ sơ ở Tự động hóa → Hồ sơ đăng hàng.`,
            })
        }
        if (!uv.ungVien.length) results.push({ action: 'publish', status: 'unchanged', message: 'Không còn mặt hàng kho đủ điều kiện (còn tồn, có giá vốn, có ảnh) mà chưa đăng.' })
    }
    if (pol.automation.campaign.enabled) {
        results.push({ action: 'campaign', status: 'skipped', message: 'Chu kỳ không tự tạo khuyến mãi — tạo ở trang Khuyến mãi để chọn mã, mức giảm và thời gian.' })
    }
    /* COMBO & QUÀ TẶNG (05/12/2026, lib/comboPilot): theo dõi deal Pilot đã tạo (giá sàn từng món theo giá vốn / phí HIỆN TẠI, deal
     * rỗng, hết hạn) + gợi ý / tự lập deal mới khi chính sách bật. Hỏng ở đây không làm gãy cả lượt. */
    if (pol.automation.combo?.enabled) {
        if (tokenHong()) {
            results.push({ action: 'combo', status: 'skipped', message: 'Không soát combo / quà tặng lượt này — token Shopee của gian cần uỷ quyền lại (xem dòng token).' })
        } else {
            try {
                const m = await import('./comboPilot')
                for (const r of await m.chuKyCombo(ctx, { cfg, ch, tuDong, svc: svc0, tranNgay, tranTheoGian })) results.push(r)
            } catch (e: any) {
                if (laLoiTokenShopee(e)) baoToken(String(e?.message || e), e)
                else results.push({ action: 'combo', status: 'failed', message: `Soát combo / quà tặng hỏng: ${String(e?.message || e).slice(0, 300)}` })
            }
        }
    }
    // chế độ lượt này THỰC SỰ chạy — dừng khẩn cấp / gian tạm dừng ⇒ 'preview' (báo chủ shop như Xem trước: chưa ghi gì)
    return { mode: 'live', executionMode: tuDong ? 'auto' : 'preview', results }
}

// ─── Trợ giúp form đăng hàng ────────────────────────────────────────────────────

export async function tuyChonDang(ctx: NgCanh, b: { sku: string; tuKhoa?: string }): Promise<any> {
    const { cfg, ch } = await canGian(ctx)
    const p = await timHangKho(ctx.prisma, b.sku)
    const svc = await moDichVuShopee(ctx.prisma, ch)
    const cay = await svc.getCategories('vi').catch(() => [] as any[])
    const theoId = new Map(cay.map((c: any) => [c.id, c]))
    let goiY: any[] = [], loi: string | undefined
    try {
        goiY = (await svc.categoryRecommend(String(b.tuKhoa || p.name))).map(id => ({ id, path: duongNganh(cay, id) || `Ngành ${id}`, leaf: theoId.has(id) ? !(theoId.get(id) as any).coCon : null }))
    } catch (e: any) { loi = String(e?.message || e).slice(0, 200) }
    if (b.tuKhoa) {
        const tk = String(b.tuKhoa).toLowerCase()
        for (const c of cay.filter((c: any) => !c.coCon)) {
            const path = duongNganh(cay, c.id)
            if (path.toLowerCase().includes(tk) && !goiY.some(g => g.id === c.id)) goiY.push({ id: c.id, path, leaf: true })
            if (goiY.length >= 20) break
        }
    }
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    // giá gợi ý theo lãi riêng của mã / nhóm hàng kho (12/11/2026)
    const polH = polCua(cfg.policy, khoaHangKho(p, b.sku))
    const giaTheo = (mp: MauPhi) => {
        const ts = thamSoTinh(polH, Number(p.costPrice) || 0, mp)
        return { ...giaUi(tinhGiaDeXuat(ts), ts, mp), fee: tomTatMauPhi(mp, bang) }
    }
    return {
        sku: p.sku, title: p.name, description: p.description || '',
        ...(polH.laiRieng ? { marginRule: polH.laiRieng } : {}),
        imageGuide: goiYAnh({ ten: p.name, ...nhomCuaHangKho(p), soAnh: Array.isArray(p.images) ? p.images.length : 0 }),
        // mỗi ngành gợi ý kèm giá theo phí CỦA NGÀNH ĐÓ (mỗi ngành Shopee thu một khác); `pricing` = phí cả gian khi chưa chọn ngành
        categories: goiY.filter(g => g.leaf !== false).map(g => ({ ...g, pricing: giaTheo(bang.chon(g.id)) })),
        ...(loi ? { categoryError: loi } : {}),
        pricing: giaTheo(bang.toanGian),
    }
}

/** Nhóm + hai cấp cha của hàng kho đọc với `category: CHON_NHOM_CAY` (timHangKho). */
function nhomCuaHangKho(p: any): { nhomHang: string | null; nhomCha: (string | null | undefined)[] } {
    return { nhomHang: p?.category?.name ?? null, nhomCha: [p?.category?.parent?.name, p?.category?.parent?.parent?.name] }
}

/** Ảnh cần chụp cho MỘT mặt hàng kho (12/11/2026, chủ shop: "khi đăng sản phẩm thì cần làm hình ảnh gì đề xuất cho con người
 *  làm") — đọc thuần, không gọi Shopee. Ảnh tải lên ở trang Thông tin sản phẩm (kengi.vn/dashboard-product-info). */
export async function goiYAnhChoSku(ctx: NgCanh, b: { sku: string }): Promise<GoiYAnh & { sku: string; productId: string; ten: string }> {
    const p = await timHangKho(ctx.prisma, b.sku)
    return { sku: p.sku, productId: p.id, ten: p.name, ...goiYAnh({ ten: p.name, ...nhomCuaHangKho(p), soAnh: Array.isArray(p.images) ? p.images.length : 0 }) }
}

/**
 * Tìm mặt hàng kho cho bộ chọn của HỒ SƠ ĐĂNG (01/11/2026, chủ shop: "chưa chọn nhóm hàng hoặc mã hàng cho AI agent
 * xử lý") — theo tên / mã / mã vạch, chỉ hàng hoá đăng riêng được (không dịch vụ, mã đã gộp, combo). Mỗi dòng kèm
 * nhóm, tồn, đủ giá vốn / ảnh chưa, đã có trên gian chưa, đã có hồ sơ nào áp chưa — để chọn đúng mã.
 */
export async function timHangChoHoSo(ctx: NgCanh, b: { keyword: string }): Promise<{ products: any[] }> {
    const tk = String(b?.keyword || '').trim()
    if (!tk) return { products: [] }
    const { cfg, ch } = await docCauHinh(ctx)
    // tồn hiện ra = tồn bán lên sàn được: nhiều chi nhánh ⇒ tồn CHI NHÁNH CHÍNH (lib/daChiNhanh.apTonBanOnline)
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
        products: ds.map(p => {
            const hs = timHoSo(cfg.profiles, p.sku, p.category?.name)
            return {
                sku: p.sku, name: p.name, category: p.category?.name || null, stock: Number(p.stock) || 0,
                hasCost: Number(p.costPrice) > 0, hasImage: (p._count?.images || 0) > 0,
                listed: daCoId.has(p.id) || daCoSku.has(String(p.sku || '').toLowerCase()),
                profile: hs ? { scope: hs.scope, key: hs.key } : null,
            }
        }),
    }
}

export async function thuocTinhNganh(ctx: NgCanh, b: { categoryId: number }): Promise<any> {
    const { ch } = await canGian(ctx)
    const id = num(b.categoryId, 0)
    if (!(id > 0)) throw new ToolError('Chọn ngành hàng')
    const svc = await moDichVuShopee(ctx.prisma, ch)
    const tt = await svc.getCategoryAttributes(id, 'vi')
    let thuongHieu: any = { batBuoc: false, thuongHieu: [] }
    try { thuongHieu = await svc.getBrandList(id) } catch { /* không đọc được thì để No brand */ }
    return { categoryId: id, attributes: tt.filter(t => t.batBuoc), brand: thuongHieu }
}

/**
 * KIỂM TRA API SHOPEE (01/11/2026) — gọi CHỈ ĐỌC từng nhóm API Pilot dùng, để sau khi deploy biết ngay gian thật
 * gọi được gì (các API đăng hàng / khuyến mãi viết theo tài liệu, chưa đo trên gian thật). `thuNapAnh`: nạp thêm
 * MỘT ảnh 1×1 lên kho ảnh Shopee (không gắn vào sản phẩm nào) để thử đường tải ảnh qua máy trung chuyển Tino.
 */
export async function kiemKetNoi(ctx: NgCanh, b: { thuNapAnh?: boolean } = {}): Promise<any> {
    const { ch } = await canGian(ctx)
    const svc = await moDichVuShopee(ctx.prisma, ch)
    const buoc: { ten: string; ok: boolean; chiTiet: string }[] = []
    const thu = async (ten: string, f: () => Promise<string>) => {
        try { buoc.push({ ten, ok: true, chiTiet: await f() }) } catch (e: any) { buoc.push({ ten, ok: false, chiTiet: String(e?.message || e).slice(0, 300) }) }
    }
    await thu('Thông tin gian (shop/get_shop_info)', async () => { const r = await svc.testConnection(); if (!r.success) throw new Error(r.error || 'không rõ'); return r.shopName || 'OK' })
    await thu('Giới hạn đăng (product/get_item_limit)', async () => { const r = await svc.getItemLimit(); return `giá ${vnd(Number(r?.price_limit?.min_limit) || 0)}–${vnd(Number(r?.price_limit?.max_limit) || 0)}, tên ≤ ${r?.item_name_length_limit?.max_limit ?? '?'} ký tự` })
    let la = 0
    await thu('Cây ngành (product/get_category)', async () => { const ds = await svc.getCategories('vi'); la = ds.find(c => !c.coCon)?.id || 0; return `${ds.length} ngành, ${ds.filter(c => !c.coCon).length} ngành lá` })
    const mau = await ctx.prisma.product.findFirst({ where: { productType: 'goods', stock: { gt: 0 } }, select: { name: true }, orderBy: { updatedAt: 'desc' } }).catch(() => null)
    await thu(`Gợi ý ngành (product/category_recommend "${(mau?.name || 'ổ cắm điện').slice(0, 40)}")`, async () => {
        const ids = await svc.categoryRecommend(mau?.name || 'ổ cắm điện'); if (ids[0]) la = ids[0]; return ids.length ? `ngành ${ids.slice(0, 3).join(', ')}` : 'không gợi ý ngành nào'
    })
    if (la) {
        await thu(`Thuộc tính ngành ${la} (product/get_attribute_tree)`, async () => { const t = await svc.getCategoryAttributes(la, 'vi'); return `${t.length} thuộc tính, ${t.filter(x => x.batBuoc).length} bắt buộc` })
        await thu(`Thương hiệu ngành ${la} (product/get_brand_list)`, async () => { const r = await svc.getBrandList(la); return `${r.thuongHieu.length}${r.conNua ? '+' : ''} thương hiệu, ${r.batBuoc ? 'BẮT BUỘC' : 'không bắt buộc'}` })
    }
    await thu('Kênh vận chuyển (logistics/get_channel_list)', async () => { const ds = await svc.getLogisticsChannels(); return `${ds.filter((c: any) => c.enabled !== false).length}/${ds.length} kênh đang bật` })
    await thu('Chương trình giảm giá (discount/get_discount_list)', async () => { const ds = await svc.getDiscountList('ongoing'); return `${ds.length} chương trình đang chạy` })
    if (b?.thuNapAnh) {
        // PNG 1×1 trong suốt — chỉ thử đường nạp ảnh, không gắn vào sản phẩm nào
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
        await thu('Nạp ảnh thử (media_space/upload_image)', async () => { const r = await svc.uploadImage(png, 'image/png'); return `image_id ${r.imageId}` })
    }
    const soListing = await ctx.prisma.onlineProduct.count({ where: { channelId: ch.id } })
    return {
        gian: ch.name, shopId: ch.shopId, tokenHetHan: ch.tokenExpiresAt, soSanPhamTrongHeThong: soListing,
        dat: buoc.filter(x => x.ok).length, tong: buoc.length, buoc,
    }
}

export async function luuCauHinh(ctx: NgCanh, b: any): Promise<CauHinhPilot> {
    const { cfg, kenh } = await docCauHinh(ctx)
    let channelId = cfg.channelId
    if (b?.channelId !== undefined) {
        if (b.channelId && !kenh.some(c => c.id === b.channelId)) throw new ToolError('Gian Shopee không thuộc cửa hàng này')
        channelId = b.channelId || null
    }
    const executionMode = b?.executionMode === 'auto' ? 'auto' : b?.executionMode === 'preview' ? 'preview' : cfg.executionMode
    // lãi riêng theo nhóm / mã CHỈ đổi qua margin-rule-save / margin-rule-delete — form chính sách mở từ trước (giữ bản đọc cũ)
    // gửi lại cả policy thì không được đè mất quy tắc vừa thêm ở tab khác
    const { marginRules: _boQua, ...polGui } = (b?.policy && typeof b.policy === 'object' ? b.policy : {}) as any
    const policy = chuanHoaChinhSach({ ...cfg.policy, ...polGui, automation: { ...cfg.policy.automation, ...(b?.policy?.automation || {}) } })
    const schedule = b?.schedule ? chuanHoaLich({ ...cfg.schedule, ...b.schedule }) : cfg.schedule
    /* Lịch bật mới / đổi nhịp ⇒ lượt kế = bây giờ + nhịp. Lịch giữ nguyên ⇒ giữ lượt kế đã hẹn. Tắt ⇒ bỏ hẹn.
     * Đội («cho tất cả gian», 05/12/2026): hẹn của cấu hình chỉ là CHỐT GÁC mỗi phút — mỗi gian giữ hẹn riêng (lib/pilotDoi) ⇒
     * bật đội là gác ngay phút sau; gian mới vào đội được dàn hẹn đều trong một nhịp. */
    const doiLich = schedule.enabled !== cfg.schedule.enabled || schedule.intervalMinutes !== cfg.schedule.intervalMinutes || schedule.allChannels !== cfg.schedule.allChannels
    const nextRunAt = !schedule.enabled ? null
        : (!doiLich && cfg.nextRunAt) ? cfg.nextRunAt
            : schedule.allChannels ? Date.now() + NHIP_GAC_DOI_MS
                : Date.now() + schedule.intervalMinutes * 60_000
    const moi: CauHinhPilot = { ...cfg, channelId, executionMode, policy, schedule, nextRunAt, updatedAt: Date.now() }
    await ctx.kho.luuCauHinh(moi)
    // X-14: ai đổi gì — dòng sổ 'config' (không tính vào trần ghi / ngày)
    await ghiDoiCauHinh(ctx.kho, {
        nguoi: ctx.nguoi, nhan: NHAN_SHOPEE, docRieng: { channelId: v => kenh.find(c => c.id === v)?.name || String(v) },
        cu: { channelId: cfg.channelId, executionMode: cfg.executionMode, policy: cfg.policy, schedule: cfg.schedule },
        moi: { channelId, executionMode, policy, schedule },
    })
    return moi
}

// ─── Chạy theo lịch (gọi từ cron/aiAgentCron) ───────────────────────────────────

/**
 * Chạy MỘT chu kỳ nếu tới hẹn. Gọi mỗi nhịp cron cho các cửa hàng có cờ hasAiJobs (Pilot bật lịch thì bật cờ đó).
 * Cửa hàng chưa từng dùng Pilot thì bảng không tồn tại ⇒ im lặng trả 'khong-dung' (KHÔNG tạo bảng hộ).
 * Giành lượt bằng cách dời nextRunAt nguyên tử — nhiều bản máy cùng quét chỉ một bản chạy.
 */
export async function chayTheoLich(prisma: any, kho?: KhoPilot, doi?: KhoDoi): Promise<'khong-dung' | 'chua-toi' | 'bi-gianh' | 'da-chay' | 'loi'> {
    let den: number, lich: LichPilot
    if (kho) {
        const c = await kho.docCauHinh()
        if (!c || c.nextRunAt == null) return 'khong-dung'
        den = c.nextRunAt; lich = c.schedule
    } else {
        let r: any
        try {
            [r] = await prisma.$queryRawUnsafe(`SELECT "nextRunAt"::float8 AS "nextRunAt", schedule FROM "ShopeePilotConfig" WHERE id = 'default'`)
        } catch {
            return 'khong-dung'
        }
        if (!r || r.nextRunAt == null) return 'khong-dung'
        den = Number(r.nextRunAt); lich = chuanHoaLich(docJson(r.schedule, {}))
    }
    if (!lich.enabled) return 'khong-dung'
    if (den > Date.now()) return 'chua-toi'
    const k = kho || khoSql(prisma)
    /* ĐỘI (lịch «cho tất cả gian», 05/12/2026 — lib/pilotDoi): mỗi gian một hẹn riêng; hẹn của cấu hình chỉ còn là CHỐT GÁC một
     * phút — bản máy giành được chốt thì quét các gian TỚI HẸN trong ngân sách thời gian của nhịp. Một gian: như cũ. */
    const doiMode = lich.allChannels === true
    if (!(await k.gianhLich(den, Date.now() + (doiMode ? NHIP_GAC_DOI_MS : lich.intervalMinutes * 60_000)))) return 'bi-gianh'
    const luc = Date.now()
    const truoc = (await k.docCauHinh().catch(() => null))?.lastResult?.baoChuShop
    let ketQua: any
    try {
        if (doiMode) {
            const kq = await chayDoiShopee(prisma, k, lich, doi)
            // không gian nào tới hẹn ⇒ không ghi đè kết quả lượt trước, không báo gì (nhịp gác chạy mỗi phút)
            if (!kq.daChay.length) return 'chua-toi'
            ketQua = { ok: true, executionMode: kq.executionMode, results: kq.results, doi: { daChay: kq.daChay, conCho: kq.conCho, tuDung: kq.tuDung } }
        } else {
            ketQua = { ok: true, ...(await chuKyMotGian(prisma, k, doi)) }
        }
    } catch (e: any) {
        ketQua = { ok: false, message: String(e?.message || e).slice(0, 500) }
    }
    /* Xem trước chưa ghi gì lên sàn ⇒ nháp / dòng ghi hỏng không báo; chu kỳ gãy, token, gian hỏng trong "tất cả gian" VẪN báo
     * (lib/pilotBaoChuShop.ketQuaDeBao — X-09, 09/11/2026). Tự động ⇒ báo mọi việc cần người. */
    const bao = await baoChuShop(prisma, 'Shopee Pilot', ketQuaDeBao(ketQua, ketQua.executionMode !== 'auto'), truoc).catch(() => truoc)
    await k.ghiKetQuaLich(luc, { ...ketQua, ...(bao ? { baoChuShop: bao } : {}) }).catch(() => { })
    /* Biểu phí Shopee (18/11/2026): đọc lại MỘT gian có biểu phí cũ nhất (> 24 giờ) — SAU chu kỳ, trong chính request nhịp cron
     * (có CPU; lượt nền ngoài request bị Cloud Run hãm). Chỉ bản vừa giành được lượt chạy mới làm. Hỏng không ảnh hưởng chu kỳ. */
    try {
        const kq = await doBieuPhiGianCuNhat(prisma, moDichVuShopee)
        if (kq !== 'khong-can' && kq !== 'tat') console.log(`[ShopeePilot] biểu phí: ${kq}`)
    } catch (e: any) { console.warn('[ShopeePilot] đo biểu phí hỏng:', String(e?.message || e).slice(0, 200)) }
    return ketQua.ok ? 'da-chay' : 'loi'
}

/** Một lượt theo lịch của gian đang chọn (lịch MỘT gian). Gian bị tạm dừng ở Trung tâm Pilot ⇒ bỏ lượt, nói lý do. */
async function chuKyMotGian(prisma: any, k: KhoPilot, doi?: KhoDoi): Promise<{ executionMode: string; results: any[] }> {
    const ctx: NgCanh = { prisma, kho: k, nguoi: 'lich', ...(doi ? { doi } : {}) }
    const { cfg, ch, may } = await docCauHinh(ctx)
    if (ch && may.gian?.tamDung) {
        return { executionMode: cfg.executionMode, results: [{ action: 'cycle', status: 'skipped', message: `${cauTamDung(may.gian, ch.name)} Lịch bỏ lượt này — bấm «Chạy lại» ở Trung tâm Pilot.` }] }
    }
    return chayChuKy(ctx)
}

/** Lượt ĐỘI của Shopee Pilot: mọi gian Shopee đã uỷ quyền, gian nào tới hẹn thì chạy (lib/pilotDoi.chayDoi). */
async function chayDoiShopee(prisma: any, k: KhoPilot, lich: LichPilot, doi?: KhoDoi) {
    return chayDoi({
        kho: doi || khoDoiSql(prisma), platform: 'shopee', nhipMacDinhPhut: lich.intervalMinutes, prisma,
        dsGian: async () => ((await prisma.onlineChannel.findMany({ where: { platform: 'shopee' }, orderBy: { createdAt: 'asc' } })) || [])
            .filter((c: any) => c.accessToken && c.shopId).map((c: any) => ({ id: String(c.id), name: String(c.name || c.id) })),
        chay: kenhId => chayChuKy({ prisma, kho: k, nguoi: 'lich', kenhId, ...(doi ? { doi } : {}) }),
    })
}

export const HUONG_DAN_PILOT = `SHOPEE PILOT TRÊN KENGI

Pilot giờ chạy trên máy chủ kengi, dữ liệu lấy thẳng từ kho của cửa hàng — không còn catalog.local.json, .env hay worker trên máy.

1. Kết nối
   - Mở kengi.vn → Bán Hàng Online → Shopee Pilot (https://kengi.vn/pilot-shopee/), đăng nhập bằng tài khoản Kengi.
   - Mọi người có quyền xem Sản Phẩm Trên Sàn đều xem được; lập kế hoạch, thực thi, đổi chính sách chỉ quản lý / chủ cửa hàng.
   - Gian Shopee lấy từ Kênh bán online của kengi. Cửa hàng có nhiều gian thì chọn gian ở Tự động hóa → Sửa chính sách.

2. Sản phẩm
   - Gồm sản phẩm đang có trên gian + hàng trong kho còn tồn chưa đăng.
   - Giá vốn, tồn kho, mô tả, ảnh lấy từ kho kengi. Thiếu giá vốn hoặc ảnh thì không đăng được.

3. Định giá
   - Phí Shopee tính theo BIỂU PHÍ đọc thẳng từ escrow các đơn đã hoàn tất của gian (từ 18/11/2026): % phí cố định của NGÀNH
     (mọi mã cùng ngành cùng mức — một đơn là biết) + phí thanh toán + phí dịch vụ (phần % có trần) + phí mỗi đơn + thuế.
     Biểu phí đọc lại mỗi ngày; công thức phải khớp phí thật từng đơn mẫu mới được dùng, không khớp thì quay về phí đo từ đơn
     đã đối soát như trước. Ngành chưa có đơn hoàn tất: tạm dùng % trung bình các ngành, máy không tự hạ giá.
   - KHÔNG lấy số đo của gian khác (gian Mall / gian thường, ngành hàng khác nhau thì phí khác nhau). Mỗi chỗ hiện phí đều ghi
     rõ nguồn: biểu phí của ngành nào, đo từ bao nhiêu đơn, hay số khai.
   - Gian chưa đủ 8 đơn đã đối soát: dùng phí sàn chủ shop KHAI cho gian ở Kênh bán online (Đơn Hàng Online → nút «Kênh bán
     hàng» → nút «Key» ở dòng của gian → ô «Phí sàn (%)») — người duyệt được, máy không tự đăng mới / hạ giá theo số khai.
     Ô phí còn để mặc định 6% (chưa khai) thì CHƯA BIẾT PHÍ: không tính được giá, không ghi được giá nào cho tới khi khai phí.
   - Giá đề xuất = đạt lãi mục tiêu sau phí sàn, đóng gói, quảng cáo, thuế GTGT (nếu khai). Giá sàn = lãi tối thiểu
     NGAY CẢ KHI đơn đi qua affiliate (cộng trọn "Hoa hồng affiliate"). Máy chủ từ chối mọi giá dưới giá sàn.
   - Doanh nghiệp nộp GTGT khấu trừ: khai "Thuế GTGT trên giá bán" — tiền Shopee chuyển về không trừ thuế đầu ra.
   - Máy (chu kỳ Tự động, AI) chỉ tự đăng mới / hạ giá khi phí đủ chắc: theo biểu phí thì ngành đã có đơn mẫu, các đơn mẫu
     không lệch nhau và công thức đã khớp ≥ 10 đơn của gian; theo phí đo từ sổ thì ≥ 30 đơn đối soát và đủ chắc ở mức giá đó.
     Phí khai, mới đo từ ít đơn, giá thấp hơn mọi đơn đã đo, hay phí các đơn lệch nhau nhiều: kế hoạch để nháp chờ người duyệt.
     TĂNG giá (vd hàng đang bán dưới giá sàn) thì máy vẫn tự làm — tăng giá không bao giờ làm lỗ thêm.
   - Khuyến mãi soát lại giá sàn lúc thực thi; dòng nào giá vốn / phí đã đổi làm giá KM dưới sàn thì bị bỏ.
   - Giá khuyến mãi tính từ giá GỐC đọc thẳng từ Shopee, cả lúc lập lẫn lúc thực thi (giá gốc vừa sửa trên Seller Center thì
     tính lại đúng mức giảm đã duyệt). Thêm mã vào chương trình chỉ gửi MỘT lần: lỗi mạng / không rõ ⇒ đọc lại chương trình để
     đối soát ("Cần đối soát"), không tự xoá chương trình; chỉ khi Shopee từ chối rõ mọi mã mới xoá chương trình rỗng — xoá hỏng
     thì kết quả ghi rõ để người xoá tay.

4. Kế hoạch → thực thi
   - Mọi thao tác ghi tạo KẾ HOẠCH trước. Chế độ Xem trước: thực thi không gọi Shopee. Chế độ Tự động: thực thi ghi lên Shopee thật.
   - Giới hạn: đổi giá tối đa X% mỗi lần, số thao tác ghi mỗi ngày, mức giảm khuyến mãi tối đa, thời lượng chương trình.

5. Hồ sơ đăng hàng
   - Kho Kengi không có ngành Shopee, cân nặng, thuộc tính. Khai một lần ở Tự động hóa → Hồ sơ đăng hàng:
     cho cả NHÓM HÀNG (chọn trong danh sách nhóm của kho, kèm số mã) hoặc cho MỘT MÃ (tìm theo tên / mã; mã thắng nhóm).
     Cũng lưu được ngay trong form Đăng hàng.
   - Cân nặng theo nhóm chỉ dùng khi các mã trong nhóm cùng cỡ.

6. Chu kỳ
   - Đồng bộ tồn (nếu bật), soát và đổi giá tối đa 10 mã mỗi chu kỳ. Gian lớn soát theo lô 300 mã xoay vòng (kết quả ghi
     "Soát x/N mã", lô mấy / mấy); mã nghi dưới giá sàn ở ngoài lô được xét thêm ngay.
   - Tự đăng tối đa N mã có hồ sơ (chính sách "Tự đăng tối đa mỗi chu kỳ"); mã chưa có hồ sơ được báo theo nhóm.
   - Chạy theo lịch: bật ở Sửa chính sách (mỗi 30–1440 phút), máy chủ tự chạy, không cần mở trang.
     Cửa hàng nhiều gian: bật "Lịch chạy cho cả N gian" — mỗi kế hoạch ghi đúng gian của nó.
   - Giá quyết theo giá GỐC đọc thẳng từ Shopee; bỏ qua hàng đang / sắp chạy khuyến mãi, hàng có phân loại.
     Mỗi mã máy đổi giá tối đa 1 lần / 24 giờ (trừ mã đang dưới giá sàn); mã đang lỗ được xét trước.
   - Danh mục trong hệ thống cũ hơn 2 giờ thì chu kỳ tự đồng bộ lại (như bấm Đồng bộ).
   - Đẩy tồn có cầu dao: lượt đẩy làm nhiều mã đang có hàng về 0 thì KHÔNG đẩy, báo người kiểm tồn kho / kho mẹ.
   - Nháp chờ duyệt: máy / trợ lý AI lập thì tự huỷ sau 3 ngày; bấm Huỷ = máy không đề xuất lại mã đó trong 14 ngày.
   - Gian chưa biết phí sàn: chu kỳ không đổi giá, không đăng mới (vẫn đẩy tồn, đồng bộ danh mục), báo MỘT dòng kèm đường khai phí.
   - Có việc cần người (nháp chờ duyệt, ghi hỏng, cầu dao, chưa biết phí, chu kỳ lỗi): báo trên chuông web + app Android (nhóm
     «Pilot tự động», có tiếng từ app 1.0.47; bấm vào mở trang Pilot này trên trình duyệt) khi danh sách đổi (cách nhau ≥ 3 giờ);
     chu kỳ lỗi báo ngay; việc còn nguyên sau 24 giờ thì nhắc lại.

7. Kiểm tra API Shopee
   - Trang Kết nối Shopee → Kiểm tra API Shopee: gọi chỉ đọc từng nhóm API (ngành, thuộc tính, thương hiệu, vận chuyển, khuyến mãi).
   - "Thử cả nạp ảnh" nạp một ảnh 1×1 lên kho ảnh Shopee (không gắn vào sản phẩm nào) để thử đường tải ảnh.

8. Trợ lý AI (trợ lý chat, tác vụ AI chạy theo lịch, MCP)
   - AI đổi giá / ẩn / hiện / đăng hàng đi qua CÙNG cửa với Pilot. Xem trước: AI chỉ lập nháp đổi giá / đăng (duyệt ở Kế hoạch),
     không ẩn / hiện được. Tự động: cùng rào với chu kỳ — giá sàn, biên độ mỗi lần, né khuyến mãi, mỗi mã 1 lần / 24 giờ,
     chung giới hạn thao tác ghi mỗi ngày.
   - AI ẩn tối đa 5 mã / gian / ngày; hàng còn tồn và có đơn trong 14 ngày thì AI không tự ẩn — cần chủ shop.
   - Mỗi lần AI ghi lên Shopee có một dòng Nhật ký, người làm ghi "ai:<nguồn>" (tác vụ / trợ lý chat / MCP).
`
