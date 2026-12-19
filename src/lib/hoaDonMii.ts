/**
 * HOÁ ĐƠN ĐIỆN TỬ CHO ĐƠN SHOPEE MII (18/12/2026) — phần THUẦN: không CSDL, không mạng.
 *
 * Đơn MII mang HAI giá. Phiếu bán ở Kengi ghi giá S-Retail MUA của cửa hàng (doanh thu, công nợ, sổ sách đi theo giá này);
 * người mua trên Shopee trả giá bán lẻ, cao hơn. Trước 18/12/2026 chủ shop chưa cho xuất vì chưa rõ xuất kiểu nào; nay chốt:
 * hoá đơn xuất cho NGƯỜI MUA CUỐI, đúng SỐ TIỀN HỌ TRẢ; đơn giá lấy ở cột «Giá bán» của BẢNG ĐỐI SOÁT (chủ shop 19/12/2026,
 * lib/doiSoatMii). Đơn chưa lên bảng đối soát thì không tự xuất; người dùng gật từng đơn thì xuất theo số người mua trả ghi ở đơn
 * (tệp đơn: «Tổng số tiền Người mua thanh toán»).
 *
 * Hoá đơn đã lên cơ quan thuế thì không rút lại được, nên mọi chỗ thiếu dữ liệu ở đây trả LÝ DO chứ không đoán:
 *  - chưa biết khách trả bao nhiêu ⇒ không xuất (KHÔNG rơi về giá trên phiếu);
 *  - đơn nhiều dòng mà chưa biết tiền từng dòng ⇒ không xuất (KHÔNG chia theo tỷ lệ giá nhập);
 *  - người mua không khai gì ⇒ «Bán cho người tiêu dùng», KHÔNG lấy tên / MST / email của khách «Shopee (S-Retail)» trên phiếu;
 *  - người mua xin hoá đơn mang tên mình mà chưa ai duyệt thông tin ⇒ không xuất, kể cả hoá đơn bán lẻ.
 *
 * Bộ soát: check:hoa-don-mii, check:ma-chan-hoa-don (nhóm G).
 */
import { TRANG_THAI_BAN } from './sucKhoeTaiChinhKhach'
import type { DonDoiSoat } from './doiSoatMii'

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

/** Cùng số với khachTraTuGhiChu, dạng SQL — CHỈ để hiện và cộng tiền hàng đợi. Số tiền trên hoá đơn luôn đi qua khachTraTuGhiChu. */
export const sqlKhachTra = (cotGhiChu: string) =>
    `NULLIF(REGEXP_REPLACE(SUBSTRING(${cotGhiChu} FROM 'Người mua trả Shopee\\s+(\\d[\\d.,]*)\\s*đ'), '[.,]', '', 'g'), '')::float8`

/** Mốc TỰ XUẤT của đơn MII (cấu hình HĐĐT › extra): đơn giao từ mốc này mới tự xuất. null = công tắc tắt, hoặc mốc hỏng. Tách khỏi
 *  mốc của đơn sàn khác (autoIssueSince): đơn MII mãi 18/12/2026 mới được xuất — dùng chung mốc là xuất dồn cả đơn cũ chưa ai duyệt. */
export function mocTuXuatMii(extra: any): Date | null {
    if (!extra?.autoIssueMii || !extra.autoIssueMiiSince) return null
    const d = new Date(extra.autoIssueMiiSince)
    return Number.isNaN(d.getTime()) ? null : d
}

const soDuong = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0

/** Tiền người mua trả cho MỘT món của đơn (cả số lượng) — khoá theo mã phân loại của S-Retail (modelId). */
export interface GiaKhachMon { modelId: string; soLuong: number; khachTra: number }

/** Tiền từng món của đơn NHIỀU món, đọc từ dòng tệp S-Retail. Đơn một món ⇒ [] (tổng ở ghi chú đơn là đủ). Thiếu ô tiền / mã / số
 *  lượng, hay một mã nằm ở hai dòng ⇒ [] — lúc xuất sẽ báo chưa biết tiền từng món, không đoán. */
export function giaKhachMonCuaDon(don: { dong: { modelId: string | null; soLuong: number | null; khachTra: number | null }[] }): GiaKhachMon[] {
    if (don.dong.length < 2) return []
    const ra: GiaKhachMon[] = []
    for (const d of don.dong) {
        if (!d.modelId || !soDuong(d.soLuong) || !soDuong(d.khachTra)) return []
        ra.push({ modelId: d.modelId, soLuong: d.soLuong, khachTra: d.khachTra })
    }
    return new Set(ra.map(x => x.modelId)).size === ra.length ? ra : []
}

/**
 * Ghép tiền từng món (mã phân loại S-Retail) vào từng DÒNG PHIẾU (hàng kho) qua dòng đơn online: dòng phiếu ↔ dòng đơn cùng hàng +
 * cùng số lượng ↔ món cùng mã phân loại + cùng số lượng. Phải ghép hết cả ba bên; thừa thiếu bất kỳ dòng nào ⇒ { loi }.
 * Đơn một món: chỉ có một dòng phiếu để nhận tiền nên không so hàng kho (phiếu tính theo đơn vị kho, có thể khác số lượng đặt).
 */
export function ghepGiaKhachTheoDong(
    dongPhieu: { id: string; productId?: string | null; quantity: number }[],
    dongDon: { externalItemId?: string | null; productId?: string | null; quantity: number }[],
    mon: GiaKhachMon[],
    nguon = 'tệp S-Retail',
): { theoDong: Record<string, number>; loi?: undefined } | { loi: string; theoDong?: undefined } {
    if (!mon.length) return { loi: `đơn có ${dongPhieu.length} món, chưa biết người mua trả bao nhiêu cho từng món` }
    if (dongDon.length !== dongPhieu.length || mon.length !== dongPhieu.length) {
        return { loi: `phiếu có ${dongPhieu.length} dòng, đơn có ${dongDon.length} dòng, ${nguon} có ${mon.length} món — không ghép được tiền từng món` }
    }
    const motMon = dongPhieu.length === 1
    const conDon = [...dongDon]
    const theoDong: Record<string, number> = {}
    for (const p of dongPhieu) {
        const i = conDon.findIndex(d => motMon || (!!d.productId && d.productId === p.productId && Number(d.quantity) === Number(p.quantity)))
        const d = i >= 0 ? conDon.splice(i, 1)[0] : null
        if (!d) return { loi: 'có dòng hàng trên phiếu không khớp món nào của đơn — không ghép được tiền từng món' }
        const m = mon.find(x => x.modelId === d.externalItemId && x.soLuong === Number(d.quantity))
        if (!m) return { loi: `${nguon} không có món nào cùng mã hàng và số lượng với đơn — không ghép được tiền từng món` }
        theoDong[p.id] = m.khachTra
    }
    return { theoDong }
}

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
        if (!co.every(soDuong)) return { loi: `đơn có ${dong.length} món, chưa biết người mua trả bao nhiêu cho từng món` }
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

/** Người gọi đưa thẳng thông tin người mua (gõ ở màn phiếu, hoặc lệnh quản trị). Chỉ có TÊN thì chưa tính: màn phiếu tự điền «Khách lẻ». */
export const coNguoiMuaTay = (b: any): boolean => ['buyerTaxCode', 'buyerAddress', 'buyerEmail', 'buyerIdNo'].some(k => !!String(b?.[k] ?? '').trim())

/** Người mua xin hoá đơn mang tên mình mà chưa ai duyệt: thông tin đã nằm trên phiếu, kèm cờ chờ duyệt · đơn có trong danh sách xin hoá
 *  đơn nhưng phiếu chưa có thông tin · không đọc được danh sách đó. */
export type KhachXinChuaDuyet = 'cho-duyet' | 'chua-co' | 'doc-hong'
const LY_DO_KHACH_XIN: Record<KhachXinChuaDuyet, string> = {
    'cho-duyet': 'khách xin hoá đơn mang tên mình, thông tin chưa ai duyệt — kiểm lại rồi bấm Lưu ở phiếu này',
    'chua-co': 'khách xin hoá đơn mang tên mình mà phiếu chưa có thông tin người mua — điền rồi bấm Lưu ở phiếu này',
    'doc-hong': 'chưa đọc được danh sách khách xin hoá đơn',
}

export interface DeXuatHoaDonMii {
    don: { status?: string | null; note?: string | null } | null
    phieu: { status?: string | null } | null
    /** Vụ trả hàng chưa huỷ của đơn này (bảng MiiTraHang); null = chưa đọc được ⇒ không xuất. */
    vuTra: { maKhieuNai: string; trangThai: string }[] | null
    /** Đơn này trên bảng đối soát S-Retail; null = chưa lên bảng (hoặc chưa nối bảng); undefined = chưa đọc được ⇒ không xuất. */
    doiSoat: Pick<DonDoiSoat, 'trangThai' | 'lyDo' | 'tong'> | null | undefined
    /** Người dùng đã gật xuất đơn CHƯA lên bảng đối soát, theo số người mua trả ghi ở đơn. */
    chapNhanChuaDoiSoat?: boolean
    /** Bỏ trống ⇒ không vướng. */
    khachXin?: KhachXinChuaDuyet | null
    /** Số tiền người gọi đưa để đối chiếu; bỏ trống ⇒ không đối chiếu. */
    tongTien?: number | null
}

export interface KetSoatHoaDonMii {
    /** Đủ mọi lý do không xuất được; rỗng ⇒ xuất được. */
    loi: string[]
    /** Tổng tiền hoá đơn: theo bảng đối soát; đơn chưa lên bảng thì là số người mua trả ghi ở đơn. null = chưa biết. */
    khachTra: number | null
    nguonGia: 'doi-soat' | 'don' | null
    /** Vướng DUY NHẤT là đơn chưa lên bảng đối soát ⇒ người dùng gật thì xuất được theo `khachTra`. */
    chuaDoiSoat: boolean
}

/** Có xuất được hoá đơn cho đơn MII này không, và theo số tiền nào. */
export function soatXuatHoaDonMii(v: DeXuatHoaDonMii): KetSoatHoaDonMii {
    const loi: string[] = []
    if (!v.don) return { loi: ['không có đơn MII này trong Kengi'], khachTra: null, nguonGia: null, chuaDoiSoat: false }
    const tt = String(v.don.status || '').toUpperCase()
    if (!DON_MII_DA_GIAO.includes(tt)) loi.push(`đơn chưa giao xong (đang «${v.don.status || 'trống'}») — chỉ xuất hoá đơn khi khách đã nhận hàng`)
    if (!v.phieu) loi.push('đơn chưa lên phiếu bán')
    else if (!TRANG_THAI_BAN.has(String(v.phieu.status || ''))) loi.push(`phiếu bán đang ở trạng thái «${v.phieu.status}»`)
    if (v.vuTra === null) loi.push('chưa đọc được danh sách trả hàng của kênh MII')
    else if (v.vuTra.length) loi.push(`đơn có khiếu nại trả hàng ${v.vuTra.map(x => x.maKhieuNai).join(', ')}`)
    if (v.khachXin) loi.push(LY_DO_KHACH_XIN[v.khachXin])
    let khachTra: number | null = null
    let nguonGia: KetSoatHoaDonMii['nguonGia'] = null
    let cho = false
    if (v.doiSoat === undefined) loi.push('chưa đọc được bảng đối soát đã lưu')
    else if (v.doiSoat?.trangThai === 'co-gia') { khachTra = v.doiSoat.tong; nguonGia = 'doi-soat' }
    else if (v.doiSoat) loi.push(v.doiSoat.lyDo || 'bảng đối soát chưa cho đơn giá chắc chắn')
    else {
        khachTra = khachTraTuGhiChu(v.don.note)
        if (khachTra === null) loi.push('đơn chưa có trong bảng đối soát của S-Retail, và chưa biết số tiền người mua đã trả cho đơn này')
        else {
            nguonGia = 'don'
            if (!v.chapNhanChuaDoiSoat) { cho = true; loi.push('đơn chưa có trong bảng đối soát của S-Retail nên chưa có đơn giá xuất') }
        }
    }
    if (khachTra !== null && v.tongTien !== undefined && v.tongTien !== null && v.tongTien !== khachTra) {
        loi.push(`số tiền đưa vào ${Number(v.tongTien).toLocaleString('vi-VN')}đ khác số tiền xuất hoá đơn ${khachTra.toLocaleString('vi-VN')}đ`)
    }
    return { loi, khachTra, nguonGia, chuaDoiSoat: cho && loi.length === 1 }
}
