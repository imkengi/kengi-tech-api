/* ═══════════════════════════════════════════════════════════════════════════════
 *  HOÁ ĐƠN QUẢNG CÁO TIKTOK (TikTok For Business) — ĐỌC CHỮ TỪ PDF (08/12/2026)
 *
 *  Chủ shop: «có những hoá đơn của tiktok gửi về nè, lấy làm chi phí chứ».
 *  Hàm THUẦN (không DB, không mạng) — scripts/check-hoa-don-tiktok.ts.
 *
 *  Đo 08/12/2026 trên thư thật trong hộp thư đã gắn của cửa hàng:
 *   - người gửi "noreply-invoice", tiêu đề "TikTok For Business Receipt # VNTT<số>",
 *     tệp "VNTT<số>-<mã khách hàng>-Invoice.pdf"; khoảng 1 thư / 1–2 ngày (TikTok tự trừ thẻ).
 *   - PDF 3 trang. Trang 1 "TAX INVOICE": TIKTOK PTE. LTD. (Singapore), "Tax Registration
 *     Number：<MST 10 số cấp cho nhà cung cấp nước ngoài>"; Invoice No. / Invoice Date
 *     ("07, December, 2026"); một dòng "Advertising Fees | Autopay On Account | <tiền VND>";
 *     "Subtotal (excluding Tax)", "Total Tax @10%", "Total Amount Due". Ô "Tax #" của người
 *     mua để TRỐNG.
 *   - Trang 2 "Consumption Details": Period "yyyy-mm-dd ~ yyyy-mm-dd", Total Consumption,
 *     "Prepay Amount" (TRỪ ra), Subtotal, "TAX@10.000000%", "Total in VND".
 *   - Trang 3: "Please refer to the prepay invoice VNTT…" ⇒ phần trả trước có hoá đơn RIÊNG.
 *     Mỗi số hoá đơn ghi đúng MỘT lần thì cộng mọi hoá đơn = tổng tiêu thụ, không trùng.
 *
 *  Nguyên tắc: THÀ BỎ QUA CÒN HƠN GHI SAI. Mọi con số phải tự khớp nhau (trước thuế + thuế =
 *  tổng; thuế = trước thuế × thuế suất), thiếu hay lệch là trả { ok: false, lyDo } để người
 *  nhập tay — không đoán.
 * ═══════════════════════════════════════════════════════════════════════════════ */

/** Tên pháp nhân in trên hoá đơn (đặt tên NCC cho phiếu chi). */
export const TEN_NCC_TIKTOK = 'TikTok Pte. Ltd.'

export interface HoaDonTikTok {
    /** Số hoá đơn, vd VNTT… */
    soHoaDon: string
    /** Ngày hoá đơn 'YYYY-MM-DD' (ngày in trên hoá đơn — hiểu là ngày VN) */
    ngay: string
    mstBan: string
    tienTruocThue: number
    /** % — 0 khi hoá đơn không có dòng thuế */
    thueSuat: number
    tienThue: number
    tongTien: number
    /** "Advertising Fees" … */
    noiDung: string
    /** Kỳ tiêu thụ ở trang 2 (có thể thiếu) */
    kyTu: string | null
    kyDen: string | null
    /** Hoá đơn trả trước được nhắc ở trang cuối (phần đã trừ ra) */
    hdTraTruoc: string | null
    tienTraTruoc: number | null
}

export type KetQuaDocTikTok = { ok: true; hd: HoaDonTikTok } | { ok: false; lyDo: string }

const SO = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?)`
const THANG: Record<string, number> = {
    january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
    july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
}

/** "1,851,983" → 1851983; "2011983.0" → 2011983. Không đọc được ⇒ NaN. */
export function docSoTien(s: string): number {
    const n = parseFloat(String(s ?? '').replace(/,/g, ''))
    return Number.isFinite(n) ? Math.round(n) : NaN
}

/**
 * Tên tệp đính kèm có phải hoá đơn TikTok For Business không — trả SỐ HOÁ ĐƠN (VNTT…) hoặc null.
 * Đo 08/12/2026: "VNTT<12 số>-<mã khách>-Invoice.pdf".
 */
export function soHoaDonTuTenTep(ten: string): string | null {
    const m = /^(VNTT\d{6,})(?:[-_ .][^/\\]*)?\.pdf$/i.exec(String(ten || '').trim())
    return m ? m[1].toUpperCase() : null
}

/** Số đứng ngay sau một nhãn (cho phép ≤ 40 ký tự không phải số xen giữa, kể cả xuống dòng). */
function soSauNhan(t: string, nhan: string): number | null {
    const m = new RegExp(`${nhan}[^\\d]{0,40}?${SO}`, 'i').exec(t)
    return m ? docSoTien(m[1]) : null
}

function ngayHopLe(y: number, m: number, d: number): string | null {
    if (!(y >= 2020 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null
    const dt = new Date(Date.UTC(y, m - 1, d))
    if (dt.getUTCMonth() !== m - 1) return null                     // 31/11 …
    return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
}

function docNgayHoaDon(t: string): string | null {
    // "07, December, 2026" (đo 08/12/2026) — chấp nhận cả "7 December 2026"
    const m = /(\d{1,2})\s*,?\s*(January|February|March|April|May|June|July|August|September|October|November|December)\s*,?\s*(\d{4})/i.exec(t)
    if (m) return ngayHopLe(Number(m[3]), THANG[m[2].toLowerCase()], Number(m[1]))
    // "December 7, 2026"
    const m2 = /(January|February|March|April|May|June|July|August|September|October|November|December)\s+(\d{1,2})\s*,?\s*(\d{4})/i.exec(t)
    if (m2) return ngayHopLe(Number(m2[3]), THANG[m2[1].toLowerCase()], Number(m2[2]))
    // "Invoice Date 2026-12-07"
    const m3 = /Invoice\s*Date[^\d]{0,20}(\d{4})-(\d{2})-(\d{2})/i.exec(t)
    if (m3) return ngayHopLe(Number(m3[1]), Number(m3[2]), Number(m3[3]))
    return null
}

/** Bộ ba (trước thuế, thuế, tổng) tự khớp: lệch ≤ 1đ do làm tròn. */
function boBaKhop(truoc: number | null, thue: number | null, tong: number | null, suat: number | null): boolean {
    if (truoc == null || thue == null || tong == null || !Number.isFinite(truoc + thue + tong)) return false
    if (!(tong > 0) || truoc < 0 || thue < 0) return false
    if (Math.abs(truoc + thue - tong) > 1) return false
    if (suat != null && Math.abs(Math.round(truoc * suat / 100) - thue) > 1) return false
    return true
}

/**
 * Đọc chữ (pdf-parse) của MỘT hoá đơn TikTok For Business.
 * `soTuTenTep` = số lấy từ tên tệp (soHoaDonTuTenTep) — có thì chữ trong PDF PHẢI chứa đúng số đó.
 */
export function docHoaDonTikTok(vanBan: string, soTuTenTep?: string | null): KetQuaDocTikTok {
    const t = String(vanBan || '').replace(/ /g, ' ').replace(/[ \t]+/g, ' ')
    if (t.trim().length < 50) return { ok: false, lyDo: 'PDF không có lớp chữ (dạng ảnh) — nhập tay' }
    if (!/TIKTOK\s+PTE\.?\s*LTD/i.test(t)) return { ok: false, lyDo: 'không thấy "TIKTOK PTE. LTD." — không phải hoá đơn TikTok For Business' }
    if (/CREDIT\s+(NOTE|MEMO)|DEBIT\s+NOTE/i.test(t)) return { ok: false, lyDo: 'giấy báo có / điều chỉnh — chưa tự đọc, nhập tay' }
    if (/(Amount|Total)\s+in\s+(USD|SGD)\b/i.test(t)) return { ok: false, lyDo: 'hoá đơn tính bằng ngoại tệ — chưa tự đọc, nhập tay' }
    if (!/(Amount|Total)\s+in\s+VND/i.test(t)) return { ok: false, lyDo: 'không thấy đơn vị tiền VND' }

    // ── MST người bán (10 số) ──
    const mMst = /Tax\s*Registration\s*Number\s*[:：]?\s*(\d{10}(?:-\d{3})?)/i.exec(t)
    if (!mMst) return { ok: false, lyDo: 'không đọc được "Tax Registration Number" của TikTok' }

    // ── Số hoá đơn: tên tệp là gốc, chữ trong PDF phải có đúng số đó ──
    const trongPdf = /Invoice\s*No\.?\s*[:：]?\s*(VNTT\d{6,})/i.exec(t)?.[1]?.toUpperCase() || null
    let soHoaDon = soTuTenTep ? String(soTuTenTep).toUpperCase() : trongPdf
    if (!soHoaDon) {
        // Không có tên tệp: số VNTT đầu tiên KHÔNG đứng sau "prepay invoice"
        const ds = [...t.matchAll(/(prepay\s+invoice\s*[:：]?\s*)?(VNTT\d{6,})/gi)].filter(m => !m[1]).map(m => m[2].toUpperCase())
        soHoaDon = ds[0] || null
    }
    if (!soHoaDon) return { ok: false, lyDo: 'không đọc được số hoá đơn (VNTT…)' }
    if (soTuTenTep && !new RegExp(`\\b${soHoaDon}\\b`, 'i').test(t)) return { ok: false, lyDo: `chữ trong PDF không có số ${soHoaDon} như tên tệp` }

    const ngay = docNgayHoaDon(t)
    if (!ngay) return { ok: false, lyDo: 'không đọc được ngày hoá đơn' }

    // ── Tiền: ưu tiên bảng trang 1, rơi về bảng trang 2; bộ ba PHẢI tự khớp ──
    const mThue1 = new RegExp(`Total\\s*Tax\\s*@\\s*(\\d+(?:\\.\\d+)?)\\s*%[^\\d]{0,40}?${SO}`, 'i').exec(t)
    const cach1 = {
        truoc: soSauNhan(t, String.raw`Subtotal\s*\(\s*excluding\s+Tax\s*\)`),
        suat: mThue1 ? Number(mThue1[1]) : null,
        thue: mThue1 ? docSoTien(mThue1[2]) : null,
        tong: soSauNhan(t, String.raw`Total\s*Amount\s*Due`),
    }
    const mThue2 = new RegExp(`(?<!Total\\s{0,3})TAX\\s*@\\s*(\\d+(?:\\.\\d+)?)\\s*%[^\\d]{0,40}?${SO}`, 'i').exec(t)
    const cach2 = {
        truoc: soSauNhan(t, String.raw`\bSubtotal\b(?!\s*(?:before|\())`),
        suat: mThue2 ? Number(mThue2[1]) : null,
        thue: mThue2 ? docSoTien(mThue2[2]) : null,
        tong: soSauNhan(t, String.raw`Total\s*in\s*VND`),
    }
    // Hoá đơn không có dòng thuế nào: thuế 0, trước thuế phải bằng tổng
    const khongThue = !mThue1 && !mThue2 && !/\bTAX\s*@/i.test(t)
    if (khongThue) { cach1.thue = 0; cach1.suat = 0 }
    const chon = boBaKhop(cach1.truoc, cach1.thue, cach1.tong, cach1.suat) ? cach1
        : boBaKhop(cach2.truoc, cach2.thue, cach2.tong, cach2.suat) ? cach2 : null
    if (!chon) {
        return { ok: false, lyDo: `số tiền không tự khớp (trước thuế ${cach1.truoc ?? '?'} + thuế ${cach1.thue ?? '?'} ≠ tổng ${cach1.tong ?? '?'}) — nhập tay` }
    }
    // Hai bảng cùng đọc được mà khác tổng ⇒ không biết tin bảng nào
    if (chon === cach1 && cach2.tong != null && Number.isFinite(cach2.tong) && Math.abs(cach2.tong - (cach1.tong as number)) > 1
        && boBaKhop(cach2.truoc, cach2.thue, cach2.tong, cach2.suat)) {
        return { ok: false, lyDo: `tổng trang 1 (${cach1.tong}) khác tổng trang 2 (${cach2.tong}) — nhập tay` }
    }

    // ── Kỳ tiêu thụ: ô bảng có thể xuống dòng giữa chừng ("2026-12-\n01") ⇒ đọc trên bản bỏ khoảng trắng ──
    const gon = t.replace(/\s+/g, '')
    const mKy = /(\d{4}-\d{2}-\d{2})[~～](\d{4}-\d{2}-\d{2})/.exec(gon)
    const kyTu = mKy && ngayHopLe(+mKy[1].slice(0, 4), +mKy[1].slice(5, 7), +mKy[1].slice(8, 10)) ? mKy[1] : null
    const kyDen = mKy && ngayHopLe(+mKy[2].slice(0, 4), +mKy[2].slice(5, 7), +mKy[2].slice(8, 10)) ? mKy[2] : null

    const hdTraTruoc = /prepay\s+invoice\s*[:：]?\s*(VNTT\d{6,})/i.exec(t)?.[1]?.toUpperCase() || null
    const tienTraTruoc = soSauNhan(t, String.raw`Prepay\s*Amount`)

    return {
        ok: true,
        hd: {
            soHoaDon, ngay, mstBan: mMst[1],
            tienTruocThue: chon.truoc as number,
            thueSuat: chon.suat ?? 0,
            tienThue: chon.thue as number,
            tongTien: chon.tong as number,
            noiDung: /Advertising\s+Fees?/i.test(t) ? 'Advertising Fees' : 'TikTok For Business',
            kyTu: kyTu && kyDen ? kyTu : null,
            kyDen: kyTu && kyDen ? kyDen : null,
            hdTraTruoc: hdTraTruoc && hdTraTruoc !== soHoaDon ? hdTraTruoc : null,
            tienTraTruoc: tienTraTruoc != null && Number.isFinite(tienTraTruoc) && tienTraTruoc > 0 ? tienTraTruoc : null,
        },
    }
}

/** Khoá chống trùng của phiếu chi (Expense.sourceRef). */
export function khoaHoaDonTikTok(hd: Pick<HoaDonTikTok, 'mstBan' | 'soHoaDon'>): string {
    return `TIKTOK|${hd.mstBan}|${hd.soHoaDon}`
}

/** Ngày 'YYYY-MM-DD' (ngày VN) → mốc 00:00 giờ VN. */
export function ngayVn(ymd: string): Date {
    return new Date(`${ymd}T00:00:00+07:00`)
}

const ddmm = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`
const vnd = (n: number) => Math.round(n).toLocaleString('vi-VN')

/**
 * Diễn giải phiếu chi. Thuế in trên hoá đơn GHI RÕ là "không khấu trừ": đây là hoá đơn của công ty
 * nước ngoài (TikTok Singapore) tự kê khai thuế, ô MST người mua để trống — không phải hoá đơn GTGT
 * Việt Nam, cũng không có chứng từ nộp thuế thay. Nên phiếu chi để vatAmount = 0 (cả số tiền vào chi
 * phí, không lọt vào thuế GTGT được khấu trừ). Kế toán có chứng từ khác thì tự sửa phiếu.
 */
export function moTaChiPhiTikTok(hd: HoaDonTikTok): string {
    const ky = hd.kyTu && hd.kyDen ? `, kỳ ${ddmm(hd.kyTu)}–${ddmm(hd.kyDen)}/${hd.kyDen.slice(0, 4)}` : ''
    const thue = hd.tienThue > 0 ? `; gồm thuế ${hd.thueSuat}% ${vnd(hd.tienThue)}đ do TikTok thu — không khấu trừ` : ''
    return `Quảng cáo TikTok — HĐ ${hd.soHoaDon}${ky} (${hd.noiDung})${thue}`.slice(0, 500)
}
