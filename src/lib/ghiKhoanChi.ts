/**
 * GHI KHOẢN CHI CÒN THIẾU TRONG SỔ (23/12/2026) — chuyển khoản, trả thẻ thấy trong hộp thư mà sổ chưa có.
 *
 * Trang Ngân hàng làm được việc này từng dòng: «Quét giao dịch» → đối soát → tự sinh phiếu chi. Ở đây làm cả một danh
 * sách ĐÃ SOÁT TAY và ra ĐÚNG các bản ghi mà hai nút đó ra, chỉ khác là phiếu nằm CHỜ DUYỆT (lib/duyetPhieuChi duyệt):
 *   · chuyển khoản ⇒ một dòng sao kê (khoá = số tham chiếu của ngân hàng) nối sẵn vào phiếu chi `BANK-<id dòng>`.
 *     Bỏ dòng sao kê thì lần sau bấm «Quét giao dịch» nó hiện như khoản mới và vào sổ lần hai.
 *   · trả thẻ / theo biên nhận ⇒ chỉ phiếu chi, khoá `CHI|<mã>`.
 *   · chuyển khoản trả một HOÁ ĐƠN đã có phiếu chờ (ganPhieu) ⇒ nối dòng sao kê vào phiếu đó và đổi phiếu sang trả qua
 *     ngân hàng — KHÔNG sinh phiếu thứ hai. Tổng chuyển phải đúng bằng tiền hoá đơn.
 *
 * Không chắc thì KHÔNG ghi: đã có phiếu cùng số tiền cách nhau ≤ 3 ngày ⇒ 'nghi-trung', để người xem quyết. Số dư tài
 * khoản không đổi (như nút quét): thư chỉ là lát cắt của sao kê.
 */
import { TK_CHI_PHI } from './autoJournalPurchase'
import { ngayButToan } from './vnTime'
import { khoaSoChan } from './periodLock'

export interface KhoanChiVao {
    /** Chuyển khoản: số tham chiếu của ngân hàng. Khoản khác: mã riêng, không đổi giữa các lần gọi. */
    ma: string
    /** Thời điểm chi, ISO có múi giờ */
    luc: string
    tien: number
    /** Khoá trong TK_CHI_PHI — trừ supplier_payment (trả nhà cung cấp phải đi đường gạch nợ) */
    loai: string
    dienGiai: string
    nguoiNhan?: string | null
    /** Có = chuyển khoản ⇒ tạo cả dòng sao kê */
    nganHang?: { ten?: string | null; tk?: string | null } | null
    /** sourceRef của phiếu hoá đơn đang chờ mà khoản chuyển này trả */
    ganPhieu?: string | null
}
export type KetQuaKhoan = 'moi' | 'da-ghi' | 'da-co' | 'nghi-trung' | 'loi'
export interface DongKhoanChi {
    ma: string; ngay: string; tien: number; loai: string; noi: boolean
    ketQua: KetQuaKhoan; chiTiet?: string; phieuId?: string
}
export interface KetQuaGhiKhoanChi {
    dong: DongKhoanChi[]
    /** Khoản sẽ thành phiếu chi (hoặc vừa ghi) */
    phieu: { so: number; tong: number }
    /** Khoản chuyển nối vào phiếu hoá đơn có sẵn */
    noi: { so: number; tong: number }
    daCo: number; nghiTrung: number; loi: number
}

const NGAY = 86400_000
const cong = (ds: Array<{ tien: number }>) => ds.reduce((s, x) => s + x.tien, 0)
export const khoaKhoanChi = (ma: string) => `CHI|${ma}`

/** Soát đầu vào — trả danh sách lỗi, rỗng = dùng được. Hàm thuần. */
export function soatDauVaoKhoanChi(khoan: unknown, bayGio: Date = new Date()): string[] {
    if (!Array.isArray(khoan) || !khoan.length) return ['Thiếu danh sách khoản chi']
    if (khoan.length > 500) return ['Tối đa 500 khoản một lượt']
    const loi: string[] = [], da = new Set<string>()
    khoan.forEach((k: any, i) => {
        const o = `Khoản ${i + 1}`
        const ma = String(k?.ma || '')
        if (!/^[\w.-]{6,80}$/.test(ma)) loi.push(`${o}: mã không hợp lệ`)
        else if (da.has(ma)) loi.push(`${o}: mã lặp lại trong danh sách`)
        da.add(ma)
        if (!Number.isInteger(k?.tien) || k.tien <= 0) loi.push(`${o}: số tiền phải là số nguyên dương`)
        const luc = new Date(String(k?.luc || ''))
        if (isNaN(luc.getTime()) || !/(Z|[+-]\d{2}:\d{2})$/.test(String(k?.luc))) loi.push(`${o}: thời điểm phải là ISO có múi giờ`)
        else if (luc.getTime() > bayGio.getTime()) loi.push(`${o}: thời điểm ở tương lai`)
        if (!Object.prototype.hasOwnProperty.call(TK_CHI_PHI, String(k?.loai)) || k.loai === 'supplier_payment') loi.push(`${o}: loại chi phí không hợp lệ`)
        if (!String(k?.dienGiai || '').trim()) loi.push(`${o}: thiếu diễn giải`)
        if (k?.ganPhieu && !k?.nganHang) loi.push(`${o}: chỉ khoản chuyển khoản mới nối vào phiếu hoá đơn được`)
    })
    return loi
}

export async function ghiKhoanChi(prisma: any, o: {
    khoan: KhoanChiVao[]; bankAccountId: string; branchId?: string | null; ghi: boolean
    /** Ghi thật: kế hoạch phải ra ĐÚNG các con số người duyệt đã thấy, lệch là không ghi khoản nào */
    kyVong?: { soPhieu: number; tongPhieu: number; soNoi: number; tongNoi: number }
}): Promise<KetQuaGhiKhoanChi> {
    const sai = soatDauVaoKhoanChi(o.khoan)
    if (sai.length) throw Object.assign(new Error(sai.slice(0, 8).join('; ')), { status: 400 })
    const taiKhoan = await prisma.bankAccount.findUnique({ where: { id: o.bankAccountId }, select: { id: true, branchId: true } })
    if (!taiKhoan) throw Object.assign(new Error('Không thấy tài khoản ngân hàng'), { status: 400 })

    const ck = o.khoan.filter(k => k.nganHang), khac = o.khoan.filter(k => !k.nganHang)
    const khoaGan = [...new Set(o.khoan.map(k => k.ganPhieu).filter(Boolean) as string[])]
    const moc = o.khoan.map(k => new Date(k.luc).getTime())
    const dongCu: any[] = ck.length ? await prisma.bankTransaction.findMany({
        where: { referenceNo: { in: ck.map(k => k.ma) } },
        select: { id: true, referenceNo: true, isReconciled: true, matchedExpenseId: true },
    }) : []
    const theoMa: any[] = khac.length ? await prisma.expense.findMany({
        where: { sourceRef: { in: khac.map(k => khoaKhoanChi(k.ma)) } }, select: { id: true, sourceRef: true, status: true },
    }) : []
    const phieuGan: any[] = khoaGan.length ? await prisma.expense.findMany({
        where: { sourceRef: { in: khoaGan }, status: { not: 'cancelled' } }, select: { id: true, sourceRef: true, status: true, amount: true },
    }) : []
    const daNoi: any[] = phieuGan.length ? await prisma.bankTransaction.findMany({
        where: { matchedExpenseId: { in: phieuGan.map(p => p.id) } }, select: { id: true, matchedExpenseId: true },
    }) : []
    // Phiếu đang có quanh khoảng ngày của danh sách — để dò trùng theo số tiền
    const quanh: any[] = await prisma.expense.findMany({
        where: { status: { not: 'cancelled' }, date: { gte: new Date(Math.min(...moc) - 4 * NGAY), lte: new Date(Math.max(...moc) + 4 * NGAY) } },
        select: { id: true, amount: true, date: true, sourceRef: true, description: true },
    })

    const dong: DongKhoanChi[] = []
    const viec = new Map<string, KhoanChiVao>()
    const khoaNgay = new Map<string, Awaited<ReturnType<typeof khoaSoChan>>>()
    for (const k of o.khoan) {
        const d: DongKhoanChi = { ma: k.ma, ngay: ngayButToan(new Date(k.luc)), tien: k.tien, loai: k.loai, noi: !!k.ganPhieu, ketQua: 'moi' }
        dong.push(d)
        viec.set(k.ma, k)
        const cu = k.nganHang ? dongCu.find(x => x.referenceNo === k.ma) : theoMa.find(x => x.sourceRef === khoaKhoanChi(k.ma))
        if (cu) {
            const chuaGan = k.nganHang && !cu.isReconciled && !cu.matchedExpenseId
            d.ketQua = chuaGan ? 'nghi-trung' : 'da-co'
            d.chiTiet = chuaGan ? 'dòng sao kê đã có nhưng chưa đối soát — làm ở trang Ngân hàng'
                : cu.status === 'cancelled' ? 'phiếu cũ đã bị huỷ — không tạo lại' : undefined
            continue
        }
        if (!khoaNgay.has(d.ngay)) khoaNgay.set(d.ngay, await khoaSoChan(prisma, o.branchId, d.ngay))
        const khoa = khoaNgay.get(d.ngay)
        if (khoa) { d.ketQua = 'loi'; d.chiTiet = `kỳ đã khoá sổ tới ${khoa.lockDate}`; continue }
        if (k.ganPhieu) continue                    // soát theo nhóm ở dưới
        /* Chuyển khoản khác số tham chiếu là HAI lần chuyển khác nhau (lương hai người cùng 6 triệu trong một tuần là
         * chuyện thường), nên phiếu sinh từ sao kê không tính là trùng với một khoản chuyển khoản. */
        const nghi = quanh.find(e => Math.abs(Number(e.amount) - k.tien) < 1
            && Math.abs(new Date(e.date).getTime() - new Date(k.luc).getTime()) <= 3 * NGAY
            && !(k.nganHang && String(e.sourceRef || '').startsWith('BANK-')))
        if (nghi) {
            d.ketQua = 'nghi-trung'
            d.phieuId = nghi.id
            d.chiTiet = `đã có phiếu cùng số tiền ngày ${ngayButToan(nghi.date)}: ${String(nghi.description).slice(0, 80)}`
        }
    }
    // Khoản chuyển trả hoá đơn: soát trọn nhóm
    for (const khoa of khoaGan) {
        const nhom = dong.filter(d => viec.get(d.ma)!.ganPhieu === khoa && d.ketQua === 'moi')
        if (!nhom.length) continue
        const p = phieuGan.find(x => x.sourceRef === khoa)
        const chu = !p ? 'chưa có phiếu chi của hoá đơn này'
            : p.status !== 'pending' ? 'phiếu hoá đơn đã duyệt — sửa cách trả tiền ở Thu Chi trước'
            : daNoi.some(x => x.matchedExpenseId === p.id) ? 'phiếu hoá đơn đã nối một dòng sao kê khác'
            : Math.abs(Number(p.amount) - cong(nhom)) >= 1 ? 'tổng chuyển khoản không bằng tiền hoá đơn' : null
        for (const d of nhom) { if (chu) { d.ketQua = 'loi'; d.chiTiet = chu } else d.phieuId = p.id }
    }

    const tinh = (): KetQuaGhiKhoanChi => {
        const con = dong.filter(d => d.ketQua === 'moi' || d.ketQua === 'da-ghi')
        const phieu = con.filter(d => !d.noi), noi = con.filter(d => d.noi)
        return {
            dong, phieu: { so: phieu.length, tong: cong(phieu) }, noi: { so: noi.length, tong: cong(noi) },
            daCo: dong.filter(d => d.ketQua === 'da-co').length,
            nghiTrung: dong.filter(d => d.ketQua === 'nghi-trung').length,
            loi: dong.filter(d => d.ketQua === 'loi').length,
        }
    }
    if (!o.ghi) return tinh()
    const kh = tinh(), v = o.kyVong
    if (!v || kh.phieu.so !== v.soPhieu || kh.phieu.tong !== v.tongPhieu || kh.noi.so !== v.soNoi || kh.noi.tong !== v.tongNoi) {
        throw Object.assign(new Error(`Kế hoạch khác con số đã duyệt — KHÔNG ghi khoản nào. Đang ra ${kh.phieu.so} phiếu ${kh.phieu.tong}đ, nối ${kh.noi.so} khoản ${kh.noi.tong}đ; bỏ qua ${kh.daCo} đã có, ${kh.nghiTrung} nghi trùng, ${kh.loi} lỗi`), { status: 409 })
    }

    const dongSaoKe = (k: KhoanChiVao, them: any) => {
        const luc = new Date(k.luc)
        return {
            bankAccountId: taiKhoan.id, type: 'debit', amount: k.tien, description: k.dienGiai.slice(0, 300),
            transactionDate: luc, date: luc, reference: k.ma, referenceNo: k.ma,
            counterpartyName: k.nganHang?.ten || null, counterpartyAccount: k.nganHang?.tk || null,
            isReconciled: true, reconciledAt: new Date(), notes: 'Bóc tự động từ email ngân hàng',
            branchId: taiKhoan.branchId || null, ...them,
        }
    }
    const phieuMoi = (k: KhoanChiVao, sourceRef: string) => ({
        description: `${k.nganHang ? 'Chi theo sao kê: ' : ''}${k.dienGiai}`.slice(0, 300),
        supplierName: k.nguoiNhan || null, amount: k.tien, category: k.loai, paidBy: 'bank', bankAccountId: taiKhoan.id,
        date: new Date(k.luc), sourceRef, branchId: o.branchId || null, status: 'pending',
    })
    // Tuần tự, mỗi khoản một khối: hỏng một khoản không kéo khoản khác, chạy lại bỏ qua khoản đã ghi (pool prod = 1)
    for (const d of dong.filter(x => x.ketQua === 'moi' && !x.noi)) {
        const k = viec.get(d.ma)!
        try {
            d.phieuId = await prisma.$transaction(async (t: any) => {
                if (!k.nganHang) return (await t.expense.create({ data: phieuMoi(k, khoaKhoanChi(k.ma)) })).id
                const s = await t.bankTransaction.create({ data: dongSaoKe(k, {}) })
                const p = await t.expense.create({ data: phieuMoi(k, `BANK-${s.id}`) })
                await t.bankTransaction.update({ where: { id: s.id }, data: { matchedExpenseId: p.id } })
                return p.id
            })
            d.ketQua = 'da-ghi'
        } catch (e: any) { d.ketQua = 'loi'; d.chiTiet = String(e?.message || e).slice(0, 200) }
    }
    for (const khoa of khoaGan) {
        const nhom = dong.filter(d => viec.get(d.ma)!.ganPhieu === khoa && d.ketQua === 'moi')
        if (!nhom.length) continue
        const phieuId = nhom[0].phieuId!
        try {
            await prisma.$transaction(async (t: any) => {
                const doi = await t.expense.updateMany({ where: { id: phieuId, status: 'pending' }, data: { paidBy: 'bank', bankAccountId: taiKhoan.id } })
                if (doi.count !== 1) throw new Error('phiếu hoá đơn vừa đổi trạng thái — chạy lại')
                for (const d of nhom) await t.bankTransaction.create({ data: dongSaoKe(viec.get(d.ma)!, { matchedExpenseId: phieuId }) })
            })
            for (const d of nhom) d.ketQua = 'da-ghi'
        } catch (e: any) { for (const d of nhom) { d.ketQua = 'loi'; d.chiTiet = String(e?.message || e).slice(0, 200) } }
    }
    return tinh()
}
