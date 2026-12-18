/**
 * HOÁ ĐƠN ĐIỆN TỬ CHO ĐƠN SHOPEE MII (18/12/2026) — phần THUẦN: không CSDL, không mạng.
 *
 * Đơn MII mang HAI giá. Phiếu bán ở Kengi ghi giá S-Retail MUA của cửa hàng (doanh thu, công nợ, sổ sách đi theo giá này);
 * người mua trên Shopee trả giá bán lẻ, cao hơn. Trước 18/12/2026 chủ shop chưa cho xuất vì chưa rõ xuất kiểu nào; nay chốt:
 * hoá đơn xuất cho NGƯỜI MUA CUỐI, đúng SỐ TIỀN HỌ TRẢ (tệp S-Retail: «Tổng số tiền Người mua thanh toán»).
 *
 * Hoá đơn đã lên cơ quan thuế thì không rút lại được, nên mọi chỗ thiếu dữ liệu ở đây trả LÝ DO chứ không đoán:
 *  - chưa biết khách trả bao nhiêu ⇒ không xuất (KHÔNG rơi về giá trên phiếu);
 *  - đơn nhiều dòng mà chưa biết tiền từng dòng ⇒ không xuất (KHÔNG chia theo tỷ lệ giá nhập);
 *  - người mua không khai gì ⇒ «Bán cho người tiêu dùng», KHÔNG lấy tên / MST / email của khách «Shopee (S-Retail)» trên phiếu.
 *
 * Bộ soát: check:hoa-don-mii, check:ma-chan-hoa-don (nhóm G).
 */
import { TRANG_THAI_BAN } from './sucKhoeTaiChinhKhach'

/** Tiền người mua trả cho cả đơn, và cho từng dòng phiếu (khoá = TransactionItem.id) khi đơn có nhiều dòng. */
export interface GiaKhachTra {
    tong: number
    theoDong?: Record<string, number>
}

/** Đọc lại số tiền người mua trả từ ghi chú đơn (lib/miiShopee ghiChuDonMii ghi «Người mua trả Shopee 150.000đ (…)»).
 *  Không có, hoặc có hơn một số khác nhau ⇒ null. */
export function khachTraTuGhiChu(ghiChu: unknown): number | null {
    const so = [...String(ghiChu ?? '').matchAll(/Người mua trả Shopee\s+(\d{1,3}(?:[.,]\d{3})*|\d+)\s*đ/g)]
        .map(m => Number(m[1].replace(/[.,]/g, '')))
    const khac = [...new Set(so)]
    return khac.length === 1 && Number.isSafeInteger(khac[0]) && khac[0] > 0 ? khac[0] : null
}

const soDuong = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

/**
 * Phiếu bán MII đổi sang GIÁ NGƯỜI MUA TRẢ — chỉ để dựng hoá đơn, KHÔNG ghi lại phiếu. Trả bản sao: dòng hàng, tổng tiền theo
 * giá khách trả; bỏ khách hàng của phiếu (là S-Retail, không phải người mua). Không dựng được chính xác ⇒ { loi }.
 */
export function phieuTheoGiaKhach<T extends { items?: any[] | null }>(phieu: T, gia: GiaKhachTra): { phieu: T; loi?: undefined } | { loi: string; phieu?: undefined } {
    if (!soDuong(gia?.tong)) return { loi: 'chưa biết số tiền người mua đã trả cho đơn này' }
    const dong: any[] = phieu.items || []
    if (!dong.length) return { loi: 'phiếu không có dòng hàng' }
    if (dong.some(d => !(Number(d.quantity) > 0))) return { loi: 'phiếu có dòng hàng số lượng 0' }

    let tien: number[]
    if (dong.length === 1) {
        tien = [gia.tong]
    } else {
        const co = dong.map(d => gia.theoDong?.[String(d.id)])
        if (!co.every(soDuong)) return { loi: `đơn có ${dong.length} dòng hàng, chưa biết người mua trả bao nhiêu cho từng dòng` }
        tien = co as number[]
        const cong = tien.reduce((s, x) => s + x, 0)
        if (cong !== gia.tong) return { loi: `tiền từng dòng cộng lại ${cong.toLocaleString('vi-VN')}đ, khác tổng người mua trả ${gia.tong.toLocaleString('vi-VN')}đ` }
    }
    return {
        phieu: {
            ...phieu,
            items: dong.map((d, i) => ({ ...d, lineTotal: tien[i], unitPrice: tien[i] / Number(d.quantity), discount: 0 })),
            subtotal: gia.tong, total: gia.tong, discount: 0, tax: 0,
            customer: null, customerId: null, customerName: '', customerPhone: null,
        },
    }
}

export const DON_MII_DA_GIAO = ['DELIVERED', 'COMPLETED']

export interface DeXuatHoaDonMii {
    don: { status?: string | null; note?: string | null } | null
    phieu: { status?: string | null } | null
    /** Vụ trả hàng chưa huỷ của đơn này (bảng MiiTraHang); null = chưa đọc được ⇒ không xuất. */
    vuTra: { maKhieuNai: string; trangThai: string }[] | null
    /** Số tiền người gọi đưa để đối chiếu; bỏ trống ⇒ không đối chiếu. */
    tongTien?: number | null
}

/** Có xuất được hoá đơn cho đơn MII này không. loi rỗng ⇒ được, kèm số tiền người mua trả. */
export function soatXuatHoaDonMii(v: DeXuatHoaDonMii): { loi: string[]; khachTra: number | null } {
    const loi: string[] = []
    if (!v.don) return { loi: ['không có đơn MII này trong Kengi'], khachTra: null }
    const khachTra = khachTraTuGhiChu(v.don.note)
    const tt = String(v.don.status || '').toUpperCase()
    if (!DON_MII_DA_GIAO.includes(tt)) loi.push(`đơn chưa giao xong (đang «${v.don.status || 'trống'}») — chỉ xuất hoá đơn khi khách đã nhận hàng`)
    if (!v.phieu) loi.push('đơn chưa lên phiếu bán')
    else if (!TRANG_THAI_BAN.has(String(v.phieu.status || ''))) loi.push(`phiếu bán đang ở trạng thái «${v.phieu.status}»`)
    if (v.vuTra === null) loi.push('chưa đọc được danh sách trả hàng của kênh MII')
    else if (v.vuTra.length) loi.push(`đơn có khiếu nại trả hàng ${v.vuTra.map(x => x.maKhieuNai).join(', ')}`)
    if (khachTra === null) loi.push('chưa biết số tiền người mua đã trả cho đơn này')
    else if (v.tongTien !== undefined && v.tongTien !== null && v.tongTien !== khachTra) {
        loi.push(`số tiền đưa vào ${Number(v.tongTien).toLocaleString('vi-VN')}đ khác số người mua trả ${khachTra.toLocaleString('vi-VN')}đ`)
    }
    return { loi, khachTra }
}
