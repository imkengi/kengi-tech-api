// ─────────────────────────────────────────────────────────────────────────────
//  KẾT CHUYỂN CUỐI KỲ (TK 5–8 → 911 → 421) — MỘT bản cho hai màn (20/12/2026)
//    · Thuế › Kết Chuyển    → /api/tax/closing-entries       (tháng hoặc năm)
//    · Kế Toán › Khoá sổ     → /api/accounting/close-period   (tháng, quý hoặc năm; kèm bù trừ thuế GTGT)
//
//  Trước đó mỗi màn một bản. Bản ở màn Thuế bỏ quên TK 521 nên 911 nhận doanh thu GỘP: lãi sang 421 thừa đúng bằng tiền giảm giá và
//  hàng trả, còn 521 treo số dư. Cả hai bỏ qua tài khoản có số dư NGƯỢC (tháng trả hàng nhiều hơn bán: 632 dư Có), nên phần đó không
//  vào 911 và lãi sang 421 cũng lệch. Bản ở màn Kế Toán ghi từng bút, nuốt lỗi từng bút: hỏng giữa chừng là sổ dở dang mà vẫn báo xong.
//
//  Đọc sổ NGUYÊN VẸN, kể cả bút kết chuyển đã có (không lọc laKetChuyen, không gọi tinhLaiLo): khoá từng tháng rồi khoá cả quý thì lượt
//  sau chỉ chuyển phần còn lại, không ghi trùng.
// ─────────────────────────────────────────────────────────────────────────────

import { duCo, duNo, gocTK, laKetChuyen, type DongSo } from './baoCaoTaiChinh'
import { accountName } from './chartOfAccounts'

export interface KyKetChuyen { tu: string; den: string; nhan: string; ref: string }
export interface ButKetChuyen {
    description: string
    debitAccount: string; debitAccountName: string
    creditAccount: string; creditAccountName: string
    amount: number
}

const pad2 = (n: number) => String(n).padStart(2, '0')
/** Sổ có số lẻ đồng và cộng số thực nên số dư đã hết vẫn có thể còn phần tỷ. Dưới nửa xu coi là hết. */
const HET = 0.005

export function kyKetChuyen(nam: number, thang?: number, quy?: number): KyKetChuyen {
    const ky = (tuThang: number, denThang: number, nhan: string, duoi: string): KyKetChuyen => ({
        tu: `${nam}-${pad2(tuThang)}-01`,
        den: new Date(Date.UTC(nam, denThang, 0)).toISOString().slice(0, 10),
        nhan, ref: `CLOSE-${nam}${duoi}`,
    })
    if (thang) return ky(thang, thang, `T${thang}/${nam}`, `-${pad2(thang)}`)
    if (quy) return ky(quy * 3 - 2, quy * 3, `Quý ${quy}/${nam}`, `-Q${quy}`)
    return ky(1, 12, `năm ${nam}`, '')
}

/** Kỳ của một bút kết chuyển do hệ thống ghi: CLOSE-2031-03-01 = tháng 3 · CLOSE-2031-Q1-01 = quý 1 · CLOSE-2031-01 = cả năm. */
export function kyTuThamChieu(ref: string | null | undefined): KyKetChuyen | null {
    const m = /^CLOSE-(\d{4})-(?:Q([1-4])-|(\d{2})-)?\d+$/.exec(String(ref || ''))
    return m ? kyKetChuyen(Number(m[1]), m[3] ? Number(m[3]) : undefined, m[2] ? Number(m[2]) : undefined) : null
}

/** Các tài khoản 5–8 (cấp 1) có mặt trong sổ, doanh thu trước chi phí sau; 521 đi riêng vì phải về 511 trước. */
function taiKhoanLaiLo(dong: DongSo[]): string[] {
    const ma = new Set<string>()
    for (const e of dong) for (const tk of [e.debitAccount, e.creditAccount]) if (/^[5-8]\d\d/.test(tk || '')) ma.add(gocTK(tk))
    if (ma.delete('521')) ma.add('511')
    const laThu = (tk: string) => /^[57]/.test(tk)
    return [...ma].sort((a, b) => Number(laThu(b)) - Number(laThu(a)) || a.localeCompare(b))
}

/**
 * Lập các bút kết chuyển cho sổ của một kỳ: 521 → 511, mọi tài khoản 5–8 còn số dư → 911, lãi hoặc lỗ 911 → 421.
 * Tài khoản dư Có thì ghi Nợ nó / Có 911, dư Nợ thì ghi Nợ 911 / Có nó — số dư ngược chiều bình thường cũng về 0.
 * `buVat`: thêm bút khấu trừ thuế GTGT đầu vào với đầu ra (Nợ 3331 / Có 133), màn Kế Toán dùng.
 */
export function lapButKetChuyen(dong: DongSo[], nhan: string, opts: { buVat?: boolean } = {}): ButKetChuyen[] {
    const ds: ButKetChuyen[] = []
    const them = (moTa: string, no: string, co: string, amount: number) => ds.push({
        description: `${moTa} ${nhan}`,
        debitAccount: no, debitAccountName: accountName(no),
        creditAccount: co, creditAccountName: accountName(co),
        amount,
    })

    const giamTru = duNo(dong, '521')
    if (giamTru > HET) them('Kết chuyển các khoản giảm trừ doanh thu', '511', '521', giamTru)
    else if (giamTru < -HET) them('Kết chuyển các khoản giảm trừ doanh thu', '521', '511', -giamTru)

    let lai = duCo(dong, '911') // kỳ có bút gõ tay sang 911 mà chưa sang 421 thì chuyển nốt; bình thường là 0
    for (const tk of taiKhoanLaiLo(dong)) {
        const du = duCo(dong, tk) - (tk === '511' ? giamTru : 0) // bút 511/521 ngay trên chưa nằm trong `dong`
        if (Math.abs(du) <= HET) continue
        if (du > 0) them(`Kết chuyển ${accountName(tk)}`, tk, '911', du)
        else them(`Kết chuyển ${accountName(tk)}`, '911', tk, -du)
        lai += du
    }
    if (lai > HET) them('Kết chuyển lãi sang TK421', '911', '421', lai)
    else if (lai < -HET) them('Kết chuyển lỗ sang TK421', '421', '911', -lai)

    if (opts.buVat) {
        const bu = Math.min(duNo(dong, '133'), duCo(dong, '3331'))
        if (bu > HET) them('Kết chuyển khấu trừ thuế GTGT', '3331', '133', bu)
    }
    return ds
}

/**
 * Kỳ này có kết chuyển được không; trả lý do nếu KHÔNG.
 *   · Đã kết chuyển chính kỳ này, hoặc một kỳ dài hơn trùm lên nó (bút của quý ghi ngày cuối quý, nên nhìn riêng sổ tháng 2 không thấy).
 *   · Bút kết chuyển trong kỳ đã chuyển NHIỀU HƠN số phát sinh của kỳ: ai đó gõ tay bút kết chuyển cả năm vào tháng 12. Chạy tiếp là mở
 *     lại các tháng trước.
 */
function lyDoChan(ky: KyKetChuyen, refDaCo: Array<string | null>, dong: DongSo[]): string | null {
    const trung = refDaCo.map(kyTuThamChieu).filter((k): k is KyKetChuyen => !!k && k.tu <= ky.tu && k.den >= ky.den)
    const chinhNo = trung.filter(k => k.ref === ky.ref).length
    if (chinhNo) return `Đã có ${chinhNo} bút toán kết chuyển cho kỳ ${ky.nhan}. Xóa bút toán cũ trước khi tạo lại.`
    if (trung[0]) return `Kỳ ${ky.nhan} nằm trong ${trung[0].nhan} đã kết chuyển rồi. Muốn làm lại thì xóa các bút kết chuyển của ${trung[0].nhan} trước.`

    const phatSinh = dong.filter(e => !laKetChuyen(e)), daChuyen = dong.filter(laKetChuyen)
    for (const tk of ['521', ...taiKhoanLaiLo(dong)]) {
        const co = duCo(phatSinh, tk), da = -duCo(daChuyen, tk), con = co - da
        // Bút 511/521 làm giảm 511 và 521 cùng lúc nên xét 511 theo doanh thu thuần
        const bu = tk === '511' ? duNo(phatSinh, '521') : 0
        if (Math.abs(da) > HET && Math.abs(con) > HET && Math.abs(da) > Math.max(Math.abs(co), Math.abs(co - bu)) + HET) {
            return `TK ${tk} trong kỳ ${ky.nhan} đã được kết chuyển nhiều hơn số phát sinh, tức là có bút kết chuyển của kỳ khác ghi vào đây. Kiểm tra lại các bút toán TK 911 trước.`
        }
    }
    return null
}

/** Xem trước: danh sách bút sẽ ghi, và lý do nếu kỳ này không kết chuyển được (khi đó danh sách rỗng). Đọc sổ hỏng thì NÉM. */
export async function duKienKetChuyen(p: any, ky: KyKetChuyen, opts: { buVat?: boolean } = {}): Promise<{ plan: ButKetChuyen[]; chan: string | null }> {
    const daCo: Array<{ reference: string | null }> = await p.journalEntry.findMany({
        where: { referenceType: 'closing', reference: { startsWith: `CLOSE-${ky.tu.slice(0, 4)}-` } },
        select: { reference: true },
    })
    const dong: DongSo[] = await p.journalEntry.findMany({
        where: { date: { gte: ky.tu, lte: ky.den } },
        select: { debitAccount: true, creditAccount: true, amount: true },
    })
    const chan = lyDoChan(ky, daCo.map(e => e.reference), dong)
    return { plan: chan ? [] : lapButKetChuyen(dong, ky.nhan, opts), chan }
}

export type KetQuaGhiKetChuyen =
    | { ok: true; data: { created: any[]; periodLabel: string; totalCreated: number; totalAmount: number } }
    | { ok: false; ma: 400 | 409; loi: string }

/**
 * Ghi kết chuyển: ĂN CẢ HOẶC KHÔNG GÌ. Ghi từng bút rồi nuốt lỗi thì hỏng ở bút thứ 3 là sổ dở dang, chạy lại lại bị chặn 409 vì «đã có
 * 2 bút», kỳ kế toán kẹt luôn. Hai người bấm cùng lúc: khoá duy nhất của `reference` chặn lượt sau, trả 409.
 */
export async function ghiKetChuyen(
    p: any, ky: KyKetChuyen, opts: { buVat?: boolean; branchId: string | null; userId: string | null },
): Promise<KetQuaGhiKetChuyen> {
    const { plan, chan } = await duKienKetChuyen(p, ky, opts)
    if (chan) return { ok: false, ma: 409, loi: chan }
    if (plan.length === 0) return { ok: false, ma: 400, loi: `Không có số dư nào để kết chuyển trong kỳ ${ky.nhan}` }
    try {
        const created: any[] = await p.$transaction(async (tx: any) => {
            const ra: any[] = []
            for (const [i, b] of plan.entries()) {
                ra.push(await tx.journalEntry.create({
                    data: {
                        ...b, date: ky.den, reference: `${ky.ref}-${pad2(i + 1)}`, referenceType: 'closing',
                        branchId: opts.branchId, createdBy: opts.userId,
                    },
                }))
            }
            return ra
        })
        return {
            ok: true,
            data: { created, periodLabel: ky.nhan, totalCreated: created.length, totalAmount: created.reduce((s, c) => s + (c.amount || 0), 0) },
        }
    } catch (e: any) {
        if (e?.code === 'P2002') return { ok: false, ma: 409, loi: `Kỳ ${ky.nhan} vừa được kết chuyển ở một lượt khác. Tải lại trang để xem.` }
        throw e
    }
}
