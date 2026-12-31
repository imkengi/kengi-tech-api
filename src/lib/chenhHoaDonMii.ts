/**
 * HOÁ ĐƠN SHOPEE MII KHÁC GIÁ TRÊN SỔ (19/12/2026)
 *
 * Hoá đơn MII lập cho NGƯỜI MUA CUỐI, đơn giá ở cột «Giá bán» của bảng đối soát S-Retail (lib/doiSoatMii). Phiếu ONLINE-MII- trong sổ
 * thì ghi tiền S-Retail trả cửa hàng, tức đã trừ phí dịch vụ và thuế khấu trừ hộ. Cùng một lần bán, hai con số, cả hai đều đúng.
 *
 * Chỗ nào đem TỔNG hoá đơn so với TỔNG phiếu / bút toán thì trừ phần chênh này ra trước, rồi nói ra. Không trừ thì hoặc vu oan
 * «hoá đơn vượt sổ», hoặc lấp mất đúng chừng ấy doanh thu thật chưa có hoá đơn.
 * Chỗ nói tới con số CƠ QUAN THUẾ nhìn thấy (bảng kê hoá đơn, gốc ấn định) thì giữ nguyên tổng hoá đơn.
 */
import { laPhieuMii } from './miiShopee'

export interface ToHoaDonMii { transactionId?: string | null; invoiceType?: string | null; totalAmount?: number | null }

export interface ChenhMii {
    /** Trong số `tien` của tờ này, bao nhiêu là phần hoá đơn cao hơn sổ (giữ dấu của `tien`). Tờ không phải đơn MII ⇒ 0. */
    cua: (to: ToHoaDonMii, tien: number | null | undefined) => number
}

export const KHONG_CHENH_MII: ChenhMii = { cua: () => 0 }

const LO = 5000
const laToGiam = (to: ToHoaDonMii) => ['RETURN', 'ADJUSTMENT'].includes(String(to.invoiceType || '').toUpperCase())

/** `hoaDon`: các tờ còn hiệu lực trong kỳ. Chỉ đọc; đọc hỏng thì NÉM để nơi gọi nói ra. */
export async function docChenhMii(prisma: any, hoaDon: ToHoaDonMii[]): Promise<ChenhMii> {
    const ids = [...new Set(hoaDon.map(h => String(h.transactionId || '')).filter(Boolean))]
    const trenSo = new Map<string, number>()
    for (let i = 0; i < ids.length; i += LO) {
        const ds: any[] = await prisma.transaction.findMany({
            where: { id: { in: ids.slice(i, i + LO) }, receiptNumber: { startsWith: 'ONLINE-MII-' } },
            select: { id: true, receiptNumber: true, total: true },
        })
        // phiếu 0đ là phiếu hỏng, không phải «chênh giá» ⇒ để phép so bên ngoài kêu
        for (const t of ds) if (laPhieuMii(t.receiptNumber) && Number(t.total) > 0) trenSo.set(String(t.id), Number(t.total))
    }
    if (!trenSo.size) return KHONG_CHENH_MII

    // Phần của tờ hoá đơn có trên sổ. Tối đa 1: hoá đơn THẤP hơn phiếu là thiếu thật, không được san bằng.
    const phanTrenSo = (id: string, tong: number) => Math.min(1, trenSo.get(id)! / tong)
    const theoToBan = new Map<string, number>()
    for (const h of hoaDon) {
        const id = String(h.transactionId || ''), tong = Number(h.totalAmount) || 0
        if (trenSo.has(id) && tong > 0 && !laToGiam(h)) theoToBan.set(id, phanTrenSo(id, tong))
    }
    return {
        cua: (to, tien) => {
            // tờ điều chỉnh lưu số ÂM ⇒ so bằng độ lớn, dấu lấy theo `tien`
            const id = String(to.transactionId || ''), tong = Math.abs(Number(to.totalAmount) || 0)
            if (!trenSo.has(id) || !tien || !tong) return 0
            // tờ trả lại / điều chỉnh đi theo giá của tờ bán; tờ bán nằm ở kỳ khác thì tính trên chính nó (trả cả đơn thì hai tờ bằng tiền)
            return tien * (1 - (theoToBan.get(id) ?? phanTrenSo(id, tong)))
        },
    }
}

/** Câu nói kèm ở nơi so hoá đơn với sổ. */
export const cauChenhMii = (chenh: number) =>
    `Hoá đơn của đơn Shopee MII ghi giá người mua trả, chênh ${Math.abs(Math.round(chenh)).toLocaleString('vi-VN')}đ so với tiền S-Retail trả cửa hàng đang ghi trên sổ; phần chênh này không tính vào số lệch.`

/** Tổng phần chênh của một nhóm tờ và câu nói kèm ('' khi không có). `tienCua` trả số tiền CÓ DẤU của từng tờ. */
export async function tongChenhMii<T extends ToHoaDonMii>(prisma: any, hoaDon: T[], tienCua: (to: T) => number): Promise<{ chenh: number; cau: string }> {
    try {
        const mii = await docChenhMii(prisma, hoaDon)
        const chenh = Math.round(hoaDon.reduce((s, h) => s + mii.cua(h, tienCua(h)), 0))
        return { chenh, cau: chenh ? ` ${cauChenhMii(chenh)}` : '' }
    } catch {
        return { chenh: 0, cau: ' Chưa đọc được giá trên sổ của các đơn Shopee MII, nên số lệch có thể gồm cả phần chênh giá của chúng.' }
    }
}

/** Sổ so với tờ khai: tờ khai lập theo hoá đơn thì đơn MII ở giá người mua trả, lập theo sổ thì ở giá S-Retail trả. Khớp cách nào cũng là khớp. */
export const lechVoiToKhai = (dtSo: number, dtToKhai: number, chenhMii: number) => {
    const theoSo = dtSo - dtToKhai, theoHoaDon = theoSo + chenhMii
    return Math.abs(theoHoaDon) < Math.abs(theoSo) ? theoHoaDon : theoSo
}
