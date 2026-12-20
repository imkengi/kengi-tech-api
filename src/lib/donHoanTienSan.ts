/**
 * ĐƠN SÀN ĐÃ HOÀN TIỀN MÀ PHIẾU BÁN CÒN SỐNG (01/12/2026) — LUẬT THUẦN. Bộ kiểm: scripts/check-don-hoan-tien.ts.
 *
 * Bệnh: sàn hoàn tiền SAU khi đơn đã hoàn tất ⇒ đơn vẫn COMPLETED, cron dọn xoá đơn sau 18 ngày, còn phiếu bán
 * `ONLINE-<mã>` sống mãi — doanh thu + giá vốn của một đơn không bán được nằm trên mọi báo cáo. Hai lỗ:
 *  1. returnSync chỉ đảo khi còn đơn gốc trong bảng — đơn đã dọn thì bỏ qua lặng lẽ.
 *  2. Shopee chỉ báo ACCEPTED ('approved') cho phần lớn vụ trả, KHÔNG phải REFUND_PAID; trường "Need return"
 *     luôn Không (mapReturn mặc định false) ⇒ trạng thái vụ trả không nói được tiền đã hoàn hay chưa.
 * Nên nhận diện bằng TIỀN: số quyết toán cuối của Shopee (escrow sau điều chỉnh) — giá bán Shopee về 0 VÀ thực
 * nhận ≤ 0 mới là hoàn TOÀN BỘ. Sàn bồi thường (giá bán 0 mà thực nhận > 0) hay hoàn MỘT PHẦN thì GIỮ phiếu.
 *
 * KHO (chủ shop quyết — hai chế độ, xem CheDoKho):
 *  'khi-hang-ve' — huỷ phiếu + đảo bút toán doanh thu (TIEN_TO_DOANH_THU); kho CHỈ cộng khi trạm quay ghi hàng về
 *                  NGUYÊN VẸN, lúc đó mới đảo luôn giá vốn COGS-/ADJ-COGS-. Hàng không về ⇒ giá vốn ở lại sổ cái
 *                  (đó chính là khoản mất hàng), tồn không phình hàng ma.
 *  'cong-kho'    — như công cụ sửa 21/10: huỷ phiếu + đảo MỌI bút toán + cộng lại kho ngay.
 * Hàng đã vào Kho Hư Hỏng thì KHÔNG cộng tồn bán được ở chế độ nào (đã nằm ở kho hư rồi).
 *
 * KHÔNG đụng giá trên đơn / phiếu / hoá đơn, KHÔNG ghi phí sàn (platformFee/netRevenue/PhiSanDon — lượt đọc lại
 * phí có cổng riêng), KHÔNG đổi OnlineOrder.status. Hoá đơn điện tử đã xuất: chỉ liệt kê để kế toán lập HĐ điều chỉnh.
 */
import { soCuoiEscrow, type EscrowGon } from './phiShopeeHoanTat'
import { lanNhanCuoi, daVaoKhoHu } from './nhanHangHoan'

export type NhomHoan = 'hoan-toan-bo' | 'boi-thuong' | 'hoan-mot-phan' | 'khong-hoan' | 'chua-ro'
export type CheDoKho = 'khi-hang-ve' | 'cong-kho'
export type HangVe = 'nguyen-ven' | 'khac' | 'kho-hu' | 'chua'
export type HanhDongHoan = 'dao-phieu-cong-kho' | 'dao-phieu-cho-hang' | 'bo-qua'

/** TRÙNG chuỗi onlineOrderReversal ghi — lib/hangHoanHu đọc ĐÚNG chuỗi này để biết món đã nằm trong tồn bán được
 *  (đưa vào kho hư thì trừ tồn bán được). Đổi chuỗi là hàng hư bị cộng kho hai lần. */
export const LY_DO_HOAN_KHO = 'Hoàn kho do hủy/hoàn đơn online'
/** Thẻ kho TRỪ LẠI phần LY_DO_HOAN_KHO đã cộng cho hàng hoàn KHÔNG nguyên vẹn (services/truTonHoanKhongNguyenVen,
 *  05/12/2026) — cùng ref ONLINE-<mã>, số âm. lib/hangHoanHu thấy chuỗi này thì coi món đã ra khỏi tồn bán được;
 *  đổi chuỗi là lúc khiếu nại thắng hàng hư bị trừ tồn bán được lần hai. */
export const LY_DO_TRU_LAI_HOAN = 'Trừ lại tồn: hàng hoàn không nguyên vẹn đã cộng lúc sàn hoàn tiền'
/** Dấu trên ghi chú phiếu bán do công cụ này huỷ — lượt sau gặp lại phiếu đã huỷ có dấu này thì làm nốt (vô hại),
 *  phiếu huỷ bởi đường khác thì KHÔNG đụng. */
export const DAU_DAO_HOAN_TIEN = '[Đảo do sàn hoàn tiền]'
/** Phiếu đã huỷ nhưng kho CHƯA cộng — trạm quay nhận hàng nguyên vẹn thì cộng (services/daoPhieuDonHoanTien). */
export const DAU_CHO_HANG_VE = '[Chờ hàng hoàn về mới cộng kho]'
export const DAU_DA_CONG_KHO = '[Đã cộng kho hàng hoàn]'
/** Doanh thu ghi THÊM cho phiếu (sửa giá đơn TikTok cũ, lib/suaGiaSanTikTok) — đảo cùng lúc với SALE-. */
export const TIEN_TO_DOANH_THU_THEM = 'ADJ-SALE-'
export const TIEN_TO_DOANH_THU = ['SALE-', 'VAT-', 'DISC-', 'COLLECT-', TIEN_TO_DOANH_THU_THEM] as const
export const TIEN_TO_GIA_VON = 'COGS-'
/** Giá vốn ghi THÊM cho phiếu (đổi hàng trên phiếu Shopee MII, services/doiHangPhieuMii) — đảo cùng lúc với COGS-. */
export const TIEN_TO_GIA_VON_THEM = 'ADJ-COGS-'
/** Mọi bút toán tự sinh của một phiếu đơn sàn — nơi đảo / đếm đọc hằng này, đừng gõ lại danh sách (20/12/2026: ba bản gõ tay
 *  cùng thiếu ADJ- ⇒ huỷ phiếu xong phần doanh thu điều chỉnh còn nằm lại trên 511). KHÔNG đổi chữ các tiền tố: chúng là khoá
 *  chống ghi trùng của bút toán đã nằm trên sổ. */
export const TIEN_TO_BUT_TOAN_PHIEU = [...TIEN_TO_DOANH_THU, TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM] as const

const vnd = (n: number | null | undefined) => `${Math.round(Number(n) || 0).toLocaleString('vi-VN')}đ`
const soHuu = (v: any): number | null => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v))

/** Công tắc đường TỰ ĐỘNG (biến môi trường DAO_PHIEU_HOAN_TIEN). Không phải hai giá trị này ⇒ null = chỉ ghi log
 *  "SẼ đảo", không ghi gì — mặc định khi chủ shop chưa duyệt. */
export function cheDoKhoTuBien(v?: string | null): CheDoKho | null {
    const s = String(v ?? '').trim()
    return s === 'khi-hang-ve' || s === 'cong-kho' ? s : null
}

/** Lỗi MẤT KẾT NỐI CSDL (bản Cloud Run bị cắt CPU, pool kẹt) — khác lỗi dữ liệu: dừng lượt, lượt sau hỏi lại. Cùng bộ mã
 *  lib/prisma.ts coi là mất kết nối + hết chờ pool. Đo prod 01/12/2026: lượt tự động gặp P1001 ngay câu đọc khoá sổ.
 *  Nhận chuỗi đã qua moTaLoi ("code=P1001 | …"). */
export function laLoiKetNoiCsdl(m: string | null | undefined): boolean {
    return /\bP1001\b|\bP1017\b|\bP2024\b|Can't reach database server|Server has closed the connection|Connection reset by peer|Timed out fetching a new connection/i
        .test(String(m ?? ''))
}

export interface PhanLoaiTien { nhom: NhomHoan; thucNhan: number | null; giaBan: number | null; lyDo: string }

/** Shopee — phân nhóm theo số quyết toán cuối (getEscrowDetail). Thiếu số / thiếu giá bán thì 'chua-ro', không đoán. */
export function phanLoaiTienHoanShopee(e: EscrowGon | null | undefined): PhanLoaiTien {
    if (!e) return { nhom: 'chua-ro', thucNhan: null, giaBan: null, lyDo: 'Shopee chưa trả số quyết toán của đơn (hoặc đơn không thuộc gian nào đang uỷ quyền)' }
    const giaBan = soHuu(e.giaBan)
    const so = soCuoiEscrow(e)
    if (!so) return { nhom: 'chua-ro', thucNhan: null, giaBan, lyDo: 'Shopee chưa có số quyết toán (escrow 0)' }
    if (giaBan == null) return { nhom: 'chua-ro', thucNhan: so.thucNhan, giaBan, lyDo: 'bản đọc thiếu giá bán Shopee — không đoán' }
    if (so.loai !== 'hoan-tien') return { nhom: 'khong-hoan', thucNhan: so.thucNhan, giaBan, lyDo: `Shopee chưa hoàn tiền: giá bán ${vnd(giaBan)}, thực nhận ${vnd(so.thucNhan)}` }
    // Chưa gặp trong số đo 01/12 (133 đơn): giá bán còn mà shop không nhận đồng nào ⇒ không rõ trọn hay một phần — xem tay
    if (giaBan > 0 && so.thucNhan <= 0) return { nhom: 'chua-ro', thucNhan: so.thucNhan, giaBan, lyDo: `giá bán Shopee còn ${vnd(giaBan)} mà thực nhận ${vnd(so.thucNhan)} — không rõ hoàn trọn hay một phần, xem tay` }
    if (giaBan > 0) return { nhom: 'hoan-mot-phan', thucNhan: so.thucNhan, giaBan, lyDo: `hoàn MỘT PHẦN — giá bán Shopee còn ${vnd(giaBan)}, thực nhận ${vnd(so.thucNhan)}: giữ phiếu` }
    if (so.thucNhan > 0) return { nhom: 'boi-thuong', thucNhan: so.thucNhan, giaBan, lyDo: `khách được hoàn nhưng Shopee vẫn trả shop ${vnd(so.thucNhan)} (bồi thường / thanh toán đơn): giữ phiếu` }
    return { nhom: 'hoan-toan-bo', thucNhan: so.thucNhan, giaBan, lyDo: so.lyDo }
}

/** TikTok — vụ trả đã 'refunded' (REFUND_SUCCESS…) mới tính; tiền hoàn ít hơn tiền phiếu = hoàn một phần ⇒ giữ phiếu. */
export function phanLoaiTienHoanTikTok(d: { trangThaiVuTra: string; tienHoan: number | null | undefined; tienPhieu: number }): PhanLoaiTien {
    const hoan = soHuu(d.tienHoan)
    if (d.trangThaiVuTra !== 'refunded') return { nhom: 'khong-hoan', thucNhan: null, giaBan: null, lyDo: `TikTok chưa báo hoàn tiền (vụ trả '${d.trangThaiVuTra}')` }
    if (hoan == null || hoan <= 0) return { nhom: 'chua-ro', thucNhan: null, giaBan: null, lyDo: 'vụ trả không ghi số tiền hoàn — không đoán' }
    // lệch dưới 1.000đ (làm tròn, phí lẻ) vẫn coi là trọn đơn
    if (hoan + 1000 < (Number(d.tienPhieu) || 0)) return { nhom: 'hoan-mot-phan', thucNhan: null, giaBan: null, lyDo: `TikTok hoàn ${vnd(hoan)} < tiền phiếu ${vnd(d.tienPhieu)}: hoàn MỘT PHẦN, giữ phiếu` }
    return { nhom: 'hoan-toan-bo', thucNhan: null, giaBan: null, lyDo: `TikTok đã hoàn ${vnd(hoan)} (tiền phiếu ${vnd(d.tienPhieu)})` }
}

/** Hàng đã về shop chưa — đọc dòng "[Nhận hàng hoàn]" của trạm quay trên MỌI phiếu trả + ghi chú nội bộ của đơn. */
export function hangVeTuGhiChu(ghiChu: Array<string | null | undefined>): HangVe {
    const co = ghiChu.filter(Boolean) as string[]
    if (co.some(n => daVaoKhoHu(n))) return 'kho-hu'
    const lan = co.map(n => lanNhanCuoi(n)).filter(Boolean)
    if (!lan.length) return 'chua'
    return lan.every(l => l!.nguyenVen) ? 'nguyen-ven' : 'khac'
}

export interface DauVaoDao {
    nhom: NhomHoan; lyDoNhom: string
    trangThaiPhieu: string
    /** ngày phiếu (YYYY-MM-DD giờ VN) và ngày khoá sổ mới nhất (null = không khoá) */
    ngayPhieu: string; ngayKhoaSo: string | null
    cheDoKho: CheDoKho
    hangVe: HangVe
    /** đã có bút toán trả hàng RET- (Nợ 5212) cho đơn ⇒ đảo SALE- nữa là giảm doanh thu HAI lần */
    daCoButToanTraHang: boolean
}

export interface QuyetDinhDao { hanhDong: HanhDongHoan; lyDo: string; daoDoanhThu: boolean; congKho: boolean }

export function quyetDinhDaoPhieu(d: DauVaoDao): QuyetDinhDao {
    const bo = (lyDo: string): QuyetDinhDao => ({ hanhDong: 'bo-qua', lyDo, daoDoanhThu: false, congKho: false })
    if (d.trangThaiPhieu === 'voided' || d.trangThaiPhieu === 'returned') return bo('phiếu đã huỷ / đã trả')
    if (d.nhom !== 'hoan-toan-bo') return bo(d.lyDoNhom)
    if (d.ngayKhoaSo && d.ngayPhieu <= d.ngayKhoaSo) return bo(`kỳ đã khoá sổ tới ${d.ngayKhoaSo} — mở khoá rồi chạy lại`)
    const congKho = d.hangVe !== 'kho-hu' && (d.cheDoKho === 'cong-kho' || d.hangVe === 'nguyen-ven')
    const daoDoanhThu = !d.daCoButToanTraHang
    const kho = d.hangVe === 'kho-hu' ? 'hàng đã vào Kho Hư Hỏng ⇒ không cộng tồn bán được, giữ giá vốn'
        : congKho ? (d.hangVe === 'nguyen-ven' ? 'trạm quay đã nhận hàng NGUYÊN VẸN ⇒ cộng kho + đảo giá vốn' : 'chế độ cộng kho ngay ⇒ cộng kho + đảo giá vốn')
            : d.hangVe === 'khac' ? 'hàng về KHÔNG nguyên vẹn ⇒ không cộng tồn bán được (chờ khiếu nại → Kho Hư Hỏng), giữ giá vốn'
                : 'hàng chưa về ⇒ chưa cộng kho, giữ giá vốn (trạm quay nhận nguyên vẹn sẽ cộng)'
    return {
        hanhDong: congKho ? 'dao-phieu-cong-kho' : 'dao-phieu-cho-hang',
        lyDo: `${d.lyDoNhom} · ${kho}${daoDoanhThu ? '' : ' · đã có bút toán trả hàng RET- ⇒ KHÔNG đảo doanh thu lần hai'}`,
        daoDoanhThu, congKho,
    }
}

/** Ref bút toán gốc sẽ đảo: có trong sổ và chưa có bản 'REV-'. Giá vốn chỉ đảo khi hàng vào lại kho. */
export function refCanDao(soPhieu: string, coTrongSo: Set<string>, o: { daoDoanhThu: boolean; daoGiaVon: boolean }): string[] {
    const tienTo: string[] = [...(o.daoDoanhThu ? TIEN_TO_DOANH_THU : []), ...(o.daoGiaVon ? [TIEN_TO_GIA_VON, TIEN_TO_GIA_VON_THEM] : [])]
    return tienTo.map(t => `${t}${soPhieu}`).filter(r => coTrongSo.has(r) && !coTrongSo.has(`REV-${r}`))
}

/** Bút toán đảo: đổi chỗ Nợ/Có, cùng số tiền, ref 'REV-<ref gốc>' (unique ⇒ chạy lại vô hại). */
export function butToanDaoHoan(
    e: { reference: string; debitAccount: string; debitAccountName: string | null; creditAccount: string; creditAccountName: string | null; amount: number; referenceType: string; branchId: string | null },
    ma: string, ngay: string, viSao: string,
) {
    return {
        date: ngay,
        description: `Đảo bút toán: đơn sàn ${ma} ${viSao}`.slice(0, 250),
        debitAccount: e.creditAccount, debitAccountName: e.creditAccountName,
        creditAccount: e.debitAccount, creditAccountName: e.debitAccountName,
        amount: e.amount, reference: `REV-${e.reference}`, referenceType: e.referenceType, branchId: e.branchId,
    }
}

/** Mã đơn (có tiền tố sàn) từ mã đơn trần trên phiếu trả — phiếu trả của đơn đã dọn lưu mã trần. */
export function maDonTuPhieuTra(maPhieuTra: string, maGoc: string): string | null {
    const g = String(maGoc || '').trim()
    if (!g) return null
    if (/^(SPE|TIK|LZD)-/.test(g)) return g
    if (/^RTN-SH-/.test(maPhieuTra)) return `SPE-${g}`
    if (/^RTN-TT-/.test(maPhieuTra)) return `TIK-${g}`
    return null
}
