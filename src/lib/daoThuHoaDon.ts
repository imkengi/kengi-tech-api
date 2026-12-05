/**
 * HUỶ PHIẾU THU CỦA HOÁ ĐƠN ⇒ ĐẢO BÚT TOÁN THU (05/12/2026) — phần sổ cái của POST /customers/:id/cancel-receipt.
 *
 * Huỷ phiếu thu giữ nguyên phiếu bán, chuyển khoản đã thu thành nợ khách (Customer.debt cộng lại, dòng sổ «… ghi nợ lại»).
 * Bản cũ của hai nhánh «<tx>-receipt» và Payment.id KHÔNG đụng sổ cái: bút toán thu (Nợ 111/112 / Có 131) vẫn đứng ⇒ sổ ghi
 * đã thu trong khi khách nợ lại — TK 131 thấp hơn Customer.debt, quỹ 111 / tiền gửi 112 cao hơn thực tế đúng chừng ấy. Đối
 * chiếu sổ (lib/reconcile, lech-131) chỉ thấy MỘT con số tổng, lẫn với phải thu sàn 131-<SÀN> — không lần ra được hoá đơn nào.
 *
 * Phần thu LÚC BÁN (dòng «<tx>-receipt»): autoJournal.createJournalEntriesForTransaction ghi theo một trong hai cách —
 *   - doanh thu Nợ 131, tiền thu ghi riêng `COLLECT-<số>` (một loại tiền) hoặc `COLLECT-<số>-111` / `-112` (khoaThuTach)
 *     ⇒ ĐẢO đúng các khoá đó (VOID-<khoá>: Nợ 131 / Có 111|112);
 *   - thu đủ bằng MỘT loại tiền: tiền nằm thẳng trong SALE/VAT Nợ 111|112 (DISC Có 111|112), KHÔNG có khoá thu nào để đảo
 *     ⇒ ghi `COLLECT-<số>-HUYTHU` Nợ 131 / Có 111|112. Khoá nằm dưới tiền tố `COLLECT-<số>-` nên huỷ / sửa hoá đơn về sau
 *     (reverseJournalEntriesForTransaction), đảo đơn sàn, dọn sổ MISA đều đảo / dọn nó theo; loại 'sale' nên xoá bút toán
 *     tự động rồi ghi bù vẫn khớp (ghi bù dựng lại từ trạng thái hiện tại — đã là ghi nợ). Hậu tố chữ HOA, không phải id
 *     thanh toán (cuid chữ thường) ⇒ Dòng Tiền / Lịch sử công nợ không hiểu nhầm thành một lần trả nợ.
 *   KHÔNG đụng `COLLECT-<số>-<payment.id>`: đó là các lần khách trả nợ SAU ngày bán (lib/traNoTheoHoaDon) — huỷ theo id của
 *   chính lần đó (nhánh Payment.id ⇒ đảo đúng khoaThuNoHoaDon(số, payment.id)). Cũng không đụng `COLLECT-<số>-BF` (ghi bù
 *   một lần của admin fix-debt-journal, gộp cả tiền trả nợ cũ — đo prod 05/12/2026: không cửa hàng nào có khoá này).
 *
 * Sổ không có bút toán nào của hoá đơn (cửa hàng chưa dùng sổ kép, hoá đơn nhập chưa ghi bù) ⇒ không ghi gì: sổ chưa từng ghi
 * đã thu thì không có gì để đảo; ghi bù về sau dựng từ trạng thái hiện tại.
 *
 * Đọc sổ NGOÀI giao dịch — đọc hỏng ⇒ ném lỗi, nơi gọi dừng (không huỷ khi không biết sổ đang ghi gì). Ghi TRONG giao dịch
 * của lượt huỷ rồi đọc lại: postReversal chỉ log khi ghi hỏng, nên thiếu bút toán đảo nào ⇒ ném lỗi, cả lượt huỷ quay đầu
 * (thanh toán, nợ khách, sổ nợ, sổ cái sống chết cùng nhau). Bút toán mới mang ngày HÔM NAY (giờ VN) như mọi bút toán đảo —
 * kỳ đã khoá không bị ghi thêm; vẫn qua cổng khoaSoChan như mọi đường ghi bút toán (bị chặn ⇒ PERIOD_LOCKED ⇒ 423).
 */
import { khoaThuTach, khoaThuNoHoaDon, reverseJournalByReference } from './autoJournal'
import { khoaSoChan, loiKhoaSo } from './periodLock'
import { LoiThuNo } from './thuNoKhach'
import { ngayButToan } from './vnTime'

const TEN_TK_TIEN: Record<string, string> = { '111': 'Tiền mặt', '112': 'Tiền gửi ngân hàng' }

/** Khoá bút toán thu tiền LÚC BÁN mà autoJournal ghi (mục 6 của createJournalEntriesForTransaction). */
export const khoaThuLucBan = (soHoaDon: string): string[] => [`COLLECT-${soHoaDon}`, ...khoaThuTach(soHoaDon)]

/** Khoá bút toán chuyển phần thu lúc bán thành nợ khi tiền nằm thẳng trong SALE/VAT (thu đủ một loại tiền). */
export const khoaChuyenNoThuLucBan = (soHoaDon: string): string => `COLLECT-${soHoaDon}-HUYTHU`

export interface DaoThu {
    soHoaDon: string
    /** Khoá bút toán thu còn hiệu lực sẽ đảo (ghi VOID-<khoá>: Nợ 131 / Có 111|112) */
    khoaDao: string[]
    /** Tiền thu nằm thẳng trong SALE/VAT ⇒ ghi Nợ 131 / Có `tk` */
    chuyenNo: { tk: string; tenTk: string; tien: number } | null
}

type DbDoc = { journalEntry: { findMany(a: any): Promise<any[]> } }

const vnd = (n: number) => Math.round(n).toLocaleString('vi-VN')

async function docBut(db: DbDoc, khoa: string[]) {
    const rows = await db.journalEntry.findMany({
        where: { reference: { in: [...khoa, ...khoa.map(k => `VOID-${k}`)] } },
        select: { reference: true, debitAccount: true, debitAccountName: true, creditAccount: true, amount: true },
    })
    const theoKhoa = new Map<string, any>()
    for (const r of rows || []) if (r?.reference) theoKhoa.set(String(r.reference), r)
    // VOID-<khoá> = khoá đó đã đảo (huỷ hoá đơn, huỷ phiếu thu trước) — không tính là còn hiệu lực
    const conHieuLuc = (k: string) => theoKhoa.has(k) && !theoKhoa.has(`VOID-${k}`)
    return { theoKhoa, conHieuLuc }
}

/**
 * Bút toán cần ghi khi huỷ phần thu LÚC BÁN `soTienHuy` đồng của hoá đơn `soHoaDon` (dòng «<tx>-receipt»).
 * Sổ ghi đã thu lúc bán NHIỀU hơn số đang huỷ ⇒ LoiThuNo 409: đảo trọn khoá là đảo thừa, không đảo là sót — không đoán.
 */
export async function docDaoThuLucBan(db: DbDoc, soHoaDon: string, soTienHuy: number): Promise<DaoThu> {
    const SALE = `SALE-${soHoaDon}`
    // Các bút toán doanh thu của phiếu có thể chạm tài khoản tiền khi thu đủ một loại tiền: SALE / VAT (Nợ), DISC (Có),
    // ADJ-SALE (điều chỉnh doanh thu — services/kiotvietRoiDong: Nợ TK của SALE khi tăng, Có khi giảm)
    const DOANH_THU = [SALE, `VAT-${soHoaDon}`, `DISC-${soHoaDon}`, `ADJ-SALE-${soHoaDon}`]
    const CHUYEN = khoaChuyenNoThuLucBan(soHoaDon)
    const thu = khoaThuLucBan(soHoaDon)
    const { theoKhoa, conHieuLuc } = await docBut(db, [...DOANH_THU, CHUYEN, ...thu])
    const huy = Math.round(Number(soTienHuy) || 0)

    const khoaDao = thu.filter(conHieuLuc)
    const tienDao = Math.round(khoaDao.reduce((s, k) => s + (Number(theoKhoa.get(k)?.amount) || 0), 0))
    if (tienDao > huy + 1) {
        throw new LoiThuNo(409, `Sổ kế toán ghi hoá đơn ${soHoaDon} đã thu lúc bán ${vnd(tienDao)}đ, khác số đang huỷ ${vnd(huy)}đ — chưa huỷ gì. Nhờ kế toán xem sổ của hoá đơn này.`)
    }

    /* Thu đủ một loại tiền: doanh thu ghi thẳng Nợ 111|112. Tiền vào tài khoản đó = Nợ − Có của các bút toán doanh thu
     * còn hiệu lực trên CHÍNH tài khoản đó (SALE + VAT − DISC ± ADJ-SALE). Không vượt số đang huỷ (dòng thanh toán có thể
     * gồm tiền khách đưa dư). Đã có bút toán chuyển nợ (lượt huỷ trước) ⇒ không ghi lại. */
    let chuyenNo: DaoThu['chuyenNo'] = null
    const sale = theoKhoa.get(SALE)
    const tk = String(sale?.debitAccount || '')
    if (conHieuLuc(SALE) && TEN_TK_TIEN[tk] && !theoKhoa.has(CHUYEN)) {
        let trongDoanhThu = 0
        for (const k of DOANH_THU) {
            if (!conHieuLuc(k)) continue
            const b = theoKhoa.get(k)
            const tien = Number(b.amount) || 0
            if (String(b.debitAccount) === tk) trongDoanhThu += tien
            if (String(b.creditAccount) === tk) trongDoanhThu -= tien
        }
        const tien = Math.min(huy - tienDao, Math.round(trongDoanhThu))
        if (tien > 0) chuyenNo = { tk, tenTk: String(sale.debitAccountName || TEN_TK_TIEN[tk]), tien }
    }
    return { soHoaDon, khoaDao, chuyenNo }
}

/** Bút toán cần ghi khi huỷ MỘT lần khách trả nợ theo hoá đơn (nhánh Payment.id): đúng khoá COLLECT-<số>-<payment.id>. */
export async function docDaoThuNo(db: DbDoc, soHoaDon: string, paymentId: string): Promise<DaoThu> {
    const k = khoaThuNoHoaDon(soHoaDon, paymentId)
    const { conHieuLuc } = await docBut(db, [k])
    return { soHoaDon, khoaDao: conHieuLuc(k) ? [k] : [], chuyenNo: null }
}

/**
 * Khoá sổ — cùng cổng với mọi đường ghi bút toán. Không có gì để ghi thì không hỏi. Bị chặn ⇒ ném PERIOD_LOCKED (423).
 * Bút toán đảo mang ngày hôm nay mà khoaSoChan không bao giờ chặn chứng từ hôm nay ⇒ hiện cổng này không chặn lượt huỷ
 * nào (kể cả phiếu thu nằm trong kỳ đã khoá — đúng: sửa sai ghi vào kỳ đang mở); giữ để ai đổi ngày bút toán đảo thì cổng
 * tự có tác dụng.
 */
export async function chanKhoaSoDaoThu(db: any, d: DaoThu, branchId: string | null): Promise<void> {
    if (!d.khoaDao.length && !d.chuyenNo) return
    const ngay = ngayButToan()
    const khoa = await khoaSoChan(db, branchId, ngay)
    if (khoa) throw loiKhoaSo(khoa, `bút toán đảo phần thu của hoá đơn ${d.soHoaDon} (ngày ${ngay})`)
}

/** Ghi TRONG giao dịch của lượt huỷ, rồi đọc lại — thiếu bút toán nào ⇒ ném lỗi để cả lượt huỷ quay đầu. */
export async function ghiDaoThu(client: any, d: DaoThu, o: { branchId?: string | null; userId?: string | null; khach?: string | null }): Promise<void> {
    for (const k of d.khoaDao) await reverseJournalByReference(client, k, { branchId: o.branchId ?? null, userId: o.userId ?? null })
    if (d.chuyenNo) {
        await client.journalEntry.create({
            data: {
                date: ngayButToan(),
                description: `Huỷ phiếu thu HĐ ${d.soHoaDon} — khoản đã thu chuyển thành nợ${o.khach ? ' - KH: ' + o.khach : ''}`,
                debitAccount: '131', debitAccountName: 'Phải thu khách hàng',
                creditAccount: d.chuyenNo.tk, creditAccountName: d.chuyenNo.tenTk,
                amount: d.chuyenNo.tien, reference: khoaChuyenNoThuLucBan(d.soHoaDon), referenceType: 'sale',
                branchId: o.branchId ?? null, createdBy: o.userId ?? null,
            },
        })
    }
    const can = [...d.khoaDao.map(k => `VOID-${k}`), ...(d.chuyenNo ? [khoaChuyenNoThuLucBan(d.soHoaDon)] : [])]
    if (!can.length) return
    const co = await client.journalEntry.findMany({ where: { reference: { in: can } }, select: { reference: true } })
    const thay = new Set((co || []).map((r: any) => String(r.reference)))
    const thieu = can.filter(k => !thay.has(k))
    if (thieu.length) throw new Error(`Không ghi được bút toán đảo ${thieu.join(', ')} — chưa huỷ phiếu thu`)
}
