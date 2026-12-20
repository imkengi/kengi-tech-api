// ─────────────────────────────────────────────────────────────────────────────
//  BÁO CÁO TÀI CHÍNH — MỘT bản tính duy nhất cho B01 / B02 / B03
//
//  Trước 03/09/2026 có BA bản tính song song, và chúng ra ba con số khác nhau:
//    · routes/financialStatements.ts  → màn Kế Toán   (danh sách trắng 22 mã TK)
//    · routes/tax.ts                  → màn Thuế      (gom theo chữ số đầu + số bù)
//    · routes/mcpAccountingTools.ts   → trợ lý AI     (danh sách trắng thứ ba)
//  Cùng một cửa hàng, cùng một ngày, hai màn hình ra hai tổng tài sản — kế toán
//  mất buổi truy nguyên một chênh lệch KHÔNG có trong sổ, nó chỉ do hai công thức
//  gom. Nay cả ba nơi gọi file này; muốn đổi cách tính thì đổi ở ĐÂY.
//
//  Ba nguyên tắc của bản gộp:
//
//  1. KHÔNG BỎ IM LẶNG MÃ NÀO. Bản cũ lọc theo danh sách trắng nên 1381 (hàng
//     thiếu chờ xử lý), 3381, 335, 413… biến mất khỏi báo cáo — hàng đã mất khỏi
//     kho mà giá trị không hiện ở đâu. Nay mọi mã có phát sinh đều được xếp nhóm;
//     mã không thuộc nhóm 1–8 (ví dụ 911 đang treo) đi vào `khongPhanLoai` và
//     được NÓI RA, chứ không rơi mất.
//
//  2. KHÔNG BÙ SỐ ĐỂ BẢNG TỰ CÂN. Bản tax.ts cộng thêm dòng 421 = doanh thu −
//     chi phí, mà bút toán kép thì tổng Nợ luôn bằng tổng Có, nên đẳng thức
//     Tài sản = Nợ + Vốn LUÔN đúng — ô "Cân đối ✓" không phát hiện được gì.
//     Nay tách bạch: `lechTrinhBay` là chênh lệch thật trên mặt báo cáo,
//     `loiNhuanChuaKetChuyen` giải thích nó, và `lechKhongGiaiThichDuoc` mới là
//     con số đáng báo động.
//
//  3. ĐỌC HỎNG ≠ BẰNG 0. Bản cũ `catch { entries = [] }` rồi tính tiếp, nên lỗi
//     đọc sổ hiện ra thành "doanh thu 0đ". Nay trả cờ `docDuoc: false` để nơi gọi
//     nói thật với người dùng.
//
//  Ghi chú vận hành: pool prod mỗi cửa hàng chỉ 1 kết nối nên các truy vấn ở đây
//  chạy TUẦN TỰ — Promise.all chỉ xếp hàng chứ không nhanh hơn, mà lỗi thì khó lần.
// ─────────────────────────────────────────────────────────────────────────────

import { accountName } from './chartOfAccounts'

/* ═══════════════════════════════════════════════════════════════════════════
 *  Đọc sổ
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface DongSo {
    debitAccount: string
    creditAccount: string
    amount: number
    debitAccountName?: string | null
    creditAccountName?: string | null
}

export interface LatSo {
    dong: DongSo[]
    /** false = KHÔNG đọc được sổ. Đừng trình bày như "không có số liệu". */
    docDuoc: boolean
}

const RONG: LatSo = { dong: [], docDuoc: false }

async function docSo(prisma: any, where: any): Promise<LatSo> {
    try {
        const dong = await prisma.journalEntry.findMany({
            where,
            select: {
                debitAccount: true, debitAccountName: true,
                creditAccount: true, creditAccountName: true,
                amount: true,
            },
        })
        return { dong: Array.isArray(dong) ? dong : [], docDuoc: true }
    } catch (e: any) {
        console.error('[baoCaoTaiChinh] KHÔNG đọc được sổ nhật ký:', e?.message || e)
        return RONG
    }
}

/* ═══════════════════════════════════════════════════════════════════════════
 *  Cộng theo tài khoản
 * ═══════════════════════════════════════════════════════════════════════════ */

/** Tổng phát sinh một bên của nhóm tài khoản bắt đầu bằng `ma`. */
function ben(dong: DongSo[], ma: string, phia: 'no' | 'co'): number {
    let t = 0
    for (const e of dong) {
        const code = phia === 'no' ? e.debitAccount : e.creditAccount
        if (code && code.startsWith(ma)) t += e.amount || 0
    }
    return t
}

/** Số dư bên Nợ (Nợ − Có) — dùng cho tài sản và chi phí. */
export const duNo = (dong: DongSo[], ma: string) => ben(dong, ma, 'no') - ben(dong, ma, 'co')
/** Số dư bên Có (Có − Nợ) — dùng cho nợ phải trả, vốn và doanh thu. */
export const duCo = (dong: DongSo[], ma: string) => ben(dong, ma, 'co') - ben(dong, ma, 'no')

/**
 * Gộp tài khoản chi tiết về tài khoản cấp 1 để bảng đọc được:
 *   1111 → 111 · 3331 → 333 · 1381 → 138 · 131-SHOPEE → 131
 * Mã ngắn hơn 3 ký tự giữ nguyên (không đoán bừa).
 */
export function gocTK(ma: string): string {
    const s = String(ma || '').trim()
    if (s.length <= 3) return s
    const dau = s.slice(0, 3)
    return /^\d{3}$/.test(dau) ? dau : s
}

type Nhom = 'tsNganHan' | 'tsDaiHan' | 'noPhaiTra' | 'vonChuSoHuu' | 'kqkd' | 'khac'

/** Xếp nhóm theo chữ số đầu của mã tài khoản Việt Nam (TT133/TT200). */
export function nhomTK(ma: string): Nhom {
    const c = String(ma || '').charAt(0)
    if (c === '1') return 'tsNganHan'
    if (c === '2') return 'tsDaiHan'
    if (c === '3') return 'noPhaiTra'
    if (c === '4') return 'vonChuSoHuu'
    if (c === '5' || c === '6' || c === '7' || c === '8') return 'kqkd'
    return 'khac'
}

/* ═══════════════════════════════════════════════════════════════════════════
 *  B01 — Bảng cân đối kế toán
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface DongB01 {
    /** mã tài khoản cấp 1 (111, 131, 331…) */
    ma: string
    ten: string
    /** số dư kỳ này, đã theo bản chất tài khoản (tài sản dư Nợ, nguồn vốn dư Có) */
    kyNay: number
    /** số dư đầu năm; null = không xin so sánh */
    kyTruoc: number | null
}

export interface KetQuaB01 {
    ngay: string
    ngayTruoc: string | null

    taiSanNganHan: DongB01[]
    taiSanDaiHan: DongB01[]
    noPhaiTra: DongB01[]
    vonChuSoHuu: DongB01[]
    /** mã ngoài nhóm 1–8 (911, mã lạ) — hiện ra chứ KHÔNG bỏ */
    khongPhanLoai: DongB01[]

    tongTaiSanNganHan: number
    tongTaiSanDaiHan: number
    tongTaiSan: number
    tongNoPhaiTra: number
    tongVonChuSoHuu: number
    tongNguonVon: number
    tongKhongPhanLoai: number

    tongTaiSanTruoc: number
    tongNoPhaiTraTruoc: number
    tongVonChuSoHuuTruoc: number

    /** lãi/lỗ luỹ kế CHƯA kết chuyển sang 421 (số dư còn lại ở TK 5–8) */
    loiNhuanChuaKetChuyen: number

    /** chênh lệch thấy trên mặt báo cáo: tổng tài sản − tổng nguồn vốn */
    lechTrinhBay: number
    /** phần chênh lệch KHÔNG giải thích được bằng lãi chưa kết chuyển hay TK lạ */
    lechKhongGiaiThichDuoc: number
    /** true khi sổ thật sự cân (đã trừ phần giải thích được) */
    canDoi: boolean
    giaiThichLech: string | null

    docDuoc: boolean
    soDong: number
}

function dungDongB01(
    dong: DongSo[],
    dongTruoc: DongSo[] | null,
    nhomCan: Nhom,
    phia: 'no' | 'co',
): DongB01[] {
    /* Gom theo tài khoản cấp 1 rồi mới cộng — nếu cộng theo prefix trên mã thô,
     * một cửa hàng dùng cả 111 lẫn 1111 sẽ bị đếm hai lần. */
    const ten = new Map<string, string>()
    const maCo = new Set<string>()
    for (const e of dong) {
        for (const [ma, nm] of [
            [e.debitAccount, e.debitAccountName],
            [e.creditAccount, e.creditAccountName],
        ] as const) {
            if (!ma) continue
            const g = gocTK(ma)
            if (nhomTK(g) !== nhomCan) continue
            maCo.add(g)
            if (!ten.has(g)) ten.set(g, accountName(g) || String(nm || '') || g)
        }
    }

    const tinh = (ds: DongSo[], ma: string) => Math.round(phia === 'no' ? duNo(ds, ma) : duCo(ds, ma))

    return Array.from(maCo).sort().map(ma => ({
        ma,
        ten: ten.get(ma) || ma,
        kyNay: tinh(dong, ma),
        kyTruoc: dongTruoc ? tinh(dongTruoc, ma) : null,
    }))
}

export async function tinhB01(
    prisma: any,
    opts: { ngay: string; soSanh?: boolean },
): Promise<KetQuaB01> {
    const ngay = opts.ngay
    const ngayTruoc = opts.soSanh ? `${Number(ngay.slice(0, 4)) - 1}-12-31` : null

    // TUẦN TỰ: pool prod = 1 kết nối
    const nay = await docSo(prisma, { date: { lte: ngay } })
    const truoc = ngayTruoc ? await docSo(prisma, { date: { lte: ngayTruoc } }) : null

    const d = nay.dong
    const dt = truoc ? truoc.dong : null

    const taiSanNganHan = dungDongB01(d, dt, 'tsNganHan', 'no')
    const taiSanDaiHan = dungDongB01(d, dt, 'tsDaiHan', 'no')
    const noPhaiTra = dungDongB01(d, dt, 'noPhaiTra', 'co')
    const vonChuSoHuu = dungDongB01(d, dt, 'vonChuSoHuu', 'co')
    const khongPhanLoai = dungDongB01(d, dt, 'khac', 'no')

    const cong = (rows: DongB01[], k: 'kyNay' | 'kyTruoc') =>
        rows.reduce((s, r) => s + (k === 'kyNay' ? r.kyNay : (r.kyTruoc ?? 0)), 0)

    const tongTaiSanNganHan = cong(taiSanNganHan, 'kyNay')
    const tongTaiSanDaiHan = cong(taiSanDaiHan, 'kyNay')
    const tongTaiSan = tongTaiSanNganHan + tongTaiSanDaiHan
    const tongNoPhaiTra = cong(noPhaiTra, 'kyNay')
    const tongVonChuSoHuu = cong(vonChuSoHuu, 'kyNay')
    const tongKhongPhanLoai = cong(khongPhanLoai, 'kyNay')

    /* Lãi/lỗ chưa kết chuyển: số dư còn nằm ở nhóm 5–8. Sau khi khoá sổ đúng
     * cách thì bằng 0 vì đã đẩy hết sang 421. */
    const loiNhuanChuaKetChuyen = Math.round(
        duCo(d, '5') + duCo(d, '7') - duNo(d, '6') - duNo(d, '8'),
    )

    const tongNguonVon = tongNoPhaiTra + tongVonChuSoHuu
    const lechTrinhBay = tongTaiSan - tongNguonVon
    const lechKhongGiaiThichDuoc = Math.round(
        lechTrinhBay + tongKhongPhanLoai - loiNhuanChuaKetChuyen,
    )
    const canDoi = Math.abs(lechKhongGiaiThichDuoc) < 1

    let giaiThichLech: string | null = null
    if (!nay.docDuoc) {
        giaiThichLech = 'KHÔNG đọc được sổ nhật ký — mọi con số dưới đây chưa dùng được, và số 0 ở đây KHÔNG có nghĩa là không có phát sinh.'
    } else if (Math.abs(lechTrinhBay) < 1) {
        giaiThichLech = null
    } else if (canDoi && Math.abs(loiNhuanChuaKetChuyen) >= 1) {
        const dau = loiNhuanChuaKetChuyen >= 0 ? 'lãi' : 'lỗ'
        giaiThichLech = `Lệch ${Math.abs(lechTrinhBay).toLocaleString('vi-VN')}đ ĐÚNG BẰNG ${dau} trong kỳ chưa kết chuyển sang TK 421 — sổ KHÔNG hỏng, chỉ là chưa khoá sổ. Vào Kế toán → Kết chuyển cuối kỳ để bảng cân.`
    } else if (canDoi && Math.abs(tongKhongPhanLoai) >= 1) {
        giaiThichLech = `Lệch ${Math.abs(lechTrinhBay).toLocaleString('vi-VN')}đ do còn ${Math.abs(tongKhongPhanLoai).toLocaleString('vi-VN')}đ nằm ở tài khoản ngoài nhóm 1–8 (${khongPhanLoai.map(r => r.ma).join(', ')}) — thường là 911 chưa kết chuyển xong.`
    } else {
        giaiThichLech = `Lệch ${Math.abs(lechTrinhBay).toLocaleString('vi-VN')}đ, trong đó ${Math.abs(lechKhongGiaiThichDuoc).toLocaleString('vi-VN')}đ KHÔNG giải thích được bằng lãi chưa kết chuyển hay tài khoản treo. Cần soi lại sổ nhật ký (Kế toán → Đối chiếu sổ sách).`
    }

    return {
        ngay, ngayTruoc,
        taiSanNganHan, taiSanDaiHan, noPhaiTra, vonChuSoHuu, khongPhanLoai,
        tongTaiSanNganHan, tongTaiSanDaiHan, tongTaiSan,
        tongNoPhaiTra, tongVonChuSoHuu, tongNguonVon, tongKhongPhanLoai,
        tongTaiSanTruoc: cong(taiSanNganHan, 'kyTruoc') + cong(taiSanDaiHan, 'kyTruoc'),
        tongNoPhaiTraTruoc: cong(noPhaiTra, 'kyTruoc'),
        tongVonChuSoHuuTruoc: cong(vonChuSoHuu, 'kyTruoc'),
        loiNhuanChuaKetChuyen,
        lechTrinhBay, lechKhongGiaiThichDuoc, canDoi, giaiThichLech,
        docDuoc: nay.docDuoc,
        soDong: d.length,
    }
}

/* ═══════════════════════════════════════════════════════════════════════════
 *  B02 — Báo cáo kết quả hoạt động kinh doanh
 * ═══════════════════════════════════════════════════════════════════════════ */

export interface SoB02 {
    doanhThu: number            // [01] Có 511
    giamTruDoanhThu: number     // [02] Nợ 521
    doanhThuThuan: number       // [10]
    giaVon: number              // [11] Nợ 632
    loiNhuanGop: number         // [20]
    doanhThuTaiChinh: number    // [21] Có 515
    chiPhiTaiChinh: number      // [22] Nợ 635
    chiPhiBanHang: number       // [25] Nợ 641
    chiPhiQuanLy: number        // [26] Nợ 642
    loiNhuanThuan: number       // [30]
    thuNhapKhac: number         // [31] Có 711
    chiPhiKhac: number          // [32] Nợ 811
    loiNhuanKhac: number        // [40]
    loiNhuanTruocThue: number   // [50]
    chiPhiThueTNDN: number      // [51] Nợ 821
    loiNhuanSauThue: number     // [60]
}

export interface KetQuaB02 {
    tu: string
    den: string
    kyNay: SoB02
    kyTruoc: SoB02 | null
    /** Nợ 622 — chi phí nhân công trực tiếp. KHÔNG cộng vào [30] vì lẽ ra nó
     *  phải chạy qua 154 → 632; cộng thẳng là đếm hai lần. Nêu ra để soát. */
    chiPhiNhanCong622: number
    /** VAT đầu ra (Có 3331) — KHÔNG phải chi phí thuế TNDN, để riêng cho rõ */
    vatDauRa: number
    /** Chi phí ngoài giá vốn [22] + [25] + [26] + [32] của kỳ này, tách theo tài khoản chi tiết trên sổ */
    chiPhiChiTiet: Array<{ ma: string; ten: string | null; soTien: number }>
    canhBao: string[]
    docDuoc: boolean
}

/**
 * Bút toán KẾT CHUYỂN cuối kỳ: đưa số dư TK 5–8 về 0 để khoá sổ, KHÔNG phải doanh thu hay chi phí phát sinh. Cộng lẫn vào thì
 * kỳ nào đã khoá sổ, doanh thu / chi phí / lãi thuần của kỳ đó đều ra 0.
 *   · một vế là 911: Nợ 511 / Có 911 · Nợ 911 / Có 632 · Nợ 911 / Có 421…
 *   · Nợ 511 / Có 521: đưa giảm trừ doanh thu về 511 trước khi đẩy sang 911 (lib/ketChuyen); kỳ có giảm trừ ÂM (đảo chiết khấu
 *     của kỳ trước nhiều hơn chiết khấu trong kỳ) thì chiều ngược lại Nợ 521 / Có 511. Chứng từ bán và trả hàng luôn ghi 521
 *     đối ứng 111|112|131, nên hai cặp này không lẫn với bút chiết khấu hay bút đảo VOID-DISC-.
 * Nhận theo TÀI KHOẢN chứ không theo referenceType 'closing': bút kết chuyển gõ tay ở Sổ Nhật Ký mang nhãn khác.
 * CHỈ dùng cho báo cáo lãi lỗ. B01 phải GIỮ các bút này — chính chúng đưa lãi sang 421.
 */
export function laKetChuyen(e: { debitAccount?: string | null; creditAccount?: string | null }): boolean {
    const no = e.debitAccount || '', co = e.creditAccount || ''
    return no.startsWith('911') || co.startsWith('911')
        || (no.startsWith('511') && co.startsWith('521')) || (no.startsWith('521') && co.startsWith('511'))
}

/** Bút khấu trừ thuế GTGT cuối kỳ (Nợ 3331 / Có 133): bù số đầu vào với số đầu ra, không phải thuế phát sinh thêm hay giảm đi. */
export const laBuTruGtgt = (e: { debitAccount?: string | null; creditAccount?: string | null }): boolean =>
    (e.debitAccount || '').startsWith('3331') && (e.creditAccount || '').startsWith('133')

/**
 * LÃI / LỖ CỦA MỘT KỲ — MỘT phép tính cho mọi nơi (20/12/2026): B02, tờ khai và tạm tính TNDN (lib/toKhaiTndn), Quản Lý Thuế và
 * Phân Tích DT (lib/laiLoNam), tạm nộp TNDN quý (lib/lichNghiaVuThue), quyết toán TNDN có điều chỉnh (lib/citAdjustment).
 *
 * Số THUẦN từng tài khoản: phát sinh trừ bút đảo (VOID-, REV-) và bút điều chỉnh (ADJ-), trừ TK 521, bỏ bút kết chuyển. Trước đó
 * mỗi nơi tự cộng một kiểu: routes/tax cộng GỘP bên Có của doanh thu và bên Nợ của chi phí nên phiếu đã huỷ vẫn nằm trong lãi
 * tính thuế; citAdjustment và lichNghiaVuThue trừ bút đảo nhưng quên TK 521. Cần lãi từ sổ thì gọi hàm này, đừng tự cộng lại.
 *
 * Sổ có bút toán lẻ đồng (giá vốn bình quân): làm tròn TỪNG tài khoản rồi mới cộng trừ, nên mọi dòng trên báo cáo cộng khớp từng
 * đồng. Làm tròn sau cùng thì «doanh thu − chi phí» có thể lệch lãi 1–2đ ngay trên mặt tờ khai.
 */
export function tinhLaiLo(dong: DongSo[]): SoB02 {
    const d = dong.filter(e => !laKetChuyen(e))
    const co = (tk: string) => Math.round(duCo(d, tk))
    const no = (tk: string) => Math.round(duNo(d, tk))

    const doanhThu = co('511')
    const giamTruDoanhThu = no('521')
    const doanhThuThuan = doanhThu - giamTruDoanhThu
    const giaVon = no('632')
    const loiNhuanGop = doanhThuThuan - giaVon
    const doanhThuTaiChinh = co('515')
    const chiPhiTaiChinh = no('635')
    const chiPhiBanHang = no('641')
    const chiPhiQuanLy = no('642')
    const loiNhuanThuan = loiNhuanGop + doanhThuTaiChinh - chiPhiTaiChinh - chiPhiBanHang - chiPhiQuanLy
    const thuNhapKhac = co('711')
    const chiPhiKhac = no('811')
    const loiNhuanKhac = thuNhapKhac - chiPhiKhac
    const loiNhuanTruocThue = loiNhuanThuan + loiNhuanKhac
    const chiPhiThueTNDN = no('821')
    const loiNhuanSauThue = loiNhuanTruocThue - chiPhiThueTNDN

    return {
        doanhThu, giamTruDoanhThu, doanhThuThuan, giaVon, loiNhuanGop,
        doanhThuTaiChinh, chiPhiTaiChinh, chiPhiBanHang, chiPhiQuanLy, loiNhuanThuan,
        thuNhapKhac, chiPhiKhac, loiNhuanKhac, loiNhuanTruocThue, chiPhiThueTNDN, loiNhuanSauThue,
    }
}

/** 635, 641, 642, 811 theo từng tài khoản chi tiết, số thuần như tinhLaiLo. Khoản đã đảo hết (còn 0đ) không hiện. */
function chiPhiTheoTaiKhoan(dong: DongSo[]): KetQuaB02['chiPhiChiTiet'] {
    const gom = new Map<string, { ma: string; ten: string | null; soTien: number }>()
    const them = (ma: string | null | undefined, ten: string | null | undefined, soTien: number) => {
        if (!ma || !/^(635|641|642|811)/.test(ma)) return
        const r = gom.get(ma) ?? { ma, ten: null, soTien: 0 }
        r.ten ||= ten || null
        r.soTien += soTien
        gom.set(ma, r)
    }
    for (const e of dong) {
        if (laKetChuyen(e)) continue
        them(e.debitAccount, e.debitAccountName, e.amount || 0)
        them(e.creditAccount, e.creditAccountName, -(e.amount || 0))
    }
    return [...gom.values()].map(r => ({ ...r, soTien: Math.round(r.soTien) })).filter(r => r.soTien !== 0).sort((x, y) => y.soTien - x.soTien)
}

/** Lùi `n` năm trên chuỗi YYYY-MM-DD, giữ nguyên tháng/ngày. */
export function luiNam(ngay: string, n = 1): string {
    const y = Number(ngay.slice(0, 4))
    return `${y - n}${ngay.slice(4)}`
}

export async function tinhB02(
    prisma: any,
    opts: { tu: string; den: string; soSanh?: boolean },
): Promise<KetQuaB02> {
    const nay = await docSo(prisma, { date: { gte: opts.tu, lte: opts.den } })
    const truoc = opts.soSanh
        ? await docSo(prisma, { date: { gte: luiNam(opts.tu), lte: luiNam(opts.den) } })
        : null

    const kyNay = tinhLaiLo(nay.dong)
    // Bỏ bút kết chuyển như trên: khoá sổ đẩy 622 sang 911 thì số dư về 0, cảnh báo bên dưới tắt oan
    const chiPhiNhanCong622 = Math.round(duNo(nay.dong.filter(e => !laKetChuyen(e)), '622'))
    const vatDauRa = Math.round(duCo(nay.dong.filter(e => !laBuTruGtgt(e)), '3331'))

    const canhBao: string[] = []
    if (!nay.docDuoc) {
        canhBao.push('KHÔNG đọc được sổ nhật ký — số 0 ở đây không có nghĩa là không phát sinh.')
    }
    if (chiPhiNhanCong622 !== 0) {
        canhBao.push(`Có ${chiPhiNhanCong622.toLocaleString('vi-VN')}đ ghi thẳng vào TK 622 (chi phí nhân công trực tiếp). Số này KHÔNG được cộng vào lợi nhuận thuần vì đúng quy trình nó phải kết chuyển qua 154 → 632; nếu chưa kết chuyển thì giá vốn đang thiếu đúng khoản đó.`)
    }
    if (kyNay.doanhThu > 0 && kyNay.giaVon === 0) {
        canhBao.push('Có doanh thu nhưng giá vốn bằng 0 — lãi gộp đang bị thổi phồng, kiểm tra lại bút toán Nợ 632 / Có 156.')
    }

    return {
        tu: opts.tu, den: opts.den,
        kyNay,
        kyTruoc: truoc ? tinhLaiLo(truoc.dong) : null,
        chiPhiNhanCong622, vatDauRa, chiPhiChiTiet: chiPhiTheoTaiKhoan(nay.dong), canhBao,
        docDuoc: nay.docDuoc,
    }
}

/* ═══════════════════════════════════════════════════════════════════════════
 *  B03 — Lưu chuyển tiền tệ (phương pháp trực tiếp)
 *
 *  MỘT bảng xếp dòng tiền cho bốn nơi (20/12/2026): tab B03-DN của Báo Cáo Thuế và trang Lưu Chuyển Tiền Tệ
 *  (/api/tax/cash-flow-statement, đủ mã số), màn Kế Toán (/api/reports/cash-flow), /api/tax/cash-flow và trợ lý AI (gom nhóm).
 *  Trước đó tab B03-DN vẽ khuôn TRỰC TIẾP mà máy chủ trả số GIÁN TIẾP: dòng [01] «Tiền thu từ bán hàng» in ra LÃI, [02] «Tiền trả
 *  người bán» in ra khấu hao; tiền đối ứng 515, 411, 128, 22x, 244, 344… không vào dòng nào nên [70] lệch sổ quỹ.
 * ═══════════════════════════════════════════════════════════════════════════ */

const TAI_KHOAN_TIEN = ['111', '112', '113'] as const
const LA_TIEN = (ma: string | null | undefined) => !!ma && TAI_KHOAN_TIEN.some(t => ma.startsWith(t))

export const MA_B03 = {
    kinhDoanh: ['01', '02', '03', '04', '05', '06', '07'],
    dauTu: ['21', '22', '23', '24', '25', '26', '27'],
    taiChinh: ['31', '32', '33', '34', '35', '36'],
} as const
type MaKinhDoanh = (typeof MA_B03)['kinhDoanh'][number]
type MaDauTu = (typeof MA_B03)['dauTu'][number]
type MaTaiChinh = (typeof MA_B03)['taiChinh'][number]
/** Mã số dòng chi tiết của mẫu B03-DN; '61' = ảnh hưởng thay đổi tỷ giá. */
export type MaB03 = MaKinhDoanh | MaDauTu | MaTaiChinh | '61'

/** Tiền VÀO (Nợ 11x / Có `doiUng`) thuộc dòng nào. Mã lạ rơi vào [06]: không khoản tiền nào được biến mất khỏi báo cáo. */
function dongTienVao(doiUng: string): MaB03 {
    const la = (...ma: string[]) => ma.some(m => doiUng.startsWith(m))
    if (la('511', '512', '521', '131', '3331', '121')) return '01'
    if (la('515')) return '27'                       // lãi tiền gửi, cổ tức được chia
    if (la('211', '212', '213', '217', '241')) return '22'
    if (la('128', '171')) return '24'
    if (la('221', '222', '228')) return '26'
    if (la('411', '419')) return '31'
    if (la('341', '343')) return '33'
    if (la('413')) return '61'
    return '06'
}

/** Tiền RA (Nợ `doiUng` / Có 11x) thuộc dòng nào. `thueKhac`: thuế không phải TNDN — mẫu xếp vào [07], màn Kế Toán cần tách riêng. */
function dongTienRa(doiUng: string, traLaiKhach: boolean): { ma: MaB03; thueKhac?: boolean } {
    const la = (...ma: string[]) => ma.some(m => doiUng.startsWith(m))
    if (la('511', '512', '521', '131') || traLaiKhach) return { ma: '01' } // hoàn tiền cho khách: giảm tiền thu bán hàng
    if (la('334', '622', '6411')) return { ma: '03' } // Kengi ghi phiếu chi lương vào 6411 (TK_CHI_PHI)
    if (la('331', '15', '611', '621', '623', '627', '632', '641', '642', '133', '142', '242', '121')) return { ma: '02' }
    if (la('635')) return { ma: '04' }
    if (la('3334', '821')) return { ma: '05' }
    if (la('333')) return { ma: '07', thueKhac: true }
    if (la('515')) return { ma: '27' }
    if (la('211', '212', '213', '217', '241')) return { ma: '21' }
    if (la('128', '171')) return { ma: '23' }
    if (la('221', '222', '228')) return { ma: '25' }
    if (la('411', '419')) return { ma: '32' }
    if (la('3412')) return { ma: '35' }
    if (la('341', '343')) return { ma: '34' }
    if (la('421')) return { ma: '36' }
    if (la('413')) return { ma: '61' }
    return { ma: '07' }
}

/** Bút đảo của hệ thống (VOID- tại quầy, REV- đơn sàn): cùng chứng từ gốc, chỉ đổi chỗ Nợ/Có. Đảo của bút đảo thì trở lại chiều gốc. */
function laButDao(reference: string | null | undefined): boolean {
    const dau = /^(?:(?:VOID|REV)-)+/.exec(String(reference || ''))
    return !!dau && (dau[0].match(/-/g)!.length % 2 === 1)
}

export type DongSoQuy = DongSo & { reference?: string | null }

/**
 * Một bút toán tiền thuộc dòng B03-DN nào, bao nhiêu (tiền ra là số âm). null = không phải dòng tiền của doanh nghiệp: không có vế tiền,
 * hoặc chuyển qua lại giữa quỹ, ngân hàng và tiền đang chuyển.
 * Bút ĐẢO được xếp vào đúng dòng của bút GỐC với dấu ngược: huỷ một phiếu chi là bớt tiền trả người bán, không phải «tiền thu khác».
 */
export function xepDongTien(e: DongSoQuy): { ma: MaB03; soTien: number; thueKhac: boolean } | null {
    if (LA_TIEN(e.debitAccount) === LA_TIEN(e.creditAccount)) return null
    const dao = laButDao(e.reference)
    const no = dao ? e.creditAccount : e.debitAccount
    const co = dao ? e.debitAccount : e.creditAccount
    const dau = dao ? -1 : 1
    const tien = Number(e.amount) || 0
    if (LA_TIEN(no)) return { ma: dongTienVao(String(co || '')), soTien: dau * tien, thueKhac: false }
    const traLaiKhach = String(no || '').startsWith('3331') && /RETVAT-/.test(String(e.reference || ''))
    const { ma, thueKhac } = dongTienRa(String(no || ''), traLaiKhach)
    return { ma, soTien: -dau * tien, thueKhac: !!thueKhac }
}

/** Sổ quỹ của một khoảng ngày: chỉ bút có vế tiền, đủ cột để xếp dòng. */
async function docSoQuy(prisma: any, date: Record<string, string>): Promise<{ dong: DongSoQuy[]; docDuoc: boolean }> {
    try {
        const dong = await prisma.journalEntry.findMany({
            where: { date, OR: TAI_KHOAN_TIEN.flatMap(t => [{ debitAccount: { startsWith: t } }, { creditAccount: { startsWith: t } }]) },
            select: { debitAccount: true, creditAccount: true, amount: true, reference: true },
        })
        return { dong: Array.isArray(dong) ? dong : [], docDuoc: true }
    } catch (e: any) {
        console.error('[baoCaoTaiChinh] KHÔNG đọc được sổ quỹ để lập lưu chuyển tiền:', e?.message || e)
        return { dong: [], docDuoc: false }
    }
}

const bienDongTien = (dong: DongSoQuy[]) =>
    dong.reduce((s, e) => s + (LA_TIEN(e.debitAccount) ? e.amount || 0 : 0) - (LA_TIEN(e.creditAccount) ? e.amount || 0 : 0), 0)

export interface LuuChuyenTien {
    tu: string
    den: string
    /** số tiền từng mã số, làm tròn đồng; tiền ra là số âm */
    dong: Record<MaB03, number>
    /** phần của [07] là nộp thuế không phải TNDN (GTGT, TNCN, môn bài) — số âm */
    nopThueKhac: number
    thuanHDKD: number       // [20]
    thuanDauTu: number      // [30]
    thuanTaiChinh: number   // [40]
    thuanTrongKy: number    // [50]
    tienDauKy: number       // [60]
    tienCuoiKy: number      // [70] = 50 + 60 + 61
    /** [50] + [61] trừ biến động thật của quỹ + ngân hàng; khác 0 (quá sai số làm tròn) là có bút chưa xếp được */
    lechSoDu: number
    khopSoDu: boolean
    canhBao: string[]
    /** false = KHÔNG đọc được sổ (kỳ này hoặc số đầu kỳ) */
    docDuoc: boolean
}

/** Lưu chuyển tiền tệ một kỳ theo mẫu B03-DN, phương pháp trực tiếp. Làm tròn TỪNG dòng rồi mới cộng, nên mặt báo cáo cộng khớp. */
export async function tinhLuuChuyenTien(prisma: any, opts: { tu: string; den: string }): Promise<LuuChuyenTien> {
    // TUẦN TỰ: pool prod = 1 kết nối
    const trongKy = await docSoQuy(prisma, { gte: opts.tu, lte: opts.den })
    const truocKy = await docSoQuy(prisma, { lt: opts.tu })
    const docDuoc = trongKy.docDuoc && truocKy.docDuoc

    const tho = Object.fromEntries([...Object.values(MA_B03).flat(), '61'].map(ma => [ma, 0])) as Record<MaB03, number>
    let nopThueKhac = 0, soButTien = 0
    for (const e of trongKy.dong) {
        const x = xepDongTien(e)
        if (!x) continue
        soButTien++
        tho[x.ma] += x.soTien
        if (x.thueKhac) nopThueKhac += x.soTien
    }
    const dong = Object.fromEntries(Object.entries(tho).map(([ma, v]) => [ma, Math.round(v) || 0])) as Record<MaB03, number>
    const cong = (ds: readonly MaB03[]) => ds.reduce((s, ma) => s + dong[ma], 0)

    const thuanHDKD = cong(MA_B03.kinhDoanh), thuanDauTu = cong(MA_B03.dauTu), thuanTaiChinh = cong(MA_B03.taiChinh)
    const thuanTrongKy = thuanHDKD + thuanDauTu + thuanTaiChinh
    const tienDauKy = Math.round(bienDongTien(truocKy.dong)) || 0

    /* Phép thử tự soát: các dòng cộng lại phải bằng biến động số dư tiền trong kỳ. Cho lệch tối đa nửa đồng mỗi dòng vì làm tròn. */
    const lechSoDu = Math.round(thuanTrongKy + dong['61'] - bienDongTien(trongKy.dong)) || 0
    const khopSoDu = Math.abs(lechSoDu) <= Object.keys(dong).length / 2

    const canhBao: string[] = []
    if (!docDuoc) canhBao.push('KHÔNG đọc được sổ nhật ký — số 0 ở đây không có nghĩa là không có dòng tiền.')
    if (!khopSoDu) canhBao.push(`Lưu chuyển thuần lệch ${Math.abs(lechSoDu).toLocaleString('vi-VN')}đ so với biến động số dư tiền trong kỳ — có bút toán tiền chưa xếp được nhóm.`)

    return {
        tu: opts.tu, den: opts.den, dong, nopThueKhac: Math.round(nopThueKhac) || 0,
        thuanHDKD, thuanDauTu, thuanTaiChinh, thuanTrongKy,
        tienDauKy, tienCuoiKy: tienDauKy + thuanTrongKy + dong['61'],
        lechSoDu, khopSoDu, canhBao, docDuoc,
    }
}

export interface KetQuaB03 {
    tu: string
    den: string
    thuTuBanHang: number       // [01], đã trừ tiền hoàn cho khách và phiếu huỷ
    traNguoiBan: number        // [02] (số âm)
    traNguoiLaoDong: number    // [03] (số âm)
    nopThue: number            // [05] + thuế khác trong [07] (số âm)
    khacHDKD: number           // phần còn lại của hoạt động kinh doanh: lãi vay, thu khác, chi khác
    thuanHDKD: number
    thuanDauTu: number
    thuanTaiChinh: number
    thuanTrongKy: number
    tienDauKy: number
    tienCuoiKy: number
    /** thuanTrongKy có khớp (tienCuoiKy − tienDauKy) không */
    khopSoDu: boolean
    lechSoDu: number
    canhBao: string[]
    docDuoc: boolean
}

/** Bản gom nhóm cho màn Kế Toán và trợ lý AI — cùng các dòng của tinhLuuChuyenTien. */
export async function tinhB03(
    prisma: any,
    opts: { tu: string; den: string },
): Promise<KetQuaB03> {
    const b = await tinhLuuChuyenTien(prisma, opts)
    const nopThue = b.dong['05'] + b.nopThueKhac
    const daNeu = b.dong['01'] + b.dong['02'] + b.dong['03'] + nopThue
    return {
        tu: b.tu, den: b.den,
        thuTuBanHang: b.dong['01'], traNguoiBan: b.dong['02'], traNguoiLaoDong: b.dong['03'], nopThue,
        khacHDKD: b.thuanHDKD - daNeu,
        thuanHDKD: b.thuanHDKD, thuanDauTu: b.thuanDauTu, thuanTaiChinh: b.thuanTaiChinh,
        thuanTrongKy: b.thuanTrongKy, tienDauKy: b.tienDauKy, tienCuoiKy: b.tienCuoiKy,
        khopSoDu: b.khopSoDu, lechSoDu: b.lechSoDu, canhBao: b.canhBao,
        docDuoc: b.docDuoc,
    }
}
