/* ═══════════════════════════════════════════════════════════════════════════════
 *  SHOPEE PILOT — COMBO & QUÀ TẶNG (05/12/2026)
 *
 *  Chủ shop: «bán theo combo hoặc tặng gì đó». Ba kiểu chương trình Shopee, cùng khuôn KẾ HOẠCH (nháp) → THỰC THI của Pilot:
 *    - 'combo'     = Combo Khuyến Mãi (Bundle Deal): mua m món giảm p% / chỉ F đồng / giảm V đồng, tối đa 3 bậc;
 *    - 'addon'     = Mua Kèm Deal Sốc (món kèm giá P khi mua món chính) hoặc Quà Tặng (đơn món chính đủ S đồng ⇒ tặng q món);
 *    - 'combo-sua' = gỡ món / kết thúc / xoá một chương trình DO PILOT TẠO (rào bảo vệ — không tính trần ghi / ngày).
 *
 *  RÀO LỖ (máy chủ chặn, không dựa vào giao diện). Giá sàn TỪNG đơn vị (mặt hàng / phân loại) theo đúng chuỗi của đổi giá: giá vốn
 *  kho (giaVonHangLoat) + phí ngành (docMauPhiTheoNganh) + lãi riêng mã / nhóm (polCua) ⇒ tinhGiaDeXuat(...).giaSan. Lãi tuyến tính
 *  theo giá ⇒ cả ĐƠN đạt biên tối thiểu ⇔ tiền khách trả ≥ Σ giá sàn các món trong đơn, bất kể Shopee chia phần giảm cho từng món thế
 *  nào. Khách chọn món nào cũng được ⇒ soát TRƯỜNG HỢP XẤU NHẤT (m cái của món xấu nhất), ở MỌI bậc:
 *    - giảm p%       : gia·(1−p) ≥ san mọi đơn vị        ⇔  p ≤ 1 − max(san/gia)
 *    - đồng giá F    : F ≥ m·max(san)
 *    - giảm V đồng   : V ≤ m·min(gia − san)
 *    - mua kèm giá P : san ≤ P < gia (món kèm tự đứng được, không lấy lãi món chính bù)
 *    - quà tặng      : S·(biên xấu − biên tối thiểu) của món chính lãi mỏng nhất ≥ q·max(giá vốn quà)  ⇒  S tối thiểu
 *  Phí cố định / đơn và đóng gói tính cho TỪNG đơn vị (đơn nhiều món chỉ trả một lần) ⇒ rào dư an toàn, không thiếu.
 *  Giá đang bán đọc THẲNG Shopee (get_item_base_info; phân loại get_model_list) — bản lưu trong hệ thống có thể cũ.
 *  Món đang / sắp có chương trình khác (get_item_promotion) bị loại lúc lập VÀ lúc thực thi: chồng hai lần giảm là xuống dưới sàn.
 *  Phí chưa đủ tin ở giá hiệu lực (lyDoPhiChuaDuTin) ⇒ kế hoạch mang feeWarning: người duyệt được, MÁY không tự tạo.
 *
 *  THEO DÕI (mỗi chu kỳ khi policy.automation.combo.enabled): chương trình Pilot tạo còn hiệu lực được soát lại bằng giá / vốn / phí
 *  HIỆN TẠI — món xuống dưới sàn ⇒ kế hoạch 'combo-sua' (gỡ món; mọi món hỏng hoặc quà lỗ ⇒ kết thúc). Tự động ⇒ chạy luôn; Xem trước
 *  hoặc máy đang bị dừng (Trung tâm Pilot) ⇒ nháp chờ người. Chương trình chủ shop tự tạo trên Seller Center: máy KHÔNG đụng.
 *  TỰ LẬP (automation.combo.tuLap): mỗi chu kỳ lấy gợi ý tốt nhất (goiYCombo — chỉ đọc sổ) rồi lập kế hoạch bằng giá sống; Tự động +
 *  phí đủ tin + gian còn dưới TRAN_DEAL_PILOT_MOI_GIAN chương trình Pilot ⇒ tạo luôn trên Shopee, còn lại để nháp. Người huỷ một gợi ý
 *  ⇒ 14 ngày không gợi ý lại đúng gợi ý đó.
 *
 *  API Shopee: lib/shopeeKhuyenMaiApi — viết theo tài liệu, CHƯA đo trên gian thật: lần chạy thật đầu tiên đọc kỹ Nhật ký Pilot.
 * ═══════════════════════════════════════════════════════════════════════════════ */

import crypto from 'crypto'
import { ToolError } from './mcpTypes'
import { giaSongShopee, giaVonHangLoat, maDangKhuyenMai, LoiKhongRo, num, type GiaSongShopee } from './shopeeThaoTac'
import { docMauPhiTheoNganh } from './shopeeTuQuan'
import { tinhGiaDeXuat, danhGiaGia, lyDoPhiChuaDuTin, lyDoChuaBietPhi, type MauPhi } from './giaShopee'
import { polCua, khoaListing, khoaPhanLoai } from './laiRiengPilot'
import {
    thamSoTinh, dichVuCuaLuot, keHoachMoi, canGian, docCauHinh, thucThi, laLoiTokenShopee, LoiTokenShopee,
    type NgCanh, type KeHoach, type ChinhSachPilot, type CauHinhPilot,
} from './shopeePilot'
import * as km from './shopeeKhuyenMaiApi'

// ─── Hằng ───────────────────────────────────────────────────────────────────────

export const TEN_TOI_DA = 25
/** Chương trình Pilot đang / sắp chạy tối đa mỗi gian — quá thì chu kỳ không tự lập thêm. */
export const TRAN_DEAL_PILOT_MOI_GIAN = 5
export const TRAN_MON_COMBO = 50
export const TRAN_MON_CHINH = 50
export const TRAN_MON_PHU = 20
/** Nháp combo do MÁY lập (khoá 'combo:') quá hạn này chưa duyệt ⇒ chu kỳ tự huỷ: giá / phí đã có thể đổi. */
export const HAN_NHAP_COMBO_MS = 3 * 86400_000
/** Người huỷ một gợi ý ⇒ không gợi ý lại trong chừng này. */
export const NHO_HUY_MS = 14 * 86400_000
/** Mức giảm % thấp nhất gợi ý — dưới mức này khách không thấy khác. */
export const PHAN_TRAM_TOI_THIEU = 3
/** Mỗi chu kỳ soát lại tối đa chừng này chương trình Pilot / gian (mỗi chương trình 2–3 lần đọc Shopee). */
export const TRAN_SOAT_MOI_CHU_KY = 10
/** Biên dư tối thiểu (trên biên tối thiểu) của món chính để gánh quà — mỏng hơn thì đơn tối thiểu cao vô lý. */
export const DU_BIEN_TOI_THIEU = 0.005
export const GIOI_HAN_MUA_MAC_DINH = 5
const TRAN_PHAN_LOAI_DOC = 30
const NGAY = 86400_000
const GIO = 3600_000
/** Shopee: combo bắt đầu sau "bây giờ"; mua kèm / quà tặng bắt đầu sau ít nhất 1 giờ — chừa biên cho độ trễ mạng. */
const SOM_COMBO_MS = 10 * 60_000
const SOM_MUA_KEM_MS = 65 * 60_000
const BUOC_CHI = 10_000
/** Nhìn lại kế hoạch combo bao xa để tìm chương trình còn hiệu lực (chương trình dài tối đa 180 ngày). */
const TRA_LUI_MS = 200 * NGAY
const MUC_GIAM_GOI_Y = [10, 8, 6, 5, 4, 3]

const vnd = (n: number) => `${Math.round(n).toLocaleString('vi-VN')}đ`
const pct = (r: number) => `${(Math.round(r * 1000) / 10).toLocaleString('vi-VN')}%`
const ngayVN = (ms = Date.now()) => new Date(ms + 7 * GIO).toISOString().slice(0, 10)
const gioVN = (ms: number) => {
    const d = new Date(ms + 7 * GIO), p = (n: number) => String(n).padStart(2, '0')
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())} ${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)}`
}
const loiNgan = (e: any, n = 200) => String(e?.message || e).slice(0, n)
const lenBuoc = (n: number, b: number) => Math.ceil(n / b - 1e-9) * b
const xuongBuoc = (n: number, b: number) => Math.floor(n / b + 1e-9) * b
const gon = (n: number) => (n >= 1000 && n % 1000 === 0 ? `${(n / 1000).toLocaleString('vi-VN')}k` : vnd(n))
const dsMa = (x: any): string[] => [...new Set((Array.isArray(x) ? x : []).map((v: any) => String(v?.itemId ?? v ?? '').trim()))].filter(v => Number(v) > 0)

// ─── Kiểu ───────────────────────────────────────────────────────────────────────

export type LoaiChuongTrinh = 'combo' | 'mua-kem' | 'qua-tang'
export type NguonGoiY = 'mua-nhieu' | 'mua-cung' | 'cung-nhom' | 'combo-kengi' | 'hang-cham' | 'mua-kem' | 'nguoi'

/** Một đơn vị giá: món không phân loại = 1 đơn vị; có phân loại = mỗi phân loại 1 đơn vị (combo áp cả mặt hàng ⇒ rào theo phân
 *  loại XẤU nhất). */
export interface DonViGia {
    itemId: string
    modelId: string | null
    ten: string
    gia: number
    san: number
    giaVon: number
    /** biên lãi ở giá đang bán khi đơn đi qua affiliate (trường hợp xấu nhất), 0..1 */
    bienXau: number
    /** biên tối thiểu của chính đơn vị (lãi riêng mã / nhóm), 0..1 */
    bienToiThieu: number
    mauPhi?: MauPhi
}

export interface MonGia {
    itemId: string
    ten: string
    sku: string | null
    coPhanLoai: boolean
    donVi: DonViGia[]
    /** có = món bị loại, vì sao */
    lyDo?: string
    /** tồn trên listing trong hệ thống (null = không có listing) */
    ton: number | null
}

// ─── Quy tắc combo ──────────────────────────────────────────────────────────────

const cacBac = (q: km.QuyTacCombo): km.BacCombo[] => [q, ...(q.bacThem || [])]

/** Mô tả MỘT bậc cho người đọc. */
export function moTaBac(q: km.QuyTacCombo, b: km.BacCombo): string {
    if (q.loai === 'phan-tram') return `mua ${b.soMon} giảm ${b.phanTram}%`
    if (q.loai === 'dong-gia') return `mua ${b.soMon} chỉ ${vnd(b.giaCombo || 0)}`
    return `mua ${b.soMon} giảm ${vnd(b.giamTien || 0)}`
}
export const moTaQuyTac = (q: km.QuyTacCombo) => cacBac(q).map(b => moTaBac(q, b)).join(', ')

function tenMacDinhCombo(q: km.QuyTacCombo): string {
    const b = q as km.BacCombo
    const s = q.loai === 'phan-tram' ? `Mua ${b.soMon} giảm ${b.phanTram}%`
        : q.loai === 'dong-gia' ? `Mua ${b.soMon} chỉ ${gon(b.giaCombo || 0)}` : `Mua ${b.soMon} giảm ${gon(b.giamTien || 0)}`
    return s.slice(0, TEN_TOI_DA)
}

/** Tên chương trình: người đặt (cắt 25 ký tự — giới hạn Shopee) hoặc tên mặc định. */
function tenChuongTrinh(ten: any, macDinh: string): string {
    const t = String(ten ?? '').replace(/\s+/g, ' ').trim()
    // cắt rồi mới trim: cắt đúng chỗ dấu cách ⇒ tên dư dấu cách cuối ("Mua giá treo, thêm muỗng ")
    return (t || macDinh).slice(0, TEN_TOI_DA).trim()
}

/** Quy tắc combo người / giao diện gửi lên ⇒ dạng chuẩn; sai ⇒ ToolError nói rõ chỗ sai. */
export function chuanHoaQuyTac(x: any): km.QuyTacCombo {
    const loai = String(x?.loai || '') as km.LoaiQuyTac
    if (!['dong-gia', 'phan-tram', 'giam-tien'].includes(loai)) throw new ToolError('Kiểu combo phải là «giảm %», «đồng giá» hoặc «giảm tiền».')
    const bac = (b: any, i: number): km.BacCombo => {
        const soMon = Math.floor(num(b?.soMon, 0))
        if (!(soMon >= 2 && soMon <= 100)) throw new ToolError(`Bậc ${i + 1}: số món phải từ 2 đến 100.`)
        if (loai === 'phan-tram') {
            const p = Math.floor(num(b?.phanTram, 0))
            if (!(p >= 1 && p <= 99)) throw new ToolError(`Bậc ${i + 1}: mức giảm phải từ 1% đến 99%.`)
            return { soMon, phanTram: p }
        }
        if (loai === 'dong-gia') {
            const g = Math.round(num(b?.giaCombo, 0))
            if (!(g > 0)) throw new ToolError(`Bậc ${i + 1}: giá combo không hợp lệ.`)
            return { soMon, giaCombo: g }
        }
        const v = Math.round(num(b?.giamTien, 0))
        if (!(v > 0)) throw new ToolError(`Bậc ${i + 1}: số tiền giảm không hợp lệ.`)
        return { soMon, giamTien: v }
    }
    const dau = bac(x, 0)
    const them = (Array.isArray(x?.bacThem) ? x.bacThem : []).map((b: any, i: number) => bac(b, i + 1))
    if (them.length > 2) throw new ToolError('Combo Shopee có tối đa 3 bậc (1 bậc chính + 2 bậc thêm).')
    const tatCa = [dau, ...them]
    for (let i = 1; i < tatCa.length; i++) {
        const a = tatCa[i - 1], b = tatCa[i]
        if (!(b.soMon > a.soMon)) throw new ToolError(`Bậc ${i + 1} phải nhiều món hơn bậc ${i}.`)
        if (loai === 'phan-tram' && !(b.phanTram! > a.phanTram!)) throw new ToolError(`Bậc ${i + 1} phải giảm % sâu hơn bậc ${i}.`)
        if (loai === 'giam-tien' && !(b.giamTien! > a.giamTien!)) throw new ToolError(`Bậc ${i + 1} phải giảm nhiều tiền hơn bậc ${i}.`)
        if (loai === 'dong-gia' && !(b.giaCombo! / b.soMon < a.giaCombo! / a.soMon)) throw new ToolError(`Bậc ${i + 1} phải rẻ hơn mỗi món so với bậc ${i}.`)
    }
    return { loai, ...dau, ...(them.length ? { bacThem: them } : {}) }
}

/** Giá mỗi món XẤU NHẤT của một đơn vị ở một bậc (xem đầu file). */
export function giaHieuLuc(q: km.QuyTacCombo, b: km.BacCombo, dv: { gia: number }): number {
    if (q.loai === 'phan-tram') return dv.gia * (1 - (b.phanTram || 0) / 100)
    if (q.loai === 'dong-gia') return (b.giaCombo || 0) / b.soMon
    return dv.gia - (b.giamTien || 0) / b.soMon
}

export interface MucAnToan { phanTramMax: number; giaComboMin: number; giamTienMax: number }

export interface KetQuaSoatCombo {
    hopLe: boolean
    /** món có đơn vị xuống dưới giá sàn ở ít nhất một bậc */
    vuot: { itemId: string; ten: string; lyDo: string }[]
    canhBao: string[]
    /** mức an toàn của bậc ĐẦU cho MỌI đơn vị đưa vào — null khi không có đơn vị */
    anToan: MucAnToan | null
}

/**
 * RÀO LỖ COMBO — hàm thuần. Mọi bậc, mọi đơn vị, trường hợp xấu nhất. Món có MỘT đơn vị (phân loại) dưới sàn ở MỘT bậc là trượt
 * cả món (combo Shopee áp cho cả mặt hàng, không chọn được phân loại).
 */
export function soatCombo(q: km.QuyTacCombo, donVi: DonViGia[], buoc = 1000): KetQuaSoatCombo {
    const vuot = new Map<string, { itemId: string; ten: string; lyDo: string }>()
    const canhBao: string[] = []
    for (const b of cacBac(q)) {
        for (const dv of donVi) {
            if (vuot.has(dv.itemId)) continue
            const g = giaHieuLuc(q, b, dv)
            if (g + 1e-6 < dv.san) vuot.set(dv.itemId, { itemId: dv.itemId, ten: dv.ten, lyDo: `${moTaBac(q, b)} ⇒ ${dv.ten} còn ${vnd(g)}/món, dưới giá sàn ${vnd(dv.san)}` })
        }
    }
    let anToan: MucAnToan | null = null
    if (donVi.length) {
        const m = q.soMon
        anToan = {
            phanTramMax: Math.max(0, Math.floor((1 - Math.max(...donVi.map(d => d.san / d.gia))) * 100 + 1e-9)),
            giaComboMin: lenBuoc(m * Math.max(...donVi.map(d => d.san)), buoc),
            giamTienMax: Math.max(0, xuongBuoc(m * Math.min(...donVi.map(d => d.gia - d.san)), buoc)),
        }
    }
    const giu = donVi.filter(d => !vuot.has(d.itemId))
    if (giu.length) {
        if (q.loai === 'dong-gia') {
            const re = Math.min(...giu.map(d => d.gia))
            const b = cacBac(q).find(b => (b.giaCombo || 0) >= b.soMon * re)
            if (b) canhBao.push(`«${moTaBac(q, b)}» không rẻ hơn mua lẻ ${b.soMon} món rẻ nhất (${vnd(re)}/món) — khách chọn món rẻ sẽ không thấy giảm.`)
        }
        if (q.loai === 'phan-tram' && (q.phanTram || 0) < PHAN_TRAM_TOI_THIEU) canhBao.push(`Giảm ${q.phanTram}% khá nhẹ — khó kéo khách mua thêm món.`)
    }
    return { hopLe: giu.length > 0 && vuot.size === 0, vuot: [...vuot.values()], canhBao, anToan }
}

/** Câu "mức an toàn" cho người đọc. */
export function cauAnToan(q: km.QuyTacCombo, a: MucAnToan): string {
    if (q.loai === 'phan-tram') return a.phanTramMax >= 1 ? `với các món này giảm tối đa ${a.phanTramMax}% vẫn giữ giá sàn` : 'các món này không còn chỗ giảm (giá đang bán sát giá sàn)'
    if (q.loai === 'dong-gia') return `giá combo ${q.soMon} món phải từ ${vnd(a.giaComboMin)} trở lên`
    return a.giamTienMax > 0 ? `combo ${q.soMon} món giảm tối đa ${vnd(a.giamTienMax)}` : 'các món này không còn chỗ giảm (giá đang bán sát giá sàn)'
}

export interface KetQuaSoatQua {
    hopLe: boolean
    lyDo: string | null
    /** đơn tối thiểu cần để món chính lãi mỏng nhất vẫn gánh được quà (đã làm tròn lên 10.000đ) */
    chiToiThieuCan: number | null
    duMin: number | null
    monYeu: string | null
}

/** RÀO LỖ QUÀ TẶNG — hàm thuần (xem đầu file). */
export function soatQuaTang(o: { monChinh: DonViGia[]; qua: Pick<DonViGia, 'giaVon' | 'ten'>[]; soQua: number; chiToiThieu: number }): KetQuaSoatQua {
    const rong = { chiToiThieuCan: null, duMin: null, monYeu: null }
    if (!o.monChinh.length) return { hopLe: false, lyDo: 'Chưa có món chính nào soát được giá sàn.', ...rong }
    if (!o.qua.length) return { hopLe: false, lyDo: 'Chưa có món quà nào soát được giá vốn.', ...rong }
    if (o.qua.some(q => !(q.giaVon > 0))) return { hopLe: false, lyDo: 'Món quà thiếu giá vốn — không biết tặng tốn bao nhiêu.', ...rong }
    let yeu = o.monChinh[0]
    for (const d of o.monChinh) if (d.bienXau - d.bienToiThieu < yeu.bienXau - yeu.bienToiThieu) yeu = d
    const du = yeu.bienXau - yeu.bienToiThieu
    const vonQua = Math.max(...o.qua.map(q => q.giaVon)) * Math.max(1, Math.floor(o.soQua) || 1)
    if (!(du > DU_BIEN_TOI_THIEU)) {
        return { hopLe: false, lyDo: `«${yeu.ten}» đang lãi ${pct(yeu.bienXau)} (đơn qua affiliate) — chỉ hơn biên tối thiểu ${pct(Math.max(0, du))}, không gánh được quà.`, chiToiThieuCan: null, duMin: du, monYeu: yeu.ten }
    }
    const can = lenBuoc(vonQua / du, BUOC_CHI)
    if (!(o.chiToiThieu >= can)) {
        return {
            hopLe: false, chiToiThieuCan: can, duMin: du, monYeu: yeu.ten,
            lyDo: `Đơn từ ${vnd(o.chiToiThieu)} chưa gánh nổi quà ${vnd(vonQua)} (món chính lãi mỏng nhất «${yeu.ten}» chỉ dư ${pct(du)} trên biên tối thiểu) — cần đơn từ ${vnd(can)}.`,
        }
    }
    return { hopLe: true, lyDo: null, chiToiThieuCan: can, duMin: du, monYeu: yeu.ten }
}

/** RÀO LỖ MUA KÈM — món kèm tự giữ giá sàn, và phải rẻ hơn giá đang bán (không thì chẳng là deal). null = được. */
export function soatMuaKem(dv: Pick<DonViGia, 'ten' | 'gia' | 'san'>, giaKem: number): string | null {
    if (!(giaKem > 0)) return `${dv.ten}: giá mua kèm không hợp lệ`
    if (giaKem + 1e-6 < dv.san) return `${dv.ten}: giá mua kèm ${vnd(giaKem)} dưới giá sàn ${vnd(dv.san)}`
    if (!(giaKem < dv.gia)) return `${dv.ten}: giá mua kèm ${vnd(giaKem)} không rẻ hơn giá đang bán ${vnd(dv.gia)}`
    return null
}

/** Giá mua kèm đề xuất: giảm ~15% nhưng không dưới giá sàn; null = không còn chỗ giảm. */
export function giaMuaKemDeXuat(dv: Pick<DonViGia, 'gia' | 'san'>, buoc: number): number | null {
    const b = buoc > 0 ? buoc : 1000
    const p = Math.max(lenBuoc(dv.san, b), Math.round((dv.gia * 0.85) / b) * b)
    return p < dv.gia ? p : null
}

// ─── Đọc giá / vốn / phí của các món ────────────────────────────────────────────

/**
 * Giá đang bán (đọc THẲNG Shopee), giá vốn, giá sàn từng đơn vị của các mã Shopee. `soatKm` = loại món đang / sắp có chương trình
 * khác (get_item_promotion) — đọc hỏng: máy (`tuDong`) ⇒ NÉM, người ⇒ cảnh báo. Đọc giá hỏng ⇒ NÉM (không soát được gì).
 */
async function docMonGia(ctx: NgCanh, ch: any, pol: ChinhSachPilot, svc: any, itemIds: (string | number)[], o: { soatKm?: boolean; tuDong?: boolean } = {}): Promise<{ mon: Map<string, MonGia>; canhBao: string[] }> {
    const ids = dsMa(itemIds)
    const mon = new Map<string, MonGia>()
    const canhBao: string[] = []
    if (!ids.length) return { mon, canhBao }
    const ds: any[] = (await ctx.prisma.onlineProduct.findMany({ where: { channelId: ch.id, platformProductId: { in: ids } } }).catch(() => [])) || []
    const theoMa = new Map<string, any>(ds.map(l => [String(l.platformProductId), l]))
    let song: Map<string, GiaSongShopee>
    try { song = await giaSongShopee(svc, ids) } catch (e: any) {
        if (laLoiTokenShopee(e)) throw e
        throw new ToolError(`Không đọc được giá đang để trên Shopee (${loiNgan(e, 160)}) — không soát được giá sàn, không làm gì.`)
    }
    let dangKm: Map<string, string> | null = null
    if (o.soatKm) {
        try { dangKm = await maDangKhuyenMai(svc, ids) } catch (e: any) {
            if (laLoiTokenShopee(e)) throw e
            if (o.tuDong) throw new ToolError(`Không đọc được lịch khuyến mãi của các mã (${loiNgan(e, 120)}) — máy không tạo chương trình khi chưa biết mã nào đang có chương trình khác.`)
            canhBao.push(`Chưa kiểm được chương trình khác trên các mã (${loiNgan(e, 120)}) — xem Seller Center trước khi duyệt: món đang giảm giá mà vào thêm combo / quà là giảm chồng hai lần.`)
        }
    }
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    const von = await giaVonHangLoat(ctx.prisma, ids.map(id => { const l = theoMa.get(id); return { id, localProductId: l?.localProductId ?? null, sku: l?.sku ?? null } }))
    let soPhanLoai = 0
    for (const id of ids) {
        const l = theoMa.get(id), s = song.get(id), v = von.get(id)
        const m: MonGia = { itemId: id, ten: String(l?.name || v?.ten || id).slice(0, 120), sku: l?.sku || v?.sku || null, coPhanLoai: !!s?.coPhanLoai, donVi: [], ton: l ? Number(l.stock) || 0 : null }
        mon.set(id, m)
        if (!s) { m.lyDo = 'Shopee không trả thông tin sản phẩm (đã xoá / bị khoá?)'; continue }
        if (s.trangThai && s.trangThai !== 'NORMAL') { m.lyDo = `đang ở trạng thái ${s.trangThai} trên Shopee`; continue }
        const loaiKm = dangKm?.get(id)
        if (loaiKm) { m.lyDo = `đang có ${loaiKm} — thêm combo / quà là giảm chồng`; continue }
        const mauPhi = bang.chon(s.nganh || l?.categoryId)
        if (mauPhi.chuaBiet) { m.lyDo = lyDoChuaBietPhi(mauPhi.soDon, ch.name); continue }
        const tinh = (gia: number, giaVon: number, polI: ChinhSachPilot, tenDv: string, modelId: string | null): DonViGia | string => {
            if (!(gia > 0)) return `${tenDv}: không đọc được giá đang bán`
            if (!(giaVon > 0)) return `${tenDv}: chưa có giá vốn trong kho — không biết lãi / lỗ`
            const ts = thamSoTinh(polI, giaVon, mauPhi)
            const kq = tinhGiaDeXuat(ts)
            if (!(kq.giaSan > 0)) return `${tenDv}: ${kq.lyDo || 'không tính được giá sàn'}`
            return { itemId: id, modelId, ten: tenDv, gia, san: kq.giaSan, giaVon, bienXau: danhGiaGia(gia, ts, true).bienPct / 100, bienToiThieu: polI.minMarginRate, mauPhi }
        }
        if (s.coPhanLoai) {
            if (++soPhanLoai > TRAN_PHAN_LOAI_DOC) { m.lyDo = `quá ${TRAN_PHAN_LOAI_DOC} mặt hàng có phân loại trong một lần soát — tách bớt`; continue }
            let models: any[] = []
            try { models = (await svc.getModelList(Number(id))) || [] } catch (e: any) {
                if (laLoiTokenShopee(e)) throw e
                m.lyDo = `không đọc được phân loại (${loiNgan(e, 120)})`; continue
            }
            if (!models.length) { m.lyDo = 'không đọc được phân loại'; continue }
            const vonMd = await giaVonHangLoat(ctx.prisma, models.map(md => ({ id: String(md.model_id), sku: md.sku || null })))
            const loi: string[] = []
            for (const md of models) {
                const vm = vonMd.get(String(md.model_id))
                const r = tinh(Number(md.giaHienTai) || 0, vm?.giaVon || 0, polCua(pol, khoaPhanLoai(md.sku, vm, l, v)), `${m.ten} · ${md.name || md.sku || md.model_id}`, String(md.model_id))
                if (typeof r === 'string') loi.push(r); else m.donVi.push(r)
            }
            if (loi.length) { m.lyDo = `${loi.slice(0, 3).join('; ')}${loi.length > 3 ? ` (+${loi.length - 3} phân loại)` : ''}`; m.donVi = [] }
        } else {
            const r = tinh(s.giaBan || s.giaGoc, v?.giaVon || 0, polCua(pol, khoaListing(l, v)), m.ten, null)
            if (typeof r === 'string') m.lyDo = r.startsWith(`${m.ten}: `) ? r.slice(m.ten.length + 2) : r
            else m.donVi.push(r)
        }
    }
    return { mon, canhBao }
}

/** Một đơn vị tính từ SỔ (không đọc Shopee) ở giá `gia` — cho soát giá mới với chương trình đang chạy. null = thiếu vốn / phí. */
async function donViTuSo(ctx: NgCanh, ch: any, pol: ChinhSachPilot, itemId: string, gia: number): Promise<DonViGia | null> {
    const l = await ctx.prisma.onlineProduct.findFirst({ where: { channelId: ch.id, platformProductId: itemId } }).catch(() => null)
    const v = (await giaVonHangLoat(ctx.prisma, [{ id: itemId, localProductId: l?.localProductId ?? null, sku: l?.sku ?? null }])).get(itemId)
    if (!v || !(v.giaVon > 0)) return null
    const mauPhi = (await docMauPhiTheoNganh(ctx.prisma, ch)).chon(l?.categoryId)
    if (mauPhi.chuaBiet) return null
    const polI = polCua(pol, khoaListing(l, v))
    const ts = thamSoTinh(polI, v.giaVon, mauPhi)
    const kq = tinhGiaDeXuat(ts)
    if (!(kq.giaSan > 0)) return null
    return { itemId, modelId: null, ten: String(l?.name || itemId), gia, san: kq.giaSan, giaVon: v.giaVon, bienXau: danhGiaGia(gia, ts, true).bienPct / 100, bienToiThieu: polI.minMarginRate, mauPhi }
}

/** Món còn soát được ⇒ tách món đạt / món bị loại (kèm lý do) theo quy tắc combo. */
function locCombo(q: km.QuyTacCombo, mon: MonGia[], buoc: number) {
    const boQua: { itemId: string; ten: string; lyDo: string }[] = mon.filter(m => m.lyDo || !m.donVi.length).map(m => ({ itemId: m.itemId, ten: m.ten, lyDo: m.lyDo || 'không có đơn vị giá' }))
    const conLai = mon.filter(m => !m.lyDo && m.donVi.length)
    const s = soatCombo(q, conLai.flatMap(m => m.donVi), buoc)
    const vuot = new Set(s.vuot.map(v => v.itemId))
    for (const v of s.vuot) boQua.push({ itemId: v.itemId, ten: conLai.find(m => m.itemId === v.itemId)?.ten || v.ten, lyDo: v.lyDo })
    return { giu: conLai.filter(m => !vuot.has(m.itemId)), boQua, canhBao: s.canhBao, anToan: s.anToan }
}

/** Phí sàn chưa đủ tin ở giá hiệu lực SÂU NHẤT của combo ⇒ lý do (máy không tự tạo). */
function phiChuaTinCombo(q: km.QuyTacCombo, giu: MonGia[]): string | null {
    for (const m of giu) {
        for (const dv of m.donVi) {
            if (!dv.mauPhi) continue
            const gia = Math.min(...cacBac(q).map(b => giaHieuLuc(q, b, dv)))
            const r = lyDoPhiChuaDuTin(gia, dv.mauPhi, dv.bienToiThieu * 100)
            if (r) return `${dv.ten}: ${r}`
        }
    }
    return null
}

function phiChuaTinO(ds: { dv: DonViGia; gia: number }[]): string | null {
    for (const { dv, gia } of ds) {
        if (!dv.mauPhi) continue
        const r = lyDoPhiChuaDuTin(gia, dv.mauPhi, dv.bienToiThieu * 100)
        if (r) return `${dv.ten}: ${r}`
    }
    return null
}

/** Dạng gọn của một món để lưu vào kế hoạch / hiện ở giao diện. */
function tomTatMon(m: MonGia) {
    const dv = m.donVi
    return {
        itemId: m.itemId, ten: m.ten, sku: m.sku, coPhanLoai: m.coPhanLoai,
        gia: dv.length ? Math.min(...dv.map(d => d.gia)) : null,
        giaMax: dv.length ? Math.max(...dv.map(d => d.gia)) : null,
        san: dv.length ? Math.max(...dv.map(d => d.san)) : null,
        giaVon: dv.length ? Math.max(...dv.map(d => d.giaVon)) : null,
        bien: dv.length ? Math.min(...dv.map(d => d.bienXau)) : null,
        ...(dv.length > 1 ? { soPhanLoai: dv.length } : {}),
    }
}

// ─── Khung giờ ──────────────────────────────────────────────────────────────────

/** Khung giờ lúc LẬP: mặc định bắt đầu sau 2 giờ, dài min(14 ngày, trần chính sách); bắt đầu sớm quá ⇒ dời tới mốc sớm nhất. */
export function khungGio(loai: LoaiChuongTrinh, bd: any, kt: any, pol: Pick<ChinhSachPilot, 'maxComboDays'>, now = Date.now()) {
    const som = now + (loai === 'combo' ? SOM_COMBO_MS : SOM_MUA_KEM_MS)
    let batDau = Number(bd) > 0 ? Number(bd) : now + 2 * GIO
    if (batDau < som) batDau = som
    batDau = Math.ceil(batDau / (5 * 60_000)) * 5 * 60_000
    const toiDa = Math.max(1, Number(pol.maxComboDays) || 30) * NGAY
    const ketThuc = Number(kt) > 0 ? Number(kt) : batDau + Math.min(14 * NGAY, toiDa)
    if (ketThuc - batDau < GIO) throw new ToolError('Chương trình phải dài ít nhất 1 giờ (tính từ lúc bắt đầu sớm nhất được).')
    if (ketThuc - batDau > toiDa + 60_000) throw new ToolError(`Chương trình dài quá ${pol.maxComboDays} ngày theo chính sách — rút ngắn hoặc nâng «Combo / quà tặng dài tối đa» ở Sửa chính sách.`)
    return { batDau, ketThuc }
}

/** Khung giờ lúc THỰC THI: kế hoạch lập từ trước ⇒ bắt đầu dời tới mốc sớm nhất, giữ nguyên lúc kết thúc; còn dưới 1 giờ ⇒ hỏng. */
function khungThucThi(loai: 'combo' | 'addon', bd: any, kt: any, now = Date.now()) {
    const batDau = Math.max(Number(bd) || 0, now + (loai === 'combo' ? SOM_COMBO_MS : SOM_MUA_KEM_MS))
    const ketThuc = Number(kt) || 0
    if (ketThuc - batDau < GIO) throw new ToolError(`Khung giờ của kế hoạch đã qua (kết thúc ${ketThuc ? gioVN(ketThuc) : '?'}) — lập lại kế hoạch với ngày mới.`)
    return { batDau, ketThuc }
}

// ─── Lập kế hoạch ───────────────────────────────────────────────────────────────

export interface DauVaoCombo {
    channelId?: string | null
    loai: LoaiChuongTrinh
    ten?: string | null
    batDau?: number | null
    ketThuc?: number | null
    /** combo */
    quyTac?: any
    mon?: (string | number)[]
    /** mua kèm / quà tặng */
    monChinh?: (string | number)[]
    monPhu?: { itemId: string | number; gia?: number | null; gioiHan?: number | null }[]
    chiToiThieu?: number | null
    soQua?: number | null
    gioiHanMua?: number | null
    nguon?: NguonGoiY | null
    lyDo?: string | null
    /** gợi ý gốc (goiYCombo) — người huỷ ⇒ chu kỳ 14 ngày không gợi ý lại */
    goiYId?: string | null
    idempotencyKey?: string | null
    /** MÁY lập (chu kỳ tự lập) — đọc lịch khuyến mãi hỏng thì từ chối thay vì cảnh báo */
    tuDong?: boolean
}

const kepSo = (v: any, min: number, max: number): number | null => {
    const n = Math.floor(num(v, NaN))
    return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : null
}

/** Lập kế hoạch combo / mua kèm / quà tặng (nháp) — giá đọc SỐNG trên Shopee, rào lỗ từng món. Món không đạt bị bỏ (nói lý do);
 *  không còn món nào ⇒ ToolError kèm mức an toàn. */
export async function lapKeHoachCombo(ctx: NgCanh, b: DauVaoCombo): Promise<KeHoach> {
    if (b.idempotencyKey) { const cu = await ctx.kho.timKeHoachTheoKhoa(b.idempotencyKey); if (cu) return cu }
    const { cfg, ch } = await canGian(b.channelId ? { ...ctx, kenhId: String(b.channelId) } : ctx)
    const pol = cfg.policy
    const loai = b.loai
    if (!['combo', 'mua-kem', 'qua-tang'].includes(loai)) throw new ToolError('Loại chương trình phải là combo, mua kèm hoặc quà tặng.')
    const { batDau, ketThuc } = khungGio(loai, b.batDau, b.ketThuc, pol)
    const svc = await dichVuCuaLuot(ctx, ch)
    if (svc?.loiLamMoiToken) throw new LoiTokenShopee(svc.loiLamMoiToken, ch.name)
    const goc = {
        channelId: ch.id, channelName: ch.name, loai, batDau, ketThuc, nguon: b.nguon || 'nguoi',
        ...(b.lyDo ? { lyDo: String(b.lyDo).slice(0, 300) } : {}), ...(b.goiYId ? { goiYId: String(b.goiYId).slice(0, 200) } : {}),
    }
    const nhac = (ds: string[]) => (ds.length ? { warning: ds.join(' · ').slice(0, 800) } : {})

    if (loai === 'combo') {
        const q = chuanHoaQuyTac(b.quyTac)
        const ids = dsMa(b.mon).slice(0, TRAN_MON_COMBO)
        if (!ids.length) throw new ToolError('Chọn ít nhất một sản phẩm cho combo.')
        const { mon, canhBao } = await docMonGia(ctx, ch, pol, svc, ids, { soatKm: true, tuDong: b.tuDong })
        const kq = locCombo(q, ids.map(id => mon.get(id)!).filter(Boolean), pol.priceStep)
        if (!kq.giu.length) {
            throw new ToolError(`Không món nào vào combo được: ${kq.boQua.map(x => `${x.ten} — ${x.lyDo}`).join('; ').slice(0, 600)}${kq.anToan ? ` (${cauAnToan(q, kq.anToan)})` : ''}.`)
        }
        const fee = phiChuaTinCombo(q, kq.giu)
        return ctx.kho.taoKeHoach(keHoachMoi('combo', {
            ...goc, ten: tenChuongTrinh(b.ten, tenMacDinhCombo(q)), quyTac: q,
            gioiHanMua: kepSo(b.gioiHanMua, 1, 100) ?? GIOI_HAN_MUA_MAC_DINH,
            mon: kq.giu.map(tomTatMon), ...(kq.boQua.length ? { boQua: kq.boQua } : {}),
            ...(kq.anToan ? { anToan: kq.anToan } : {}),
            ...(fee ? { feeWarning: fee } : {}), ...nhac([...canhBao, ...kq.canhBao]),
        }, b.idempotencyKey || null, ctx.nguoi))
    }

    const r = await soatMuaKemQua(ctx, ch, pol, svc, {
        loai, chinh: dsMa(b.monChinh).slice(0, TRAN_MON_CHINH),
        phu: (Array.isArray(b.monPhu) ? b.monPhu : []).slice(0, TRAN_MON_PHU).map(p => ({ itemId: String(p?.itemId ?? ''), giaKem: p?.gia ?? null, gioiHan: p?.gioiHan ?? null })),
        soQua: b.soQua, chiToiThieu: b.chiToiThieu, tuDong: b.tuDong, choTuTinhChi: true,
    })
    const tenMd = loai === 'qua-tang' ? `Quà đơn từ ${gon(r.chiToiThieu || 0)}` : 'Mua kèm deal sốc'
    return ctx.kho.taoKeHoach(keHoachMoi('addon', {
        ...goc, ten: tenChuongTrinh(b.ten, tenMd), gioiHanMua: kepSo(b.gioiHanMua, 1, 100),
        monChinh: r.chinh.map(tomTatMon), monPhu: r.phu.map(p => ({ ...tomTatMon(p.mon), ...(p.giaKem != null ? { giaKem: p.giaKem } : {}), ...(p.gioiHan ? { gioiHan: p.gioiHan } : {}) })),
        ...(loai === 'qua-tang' ? { chiToiThieu: r.chiToiThieu, soQua: r.soQua, chiToiThieuCan: r.chiToiThieuCan } : {}),
        ...(r.boQua.length ? { boQua: r.boQua } : {}), ...(r.fee ? { feeWarning: r.fee } : {}), ...nhac(r.canhBao),
    }, b.idempotencyKey || null, ctx.nguoi))
}

/**
 * Soát món chính + món kèm / quà (dùng chung lúc LẬP và lúc THỰC THI). Mua kèm: món chính chỉ cần đang bán (giá món chính không
 * đổi), món kèm qua soatMuaKem. Quà tặng: món chính phải soát được biên lãi (lãi của nó gánh quà), món quà phải có giá vốn + còn tồn.
 * Món kèm / quà có phân loại: bản này CHƯA hỗ trợ (Shopee đòi đúng model_id). `choTuTinhChi` (lúc lập) = đơn tối thiểu trống ⇒ tự tính;
 * lúc thực thi đơn tối thiểu là số đã duyệt — không đủ nữa ⇒ hỏng, không tự nâng.
 */
async function soatMuaKemQua(ctx: NgCanh, ch: any, pol: ChinhSachPilot, svc: any, o: {
    loai: 'mua-kem' | 'qua-tang'; chinh: string[]; phu: { itemId: string; giaKem: any; gioiHan: any }[]
    soQua?: any; chiToiThieu?: any; tuDong?: boolean; choTuTinhChi?: boolean
}) {
    if (!o.chinh.length) throw new ToolError('Chọn ít nhất một món chính.')
    const phuVao = o.phu.filter(p => Number(p.itemId) > 0)
    if (!phuVao.length) throw new ToolError(o.loai === 'qua-tang' ? 'Chọn ít nhất một món làm quà.' : 'Chọn ít nhất một món mua kèm.')
    const tatCa = [...new Set([...o.chinh, ...phuVao.map(p => p.itemId)])]
    const { mon, canhBao } = await docMonGia(ctx, ch, pol, svc, tatCa, { soatKm: true, tuDong: o.tuDong })
    const boQua: { itemId: string; ten: string; lyDo: string }[] = []
    const chinh: MonGia[] = []
    for (const id of o.chinh) {
        const m = mon.get(id)
        if (!m) continue
        if (m.lyDo || !m.donVi.length) { boQua.push({ itemId: id, ten: m.ten, lyDo: m.lyDo || 'không soát được giá' }); continue }
        if (o.loai === 'qua-tang') {
            const yeu = m.donVi.reduce((a, d) => (d.bienXau - d.bienToiThieu < a.bienXau - a.bienToiThieu ? d : a))
            if (!(yeu.bienXau - yeu.bienToiThieu > DU_BIEN_TOI_THIEU)) {
                boQua.push({ itemId: id, ten: m.ten, lyDo: `lãi ${pct(yeu.bienXau)} chỉ sát biên tối thiểu ${pct(yeu.bienToiThieu)} — không gánh được quà` }); continue
            }
        }
        chinh.push(m)
    }
    const phu: { mon: MonGia; dv: DonViGia; giaKem: number | null; gioiHan: number | null }[] = []
    const daCo = new Set<string>()
    for (const p of phuVao) {
        const m = mon.get(p.itemId)
        if (!m || daCo.has(p.itemId)) continue
        daCo.add(p.itemId)
        if (o.chinh.includes(p.itemId)) { boQua.push({ itemId: p.itemId, ten: m.ten, lyDo: 'vừa là món chính vừa là món kèm / quà' }); continue }
        if (m.coPhanLoai) { boQua.push({ itemId: p.itemId, ten: m.ten, lyDo: 'có phân loại — món kèm / quà có phân loại chưa hỗ trợ, chọn món không phân loại' }); continue }
        if (m.lyDo || !m.donVi.length) { boQua.push({ itemId: p.itemId, ten: m.ten, lyDo: m.lyDo || 'không soát được giá' }); continue }
        const dv = m.donVi[0]
        const gioiHan = kepSo(p.gioiHan, 1, 100)
        if (o.loai === 'qua-tang') {
            if (m.ton !== null && m.ton <= 0) { boQua.push({ itemId: p.itemId, ten: m.ten, lyDo: 'hết hàng — không làm quà được' }); continue }
            phu.push({ mon: m, dv, giaKem: null, gioiHan }); continue
        }
        const giaKem = Number(p.giaKem) > 0 ? Math.round(Number(p.giaKem)) : giaMuaKemDeXuat(dv, pol.priceStep)
        if (giaKem == null) { boQua.push({ itemId: p.itemId, ten: m.ten, lyDo: `không có giá mua kèm nào vừa từ giá sàn ${vnd(dv.san)} vừa rẻ hơn giá đang bán ${vnd(dv.gia)}` }); continue }
        const loi = soatMuaKem(dv, giaKem)
        if (loi) { boQua.push({ itemId: p.itemId, ten: m.ten, lyDo: loi.slice(m.ten.length + 2) || loi }); continue }
        phu.push({ mon: m, dv, giaKem, gioiHan })
    }
    const cauBo = boQua.length ? ` Bỏ: ${boQua.map(x => `${x.ten} — ${x.lyDo}`).join('; ').slice(0, 500)}.` : ''
    if (!chinh.length) throw new ToolError(`Không còn món chính nào đạt điều kiện.${cauBo}`)
    if (!phu.length) throw new ToolError(`Không còn món ${o.loai === 'qua-tang' ? 'quà' : 'kèm'} nào đạt điều kiện.${cauBo}`)
    let chiToiThieu: number | null = null, soQua: number | null = null, chiToiThieuCan: number | null = null
    let fee: string | null
    if (o.loai === 'qua-tang') {
        soQua = kepSo(o.soQua, 1, 50) ?? 1
        const s0 = soatQuaTang({ monChinh: chinh.flatMap(m => m.donVi), qua: phu.map(p => p.dv), soQua, chiToiThieu: 0 })
        if (s0.chiToiThieuCan == null) throw new ToolError(`${s0.lyDo}${cauBo}`)
        chiToiThieuCan = s0.chiToiThieuCan
        const nhap = Number(o.chiToiThieu) > 0 ? Math.round(Number(o.chiToiThieu)) : null
        chiToiThieu = nhap ?? (o.choTuTinhChi ? chiToiThieuCan : null)
        if (chiToiThieu == null || chiToiThieu < chiToiThieuCan) {
            throw new ToolError(`Đơn tối thiểu ${chiToiThieu != null ? vnd(chiToiThieu) : '(trống)'} chưa gánh nổi quà — cần từ ${vnd(chiToiThieuCan)} (món chính lãi mỏng nhất: «${s0.monYeu}»).${cauBo}`)
        }
        // món chính bán ở giá đang bán ⇒ phí phải đủ tin ở chính giá đó
        fee = phiChuaTinO(chinh.flatMap(m => m.donVi.map(dv => ({ dv, gia: dv.gia }))))
    } else {
        fee = phiChuaTinO(phu.map(p => ({ dv: p.dv, gia: p.giaKem! })))
    }
    return { chinh, phu, boQua, canhBao, fee, chiToiThieu, soQua, chiToiThieuCan }
}

/** Người lập kế hoạch GỠ MÓN / KẾT THÚC một chương trình do Pilot tạo (tab Combo & Quà tặng). */
export async function lapKeHoachSuaCombo(ctx: NgCanh, b: { planId: string; viec: 'go-mon' | 'ket-thuc'; mon?: (string | number)[]; lyDo?: string | null }): Promise<KeHoach> {
    const g = await ctx.kho.layKeHoach(String(b.planId || ''))
    if (!g || (g.kind !== 'combo' && g.kind !== 'addon')) throw new ToolError('Không thấy chương trình Pilot này — tải lại trang.')
    const dealId = Number(g.result?.dealId)
    if (!(dealId > 0) || !['succeeded', 'partial', 'uncertain'].includes(g.status)) throw new ToolError('Chương trình này chưa được tạo trên Shopee.')
    if (g.result?.daKetThuc) throw new ToolError('Chương trình này đã kết thúc.')
    await canGian(g.data?.channelId ? { ...ctx, kenhId: String(g.data.channelId) } : ctx)
    const viec = b.viec === 'go-mon' ? 'go-mon' : 'ket-thuc'
    let mon: { itemId: string; ten: string; lyDo: string }[] | undefined
    if (viec === 'go-mon') {
        if (g.kind === 'addon' && g.data?.loai === 'qua-tang') throw new ToolError('Chương trình quà tặng: gỡ món chưa hỗ trợ — kết thúc chương trình rồi lập lại.')
        const tenCua = new Map<string, string>([...(g.data?.mon || []), ...(g.data?.monPhu || [])].map((m: any) => [String(m.itemId), String(m.ten || m.itemId)]))
        mon = dsMa(b.mon).map(id => ({ itemId: id, ten: tenCua.get(id) || id, lyDo: 'người gỡ' }))
        if (!mon.length) throw new ToolError('Chọn món cần gỡ.')
    }
    const lyDo = String(b.lyDo || (viec === 'ket-thuc' ? 'người kết thúc' : 'người gỡ món')).slice(0, 300)
    return ctx.kho.taoKeHoach(keHoachMoi('combo-sua', {
        channelId: g.data?.channelId, channelName: g.data?.channelName, dealLoai: g.kind, loaiGoc: g.data?.loai, dealId, dealTen: g.data?.ten,
        planGoc: g.id, viec, ...(mon ? { mon } : {}), lyDo, batDau: g.result?.batDau ?? g.data?.batDau, ketThuc: g.result?.ketThuc ?? g.data?.ketThuc,
    }, null, ctx.nguoi))
}

// ─── Thực thi ───────────────────────────────────────────────────────────────────

/** Ghi sổ lỗi lệnh TẠO rồi ném đúng loại: không rõ ⇒ LoiKhongRo (kế hoạch 'uncertain', KHÔNG tạo lại); token ⇒ nguyên lỗi token. */
async function nemLoiTao(ctx: NgCanh, plan: KeHoach, action: string, ten: string, dau: Record<string, any>, e: any, tenCt: string): Promise<never> {
    const loi = loiNgan(e, 400)
    const khongRo = km.laKhongRoKm(e)
    await ctx.kho.ghiNhatKy({ action, status: khongRo ? 'uncertain' : 'failed', planId: plan.id, payload: { name: ten, ...dau }, response: { message: loi } })
    if (khongRo) throw new LoiKhongRo(`KHÔNG RÕ Shopee đã tạo ${tenCt} "${ten}" chưa (${loi.slice(0, 200)}) — kiểm tra Seller Center (Kênh Marketing) trước khi tạo lại.`)
    if (laLoiTokenShopee(e)) throw e
    throw new ToolError(loi)
}

/** Kế hoạch combo / mua kèm / quà / sửa ⇒ lệnh Shopee. Tự ghi sổ từng lệnh đã gửi (thucThi không ghi thêm). */
export async function thucThiCombo(ctx: NgCanh, plan: KeHoach, ch: any, pol: ChinhSachPilot, dau: Record<string, any> = {}, o: { tuDong?: boolean } = {}): Promise<{ status: string; result: any }> {
    const svc = await dichVuCuaLuot(ctx, ch)
    if (plan.kind === 'combo-sua') return suaChuongTrinh(ctx, plan, svc, dau)
    if (o.tuDong && plan.data?.feeWarning) throw new ToolError(`Máy không tự tạo chương trình khi phí sàn chưa đủ tin — chờ người duyệt. ${String(plan.data.feeWarning).slice(0, 300)}`)
    if (plan.kind === 'combo') return taoComboThat(ctx, plan, ch, pol, svc, dau, o)
    if (plan.kind === 'addon') return taoMuaKemThat(ctx, plan, ch, pol, svc, dau, o)
    throw new ToolError(`Loại kế hoạch lạ: ${plan.kind}`)
}

async function taoComboThat(ctx: NgCanh, plan: KeHoach, ch: any, pol: ChinhSachPilot, svc: any, dau: Record<string, any>, o: { tuDong?: boolean }): Promise<{ status: string; result: any }> {
    const d = plan.data || {}
    const q = chuanHoaQuyTac(d.quyTac)
    const ids = dsMa(d.mon)
    const { mon, canhBao } = await docMonGia(ctx, ch, pol, svc, ids, { soatKm: true, tuDong: o.tuDong })
    const kq = locCombo(q, ids.map(id => mon.get(id)!).filter(Boolean), pol.priceStep)
    const boQua = kq.boQua.length ? ` Bỏ ${kq.boQua.length} món không còn đủ điều kiện lúc thực thi (giá / vốn / phí / chương trình khác đã đổi): ${kq.boQua.map(x => `${x.ten} — ${x.lyDo}`).join('; ').slice(0, 500)}.` : ''
    if (!kq.giu.length) throw new ToolError(`Không còn món nào giữ được giá sàn lúc thực thi — không tạo combo.${boQua}`)
    if (o.tuDong) { const fee = phiChuaTinCombo(q, kq.giu); if (fee) throw new ToolError(`Máy không tự tạo combo khi phí sàn chưa đủ tin — chờ người duyệt. ${fee}`) }
    const { batDau, ketThuc } = khungThucThi('combo', d.batDau, d.ketThuc)
    const canh = [...canhBao, ...kq.canhBao]
    const ten = tenChuongTrinh(d.ten, tenMacDinhCombo(q))
    let dealId = 0
    try { dealId = await km.taoCombo(svc, { ten, batDau, ketThuc, quyTac: q, gioiHanMua: Number(d.gioiHanMua) || GIOI_HAN_MUA_MAC_DINH }) } catch (e: any) {
        await nemLoiTao(ctx, plan, 'combo', ten, dau, e, 'combo')
    }
    await ctx.kho.ghiNhatKy({ action: 'combo', status: 'succeeded', planId: plan.id, payload: { name: ten, bundle_deal_id: dealId, ...dau }, response: { bundle_deal_id: dealId } })
    const gui = kq.giu.map(m => m.itemId)
    const ghiSo = { name: ten, bundle_deal_id: dealId, items: gui.length, ...dau }
    const tenMa = (id: any) => mon.get(String(id))?.ten || String(id)
    const coBan = { dealId, loai: 'combo', ten, batDau, ketThuc, quyTac: q }
    let vao: string[] = [], loi: { itemId: number; lyDo: string }[] = [], khongRo: string | null = null
    try {
        const r = await km.themMonCombo(svc, dealId, gui)
        vao = r.vao.map(String); loi = r.loi
    } catch (e: any) {
        if (km.laKhongRoKm(e)) khongRo = loiNgan(e, 300)
        else loi = gui.map(id => ({ itemId: Number(id), lyDo: loiNgan(e) }))
    }
    if (khongRo !== null) {
        // KHÔNG RÕ ⇒ đọc lại combo; chưa đối soát được thì KHÔNG xoá (xoá lúc này có thể xoá luôn món Shopee vừa nhận)
        let co: Set<string> | null = null, loiDoc = ''
        try { co = new Set((await km.monCombo(svc, dealId)).filter(x => x.bat).map(x => String(x.itemId))) } catch (e: any) { loiDoc = loiNgan(e) }
        const dauCau = `Gửi ${gui.length} món vào combo "${ten}" (mã ${dealId}) KHÔNG RÕ kết quả (${khongRo.slice(0, 160)})`
        if (!co) {
            await ctx.kho.ghiNhatKy({ action: 'comboItems', status: 'uncertain', planId: plan.id, payload: ghiSo, response: { khongRo, loiDoiSoat: loiDoc } })
            return { status: 'uncertain', result: { ...coBan, message: `${dauCau}; đọc lại combo để đối soát cũng hỏng (${loiDoc}) — KHÔNG xoá combo. Kiểm trên Seller Center (Kênh Marketing → Combo Khuyến Mãi) món nào đã vào; đừng tạo lại.${boQua}` } }
        }
        vao = gui.filter(id => co!.has(id))
        loi = gui.filter(id => !co!.has(id)).map(id => ({ itemId: Number(id), lyDo: 'chưa thấy trong combo' }))
        if (!vao.length) {
            await ctx.kho.ghiNhatKy({ action: 'comboItems', status: 'uncertain', planId: plan.id, payload: ghiSo, response: { khongRo, doiSoat: { vao, loi } } })
            return { status: 'uncertain', result: { ...coBan, vao, loi, message: `${dauCau}. Đối soát: chưa món nào vào — Shopee có thể còn đang xử lý nên KHÔNG tự xoá combo: kiểm lại Seller Center rồi thêm món hoặc xoá combo rỗng.${boQua}` } }
        }
        canh.unshift(`Lỗi lúc gửi món (${khongRo.slice(0, 120)}) — đối soát trên Shopee: ${vao.length}/${gui.length} món đã vào.`)
    }
    const st = !vao.length ? 'failed' : loi.length || kq.boQua.length ? 'partial' : 'succeeded'
    await ctx.kho.ghiNhatKy({ action: 'comboItems', status: st, planId: plan.id, payload: ghiSo, response: { vao, loi, ...(khongRo ? { khongRo } : {}) } })
    let xoa = '', daKetThuc = false
    if (!vao.length) {
        // Shopee từ chối RÕ mọi món ⇒ combo rỗng — dọn (chưa bắt đầu nên xoá được); xoá hỏng KHÔNG nuốt
        try {
            await km.xoaCombo(svc, dealId)
            await ctx.kho.ghiNhatKy({ action: 'comboDelete', status: 'succeeded', planId: plan.id, payload: ghiSo, response: { ok: true } })
            xoa = ' — đã xoá combo rỗng.'; daKetThuc = true
        } catch (e: any) {
            await ctx.kho.ghiNhatKy({ action: 'comboDelete', status: km.laKhongRoKm(e) ? 'uncertain' : 'failed', planId: plan.id, payload: ghiSo, response: { message: loiNgan(e, 300) } })
            xoa = ` — KHÔNG xoá được combo rỗng (${loiNgan(e)}).`
            canh.push(`CẦN NGƯỜI: xoá tay combo rỗng "${ten}" (mã ${dealId}) trên Seller Center → Kênh Marketing → Combo Khuyến Mãi.`)
        }
    }
    const message = [
        vao.length ? `Đã tạo combo "${ten}" (mã ${dealId}: ${moTaQuyTac(q)}) với ${vao.length} món, chạy ${gioVN(batDau)} → ${gioVN(ketThuc)}.` : `Shopee không nhận món nào của combo "${ten}" (mã ${dealId})${xoa}`,
        loi.length ? `Shopee không nhận ${loi.length} món: ${loi.map(x => `${tenMa(x.itemId)} (${x.lyDo})`).join('; ').slice(0, 400)}.` : '',
        boQua.trim(),
    ].filter(Boolean).join(' ')
    return {
        status: st,
        result: { ...coBan, vao, loi, ...(kq.boQua.length ? { boQua: kq.boQua } : {}), ...(daKetThuc ? { daKetThuc: true, ketThucLuc: Date.now() } : {}), message, ...(canh.length ? { warning: canh.join(' · ').slice(0, 800) } : {}) },
    }
}

async function taoMuaKemThat(ctx: NgCanh, plan: KeHoach, ch: any, pol: ChinhSachPilot, svc: any, dau: Record<string, any>, o: { tuDong?: boolean }): Promise<{ status: string; result: any }> {
    const d = plan.data || {}
    const loai: km.LoaiMuaKem = d.loai === 'qua-tang' ? 'qua-tang' : 'mua-kem'
    const tenCt = loai === 'qua-tang' ? 'chương trình quà tặng' : 'chương trình mua kèm'
    const r = await soatMuaKemQua(ctx, ch, pol, svc, {
        loai, chinh: dsMa(d.monChinh), phu: (d.monPhu || []).map((p: any) => ({ itemId: String(p.itemId), giaKem: p.giaKem ?? null, gioiHan: p.gioiHan ?? null })),
        soQua: d.soQua, chiToiThieu: d.chiToiThieu, tuDong: o.tuDong, choTuTinhChi: false,
    })
    if (o.tuDong && r.fee) throw new ToolError(`Máy không tự tạo ${tenCt} khi phí sàn chưa đủ tin — chờ người duyệt. ${r.fee}`)
    const boQua = r.boQua.length ? ` Bỏ ${r.boQua.length} món không còn đủ điều kiện lúc thực thi: ${r.boQua.map(x => `${x.ten} — ${x.lyDo}`).join('; ').slice(0, 500)}.` : ''
    const { batDau, ketThuc } = khungThucThi('addon', d.batDau, d.ketThuc)
    const ten = tenChuongTrinh(d.ten, loai === 'qua-tang' ? 'Quà tặng kèm' : 'Mua kèm deal sốc')
    let dealId = 0
    try {
        dealId = await km.taoMuaKem(svc, { ten, batDau, ketThuc, loai, chiToiThieu: r.chiToiThieu ?? undefined, soQua: r.soQua ?? undefined, gioiHanMua: Number(d.gioiHanMua) || undefined })
    } catch (e: any) {
        await nemLoiTao(ctx, plan, 'addon', ten, dau, e, tenCt)
    }
    await ctx.kho.ghiNhatKy({ action: 'addon', status: 'succeeded', planId: plan.id, payload: { name: ten, add_on_deal_id: dealId, type: loai, ...dau }, response: { add_on_deal_id: dealId } })
    const ghiSo = { name: ten, add_on_deal_id: dealId, ...dau }
    const canh = [...r.canhBao]
    const coBan = { dealId, loai, ten, batDau, ketThuc, ...(loai === 'qua-tang' ? { chiToiThieu: r.chiToiThieu, soQua: r.soQua } : {}) }
    const dauCau = (viec: string, loi: string) => `${viec} của ${tenCt} "${ten}" (mã ${dealId}) KHÔNG RÕ kết quả (${loi.slice(0, 160)})`

    /** Shopee từ chối RÕ ⇒ chương trình rỗng: dọn (chưa bắt đầu nên xoá được), xoá hỏng thì nói ra. */
    const donRong = async (): Promise<string> => {
        try {
            await km.xoaMuaKem(svc, dealId)
            await ctx.kho.ghiNhatKy({ action: 'addonDelete', status: 'succeeded', planId: plan.id, payload: ghiSo, response: { ok: true } })
            return ' — đã xoá chương trình rỗng.'
        } catch (e: any) {
            await ctx.kho.ghiNhatKy({ action: 'addonDelete', status: km.laKhongRoKm(e) ? 'uncertain' : 'failed', planId: plan.id, payload: ghiSo, response: { message: loiNgan(e, 300) } })
            canh.push(`CẦN NGƯỜI: xoá tay ${tenCt} rỗng "${ten}" (mã ${dealId}) trên Seller Center → Kênh Marketing.`)
            return ` — KHÔNG xoá được chương trình rỗng (${loiNgan(e)}).`
        }
    }

    // món chính
    const chinhGui = r.chinh.map(m => m.itemId)
    let chinhVao: string[] = []
    try {
        chinhVao = (await km.themMonChinh(svc, dealId, chinhGui)).vao.map(String)
    } catch (e: any) {
        if (!km.laKhongRoKm(e)) {
            await ctx.kho.ghiNhatKy({ action: 'addonMain', status: 'failed', planId: plan.id, payload: { ...ghiSo, items: chinhGui.length }, response: { message: loiNgan(e, 300) } })
            const xoa = await donRong()
            return { status: 'failed', result: { ...coBan, daKetThuc: true, message: `Shopee không nhận món chính (${loiNgan(e)})${xoa}${boQua}`, ...(canh.length ? { warning: canh.join(' · ').slice(0, 800) } : {}) } }
        }
        try { chinhVao = (await km.monChinhMuaKem(svc, dealId)).filter(x => x.bat).map(x => String(x.itemId)) } catch (e2: any) {
            await ctx.kho.ghiNhatKy({ action: 'addonMain', status: 'uncertain', planId: plan.id, payload: { ...ghiSo, items: chinhGui.length }, response: { khongRo: loiNgan(e, 300), loiDoiSoat: loiNgan(e2) } })
            return { status: 'uncertain', result: { ...coBan, message: `${dauCau('Gửi món chính', loiNgan(e))}; đọc lại để đối soát cũng hỏng (${loiNgan(e2)}) — KHÔNG xoá. Kiểm trên Seller Center rồi thêm món kèm / quà bằng tay.${boQua}` } }
        }
        if (!chinhVao.length) {
            await ctx.kho.ghiNhatKy({ action: 'addonMain', status: 'uncertain', planId: plan.id, payload: { ...ghiSo, items: chinhGui.length }, response: { khongRo: loiNgan(e, 300), doiSoat: [] } })
            return { status: 'uncertain', result: { ...coBan, message: `${dauCau('Gửi món chính', loiNgan(e))}. Đối soát: chưa món chính nào vào — Shopee có thể còn đang xử lý nên KHÔNG tự xoá: kiểm Seller Center.${boQua}` } }
        }
    }
    await ctx.kho.ghiNhatKy({ action: 'addonMain', status: chinhVao.length >= chinhGui.length ? 'succeeded' : 'partial', planId: plan.id, payload: { ...ghiSo, items: chinhGui.length }, response: { vao: chinhVao } })

    // món kèm / quà
    const phuGui: km.MonPhu[] = r.phu.map(p => ({ itemId: p.mon.itemId, gia: loai === 'mua-kem' ? p.giaKem : null, gioiHan: p.gioiHan }))
    let phuVao: string[] = [], loi: { itemId: number; lyDo: string }[] = [], khongRo: string | null = null
    try {
        const k = await km.themMonPhu(svc, dealId, phuGui)
        phuVao = k.vao.map(String); loi = k.loi
    } catch (e: any) {
        if (km.laKhongRoKm(e)) khongRo = loiNgan(e, 300)
        else loi = phuGui.map(p => ({ itemId: Number(p.itemId), lyDo: loiNgan(e) }))
    }
    if (khongRo !== null) {
        let co: Set<string> | null = null, loiDoc = ''
        try { co = new Set((await km.monPhuMuaKem(svc, dealId)).filter(x => x.bat).map(x => String(x.itemId))) } catch (e: any) { loiDoc = loiNgan(e) }
        if (!co) {
            await ctx.kho.ghiNhatKy({ action: 'addonSub', status: 'uncertain', planId: plan.id, payload: { ...ghiSo, items: phuGui.length }, response: { khongRo, loiDoiSoat: loiDoc } })
            return { status: 'uncertain', result: { ...coBan, monChinh: chinhVao, message: `${dauCau('Gửi món kèm / quà', khongRo)}; đọc lại để đối soát cũng hỏng (${loiDoc}) — KHÔNG xoá. Kiểm Seller Center món nào đã vào.${boQua}` } }
        }
        phuVao = phuGui.map(p => String(p.itemId)).filter(id => co!.has(id))
        loi = phuGui.map(p => String(p.itemId)).filter(id => !co!.has(id)).map(id => ({ itemId: Number(id), lyDo: 'chưa thấy trong chương trình' }))
        if (!phuVao.length) {
            await ctx.kho.ghiNhatKy({ action: 'addonSub', status: 'uncertain', planId: plan.id, payload: { ...ghiSo, items: phuGui.length }, response: { khongRo, doiSoat: { vao: [], loi } } })
            return { status: 'uncertain', result: { ...coBan, monChinh: chinhVao, message: `${dauCau('Gửi món kèm / quà', khongRo)}. Đối soát: chưa món nào vào — KHÔNG tự xoá: kiểm Seller Center.${boQua}` } }
        }
        canh.unshift(`Lỗi lúc gửi món kèm / quà (${khongRo.slice(0, 120)}) — đối soát trên Shopee: ${phuVao.length}/${phuGui.length} món đã vào.`)
    }
    const st = !phuVao.length ? 'failed' : loi.length || r.boQua.length || chinhVao.length < chinhGui.length ? 'partial' : 'succeeded'
    await ctx.kho.ghiNhatKy({ action: 'addonSub', status: st, planId: plan.id, payload: { ...ghiSo, items: phuGui.length }, response: { vao: phuVao, loi, ...(khongRo ? { khongRo } : {}) } })
    const xoa = !phuVao.length ? await donRong() : ''
    const tenMa = (id: any) => r.phu.find(p => p.mon.itemId === String(id))?.mon.ten || String(id)
    const moTa = loai === 'qua-tang'
        ? `tặng ${r.soQua} quà cho đơn món chính từ ${vnd(r.chiToiThieu || 0)}`
        : `${phuVao.length} món mua kèm giá ưu đãi`
    const message = [
        phuVao.length ? `Đã tạo ${tenCt} "${ten}" (mã ${dealId}: ${moTa}) với ${chinhVao.length} món chính, chạy ${gioVN(batDau)} → ${gioVN(ketThuc)}.` : `Shopee không nhận món ${loai === 'qua-tang' ? 'quà' : 'kèm'} nào của "${ten}" (mã ${dealId})${xoa}`,
        loi.length ? `Shopee không nhận ${loi.length} món: ${loi.map(x => `${tenMa(x.itemId)} (${x.lyDo})`).join('; ').slice(0, 400)}.` : '',
        boQua.trim(),
    ].filter(Boolean).join(' ')
    return {
        status: st,
        result: {
            ...coBan, monChinh: chinhVao, monPhu: phuVao, loi, ...(r.boQua.length ? { boQua: r.boQua } : {}),
            ...(!phuVao.length ? { daKetThuc: true, ketThucLuc: Date.now() } : {}), message, ...(canh.length ? { warning: canh.join(' · ').slice(0, 800) } : {}),
        },
    }
}

/** Sửa kết quả của kế hoạch GỐC (chương trình đã tạo) sau khi gỡ món / kết thúc — chu kỳ theo dõi đọc từ đó. */
async function capNhatGoc(ctx: NgCanh, id: any, f: (r: any) => any): Promise<void> {
    if (!id) return
    const g = await ctx.kho.layKeHoach(String(id)).catch(() => null)
    if (!g) return
    await ctx.kho.capNhatKeHoach(g.id, g.status, f(g.result || {})).catch(() => { })
}

async function suaChuongTrinh(ctx: NgCanh, plan: KeHoach, svc: any, dau: Record<string, any>): Promise<{ status: string; result: any }> {
    const d = plan.data || {}
    const laCombo = d.dealLoai === 'combo'
    const id = Number(d.dealId)
    if (!(id > 0)) throw new ToolError('Kế hoạch sửa thiếu mã chương trình.')
    const tenCt = laCombo ? 'combo' : d.loaiGoc === 'qua-tang' ? 'chương trình quà tặng' : 'chương trình mua kèm'
    const ghiSo = { deal: laCombo ? 'bundle' : 'add_on', deal_id: id, ...dau }
    const now = Date.now()
    if (d.viec === 'go-mon') {
        const ds: any[] = Array.isArray(d.mon) ? d.mon : []
        if (!ds.length) throw new ToolError('Kế hoạch gỡ món không có món nào.')
        const action = laCombo ? 'comboItemsRemove' : 'addonSubRemove'
        let loi: { itemId: number; lyDo: string }[]
        try {
            loi = (laCombo ? await km.goMonCombo(svc, id, ds.map(m => m.itemId)) : await km.goMonPhu(svc, id, ds.map(m => ({ itemId: m.itemId, modelId: m.modelId ?? null })))).loi
        } catch (e: any) {
            const khongRo = km.laKhongRoKm(e)
            await ctx.kho.ghiNhatKy({ action, status: khongRo ? 'uncertain' : 'failed', planId: plan.id, payload: { ...ghiSo, items: ds.length }, response: { message: loiNgan(e, 300) } })
            if (khongRo) throw new LoiKhongRo(`KHÔNG RÕ Shopee đã gỡ món khỏi ${tenCt} "${d.dealTen}" (mã ${id}) chưa (${loiNgan(e)}) — chu kỳ sau soát lại; kiểm Seller Center nếu cần gấp.`)
            if (laLoiTokenShopee(e)) throw e
            throw new ToolError(`Không gỡ được món khỏi ${tenCt} "${d.dealTen}" (mã ${id}): ${loiNgan(e, 300)}`)
        }
        const hong = new Set(loi.map(x => String(x.itemId)))
        const daGo = ds.filter(m => !hong.has(String(m.itemId)))
        const st = !loi.length ? 'succeeded' : daGo.length ? 'partial' : 'failed'
        await ctx.kho.ghiNhatKy({ action, status: st, planId: plan.id, payload: { ...ghiSo, items: ds.length }, response: { daGo: daGo.map(m => m.itemId), loi } })
        if (daGo.length) {
            const bo = new Set(daGo.map(m => String(m.itemId)))
            await capNhatGoc(ctx, d.planGoc, g => ({
                ...g, monGo: [...(Array.isArray(g.monGo) ? g.monGo : []), ...daGo.map(m => ({ itemId: String(m.itemId), ten: m.ten, lyDo: m.lyDo, luc: now }))],
                ...(Array.isArray(g.vao) ? { vao: g.vao.filter((x: any) => !bo.has(String(x))) } : {}),
                ...(Array.isArray(g.monPhu) ? { monPhu: g.monPhu.filter((x: any) => !bo.has(String(x))) } : {}),
            }))
        }
        const message = [
            daGo.length ? `Đã gỡ ${daGo.length} món khỏi ${tenCt} "${d.dealTen}" (mã ${id}): ${daGo.map(m => `${m.ten || m.itemId}${m.lyDo ? ` — ${m.lyDo}` : ''}`).join('; ').slice(0, 500)}.` : '',
            loi.length ? `Shopee không gỡ được ${loi.length} món: ${loi.map(x => `${x.itemId} (${x.lyDo})`).join('; ').slice(0, 300)} — gỡ tay trên Seller Center.` : '',
        ].filter(Boolean).join(' ')
        return { status: st, result: { message } }
    }
    // kết thúc: chưa bắt đầu ⇒ xoá, đang chạy ⇒ kết thúc; Shopee từ chối RÕ cách đầu ⇒ thử cách kia MỘT lần (giờ máy / giờ Shopee lệch)
    const chuaChay = now < Number(d.batDau || 0)
    const xoa = laCombo ? km.xoaCombo : km.xoaMuaKem
    const ket = laCombo ? km.ketThucCombo : km.ketThucMuaKem
    const thuTu: [string, (s: any, i: number) => Promise<void>][] = chuaChay ? [['xoá', xoa], ['kết thúc', ket]] : [['kết thúc', ket], ['xoá', xoa]]
    const action = laCombo ? 'comboEnd' : 'addonEnd'
    let lam: string | null = null
    const loiCac: string[] = []
    for (const [ten, f] of thuTu) {
        try { await f(svc, id); lam = ten; break } catch (e: any) {
            if (km.laKhongRoKm(e)) {
                await ctx.kho.ghiNhatKy({ action, status: 'uncertain', planId: plan.id, payload: ghiSo, response: { message: loiNgan(e, 300) } })
                throw new LoiKhongRo(`KHÔNG RÕ Shopee đã ${ten} ${tenCt} "${d.dealTen}" (mã ${id}) chưa (${loiNgan(e)}) — chu kỳ sau soát lại; kiểm Seller Center nếu cần gấp.`)
            }
            if (laLoiTokenShopee(e)) throw e
            loiCac.push(`${ten}: ${loiNgan(e, 160)}`)
        }
    }
    await ctx.kho.ghiNhatKy({ action, status: lam ? 'succeeded' : 'failed', planId: plan.id, payload: ghiSo, response: lam ? { lam } : { loi: loiCac } })
    if (!lam) throw new ToolError(`Không ${chuaChay ? 'xoá' : 'kết thúc'} được ${tenCt} "${d.dealTen}" (mã ${id}): ${loiCac.join(' | ')} — làm tay trên Seller Center → Kênh Marketing.`)
    await capNhatGoc(ctx, d.planGoc, g => ({ ...g, daKetThuc: true, ketThucLuc: now, lyDoKetThuc: d.lyDo || null }))
    return { status: 'succeeded', result: { message: `Đã ${lam} ${tenCt} "${d.dealTen}" (mã ${id})${d.lyDo ? ` — ${d.lyDo}` : ''}.` } }
}

// ─── Soát giá mới với chương trình đang chạy ────────────────────────────────────

const conHieuLuc = (k: KeHoach, now: number) => (k.kind === 'combo' || k.kind === 'addon') && (k.status === 'succeeded' || k.status === 'partial')
    && Number(k.result?.dealId) > 0 && !k.result?.daKetThuc && Number(k.result?.ketThuc ?? k.data?.ketThuc) > now

/** Mã Shopee đang nằm trong một chương trình Pilot (đã trừ món đã gỡ). */
function monCuaChuongTrinh(k: KeHoach): string[] {
    const go = new Set((Array.isArray(k.result?.monGo) ? k.result.monGo : []).map((m: any) => String(m.itemId)))
    const goc = k.kind === 'combo'
        ? (Array.isArray(k.result?.vao) ? k.result.vao : dsMa(k.data?.mon))
        : [...(Array.isArray(k.result?.monChinh) ? k.result.monChinh : dsMa(k.data?.monChinh)), ...(Array.isArray(k.result?.monPhu) ? k.result.monPhu : dsMa(k.data?.monPhu))]
    return goc.map(String).filter((x: string) => !go.has(x))
}

/**
 * Người / máy HẠ giá gốc một mã đang nằm trong chương trình Pilot còn hiệu lực (thucThi nhánh 'price'): combo giảm % / giảm tiền tính
 * trên giá mới có thể xuống dưới sàn; món chính của quà tặng lãi mỏng đi có thể không gánh nổi quà. null = được hạ.
 * Combo đồng giá và món mua kèm (giá kèm cố định) không phụ thuộc giá gốc — không chặn.
 */
export async function soatGiaMoiVoiCombo(ctx: NgCanh, ch: any, pol: ChinhSachPilot, itemId: string, giaMoi: number, giaSan: number): Promise<string | null> {
    const now = Date.now()
    const id = String(itemId)
    let ds: KeHoach[] = []
    try { ds = await ctx.kho.dsKeHoachTheoLoai(['combo', 'addon'], now - TRA_LUI_MS) } catch { return null }
    for (const k of ds) {
        if (String(k.data?.channelId || '') !== String(ch.id) || !conHieuLuc(k, now)) continue
        if (k.kind === 'combo') {
            if (!monCuaChuongTrinh(k).includes(id)) continue
            const q: km.QuyTacCombo | null = k.result?.quyTac || k.data?.quyTac || null
            if (!q) continue
            for (const b of cacBac(q)) {
                const g = giaHieuLuc(q, b, { gia: giaMoi })
                if (g + 1e-6 < giaSan) {
                    return `Mã đang nằm trong combo Pilot "${k.data?.ten}" (${moTaBac(q, b)}) — hạ giá xuống ${vnd(giaMoi)} thì mỗi món trong combo chỉ còn ${vnd(g)}, dưới giá sàn ${vnd(giaSan)}. Gỡ mã khỏi combo (tab Combo & Quà tặng) hoặc chọn giá cao hơn.`
                }
            }
        } else if (k.data?.loai === 'qua-tang') {
            const chinh = Array.isArray(k.result?.monChinh) ? k.result.monChinh.map(String) : dsMa(k.data?.monChinh)
            if (!chinh.includes(id)) continue
            const dv = await donViTuSo(ctx, ch, pol, id, giaMoi)
            if (!dv) continue
            const qua = (Array.isArray(k.data?.monPhu) ? k.data.monPhu : []).map((m: any) => ({ ten: String(m.ten || m.itemId), giaVon: Number(m.giaVon) || 0 }))
            const s = soatQuaTang({ monChinh: [dv], qua, soQua: Number(k.data?.soQua) || 1, chiToiThieu: Number(k.data?.chiToiThieu) || 0 })
            if (!s.hopLe) return `Mã là món chính của chương trình quà tặng Pilot "${k.data?.ten}" — ở giá ${vnd(giaMoi)}: ${s.lyDo} Kết thúc chương trình trước (tab Combo & Quà tặng) hoặc chọn giá cao hơn.`
        }
    }
    return null
}

// ─── Gợi ý (chỉ đọc sổ) ─────────────────────────────────────────────────────────

export interface MonGoiY { itemId: string; ten: string; sku: string | null; gia: number; san: number; daBan: number; giaKem?: number; giaVon?: number; ton?: number }

export interface GoiYCombo {
    /** chữ ký ổn định của gợi ý — người huỷ ⇒ 14 ngày không gợi ý lại */
    id: string
    loai: LoaiChuongTrinh
    nguon: NguonGoiY
    ten: string
    lyDo: string
    diem: number
    quyTac?: km.QuyTacCombo
    mon?: MonGoiY[]
    monChinh?: MonGoiY[]
    monPhu?: MonGoiY[]
    chiToiThieu?: number
    soQua?: number
    /** (chỉ ở trạng thái cho giao diện) tên chương trình Pilot đang chạy / sắp chạy có chung món — máy tự lập bỏ qua gợi ý này */
    trungVoi?: string[]
}

/** mã sản phẩm Shopee của một gợi ý (mọi vai: món combo, món chính, món kèm / quà) */
const monCuaGoiY = (x: GoiYCombo): string[] => [...(x.mon || []), ...(x.monChinh || []), ...(x.monPhu || [])].map(m => String(m.itemId))

export interface SoLieuGio { soDon: number; donNhieuMa: number; donSl2: number; giaTriDonTrungVi: number | null; soListing: number; soCoVon: number; tuNgay: string }

const kyGoiY = (nguon: string, phan: string) => `${nguon}-${crypto.createHash('sha1').update(phan).digest('hex').slice(0, 16)}`
const trungVi = (a: number[]) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const g = Math.floor(s.length / 2); return s.length % 2 ? s[g] : (s[g - 1] + s[g]) / 2 }

/** Đơn vị giá từ SỔ (giá lưu lần đồng bộ cuối) cho gợi ý — kế hoạch lập từ gợi ý đọc lại giá sống. */
interface DvSo extends DonViGia { ton: number; nhom: string | null; daBan: number; sl: number; donSl2: number; sku: string | null }

/**
 * Gợi ý combo / mua kèm / quà tặng từ giỏ hàng 90 ngày của CHÍNH gian (chỉ đọc sổ, không gọi Shopee):
 *   - 'combo-kengi' combo chủ shop đã dựng trong kho (Bundle) ⇒ Combo Shopee cùng giá;
 *   - 'mua-cung'    hai mã hay được mua cùng đơn ⇒ combo cặp;
 *   - 'mua-nhieu'   mã khách hay mua từ 2 cái / đơn ⇒ «Mua 2 giảm p%»;
 *   - 'cung-nhom'   mã cùng nhóm hàng, giá gần nhau, đang bán được ⇒ «Mua 2 giảm p%» cả nhóm;
 *   - 'mua-kem'     món rẻ hay đi cùng món chính ⇒ mua kèm giá ưu đãi (không dưới sàn);
 *   - 'hang-cham'   hàng tồn 90 ngày không bán ⇒ quà tặng cho đơn đủ mức chi (món chính lãi dày gánh).
 * Mọi mức giảm qua đúng rào lỗ ở trên (giá sàn từng mã theo vốn + phí ngành + lãi riêng).
 */
export async function goiYCombo(ctx: NgCanh, o: { ch: any; pol: ChinhSachPilot; now?: number }): Promise<{ goiY: GoiYCombo[]; soLieu: SoLieuGio | null; canhBao: string[] }> {
    const { ch, pol } = o
    const now = o.now ?? Date.now()
    const tu = now - 90 * NGAY
    const canhBao: string[] = []
    const bang = await docMauPhiTheoNganh(ctx.prisma, ch)
    if (bang.toanGian.chuaBiet && !bang.theoNganh.size) return { goiY: [], soLieu: null, canhBao: [lyDoChuaBietPhi(bang.toanGian.soDon, ch.name)] }
    const ds: any[] = (await ctx.prisma.onlineProduct.findMany({
        where: { channelId: ch.id }, select: { platformProductId: true, name: true, sku: true, price: true, stock: true, status: true, localProductId: true, categoryId: true }, take: 3000,
    }).catch(() => [])) || []
    const ban = ds.filter(l => String(l.status || 'NORMAL') === 'NORMAL' && Number(l.price) > 0 && Number(l.platformProductId) > 0)
    const von = await giaVonHangLoat(ctx.prisma, ban.map(l => ({ id: String(l.platformProductId), localProductId: l.localProductId ?? null, sku: l.sku ?? null })))

    // giỏ 90 ngày
    const dong: any[] = (await ctx.prisma.$queryRawUnsafe(
        `SELECT o.id AS don, i."externalItemId" AS ma, SUM(i.quantity)::int AS sl, COALESCE(o.total, 0)::float8 AS tong
           FROM "OnlineOrder" o JOIN "OnlineOrderItem" i ON i."onlineOrderId" = o.id
          WHERE o."channelId" = $1 AND o."createdAt" >= $2 AND i."externalItemId" IS NOT NULL
            AND LOWER(COALESCE(o.status, '')) NOT IN ('cancelled', 'in_cancel', 'unpaid', 'cancelling', 'returned')
          GROUP BY o.id, i."externalItemId", o.total
          LIMIT 60000`, ch.id, new Date(tu),
    ).catch((e: any) => { canhBao.push(`Không đọc được đơn 90 ngày (${loiNgan(e, 120)}) — gợi ý chỉ dựa trên combo trong kho / hàng tồn.`); return [] })) || []
    const theoDon = new Map<string, { ma: Map<string, number>; tong: number }>()
    for (const r of dong) {
        const d = theoDon.get(String(r.don)) || { ma: new Map<string, number>(), tong: Number(r.tong) || 0 }
        d.ma.set(String(r.ma), (d.ma.get(String(r.ma)) || 0) + (Number(r.sl) || 0))
        theoDon.set(String(r.don), d)
    }
    const tk = new Map<string, { don: number; sl: number; donSl2: number }>()
    const cap = new Map<string, number>()
    let donNhieuMa = 0, donSl2 = 0
    for (const d of theoDon.values()) {
        const mas = [...d.ma.keys()].sort()
        if (mas.length >= 2) donNhieuMa++
        if ([...d.ma.values()].reduce((a, b) => a + b, 0) >= 2) donSl2++
        for (const [ma, sl] of d.ma) {
            const t = tk.get(ma) || { don: 0, sl: 0, donSl2: 0 }
            t.don++; t.sl += sl; if (sl >= 2) t.donSl2++
            tk.set(ma, t)
        }
        if (mas.length >= 2 && mas.length <= 8) for (let i = 0; i < mas.length; i++) for (let j = i + 1; j < mas.length; j++) { const k = `${mas[i]}|${mas[j]}`; cap.set(k, (cap.get(k) || 0) + 1) }
    }
    const giaTriDon = [...theoDon.values()].map(d => d.tong).filter(x => x > 0)
    const aov = trungVi(giaTriDon)

    // đơn vị giá từ sổ
    const dv = new Map<string, DvSo>()
    for (const l of ban) {
        const id = String(l.platformProductId), v = von.get(id)
        if (!v || !(v.giaVon > 0)) continue
        const mauPhi = bang.chon(l.categoryId)
        if (mauPhi.chuaBiet) continue
        const polI = polCua(pol, khoaListing(l, v))
        const ts = thamSoTinh(polI, v.giaVon, mauPhi)
        const kq = tinhGiaDeXuat(ts)
        if (!(kq.giaSan > 0)) continue
        const gia = Number(l.price), t = tk.get(id)
        dv.set(id, {
            itemId: id, modelId: null, ten: String(l.name || id).slice(0, 120), gia, san: kq.giaSan, giaVon: v.giaVon,
            bienXau: danhGiaGia(gia, ts, true).bienPct / 100, bienToiThieu: polI.minMarginRate, mauPhi,
            ton: Number(l.stock) || 0, nhom: v.nhomHang || null, daBan: t?.don || 0, sl: t?.sl || 0, donSl2: t?.donSl2 || 0, sku: l.sku || v.sku || null,
        })
    }
    const soLieu: SoLieuGio = { soDon: theoDon.size, donNhieuMa, donSl2, giaTriDonTrungVi: aov, soListing: ban.length, soCoVon: dv.size, tuNgay: ngayVN(tu) }
    const mg = (d: DvSo, them: Partial<MonGoiY> = {}): MonGoiY => ({ itemId: d.itemId, ten: d.ten, sku: d.sku, gia: d.gia, san: d.san, daBan: d.daBan, ...them })
    const an = (d: DvSo, p: number) => d.gia * (1 - p / 100) + 1e-6 >= d.san
    const goiY: GoiYCombo[] = []
    const quyTacPT = (soMon: number, p: number): km.QuyTacCombo => ({ loai: 'phan-tram', soMon, phanTram: p })

    // combo chủ shop đã dựng trong kho
    const combo: any[] = (await ctx.prisma.bundle?.findMany?.({ where: { active: true }, take: 50 }).catch(() => [])) || []
    if (combo.length) {
        const theoSp = new Map<string, DvSo>(), theoSku = new Map<string, DvSo>()
        const spCua = new Map<string, string>(ban.map(l => [String(l.platformProductId), String(l.localProductId || '')]))
        for (const d of dv.values()) {
            const sp = spCua.get(d.itemId)
            if (sp && !theoSp.has(sp)) theoSp.set(sp, d)
            if (d.sku && !theoSku.has(d.sku.toLowerCase())) theoSku.set(d.sku.toLowerCase(), d)
        }
        for (const c of combo) {
            if (c.validUntil && new Date(c.validUntil).getTime() < now) continue
            let mon: any[] = []
            try { mon = JSON.parse(String(c.items || '[]')) } catch { continue }
            const dong2 = mon.map(i => ({ d: (i?.productId && theoSp.get(String(i.productId))) || (i?.sku && theoSku.get(String(i.sku).toLowerCase())) || null, sl: Math.max(1, Math.floor(Number(i?.quantity) || 1)) }))
            if (!dong2.length || dong2.some(x => !x.d)) continue
            const gia = Number(c.bundlePrice) || 0
            if (!(gia > 0)) continue
            const tong = dong2.reduce((a, x) => a + x.sl, 0)
            const cung = new Set(dong2.map(x => x.d!.itemId))
            let q: km.QuyTacCombo
            if (cung.size === 1) {
                if (tong < 2) continue
                q = { loai: 'dong-gia', soMon: tong, giaCombo: Math.round(gia) }
            } else {
                const goc = Number(c.originalTotal) > 0 ? Number(c.originalTotal) : dong2.reduce((a, x) => a + x.d!.gia * x.sl, 0)
                const p = Math.floor((1 - gia / goc) * 100)
                if (!(p >= 1 && tong >= 2)) continue
                q = quyTacPT(tong, Math.min(p, 99))
            }
            const dsDv = [...new Map(dong2.map(x => [x.d!.itemId, x.d!])).values()]
            const s = soatCombo(q, dsDv, pol.priceStep)
            if (!s.hopLe) { canhBao.push(`Combo trong kho «${c.name}»: ${s.vuot[0]?.lyDo || 'dưới giá sàn'} — không gợi ý.`); continue }
            goiY.push({
                id: kyGoiY('combo-kengi', `${c.id}|${JSON.stringify(q)}`), loai: 'combo', nguon: 'combo-kengi', ten: tenChuongTrinh(c.name, tenMacDinhCombo(q)),
                lyDo: `Combo «${c.name}» chủ shop đã dựng trong kho (${moTaQuyTac(q)}) — đưa lên Shopee cùng giá.`, diem: 20, quyTac: q, mon: dsDv.map(d => mg(d)),
            })
        }
    }

    // cặp hay mua cùng
    const capTot = [...cap.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])
    let soCap = 0
    for (const [k, n] of capTot) {
        if (soCap >= 3) break
        const [a, b] = k.split('|').map(x => dv.get(x))
        if (!a || !b) continue
        const p = MUC_GIAM_GOI_Y.find(p => an(a, p) && an(b, p))
        if (!p) continue
        soCap++
        const q = quyTacPT(2, p)
        goiY.push({ id: kyGoiY('mua-cung', `${k}|${p}`), loai: 'combo', nguon: 'mua-cung', ten: `Mua cặp giảm ${p}%`, lyDo: `«${a.ten}» và «${b.ten}» được mua cùng đơn ${n} lần trong 90 ngày.`, diem: n * 5, quyTac: q, mon: [mg(a), mg(b)] })
    }

    // mua từ 2 cái / đơn
    const nhieu = [...dv.values()].filter(d => d.donSl2 >= 2).sort((a, b) => b.donSl2 - a.donSl2).slice(0, TRAN_MON_COMBO)
    if (nhieu.length) {
        const can = Math.max(1, Math.ceil(nhieu.length * 0.6))
        const p = MUC_GIAM_GOI_Y.find(p => nhieu.filter(d => an(d, p)).length >= can)
        if (p) {
            const mon = nhieu.filter(d => an(d, p))
            const tongDon = mon.reduce((a, d) => a + d.donSl2, 0)
            goiY.push({
                id: kyGoiY('mua-nhieu', `${mon.map(d => d.itemId).sort().join(',')}|${p}`), loai: 'combo', nguon: 'mua-nhieu', ten: `Mua 2 giảm ${p}%`,
                lyDo: `${mon.length} mã khách hay mua từ 2 cái / đơn (${tongDon} đơn trong 90 ngày) — «Mua 2 giảm ${p}%» đẩy khách lấy thêm.`, diem: tongDon * 3, quyTac: quyTacPT(2, p), mon: mon.map(d => mg(d)),
            })
        }
    }

    // cùng nhóm hàng, giá gần nhau
    const theoNhom = new Map<string, DvSo[]>()
    for (const d of dv.values()) if (d.nhom && d.daBan >= 1) { const a = theoNhom.get(d.nhom) || []; a.push(d); theoNhom.set(d.nhom, a) }
    const nhomTot = [...theoNhom.entries()].map(([nhom, a]) => {
        const tv = trungVi(a.map(d => d.gia)) || 0
        const gan = a.filter(d => d.gia >= tv * 0.6 && d.gia <= tv * 1.6).sort((x, y) => y.daBan - x.daBan).slice(0, 8)
        return { nhom, gan }
    }).filter(x => x.gan.length >= 2).sort((a, b) => b.gan.reduce((s, d) => s + d.daBan, 0) - a.gan.reduce((s, d) => s + d.daBan, 0)).slice(0, 2)
    for (const { nhom, gan } of nhomTot) {
        const p = MUC_GIAM_GOI_Y.find(p => gan.filter(d => an(d, p)).length >= 2)
        if (!p) continue
        const mon = gan.filter(d => an(d, p))
        goiY.push({
            id: kyGoiY('cung-nhom', `${mon.map(d => d.itemId).sort().join(',')}|${p}`), loai: 'combo', nguon: 'cung-nhom', ten: `Mua 2 giảm ${p}%`,
            lyDo: `${mon.length} mã cùng nhóm «${nhom}», giá gần nhau, đang bán được — khách dễ chọn thêm món thứ hai.`, diem: mon.reduce((s, d) => s + d.daBan, 0), quyTac: quyTacPT(2, p), mon: mon.map(d => mg(d)),
        })
    }

    // mua kèm: món rẻ hay đi cùng món chính
    let soMuaKem = 0
    for (const [k, n] of capTot) {
        if (soMuaKem >= 2) break
        const [x, y] = k.split('|').map(ma => dv.get(ma))
        if (!x || !y) continue
        const [chinh, kem] = x.gia >= y.gia ? [x, y] : [y, x]
        if (!(kem.gia <= chinh.gia * 0.6)) continue
        const gk = giaMuaKemDeXuat(kem, pol.priceStep)
        if (gk == null || soatMuaKem(kem, gk)) continue
        soMuaKem++
        goiY.push({
            id: kyGoiY('mua-kem', `${chinh.itemId}|${kem.itemId}|${gk}`), loai: 'mua-kem', nguon: 'mua-kem', ten: 'Mua kèm deal sốc',
            lyDo: `«${kem.ten}» hay đi cùng «${chinh.ten}» (${n} đơn) — bán kèm ${vnd(gk)} thay vì ${vnd(kem.gia)} (giá sàn ${vnd(kem.san)}).`, diem: n * 4,
            monChinh: [mg(chinh)], monPhu: [mg(kem, { giaKem: gk })],
        })
    }

    // quà tặng: hàng chậm làm quà, món chính lãi dày gánh
    if (aov && aov > 0) {
        const cham = [...dv.values()].filter(d => d.ton > 0 && d.daBan === 0 && d.giaVon <= aov * 0.2).sort((a, b) => b.ton - a.ton || a.giaVon - b.giaVon)
        const chinh = [...dv.values()].filter(d => d.daBan >= 1 && d.bienXau - d.bienToiThieu >= 0.03).sort((a, b) => b.daBan - a.daBan).slice(0, 20)
        const qua = cham[0]
        if (qua && chinh.length) {
            const s = soatQuaTang({ monChinh: chinh, qua: [qua], soQua: 1, chiToiThieu: 0 })
            if (s.chiToiThieuCan != null) {
                const chi = Math.max(s.chiToiThieuCan, lenBuoc(aov * 1.2, BUOC_CHI))
                goiY.push({
                    id: kyGoiY('hang-cham', `${qua.itemId}|${chinh.map(d => d.itemId).sort().join(',')}`), loai: 'qua-tang', nguon: 'hang-cham', ten: `Quà đơn từ ${gon(chi)}`.slice(0, TEN_TOI_DA),
                    lyDo: `«${qua.ten}» tồn ${qua.ton} cái, 90 ngày chưa bán (vốn ${vnd(qua.giaVon)}) — tặng cho đơn từ ${vnd(chi)} để xả tồn và nâng giá trị đơn (đơn trung vị ${vnd(aov)}).`,
                    diem: 8 + Math.min(12, Math.round((qua.ton * qua.giaVon) / 500_000)), monChinh: chinh.map(d => mg(d)), monPhu: [mg(qua, { giaVon: qua.giaVon, ton: qua.ton })], chiToiThieu: chi, soQua: 1,
                })
            }
        }
    }
    if (!theoDon.size) canhBao.push('Gian chưa có đơn nào trong 90 ngày (hoặc đơn chưa đồng bộ về) — gợi ý theo giỏ hàng chưa có.')
    goiY.sort((a, b) => b.diem - a.diem)
    /* một BỘ MÓN chỉ một thẻ (05/12/2026): cặp chảo + nồi vừa «hay mua cùng» vừa «cùng nhóm hàng» ⇒ hai thẻ y hệt món, khác mỗi lời
     * lý do. Giữ thẻ điểm cao nhất (đã xếp); khác loại chương trình (combo / mua kèm / quà) là thẻ khác */
    const daCo = new Set<string>()
    const conLai = goiY.filter(g => {
        const bo = (ds?: MonGoiY[]) => (ds || []).map(m => m.itemId).sort().join(',')
        const khoa = g.loai === 'combo' ? `combo:${bo(g.mon)}` : `${g.loai}:${bo(g.monChinh)}|${bo(g.monPhu)}`
        if (daCo.has(khoa)) return false
        daCo.add(khoa)
        return true
    })
    return { goiY: conLai.slice(0, 12), soLieu, canhBao }
}

/** Gợi ý ⇒ đầu vào lapKeHoachCombo. */
export function dauVaoTuGoiY(g: GoiYCombo): DauVaoCombo {
    return {
        loai: g.loai, ten: g.ten, nguon: g.nguon, lyDo: g.lyDo, goiYId: g.id,
        ...(g.loai === 'combo' ? { quyTac: g.quyTac, mon: (g.mon || []).map(m => m.itemId) } : {}),
        ...(g.loai !== 'combo' ? { monChinh: (g.monChinh || []).map(m => m.itemId), monPhu: (g.monPhu || []).map(m => ({ itemId: m.itemId, gia: m.giaKem ?? null })) } : {}),
        ...(g.loai === 'qua-tang' ? { chiToiThieu: g.chiToiThieu ?? null, soQua: g.soQua ?? 1 } : {}),
    }
}

// ─── Chu kỳ ─────────────────────────────────────────────────────────────────────

type ViecSua = { viec: 'go-mon' | 'ket-thuc'; mon?: { itemId: string; ten: string; lyDo: string; modelId?: string | null }[]; lyDo: string } | { canNguoi: string } | null

/** Soát lại MỘT chương trình Pilot còn hiệu lực bằng dữ liệu sống. */
async function soatChuongTrinh(ctx: NgCanh, ch: any, pol: ChinhSachPilot, svc: any, k: KeHoach, now: number): Promise<ViecSua> {
    const id = Number(k.result.dealId)
    if (k.kind === 'combo') {
        const info = await km.layCombo(svc, id)
        if (info.ketThuc > 0 && info.ketThuc <= now) {
            await ctx.kho.capNhatKeHoach(k.id, k.status, { ...k.result, daKetThuc: true, ketThucLuc: info.ketThuc, lyDoKetThuc: 'đã hết giờ / kết thúc trên Shopee' })
            return null
        }
        const co = (await km.monCombo(svc, id)).filter(x => x.bat).map(x => String(x.itemId))
        if (!co.length) return null
        const q = info.quyTac || chuanHoaQuyTac(k.data?.quyTac)
        const { mon } = await docMonGia(ctx, ch, pol, svc, co)
        const dsMon = co.map(x => mon.get(x)!).filter(Boolean)
        const s = soatCombo(q, dsMon.filter(m => !m.lyDo).flatMap(m => m.donVi), pol.priceStep)
        if (s.vuot.length) {
            const lyDo = `món xuống dưới giá sàn (giá / vốn / phí đã đổi): ${s.vuot.map(v => v.lyDo).join('; ').slice(0, 300)}`
            if (s.vuot.length >= co.length) return { viec: 'ket-thuc', lyDo: `mọi ${lyDo}` }
            return { viec: 'go-mon', mon: s.vuot.map(v => ({ itemId: v.itemId, ten: v.ten, lyDo: v.lyDo })), lyDo }
        }
        const khong = dsMon.filter(m => m.lyDo && !/trạng thái/.test(m.lyDo))
        if (khong.length) return { canNguoi: `Combo "${k.data?.ten}" (mã ${id}): ${khong.length} món không soát được giá sàn (${khong.map(m => `${m.ten} — ${m.lyDo}`).join('; ').slice(0, 240)}) — xem lại giá vốn / phí.` }
        return null
    }
    // mua kèm / quà tặng
    const phu = (await km.monPhuMuaKem(svc, id)).filter(x => x.bat)
    if (k.data?.loai === 'qua-tang') {
        const chinh = (await km.monChinhMuaKem(svc, id)).filter(x => x.bat).map(x => String(x.itemId))
        if (!chinh.length || !phu.length) return null
        const { mon } = await docMonGia(ctx, ch, pol, svc, [...chinh, ...phu.map(p => String(p.itemId))])
        const dvChinh = chinh.flatMap(x => (mon.get(x)?.lyDo ? [] : mon.get(x)?.donVi || []))
        const dvQua = phu.flatMap(p => { const m = mon.get(String(p.itemId)); return m && !m.lyDo ? m.donVi : [] })
        if (dvChinh.length < chinh.length || dvQua.length < phu.length) {
            return { canNguoi: `Quà tặng "${k.data?.ten}" (mã ${id}): có món không soát được giá vốn / phí — xem lại để chắc quà không làm lỗ.` }
        }
        const s = soatQuaTang({ monChinh: dvChinh, qua: dvQua, soQua: Number(k.data?.soQua) || 1, chiToiThieu: Number(k.data?.chiToiThieu) || 0 })
        return s.hopLe ? null : { viec: 'ket-thuc', lyDo: `quà không còn an toàn: ${s.lyDo}` }
    }
    if (!phu.length) return null
    const { mon } = await docMonGia(ctx, ch, pol, svc, phu.map(p => String(p.itemId)))
    const giaKeHoach = new Map<string, number>((Array.isArray(k.data?.monPhu) ? k.data.monPhu : []).map((m: any) => [String(m.itemId), Number(m.giaKem) || 0]))
    const vuot: { itemId: string; ten: string; lyDo: string; modelId?: string | null }[] = []
    for (const p of phu) {
        const m = mon.get(String(p.itemId))
        if (!m || m.lyDo || !m.donVi.length) continue
        const dv = m.donVi.find(d => !p.modelId || d.modelId === String(p.modelId)) || m.donVi[0]
        const gia = Number(p.giaKm ?? p.giaNhap) || giaKeHoach.get(String(p.itemId)) || 0
        if (gia > 0 && gia + 1e-6 < dv.san) vuot.push({ itemId: String(p.itemId), modelId: p.modelId ? String(p.modelId) : null, ten: m.ten, lyDo: `giá kèm ${vnd(gia)} dưới giá sàn ${vnd(dv.san)}` })
    }
    if (!vuot.length) return null
    const lyDo = `món kèm xuống dưới giá sàn: ${vuot.map(v => `${v.ten} — ${v.lyDo}`).join('; ').slice(0, 300)}`
    return vuot.length >= phu.length ? { viec: 'ket-thuc', lyDo: `mọi ${lyDo}` } : { viec: 'go-mon', mon: vuot, lyDo }
}

const moTaSua = (k: KeHoach) => {
    const d = k.data || {}
    const ct = d.dealLoai === 'combo' ? 'combo' : d.loaiGoc === 'qua-tang' ? 'quà tặng' : 'mua kèm'
    return d.viec === 'go-mon'
        ? `gỡ ${(d.mon || []).length} món khỏi ${ct} "${d.dealTen}" — ${d.lyDo}`
        : `kết thúc ${ct} "${d.dealTen}" — ${d.lyDo}`
}

/** Máy chạy một kế hoạch (tuDong) ⇒ một dòng kết quả chu kỳ. */
async function chayMay(ctx: NgCanh, k: KeHoach, viec: string): Promise<any> {
    try {
        const r: any = await thucThi(ctx, k.id, { tuDong: true })
        const st = String(r?.status || (r?.executed === false ? 'skipped' : 'failed'))
        const msg = String(r?.result?.message || `${viec}: ${st}`)
        return { action: 'combo', status: st === 'draft' ? 'skipped' : st, message: msg.slice(0, 900), planId: k.id, ...(st === 'succeeded' ? {} : { canNguoi: true }) }
    } catch (e: any) {
        if (laLoiTokenShopee(e)) throw e
        return { action: 'combo', status: 'skipped', message: `${viec} — chưa chạy: ${loiNgan(e, 300)}`, planId: k.id, canNguoi: true }
    }
}

/**
 * Phần Combo & Quà tặng của chu kỳ Shopee Pilot (chayChuKy gọi khi policy.automation.combo.enabled). `tuDong` = chế độ HIỆU LỰC của
 * gian là Tự động và máy không bị dừng. Trả các dòng kết quả (action 'combo').
 */
export async function chuKyCombo(ctx: NgCanh, o: { cfg: CauHinhPilot; ch: any; tuDong: boolean; svc: any; tranNgay?: number; tranTheoGian?: boolean }): Promise<any[]> {
    const { cfg, ch, tuDong, svc } = o
    const pol = cfg.policy
    const now = Date.now()
    const lines: any[] = []
    const dong = (status: string, message: string, them: Record<string, any> = {}) => lines.push({ action: 'combo', status, message, ...them })
    const ds = (await ctx.kho.dsKeHoachTheoLoai(['combo', 'addon', 'combo-sua'], now - TRA_LUI_MS)).filter(k => String(k.data?.channelId || '') === String(ch.id))

    // 1) nháp combo do máy lập quá hạn ⇒ huỷ (giá / phí có thể đã đổi; chu kỳ sau lập lại nếu còn hợp)
    let huy = 0
    for (const k of ds) {
        if (k.status !== 'draft' || (k.kind !== 'combo' && k.kind !== 'addon') || !String(k.idempotencyKey || '').startsWith('combo:') || now - k.createdAt <= HAN_NHAP_COMBO_MS) continue
        if (await ctx.kho.huyKeHoach(k.id, { message: 'Tự huỷ: nháp combo / quà tặng máy lập quá 3 ngày chưa duyệt — giá, phí có thể đã đổi.', tuHuy: true })) { huy++; k.status = 'cancelled'; k.result = { tuHuy: true }; k.updatedAt = now }
    }
    if (huy) dong('skipped', `Tự huỷ ${huy} nháp combo / quà tặng quá 3 ngày chưa duyệt.`)

    // 2) theo dõi chương trình Pilot còn hiệu lực
    const dangChay = ds.filter(k => conHieuLuc(k, now)).sort((a, b) => b.createdAt - a.createdAt)
    const suaMo = ds.filter(k => k.kind === 'combo-sua' && (k.status === 'draft' || k.status === 'running'))
    let soat = 0
    for (const k of dangChay) {
        if (soat >= TRAN_SOAT_MOI_CHU_KY) { dong('skipped', `Còn ${dangChay.length - soat} chương trình Pilot chưa soát lượt này (mỗi lượt soát ${TRAN_SOAT_MOI_CHU_KY}).`); break }
        soat++
        const mo = suaMo.find(s => String(s.data?.dealId) === String(k.result.dealId))
        if (mo) {
            if (mo.status === 'draft' && tuDong) lines.push(await chayMay(ctx, mo, moTaSua(mo)))
            else if (mo.status === 'draft') dong('draft', `CHỜ NGƯỜI DUYỆT: ${moTaSua(mo)}`, { canNguoi: true, planId: mo.id })
            continue
        }
        let viec: ViecSua
        try { viec = await soatChuongTrinh(ctx, ch, pol, svc, k, now) } catch (e: any) {
            if (laLoiTokenShopee(e)) throw e
            dong('failed', `Không soát được chương trình Pilot "${k.data?.ten}" (mã ${k.result.dealId}): ${loiNgan(e)} — lượt sau thử lại.`)
            continue
        }
        if (!viec) continue
        if ('canNguoi' in viec) { dong('skipped', viec.canNguoi, { canNguoi: true }); continue }
        const khoa = `combo-sua:${k.result.dealId}:${viec.viec}:${(viec.mon || []).map(m => m.itemId).sort().join(',')}:${ngayVN(now)}`
        let sua = await ctx.kho.timKeHoachTheoKhoa(khoa)
        if (!sua) {
            sua = await ctx.kho.taoKeHoach(keHoachMoi('combo-sua', {
                channelId: ch.id, channelName: ch.name, dealLoai: k.kind, loaiGoc: k.data?.loai, dealId: Number(k.result.dealId), dealTen: k.data?.ten, planGoc: k.id,
                viec: viec.viec, ...(viec.mon ? { mon: viec.mon } : {}), lyDo: viec.lyDo, batDau: k.result?.batDau ?? k.data?.batDau, ketThuc: k.result?.ketThuc ?? k.data?.ketThuc, may: true,
            }, khoa, ctx.nguoi))
        }
        if (sua.status !== 'draft') continue
        if (tuDong) lines.push(await chayMay(ctx, sua, moTaSua(sua)))
        else dong('draft', `CHỜ NGƯỜI DUYỆT: ${moTaSua(sua)}`, { canNguoi: true, planId: sua.id })
    }
    const sapHet = dangChay.filter(k => Number(k.result?.ketThuc ?? k.data?.ketThuc) - now < NGAY)
    if (sapHet.length) dong('skipped', `${sapHet.length} chương trình Pilot hết hạn trong 24 giờ: ${sapHet.map(k => `"${k.data?.ten}" (${gioVN(Number(k.result?.ketThuc ?? k.data?.ketThuc))})`).join(', ').slice(0, 300)}.`)

    // 3) tự lập từ gợi ý
    if (pol.automation.combo?.tuLap) {
        const nhapMo = ds.filter(k => (k.kind === 'combo' || k.kind === 'addon') && (k.status === 'draft' || k.status === 'running'))
        if (nhapMo.length) {
            if (tuDong) {
                // nháp máy lập mà phí đủ tin (vd. lập lúc Xem trước / lúc máy bị dừng) ⇒ giờ Tự động thì chạy; nháp người lập: để người
                const may = nhapMo.find(k => k.status === 'draft' && String(k.idempotencyKey || '').startsWith('combo:') && !k.data?.feeWarning)
                if (may && dangChay.length < TRAN_DEAL_PILOT_MOI_GIAN) lines.push(await chayMay(ctx, may, `tạo "${may.data?.ten}"`))
                else dong('draft', `${nhapMo.length} kế hoạch combo / quà tặng CHỜ NGƯỜI DUYỆT — chu kỳ không lập thêm.`, { canNguoi: true })
            } else dong('draft', `${nhapMo.length} kế hoạch combo / quà tặng chờ duyệt — chu kỳ không lập thêm.`)
        } else if (dangChay.length >= TRAN_DEAL_PILOT_MOI_GIAN) {
            dong('skipped', `Gian đã có ${dangChay.length} chương trình Pilot đang / sắp chạy (tối đa ${TRAN_DEAL_PILOT_MOI_GIAN}) — không lập thêm.`)
        } else {
            for (const l of await tuLapMot(ctx, ch, pol, ds, dangChay, tuDong, now)) lines.push(l)
        }
    }
    return lines
}

async function tuLapMot(ctx: NgCanh, ch: any, pol: ChinhSachPilot, ds: KeHoach[], dangChay: KeHoach[], tuDong: boolean, now: number): Promise<any[]> {
    let g: Awaited<ReturnType<typeof goiYCombo>>
    try { g = await goiYCombo(ctx, { ch, pol, now }) } catch (e: any) {
        return [{ action: 'combo', status: 'failed', message: `Không lập được gợi ý combo / quà tặng: ${loiNgan(e)}` }]
    }
    const daHuy = new Set(ds.filter(k => k.status === 'cancelled' && !k.result?.tuHuy && now - k.updatedAt < NHO_HUY_MS).map(k => String(k.data?.goiYId || '')).filter(Boolean))
    const monDangChay = new Set(dangChay.flatMap(monCuaChuongTrinh))
    const ung = g.goiY.find(x => !daHuy.has(x.id) && !monCuaGoiY(x).some(id => monDangChay.has(id)))
    if (!ung) {
        return [{ action: 'combo', status: 'skipped', message: g.goiY.length ? 'Các gợi ý combo / quà tặng đều vừa bị người huỷ hoặc trùng món đang chạy — không lập thêm.' : `Chưa có gợi ý combo / quà tặng nào đủ điều kiện${g.canhBao.length ? ` (${g.canhBao[0].slice(0, 200)})` : ' — giỏ hàng 90 ngày còn mỏng'}.` }]
    }
    let k: KeHoach
    try { k = await lapKeHoachCombo(ctx, { ...dauVaoTuGoiY(ung), channelId: ch.id, idempotencyKey: `combo:${ung.id}:${ngayVN(now)}`, tuDong }) } catch (e: any) {
        if (laLoiTokenShopee(e)) throw e
        return [{ action: 'combo', status: 'skipped', message: `Không lập được «${ung.ten}» từ gợi ý: ${loiNgan(e, 300)}` }]
    }
    if (k.status !== 'draft') return []
    if (tuDong && !k.data?.feeWarning) return [await chayMay(ctx, k, `tạo "${k.data?.ten}"`)]
    const loai = k.kind === 'combo' ? 'combo' : k.data?.loai === 'qua-tang' ? 'quà tặng' : 'mua kèm'
    return [{
        action: 'combo', status: 'draft', planId: k.id,
        message: `Lập nháp ${loai} «${k.data?.ten}» — ${String(k.data?.lyDo || '').slice(0, 200)}${k.data?.feeWarning ? ` · phí sàn chưa đủ tin nên CHỜ NGƯỜI DUYỆT: ${String(k.data.feeWarning).slice(0, 200)}` : ' · duyệt ở tab Combo & Quà tặng.'}`,
        ...(tuDong ? { canNguoi: true } : {}),
    }]
}

// ─── Trạng thái cho giao diện ───────────────────────────────────────────────────

/** Tab «Combo & Quà tặng»: gợi ý, chương trình Pilot, kế hoạch, (live = true) chương trình đang có trên Shopee. */
export async function xayTrangThaiCombo(ctx: NgCanh, o: { live?: boolean } = {}): Promise<any> {
    const { cfg, kenh, ch, may, cheDo } = await docCauHinh(ctx)
    const pol = cfg.policy
    const kenhUi = kenh.map(c => ({ id: c.id, name: c.name, authorized: !!(c.accessToken && c.shopId) }))
    const chinhSach = { enabled: !!pol.automation.combo?.enabled, tuLap: !!pol.automation.combo?.tuLap, maxComboDays: pol.maxComboDays }
    if (!ch) return { channel: null, channels: kenhUi, policy: chinhSach, mode: cheDo, suggestions: [], deals: [], plans: [], warnings: [kenh.length ? 'Chọn gian Shopee.' : 'Cửa hàng chưa kết nối gian Shopee nào.'] }
    const now = Date.now()
    const warnings: string[] = []
    const ds = (await ctx.kho.dsKeHoachTheoLoai(['combo', 'addon', 'combo-sua'], now - 120 * NGAY)).filter(k => String(k.data?.channelId || '') === String(ch.id))
    let g: Awaited<ReturnType<typeof goiYCombo>> = { goiY: [], soLieu: null, canhBao: [] }
    try { g = await goiYCombo(ctx, { ch, pol, now }) } catch (e: any) { warnings.push(`Không lập được gợi ý: ${loiNgan(e)}`) }
    const deals = ds.filter(k => (k.kind === 'combo' || k.kind === 'addon') && Number(k.result?.dealId) > 0 && ['succeeded', 'partial', 'uncertain'].includes(k.status)).map(k => {
        const bd = Number(k.result?.batDau ?? k.data?.batDau), kt = Number(k.result?.ketThuc ?? k.data?.ketThuc)
        return {
            planId: k.id, kind: k.kind, loai: k.data?.loai, ten: k.data?.ten, dealId: Number(k.result.dealId), batDau: bd, ketThuc: kt, status: k.status,
            trangThai: k.result?.daKetThuc ? 'da-ket-thuc' : kt <= now ? 'het-han' : bd > now ? 'sap-chay' : 'dang-chay',
            mon: monCuaChuongTrinh(k), monGo: k.result?.monGo || [], quyTac: k.result?.quyTac || k.data?.quyTac || null,
            chiToiThieu: k.data?.chiToiThieu ?? null, soQua: k.data?.soQua ?? null, lyDoKetThuc: k.result?.lyDoKetThuc ?? null,
        }
    })
    /* gợi ý có món đang nằm trong chương trình Pilot còn hiệu lực (05/12/2026): chuKyCombo bỏ qua các gợi ý này khi tự lập —
       giao diện phải nói ra, không thì người thấy thẻ đứng đầu mà máy không lập, tưởng máy hỏng. Đánh dấu + dồn xuống cuối, giữ thứ tự điểm. */
    const monCt = new Map<string, string>()
    for (const d of deals) {
        if (d.trangThai !== 'dang-chay' && d.trangThai !== 'sap-chay') continue
        for (const id of d.mon) if (!monCt.has(id)) monCt.set(id, String(d.ten || `mã ${d.dealId}`))
    }
    const suggestions = g.goiY.map(x => {
        const trung = [...new Set(monCuaGoiY(x).filter(id => monCt.has(id)).map(id => monCt.get(id) as string))]
        return trung.length ? { ...x, trungVoi: trung } : x
    })
    suggestions.sort((a, b) => Number(!!a.trungVoi) - Number(!!b.trungVoi))
    let shopDeals: any = null
    if (o.live) {
        try {
            const svc = await dichVuCuaLuot(ctx, ch)
            const cuaPilot = new Set(deals.map(d => `${d.kind}:${d.dealId}`))
            const combo = [...await km.dsCombo(svc, 'dang-chay'), ...await km.dsCombo(svc, 'sap-chay')]
            const muaKem = [...await km.dsMuaKem(svc, 'ongoing'), ...await km.dsMuaKem(svc, 'upcoming')]
            shopDeals = {
                combo: combo.map(c => ({ ...c, cuaPilot: cuaPilot.has(`combo:${c.id}`), moTa: c.quyTac ? moTaQuyTac(c.quyTac) : null })),
                addon: muaKem.map(m => ({ ...m, cuaPilot: cuaPilot.has(`addon:${m.id}`) })),
            }
        } catch (e: any) { warnings.push(`Không đọc được chương trình đang có trên Shopee: ${loiNgan(e)}`) }
    }
    return {
        channel: { id: ch.id, name: ch.name }, channels: kenhUi, policy: chinhSach, mode: cheDo, machineBlocked: may.chanMay || null,
        suggestions, stats: g.soLieu, suggestionWarnings: g.canhBao,
        deals, plans: ds.slice(0, 100), shopDeals, warnings,
        limits: { dealsPerChannel: TRAN_DEAL_PILOT_MOI_GIAN, itemsPerCombo: TRAN_MON_COMBO, subItems: TRAN_MON_PHU, nameMax: TEN_TOI_DA },
    }
}
