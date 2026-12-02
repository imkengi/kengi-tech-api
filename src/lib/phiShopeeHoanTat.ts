/* ═══════════════════════════════════════════════════════════════════════════════
 *  ĐỌC LẠI PHÍ SHOPEE KHI ĐƠN HOÀN TẤT (21/11/2026)
 *
 *  FeeSync (cron/autoSync.runFeeSync) đọc escrow MỘT lần cho đơn chưa có phí (platformFee = 0) — thường lúc đơn còn
 *  PROCESSED / SHIPPED. Lúc đó (đo prod chỉ đọc 21/11/2026) escrow_amount còn CỘNG ship khách trả (final_shipping_fee = 0)
 *  và CHƯA trừ phí bảo vệ vận chuyển (Shopee trừ khi đã gửi hàng); đơn hoàn tất thì final_shipping_fee = −ship (4/4 đơn đo)
 *  và phí bảo vệ đã trừ. Đọc một lần rồi thôi ⇒ thực nhận / lợi nhuận đơn hoàn tất CAO hơn thật đúng bằng ship khách trả +
 *  phí bảo vệ, và lệch với lãi dự kiến trong chi tiết đơn (chủ shop 21/11: "bấm chi tiết hiện đúng mà bên ngoài hiện sai").
 *
 *  Việc: đơn Shopee COMPLETED đã có phí, ≤ 45 ngày, CHƯA đọc lại ⇒ đọc escrow lần nữa (cùng phép tính của FeeSync:
 *  ShopeeService.getEscrowDetail); số khác ⇒ ghi platformFee / netRevenue / affiliateFee. Ghi dấu vào bảng "PhiSanDocLai"
 *  (tạo lười trong schema cửa hàng — khỏi đổi schema-store) để không đọc lại. Shopee chưa có số ⇒ dấu 'chua-co', 24 giờ sau
 *  thử lại. Lỗi (token / mạng / proxy) ⇒ KHÔNG ghi dấu, lượt sau thử lại; 5 lỗi liền mà chưa đơn nào được ⇒ thôi gian lượt này.
 *
 *  Chỉ đổi PHÍ + THỰC NHẬN của đơn sàn — không đụng giá ghi sổ / phiếu / hoá đơn (chủ shop 06/09/2026: "xuất hoá đơn là đúng
 *  rồi, xuất hàng bán"). Trang Đơn hàng online đọc dấu này (daDocLaiPhiCuoi): đơn hoàn tất CHƯA đọc lại thì ô Lợi nhuận hiện
 *  lãi dự kiến theo escrow thay cho số đọc sớm. Tắt: DOC_LAI_PHI_HOAN_TAT=0.
 *
 *  ── SỐ CUỐI SAU QUYẾT TOÁN (30/11/2026 — soCuoiEscrow, công tắc DOC_LAI_PHI_SO_CUOI) ──────────────────────────────────
 *  Đo prod CHỈ ĐỌC 30/11/2026 (KENGISTORE; lượt đọc lại đã chạy 1.194 đơn từ 21/11; escrow thô 124 đơn qua
 *  GET /admin/do-escrow-tho):
 *   - 47 dấu 'chua-co' (44 đơn còn trong bảng — cả 44 COMPLETED, đều có phiếu trả hàng): escrow_amount −2.700 ở 44/44,
 *     order_selling_price 0, seller_return_refund = −giá hàng, hoa hồng / dịch vụ / thanh toán 0, phí bảo vệ vận chuyển 2.700
 *     (ship hoàn do bảo vệ vận chuyển chịu) ⇒ khách được hoàn TOÀN BỘ, shop mất 2.700. Luật cũ (escrow > 0 || phí có tên > 0)
 *     xếp "Shopee chưa có số" ⇒ đơn giữ số đọc sớm (thực nhận dương) — sổ ghi lãi cho đơn lỗ.
 *   - escrow_amount KHÔNG gồm điều chỉnh: escrow_amount_after_adjustment = escrow_amount + total_adjustment_amount ở 124/124
 *     đơn. 1/80 đơn mẫu ĐÃ đọc lại bị hoàn tiền bằng dòng điều chỉnh "Trả hàng/ Hoàn tiền" âm (lớn hơn escrow) trong khi
 *     escrow_amount vẫn DƯƠNG, giá bán 0 ⇒ số cuối ÂM mà đơn vẫn ghi escrow dương. 1/44 đơn hoàn còn được điều chỉnh CỘNG
 *     (bồi thường) ⇒ số cuối dương.
 *  Luật mới: thực nhận = escrow_amount_after_adjustment; escrow ÂM / điều chỉnh ≠ 0 là SỐ THẬT, không phải "chưa có số".
 *  Đơn đã hoàn tiền: phí = giá bán Shopee còn giữ − thực nhận (hoàn toàn bộ ⇒ đúng phần shop mất, vd 2.700) — lib/
 *  onlineOrderProfit coi thực nhận âm là ĐƠN HOÀN (lỗ = chính số đó, giá vốn 0 vì hàng đã về).
 *  MẶC ĐỊNH BẬT từ 02/12/2026 (chủ shop duyệt «ok làm 1 2 3 đi» cho 3.086 đơn KENGISTORE) — DOC_LAI_PHI_SO_CUOI=0 mới TẮT.
 *  Trước đó mặc định TẮT (ghi đè số trên đơn thật chờ duyệt): DOC_LAI_PHI_SO_CUOI=1 mới bật cho các đường TỰ GHI (lượt theo
 *  lịch, nút "Đồng bộ phí", admin sync-fees). POST /admin/doc-lai-phi-shopee luôn tính theo luật mới, mặc định CHẠY THỬ.
 * ═══════════════════════════════════════════════════════════════════════════════ */

/** Đơn hoàn tất trong ngần này kể từ lúc đặt — như FeeSync (cron dọn xoá đơn hoàn tất sau 18 ngày, chép phí sang PhiSanDon).
 *  CHỈ luật cũ: luật số cuối bỏ cửa sổ (đo 21/10/2026 escrow còn số cho đơn 112 ngày, đơn tháng 3 vẫn ra số ở 220 ngày). */
export const CUA_SO_DOC_LAI_MS = 45 * 86_400_000
/** Shopee chưa có số của đơn hoàn tất ⇒ thử lại sau ngần này. */
export const CHO_THU_LAI_MS = 24 * 3600_000
/** Mỗi lượt, mỗi gian: tối đa ngần này đơn (lần đầu chạy phải đọc lại cả đơn hoàn tất cũ — chia nhiều lượt). */
export const TRAN_DOC_LAI_MOI_KENH = 120

/** Số cần từ escrow (đúng hình ShopeeService.getEscrowDetail). Trường có `?` là của số cuối (30/11/2026) — bản giả cũ thiếu. */
export interface EscrowGon {
    escrowAmount: number
    totalFees: number
    affiliateFee: number | null
    escrowSauDieuChinh?: number | null
    dieuChinh?: number
    lyDoDieuChinh?: string[]
    giaBan?: number
    hoanTien?: number
}

/** Luật số cuối có đang bật cho các đường TỰ GHI không (lượt theo lịch, nút Đồng bộ phí, admin sync-fees). Mặc định BẬT
 *  (02/12/2026) — chỉ '0' mới tắt, để mọi đường tự ghi cùng một luật; tắt lại là các đường đó đè ngược số cuối. */
export const dungSoCuoi = (): boolean => process.env.DOC_LAI_PHI_SO_CUOI !== '0'

export type LoaiSo = 'thuong' | 'dieu-chinh' | 'hoan-tien'
export interface SoPhiDon { phi: number; thucNhan: number; loai: LoaiSo; lyDo: string }

const soHuu = (v: any): number => { const n = Number(v); return Number.isFinite(n) ? n : 0 }
const vnd = (n: number): string => Math.round(n).toLocaleString('vi-VN')

/** LUẬT CŨ (FeeSync / nút Đồng bộ phí / đọc lại tới 30/11/2026): nhận khi escrow > 0 hoặc phí có tên > 0; thực nhận =
 *  escrow_amount (KHÔNG gồm điều chỉnh). Giữ nguyên để công tắc tắt = hành vi cũ từng chữ. */
export function soLuatCu(e: EscrowGon | null | undefined): SoPhiDon | null {
    if (!e || !(e.escrowAmount > 0 || e.totalFees > 0)) return null
    return { phi: e.totalFees, thucNhan: e.escrowAmount, loai: 'thuong', lyDo: 'escrow_amount' }
}

/**
 * SỐ CUỐI của một đơn từ escrow — null = Shopee chưa có số (escrow 0, không điều chỉnh, không phí).
 *  - thực nhận = escrow_amount_after_adjustment (thiếu trường ⇒ escrow_amount + total_adjustment_amount — cùng đẳng thức đo
 *    được ở 124/124 đơn 30/11/2026).
 *  - ĐÃ HOÀN TIỀN (thực nhận < 0, escrow âm, seller_return_refund < 0, hay giá bán Shopee về 0 mà escrow / điều chỉnh khác 0)
 *    hoặc CÓ ĐIỀU CHỈNH: phí = giá bán Shopee còn giữ − thực nhận (không âm) — cùng cách getEscrowDetail tính phí, giữ
 *    "giá bán − phí = thực nhận" khớp từng đồng. Hoàn toàn bộ ⇒ phí đúng bằng phần shop mất (vd phí bảo vệ vận chuyển).
 *  - Còn lại: y luật cũ từng số (phí = escrow cũ tính, thực nhận = escrow_amount).
 */
export function soCuoiEscrow(e: EscrowGon | null | undefined): SoPhiDon | null {
    if (!e) return null
    const goc = soHuu(e.escrowAmount), dc = soHuu(e.dieuChinh), phiCu = soHuu(e.totalFees)
    const sau = e.escrowSauDieuChinh != null && Number.isFinite(Number(e.escrowSauDieuChinh)) ? Number(e.escrowSauDieuChinh) : null
    const thucNhan = sau ?? goc + dc
    if (goc === 0 && dc === 0 && thucNhan === 0 && !(phiCu > 0)) return null
    const giaBan = e.giaBan == null || !Number.isFinite(Number(e.giaBan)) ? null : Number(e.giaBan)
    // thiếu trường giá bán (bản đọc kiểu cũ) ⇒ giữ phí cũ, không đoán
    const phiTheoGia = giaBan == null ? phiCu : Math.max(0, giaBan - thucNhan)
    const hoan = soHuu(e.hoanTien)
    const lyDoDc = (e.lyDoDieuChinh || []).filter(Boolean).join('; ')
    const daHoan = thucNhan < 0 || goc < 0 || hoan < 0 || (giaBan === 0 && (goc !== 0 || dc !== 0))
    if (daHoan) {
        const phi = phiTheoGia
        return {
            phi, thucNhan, loai: 'hoan-tien',
            lyDo: `hoàn tiền sau quyết toán: giá bán Shopee còn ${vnd(giaBan ?? 0)}, escrow ${vnd(goc)}`
                + `${hoan ? `, hoàn khách ${vnd(hoan)}` : ''}${dc ? `, điều chỉnh ${vnd(dc)}${lyDoDc ? ` (${lyDoDc})` : ''}` : ''}`
                + ` ⇒ thực nhận ${vnd(thucNhan)}`,
        }
    }
    if (dc !== 0 || (sau != null && sau !== goc)) {
        return {
            phi: phiTheoGia, thucNhan, loai: 'dieu-chinh',
            lyDo: `điều chỉnh sau quyết toán ${vnd(thucNhan - goc)}${lyDoDc ? ` (${lyDoDc})` : ''} ⇒ thực nhận ${vnd(thucNhan)} thay vì escrow ${vnd(goc)}`,
        }
    }
    return { phi: phiCu, thucNhan, loai: 'thuong', lyDo: 'escrow' }
}

/** Số ghi lên đơn theo công tắc — mọi đường TỰ GHI phí Shopee dùng hàm này (bật một nơi, không đường nào ghi đè ngược nhau). */
export const soPhiTuEscrow = (e: EscrowGon | null | undefined): SoPhiDon | null => dungSoCuoi() ? soCuoiEscrow(e) : soLuatCu(e)

export interface KetQuaDocLai {
    /** đơn hoàn tất chưa đọc lại đã nhặt */
    quet: number
    /** số Shopee báo khác số đang lưu ⇒ đã ghi (chạy thử: SẼ ghi) */
    doi: number
    /** số như cũ (đơn đọc lần đầu lúc đã hoàn tất, hoặc ship 0 + đã gửi) */
    giong: number
    /** trong doi + giong: đơn ĐÃ HOÀN TIỀN theo số cuối (chỉ luật số cuối) */
    hoan: number
    /** Shopee chưa có số — 24 giờ sau thử lại */
    chuaCo: number
    /** lỗi khi hỏi Shopee — lượt sau thử lại */
    loi: number
    /** hết giờ / thôi gian / đơn vừa đổi trạng thái — lượt sau */
    deLai: number
    /** đơn có số đổi (soát / log) */
    idDoi: string[]
    loiDau?: string
    /** từng đơn — chỉ khi gọi với chiTiet (chạy thử in ra cho chủ shop duyệt) */
    dong?: DongDocLai[]
}

export type HanhDong = 'doi' | 'giong' | 'chua-co' | 'loi' | 'de-lai'
export interface DongDocLai {
    id: string
    phiCu: number
    thucNhanCu: number
    phiMoi: number | null
    thucNhanMoi: number | null
    loai: LoaiSo | null
    hanhDong: HanhDong
    lyDo: string
    /** hết giờ / thôi gian ⇒ CHƯA hỏi (con trỏ quét lại từ đây) — khác "đơn vừa đổi" (đã hỏi, không ghi) */
    chuaHoi?: boolean
}

const SQL_TAO_BANG = `CREATE TABLE IF NOT EXISTS "PhiSanDocLai" (
    "orderId"     TEXT PRIMARY KEY,
    "docLuc"      TIMESTAMP(3) NOT NULL,
    "ketQua"      TEXT NOT NULL,
    "phiCu"       DOUBLE PRECISION,
    "thucNhanCu"  DOUBLE PRECISION,
    "phiMoi"      DOUBLE PRECISION,
    "thucNhanMoi" DOUBLE PRECISION
)`

/** prisma (client của MỘT schema) ⇒ đã có bảng / chưa (lúc dò — dò lại sau 10 phút). */
const CO_BANG = new WeakMap<object, { co: boolean; luc: number }>()

async function damBaoBang(sp: any): Promise<void> {
    if (CO_BANG.get(sp)?.co) return
    try {
        await sp.$executeRawUnsafe(SQL_TAO_BANG)
    } catch (e) {
        // hai bản cùng tạo một lúc ⇒ bản thua có thể vấp khoá trùng pg_type: bảng đã có thì thôi
        const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"PhiSanDocLai"') IS NOT NULL AS co`).catch(() => [])
        if (!r?.[0]?.co) throw e
    }
    CO_BANG.set(sp, { co: true, luc: Date.now() })
}

/** Có bảng dấu chưa — CHỈ dò, không tạo (đường chạy thử không được ghi gì, kể cả DDL). */
async function coBangDau(sp: any): Promise<boolean> {
    const c = CO_BANG.get(sp)
    if (c?.co) return true
    if (c && Date.now() - c.luc < 600_000) return false
    const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"PhiSanDocLai"') IS NOT NULL AS co`)
    const co = !!r?.[0]?.co
    CO_BANG.set(sp, { co, luc: Date.now() })
    return co
}

/** Lỗi gọi sàn có thể kèm nguyên URL đã ký ⇒ che token / chữ ký / mã đơn trước khi ghi log. */
const cheLoi = (e: any) => String(e?.message || e).replace(/\b(access_token|sign|order_sn|partner_key)=[^&\s"']+/gi, '$1=…').slice(0, 200)

/** Dấu đọc lại. 'hoan' = số cuối là đơn ĐÃ HOÀN TIỀN (chỉ luật số cuối ghi) — vẫn là "đã có số cuối". */
type KetQuaDau = 'doi' | 'giong' | 'hoan' | 'chua-co'
const ghiDau = (sp: any, id: string, bay: number, ketQua: KetQuaDau, phiCu: number, tnCu: number, phiMoi: number | null, tnMoi: number | null) =>
    sp.$executeRawUnsafe(
        `INSERT INTO "PhiSanDocLai" ("orderId", "docLuc", "ketQua", "phiCu", "thucNhanCu", "phiMoi", "thucNhanMoi")
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT ("orderId") DO UPDATE SET "docLuc" = EXCLUDED."docLuc", "ketQua" = EXCLUDED."ketQua",
             "phiMoi" = EXCLUDED."phiMoi", "thucNhanMoi" = EXCLUDED."thucNhanMoi"`,
        id, new Date(bay), ketQua, phiCu, tnCu, phiMoi, tnMoi)

type ChayDongThoi = (ds: any[], f: (x: any) => Promise<void>, n: number) => Promise<any>

/** Lõi chung của lượt theo lịch và lượt quét lại: hỏi escrow từng đơn, so với số đang lưu, (apply) ghi đơn + dấu. */
async function docVaGhi(sp: any, rows: any[], docEscrow: (sn: string, r: any) => Promise<EscrowGon | null>, o: {
    han: number; bay: number; apply: boolean; soCuoi: boolean; chiTiet: boolean; songSong: number; chayDongThoi?: ChayDongThoi
}): Promise<KetQuaDocLai> {
    const kq: KetQuaDocLai = { quet: rows.length, doi: 0, giong: 0, hoan: 0, chuaCo: 0, loi: 0, deLai: 0, idDoi: [], ...(o.chiTiet ? { dong: [] } : {}) }
    let hongLienTiep = 0, duoc = 0
    const them = (d: DongDocLai) => { if (kq.dong) kq.dong.push(d) }
    const lam = async (r: any): Promise<void> => {
        const id = String(r.id)
        const phiCu = Number(r.platformFee) || 0, tnCu = Number(r.netRevenue) || 0
        const dong = (h: HanhDong, lyDo: string, s?: SoPhiDon | null, chuaHoi?: boolean): DongDocLai => ({
            id, phiCu, thucNhanCu: tnCu, phiMoi: s ? s.phi : null, thucNhanMoi: s ? s.thucNhan : null, loai: s ? s.loai : null, hanhDong: h, lyDo,
            ...(chuaHoi ? { chuaHoi: true } : {}),
        })
        // hết giờ, hoặc 5 đơn liền hỏng mà chưa đơn nào được (token chết / sàn lỗi) ⇒ để lượt sau, khỏi đốt hạn mức gọi
        if (Date.now() > o.han || (duoc === 0 && hongLienTiep >= 5)) { kq.deLai++; them(dong('de-lai', 'hết giờ / gian lỗi liền — lượt sau', null, true)); return }
        const sn = String(r.externalOrderId || '').replace(/^SPE-/i, '').trim()
        if (!sn) { kq.deLai++; them(dong('de-lai', 'đơn không có mã Shopee')); return }
        let e: EscrowGon | null
        try {
            e = await docEscrow(sn, r)
        } catch (err: any) {
            kq.loi++; hongLienTiep++
            if (!kq.loiDau) kq.loiDau = cheLoi(err)
            them(dong('loi', cheLoi(err)))
            return
        }
        const s = o.soCuoi ? soCuoiEscrow(e) : soLuatCu(e)
        try {
            if (!s) {
                kq.chuaCo++
                if (o.apply) await ghiDau(sp, id, o.bay, 'chua-co', phiCu, tnCu, null, null)
                them(dong('chua-co', e ? 'escrow 0 — Shopee chưa có số' : 'Shopee không trả escrow'))
                return
            }
            duoc++; hongLienTiep = 0
            const phiMoi = Number(s.phi) || 0, tnMoi = Number(s.thucNhan) || 0
            const affCu = r.affiliateFee == null ? null : Number(r.affiliateFee)
            const affMoi = e?.affiliateFee == null ? null : Number(e.affiliateFee)
            const khac = Math.abs(phiMoi - phiCu) >= 1 || Math.abs(tnMoi - tnCu) >= 1 || (affMoi != null && (affCu == null || Math.abs(affMoi - affCu) >= 1))
            if (khac && o.apply) {
                /* chỉ đơn CÒN hoàn tất (vừa chuyển trả hàng thì để lượt sau / luồng trả hàng lo); luật số cuối còn đòi số trên đơn
                 * chưa bị đường khác đổi từ lúc đọc (lượt quét tay chạy song song với lịch / nút Đồng bộ phí) */
                const n = await sp.onlineOrder.updateMany({
                    where: { id, status: 'COMPLETED', ...(o.soCuoi ? { platformFee: r.platformFee, netRevenue: r.netRevenue } : {}) },
                    data: { platformFee: phiMoi, netRevenue: tnMoi, ...(affMoi != null ? { affiliateFee: affMoi } : {}) },
                })
                if (!n?.count) { kq.deLai++; them(dong('de-lai', 'đơn vừa đổi trạng thái / số — lượt sau', s)); return }
            }
            if (khac) { kq.doi++; kq.idDoi.push(id) } else kq.giong++
            if (s.loai === 'hoan-tien') kq.hoan++
            if (o.apply) await ghiDau(sp, id, o.bay, s.loai === 'hoan-tien' ? 'hoan' : khac ? 'doi' : 'giong', phiCu, tnCu, phiMoi, tnMoi)
            them(dong(khac ? 'doi' : 'giong',
                s.loai === 'thuong' ? (khac ? 'số đọc lúc đơn đang giao (còn cộng ship khách trả / chưa trừ phí bảo vệ) — Shopee nay báo số cuối' : 'như cũ') : s.lyDo, s))
        } catch (err: any) {
            // ghi đơn / ghi dấu hỏng ⇒ lượt sau đọc lại (số đã ghi thì lần sau ra "giống", chỉ tốn một lời gọi)
            kq.loi++
            if (!kq.loiDau) kq.loiDau = `ghi: ${cheLoi(err)}`
            them(dong('loi', `ghi: ${cheLoi(err)}`, s))
        }
    }
    const chay = o.chayDongThoi || (async (ds: any[], f: (x: any) => Promise<void>) => { for (const x of ds) await f(x) })
    await chay(rows, lam, o.songSong)
    return kq
}

/**
 * Đọc lại phí các đơn Shopee hoàn tất của MỘT gian. `docEscrow(sn)`: ShopeeService.getEscrowDetail của gian (null = Shopee
 * chưa có số; NÉM = lỗi). `chayDongThoi`: mapWithConcurrency (mặc định tuần tự). Không ném vì từng đơn.
 * Luật số cuối (o.soCuoi, mặc định theo công tắc DOC_LAI_PHI_SO_CUOI): bỏ cửa sổ 45 ngày, nhận cả đơn hoàn tất chưa có phí,
 * đọc lại đơn đã có dấu khi PHIẾU TRẢ HÀNG của nó đổi sau lần đọc (hoàn tiền tới sau khi đơn đã hoàn tất).
 */
export async function docLaiPhiHoanTat(sp: any, ch: { id: string; name?: string | null }, docEscrow: (sn: string) => Promise<EscrowGon | null>,
    o: { han: number; bayGio?: number; tran?: number; songSong?: number; chayDongThoi?: ChayDongThoi; soCuoi?: boolean }): Promise<KetQuaDocLai> {
    if (process.env.DOC_LAI_PHI_HOAN_TAT === '0') return { quet: 0, doi: 0, giong: 0, hoan: 0, chuaCo: 0, loi: 0, deLai: 0, idDoi: [] }
    const bay = o.bayGio ?? Date.now()
    const soCuoi = o.soCuoi ?? dungSoCuoi()
    await damBaoBang(sp)
    const rows: any[] = soCuoi
        ? await sp.$queryRawUnsafe(
            `SELECT o.id, o."externalOrderId", o."platformFee", o."netRevenue", o."affiliateFee"
               FROM "OnlineOrder" o LEFT JOIN "PhiSanDocLai" d ON d."orderId" = o.id
              WHERE o."channelId" = $1 AND o.status = 'COMPLETED' AND o."externalOrderId" IS NOT NULL
                AND (d."orderId" IS NULL OR (d."ketQua" = 'chua-co' AND d."docLuc" < $2)
                     OR (d."ketQua" IN ('doi', 'giong', 'hoan') AND EXISTS (
                         SELECT 1 FROM "ReturnOrder" r WHERE r."originalInvoice" IN (o."orderNumber", o."externalOrderId") AND r."updatedAt" > d."docLuc")))
              ORDER BY o."createdAt" DESC LIMIT $3`,
            String(ch.id), new Date(bay - CHO_THU_LAI_MS), o.tran ?? TRAN_DOC_LAI_MOI_KENH)
        : await sp.$queryRawUnsafe(
            `SELECT o.id, o."externalOrderId", o."platformFee", o."netRevenue", o."affiliateFee"
           FROM "OnlineOrder" o LEFT JOIN "PhiSanDocLai" d ON d."orderId" = o.id
          WHERE o."channelId" = $1 AND o.status = 'COMPLETED' AND o."platformFee" > 0 AND o."externalOrderId" IS NOT NULL
            AND o."createdAt" >= $2 AND (d."orderId" IS NULL OR (d."ketQua" = 'chua-co' AND d."docLuc" < $3))
          ORDER BY o."createdAt" DESC LIMIT $4`,
            String(ch.id), new Date(bay - CUA_SO_DOC_LAI_MS), new Date(bay - CHO_THU_LAI_MS), o.tran ?? TRAN_DOC_LAI_MOI_KENH)
    if (!(rows || []).length) return { quet: 0, doi: 0, giong: 0, hoan: 0, chuaCo: 0, loi: 0, deLai: 0, idDoi: [] }
    return docVaGhi(sp, rows, (sn: string) => docEscrow(sn), {
        han: o.han, bay, apply: true, soCuoi, chiTiet: false, songSong: o.songSong ?? 4, chayDongThoi: o.chayDongThoi,
    })
}

/** Đơn nào trong `ids` đã đọc lại phí lúc hoàn tất (số CUỐI của Shopee). Bảng chưa có / đọc hỏng ⇒ rỗng — không ném, không
 *  đọc thẳng bảng chưa có (Prisma vẫn in "Raw query failed" dù đã bắt 42P01 ⇒ dò to_regclass trước, nhớ 10 phút). */
export async function daDocLaiPhiCuoi(sp: any, ids: string[]): Promise<Set<string>> {
    const out = new Set<string>()
    const ds = [...new Set((ids || []).filter(Boolean).map(String))]
    if (!ds.length) return out
    try {
        if (!(await coBangDau(sp))) return out
        const rows: any[] = await sp.$queryRawUnsafe(
            `SELECT "orderId" FROM "PhiSanDocLai" WHERE "orderId" = ANY($1::text[]) AND "ketQua" IN ('doi', 'giong', 'hoan')`, ds)
        for (const r of rows || []) out.add(String(r.orderId))
    } catch { /* thiếu dấu ⇒ trang đơn hiện lãi dự kiến — không sai số, chỉ chưa phải số cuối */ }
    return out
}

/* ═══ QUÉT LẠI THEO LUẬT SỐ CUỐI (30/11/2026 — POST /admin/doc-lai-phi-shopee) ═════════════════════════════════════════
 *  Một lượt tay đi qua MỌI đơn cần soát theo con trỏ — luật cũ đã để lọt: đơn đã có dấu 'doi'/'giong' mà Shopee hoàn tiền
 *  bằng điều chỉnh (escrow vẫn dương), đơn > 45 ngày, đơn hoàn tất chưa có phí, và đơn ĐÃ BỊ CRON DỌN (số trong PhiSanDon:
 *  đọc sớm trước 21/11, hoặc escrow_amount chưa gồm điều chỉnh). Mặc định CHẠY THỬ: hỏi Shopee thật, in từng đơn — không ghi. */

export interface MetaDon { ma: string | null; gian: string | null; ngay: string | null; tien: number | null; phieu: string | null; tra: string | null; nguon?: string | null }
export type DongSoat = DongDocLai & MetaDon
export interface KetQuaSoat {
    quet: number; doi: number; giong: number; hoan: number; chuaCo: number; loi: number; deLai: number
    /** lời gọi Shopee đã dùng (đơn đã dọn phải dò từng gian) */
    goi: number
    /** con trỏ cho lượt sau (truyền lại làm `sau`) — '' = từ đầu */
    tiepTheo: string
    /** true = đã đi hết; false = còn ⇒ gọi tiếp với sau = tiepTheo */
    xong: boolean
    loiDau?: string
    dong: DongSoat[]
}

const iso = (d: any): string | null => { const t = d instanceof Date ? d.getTime() : d ? new Date(d).getTime() : NaN; return Number.isFinite(t) ? new Date(t).toISOString() : null }

/** Con trỏ lượt sau: dòng CUỐI đã hỏi trước dòng "chưa hỏi" đầu tiên (hết giờ — các luồng nhặt theo thứ tự nên đoạn chưa hỏi
 *  là đuôi). Hết giờ ngay dòng đầu ⇒ con trỏ đứng yên (KHÔNG được báo "xong" — người gọi sẽ tưởng đã quét hết). */
function conTro(rows: any[], dong: DongDocLai[], khoa: (r: any) => string, gioiHan: number, sau: string): { tiepTheo: string; xong: boolean } {
    const chuaHoi = new Set(dong.filter(d => d.chuaHoi).map(d => d.id))
    let cuoi: string | null = null
    for (const r of rows) {
        if (chuaHoi.has(String(r.id))) return { tiepTheo: cuoi ?? sau, xong: false }
        cuoi = khoa(r)
    }
    return { tiepTheo: cuoi ?? sau, xong: rows.length < gioiHan }
}

/**
 * Quét lại đơn Shopee HOÀN TẤT còn trong bảng (mọi gian trong `gian`, mọi tuổi, kể cả đã có dấu). `sau`: con trỏ id.
 * apply ⇒ ghi đơn + dấu (đòi số trên đơn chưa bị đổi từ lúc đọc). Không đụng phiếu / bút toán / hoá đơn.
 */
export async function soatLaiTrongBang(sp: any, gian: Map<string, { ten: string; docEscrow: (sn: string) => Promise<EscrowGon | null> }>, o: {
    apply: boolean; han: number; gioiHan: number; sau?: string | null; ma?: string[] | null; bayGio?: number; songSong?: number; chayDongThoi?: ChayDongThoi
}): Promise<KetQuaSoat> {
    const bay = o.bayGio ?? Date.now()
    const sau = o.sau || ''
    if (o.apply) await damBaoBang(sp)
    const coDau = o.apply ? true : await coBangDau(sp)
    const rows: any[] = await sp.$queryRawUnsafe(
        `SELECT o.id, o."orderNumber", o."externalOrderId", o."channelId", o."createdAt", o.total, o."platformFee", o."netRevenue", o."affiliateFee",
                (SELECT string_agg(t.status, '+') FROM "Transaction" t WHERE t."receiptNumber" = 'ONLINE-' || o."orderNumber") AS phieu,
                (SELECT string_agg(DISTINCT r.status, '+') FROM "ReturnOrder" r WHERE r."originalInvoice" IN (o."orderNumber", o."externalOrderId")) AS tra
                ${coDau ? `, (SELECT d."ketQua" FROM "PhiSanDocLai" d WHERE d."orderId" = o.id) AS "dauCu"` : ''}
           FROM "OnlineOrder" o
          WHERE o."channelId" = ANY($1::text[]) AND o.status = 'COMPLETED' AND o."externalOrderId" IS NOT NULL AND o.id > $2
            AND ($4::text[] IS NULL OR o."orderNumber" = ANY($4::text[]) OR o."externalOrderId" = ANY($4::text[]))
          ORDER BY o.id LIMIT $3`,
        [...gian.keys()], sau, o.gioiHan, o.ma?.length ? o.ma : null)
    const kq = await docVaGhi(sp, rows || [], (sn: string, r: any) => {
        const g = gian.get(String(r.channelId))
        if (!g) throw new Error('gian của đơn không còn uỷ quyền')
        return g.docEscrow(sn)
    }, { han: o.han, bay, apply: o.apply, soCuoi: true, chiTiet: true, songSong: o.songSong ?? 2, chayDongThoi: o.chayDongThoi })
    const theoId = new Map((rows || []).map(r => [String(r.id), r]))
    const thuTu = new Map((rows || []).map((r, i) => [String(r.id), i]))
    // dòng đẩy vào theo thứ tự xong việc (2 luồng) — in theo thứ tự con trỏ
    const dong: DongSoat[] = [...(kq.dong || [])].sort((a, b) => (thuTu.get(a.id) ?? 0) - (thuTu.get(b.id) ?? 0)).map(d => {
        const r = theoId.get(d.id)
        return {
            ...d, ma: r?.orderNumber ?? null, gian: gian.get(String(r?.channelId))?.ten ?? null, ngay: iso(r?.createdAt),
            tien: r?.total == null ? null : Number(r.total), phieu: r?.phieu ?? null, tra: r?.tra ?? null, nguon: r?.dauCu ?? null,
        }
    })
    return {
        quet: kq.quet, doi: kq.doi, giong: kq.giong, hoan: kq.hoan, chuaCo: kq.chuaCo, loi: kq.loi, deLai: kq.deLai,
        goi: dong.filter(d => !d.chuaHoi && d.lyDo !== 'đơn không có mã Shopee').length,
        ...conTro(rows || [], kq.dong || [], r => String(r.id), o.gioiHan, sau), loiDau: kq.loiDau, dong,
    }
}

/** Nguồn số của PhiSanDon mặc định đem quét lại: chép từ đơn trước khi xoá (có thể là số đọc sớm) + lấy lại 21/10 (chưa gồm
 *  điều chỉnh). 'chua-lay-duoc' (sàn chưa có số, phiếu đã huỷ 21/10) chỉ quét khi gọi đích danh. 'doc-lai-cuoi' = đã quét. */
export const NGUON_SOAT_MAC_DINH = ['chep-truoc-xoa', 'lay-lai']

const SQL_GHI_DA_DON = `UPDATE "PhiSanDon" SET "platformFee" = $2::float8, "netRevenue" = $3::float8, "nguon" = 'doc-lai-cuoi', "kenhId" = $4,
        "thuLuc" = (NOW() AT TIME ZONE 'UTC'), "updatedAt" = (NOW() AT TIME ZONE 'UTC')
  WHERE "orderNumber" = $1 AND "platformFee" IS NOT DISTINCT FROM $5::float8 AND "netRevenue" IS NOT DISTINCT FROM $6::float8`

/**
 * Quét lại số phí của đơn Shopee ĐÃ BỊ CRON DỌN (bảng PhiSanDon, đơn gốc không còn). Không biết gian (dòng chép trước khi xoá
 * không ghi kênh) ⇒ hỏi gian đã biết trước, rồi lần lượt các gian khác (nhiều đơn trước) — hỏi nhầm gian Shopee trả lỗi
 * "does not belong to you" ⇒ docEscrow trả null, KHÔNG BAO GIỜ ra số của đơn khác. Ném = lỗi mạng ⇒ dòng đó 'loi', không ghi.
 * apply ⇒ ghi số cuối + nguon 'doc-lai-cuoi' (cả khi số như cũ — để lượt sau bỏ qua), chỉ khi dòng chưa bị đổi từ lúc đọc.
 */
export async function soatLaiDaDon(sp: any, gian: Array<{ id: string; ten: string; docEscrow: (sn: string) => Promise<EscrowGon | null> }>, o: {
    apply: boolean; han: number; gioiHan: number; sau?: string | null; nguon?: string[]; chiCoTra?: boolean; ma?: string[] | null
    /** chỉ dòng PhiSanDon tạo trước mốc này (dòng chép trước 21/11/2026 mang số đọc lúc đơn đang giao) */
    taoTruoc?: Date | null
    /** mặc định true: chỉ dòng còn phiếu bán SỐNG (không huỷ / trả) — thẻ Lãi/Lỗ chỉ đọc PhiSanDon qua phiếu sống (sqlPhiSanKy) */
    chiPhieuSong?: boolean
    songSong?: number; chayDongThoi?: ChayDongThoi
}): Promise<KetQuaSoat> {
    const sau = o.sau || ''
    const kq: KetQuaSoat = { quet: 0, doi: 0, giong: 0, hoan: 0, chuaCo: 0, loi: 0, deLai: 0, goi: 0, tiepTheo: sau, xong: false, dong: [] }
    const rows: any[] = await sp.$queryRawUnsafe(
        `SELECT f."orderNumber", f.nguon, f."platformFee", f."netRevenue", f."kenhId",
                (SELECT string_agg(t.status, '+') FROM "Transaction" t WHERE t."receiptNumber" = 'ONLINE-' || f."orderNumber") AS phieu,
                (SELECT MAX(t.total) FROM "Transaction" t WHERE t."receiptNumber" = 'ONLINE-' || f."orderNumber") AS "tienPhieu",
                (SELECT MIN(COALESCE(t."transactionDate", t."createdAt")) FROM "Transaction" t WHERE t."receiptNumber" = 'ONLINE-' || f."orderNumber") AS "ngayBan",
                (SELECT string_agg(DISTINCT r.status, '+') FROM "ReturnOrder" r
                  WHERE r."originalInvoice" IN (f."orderNumber", substring(f."orderNumber" from 5))) AS tra
           FROM "PhiSanDon" f
          WHERE f.platform = 'shopee' AND f.nguon = ANY($1::text[]) AND f."orderNumber" > $2
            AND NOT EXISTS (SELECT 1 FROM "OnlineOrder" o WHERE o."orderNumber" = f."orderNumber")
            AND ($4::boolean IS NOT TRUE OR EXISTS (SELECT 1 FROM "ReturnOrder" r
                  WHERE r."originalInvoice" IN (f."orderNumber", substring(f."orderNumber" from 5))))
            AND ($5::text[] IS NULL OR f."orderNumber" = ANY($5::text[]))
            AND ($6::timestamp IS NULL OR f."createdAt" < $6::timestamp)
            AND ($7::boolean IS NOT TRUE OR EXISTS (SELECT 1 FROM "Transaction" t
                  WHERE t."receiptNumber" = 'ONLINE-' || f."orderNumber" AND t.status NOT IN ('voided', 'returned')))
          ORDER BY f."orderNumber" LIMIT $3`,
        o.nguon?.length ? o.nguon : NGUON_SOAT_MAC_DINH, sau, o.gioiHan, o.chiCoTra === true, o.ma?.length ? o.ma : null,
        o.taoTruoc ?? null, o.chiPhieuSong !== false)
    kq.quet = (rows || []).length
    const lam = async (r: any): Promise<void> => {
        const ma = String(r.orderNumber)
        const phiCu = Number(r.platformFee) || 0, tnCu = Number(r.netRevenue) || 0
        const meta: MetaDon = {
            ma, gian: null, ngay: iso(r.ngayBan), tien: r.tienPhieu == null ? null : Number(r.tienPhieu), phieu: r.phieu ?? null, tra: r.tra ?? null, nguon: r.nguon ?? null,
        }
        const them = (h: HanhDong, lyDo: string, s?: SoPhiDon | null, gianTen?: string | null, chuaHoi?: boolean) => kq.dong.push({
            id: ma, phiCu, thucNhanCu: tnCu, phiMoi: s ? s.phi : null, thucNhanMoi: s ? s.thucNhan : null, loai: s ? s.loai : null,
            hanhDong: h, lyDo, ...meta, gian: gianTen ?? null, ...(chuaHoi ? { chuaHoi: true } : {}),
        })
        if (Date.now() > o.han) { kq.deLai++; them('de-lai', 'hết giờ — lượt sau', null, null, true); return }
        const sn = ma.replace(/^SPE-/i, '').trim()
        const thuTu = [...gian].sort((a, b) => (a.id === r.kenhId ? -1 : 0) - (b.id === r.kenhId ? -1 : 0))
        let e: EscrowGon | null = null, gianThay: { id: string; ten: string } | null = null
        try {
            for (const g of thuTu) {
                kq.goi++
                e = await g.docEscrow(sn)
                if (e) { gianThay = g; break }
            }
        } catch (err: any) {
            kq.loi++
            if (!kq.loiDau) kq.loiDau = `${ma}: ${cheLoi(err)}`
            them('loi', cheLoi(err))
            return
        }
        if (!e || !gianThay) { kq.chuaCo++; them('chua-co', `không gian nào trả escrow (${thuTu.length} gian)`); return }
        const s = soCuoiEscrow(e)
        if (!s) { kq.chuaCo++; them('chua-co', 'escrow 0 — Shopee chưa có số', null, gianThay.ten); return }
        const khac = Math.abs(s.phi - phiCu) >= 1 || Math.abs(s.thucNhan - tnCu) >= 1
        try {
            if (o.apply) {
                const n = await sp.$executeRawUnsafe(SQL_GHI_DA_DON, ma, s.phi, s.thucNhan, gianThay.id, r.platformFee, r.netRevenue)
                if (!n) { kq.deLai++; them('de-lai', 'dòng vừa bị đường khác đổi — lượt sau', s, gianThay.ten); return }
            }
        } catch (err: any) {
            kq.loi++
            if (!kq.loiDau) kq.loiDau = `ghi ${ma}: ${cheLoi(err)}`
            them('loi', `ghi: ${cheLoi(err)}`, s, gianThay.ten)
            return
        }
        if (khac) kq.doi++; else kq.giong++
        if (s.loai === 'hoan-tien') kq.hoan++
        them(khac ? 'doi' : 'giong',
            s.loai === 'thuong'
                ? (khac ? (r.nguon === 'chep-truoc-xoa' ? 'số chép từ đơn đọc lúc đang giao (còn cộng ship khách trả / chưa trừ phí bảo vệ) — Shopee nay báo số cuối' : 'Shopee nay báo số khác') : 'như cũ')
                : s.lyDo,
            s, gianThay.ten)
    }
    const chay = o.chayDongThoi || (async (ds: any[], f: (x: any) => Promise<void>) => { for (const x of ds) await f(x) })
    await chay(rows || [], lam, o.songSong ?? 2)
    // dòng đẩy vào theo thứ tự xong việc — xếp lại theo con trỏ trước khi tính con trỏ / in
    const thuTuMa = new Map((rows || []).map((r, i) => [String(r.orderNumber), i]))
    kq.dong.sort((a, b) => (thuTuMa.get(a.id) ?? 0) - (thuTuMa.get(b.id) ?? 0))
    Object.assign(kq, conTro((rows || []).map(r => ({ ...r, id: String(r.orderNumber) })), kq.dong, r => String(r.orderNumber), o.gioiHan, sau))
    return kq
}
