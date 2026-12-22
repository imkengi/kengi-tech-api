/**
 * ĐƠN SHOPEE MII → HOÁ ĐƠN KIOTVIET ĐỂ TRỪ TỒN — phần THUẦN (21/12/2026)
 *
 * Vì sao: kho thật của cửa hàng bán MII nằm ở KiotViet của cửa hàng MẸ. Đơn Shopee/TikTok thường thì chính KiotViet tự lập
 * hoá đơn (mã HDSPE_/HDTTS_, khách lẻ, giao qua đối tác, COD, trạng thái «Đang xử lý») nên tồn KiotViet được trừ. Đơn MII
 * đi đường bảng tính của S-Retail nên KiotViet không biết ⇒ tồn KiotViet dư đúng bằng số hàng MII đã giao. Chủ shop
 * 21/12/2026: «lập hoá đơn bên kiot để nó trừ tồn ra đi».
 *
 * Cách làm: MỖI phiếu MII còn hiệu lực ⇒ MỘT hoá đơn KiotViet CÙNG KIỂU hoá đơn sàn KiotViet tự lập: khách lẻ, có phần giao
 * hàng «đang giao» (⇒ hoá đơn «Đang xử lý»), COD qua đối tác, không phiếu thu, không công nợ khách. Hoá đơn «Đang xử lý» KHÔNG
 * chạy vào sổ cửa hàng mẹ trên Kengi (syncInvoices chỉ nhận trạng thái 1 = hoàn thành) — đúng ý chủ shop: mượn kho mẹ không
 * dính sổ sách của mẹ. Phiếu MII bị huỷ / S-Retail trả hàng ⇒ huỷ hoá đơn KiotViet để KiotViet cộng tồn lại (services/miiKiotViet).
 *
 * LUẬT TỒN (KiotViet của mẹ tắt «bán khi hết tồn»): trong MỘT lượt, mã nào tổng số cần trừ LỚN HƠN tồn KiotViet thì bỏ CẢ MÃ,
 * không trừ dở tới 0. Đo 21/12/2026: các mã như vậy là mã mà tồn KiotViet đã bị chỉnh ở chỗ khác (MII đã bán nhiều hơn tồn còn
 * lại, nếu chưa từng trừ thì tồn thật phải âm) ⇒ trừ dở là trừ đôi. Bỏ thì ghi rõ lý do để kho kiểm lại.
 *
 * DỮ LIỆU THẬT KHÔNG NẰM Ở ĐÂY (repo công khai): mã chi nhánh, người bán, đối tác giao hàng nằm trong bảng cấu hình trên CSDL.
 */
import { TEN_KHACH_MII } from './miiShopee'

/** Mã hoá đơn xin KiotViet đặt — cùng lối HDSPE_<mã đơn> của hoá đơn sàn. Tài liệu KiotViet KHÔNG ghi trường `code` khi tạo:
 *  KiotViet bỏ qua thì tự đánh số HD…, khi đó tra ngược theo mã này không được (dòng `dang_lap` phải soát tay). */
export const TIEN_TO_HD_MII = 'HDMII_'
export const maHoaDonKvMii = (sn: string) => `${TIEN_TO_HD_MII}${sn}`
/** Ghi chú trên TỪNG dòng hàng — trường `note` của dòng có trong tài liệu, nên nhìn hoá đơn trên KiotViet là biết đơn MII nào. */
export const ghiChuDongMii = (sn: string) => `Shopee MII ${sn}`

/** Trạng thái giao hàng gửi lên: 2 = «đang giao hàng». 3 = «đã giao» sẽ làm hoá đơn HOÀN THÀNH ⇒ chạy vào sổ cửa hàng mẹ. */
export const GIAO_DANG_GIAO = 2

export interface DongPhieuMiiKv {
    sku: string
    ten: string
    sl: number
    /** Tiền CẢ DÒNG sau giảm giá (đơn giá gốc × số lượng − giảm cả dòng) */
    thanhTien: number
}

export interface PhieuMiiKv {
    sn: string
    soPhieu: string
    ngay: Date
    /** lúc Kengi tạo phiếu (createdAt) — so với mốc chốt «để kho kiểm lại» */
    taoLuc?: Date
    vanDon: string | null
    dong: DongPhieuMiiKv[]
}

/**
 * MÃ ĐỂ KHO KIỂM LẠI — chốt CỐ ĐỊNH theo từng mã: dòng của mã đó trên phiếu MII tạo TRƯỚC hoặc ĐÚNG mốc thì không trừ, và không
 * tính vào tổng cần. Vì sao (đo 21/12/2026, lượt lập bù chạy hai đợt): luật «tổng cần > tồn ⇒ bỏ cả mã» chỉ đúng khi xét MỘT lần
 * trên cả tập đơn — đợt 1 lập xong một phần thì tổng cần của phần còn lại tụt dưới tồn, đợt 2 định trừ dở mã đã quyết bỏ
 * (máy chủ chặn nhờ con số đã gật). Phiếu tạo SAU mốc (đơn mới) xét lại bình thường.
 */
export type KhoKiem = ReadonlyMap<string, Date>

/** Hàng hoá bên KiotViet, `ton` = tồn tại chi nhánh đang dùng */
export interface HangKv {
    id: number
    ma: string
    ten: string
    ton: number
}

export interface DongHoaDonKv {
    sku: string
    idKv: number
    maKv: string
    tenKv: string
    sl: number
    donGia: number
}

export interface DongBoQuaKv {
    sku: string
    sl: number
    lyDo: string
}

export interface HoaDonKvDuKien {
    sn: string
    soPhieu: string
    ngay: Date
    vanDon: string | null
    dong: DongHoaDonKv[]
    boQua: DongBoQuaKv[]
    soCai: number
    tien: number
}

export interface MaThieuTon {
    sku: string
    can: number
    ton: number
}

export interface KeHoachKv {
    hoaDon: HoaDonKvDuKien[]
    maThieuTon: MaThieuTon[]
    maKhongCo: string[]
    soHoaDon: number
    soCai: number
    tien: number
}

/**
 * Lập kế hoạch hoá đơn cho các phiếu MII CHƯA có hoá đơn KiotViet. THUẦN.
 * `hang`: sku → hàng KiotViet; `null` = KiotViet trả lời KHÔNG có mã đó (khác với đọc hỏng — đọc hỏng thì bên gọi phải dừng).
 */
/**
 * `choAm` = KiotViet đang CHO BÁN KHI HẾT HÀNG (cài đặt AllowSellWhenOutStock): luật «tổng cần > tồn ⇒ bỏ cả mã» không áp — trừ đủ,
 * tồn KiotViet được âm, kho kiểm sau (chủ shop bật 22/12/2026: «t mở cho phép giao dịch khi hết tồn đó, trừ đi»). Mã chốt vẫn bỏ.
 */
export function keHoachHoaDonKv(phieu: readonly PhieuMiiKv[], hang: ReadonlyMap<string, HangKv | null>, khoKiem: KhoKiem = new Map(), choAm = false): KeHoachKv {
    // Không có lúc tạo ⇒ coi là phiếu CŨ (an toàn: bỏ, không trừ nhầm)
    const chot = (p: PhieuMiiKv, sku: string) => {
        const den = khoKiem.get(sku)
        return !!den && (!p.taoLuc || p.taoLuc.getTime() <= den.getTime())
    }
    const can = new Map<string, number>()
    for (const p of phieu) for (const d of p.dong) {
        if (Number.isSafeInteger(d.sl) && d.sl > 0 && !chot(p, d.sku)) can.set(d.sku, (can.get(d.sku) || 0) + d.sl)
    }
    const maThieuTon: MaThieuTon[] = []
    const maKhongCo: string[] = []
    const thieu = new Map<string, MaThieuTon>()
    for (const [sku, n] of can) {
        if (!hang.has(sku)) continue // bên gọi chưa tra mã này ⇒ không kết luận (dòng bị bỏ ở dưới với lý do riêng)
        const h = hang.get(sku)
        if (!h) { maKhongCo.push(sku); continue }
        if (!choAm && n > h.ton) { const t = { sku, can: n, ton: h.ton }; maThieuTon.push(t); thieu.set(sku, t) }
    }

    const xep = [...phieu].sort((a, b) => a.ngay.getTime() - b.ngay.getTime() || a.sn.localeCompare(b.sn))
    const hoaDon: HoaDonKvDuKien[] = []
    for (const p of xep) {
        const dong: DongHoaDonKv[] = []
        const boQua: DongBoQuaKv[] = []
        for (const d of p.dong) {
            if (!Number.isSafeInteger(d.sl) || d.sl <= 0) { boQua.push({ sku: d.sku, sl: d.sl, lyDo: `số lượng lạ (${d.sl})` }); continue }
            if (chot(p, d.sku)) { boQua.push({ sku: d.sku, sl: d.sl, lyDo: `mã để kho kiểm lại (chốt ${ngayGioKv(khoKiem.get(d.sku)!).slice(0, 16).replace('T', ' ')})` }); continue }
            if (!hang.has(d.sku)) { boQua.push({ sku: d.sku, sl: d.sl, lyDo: 'chưa tra được mã này bên KiotViet' }); continue }
            const h = hang.get(d.sku)
            if (!h) { boQua.push({ sku: d.sku, sl: d.sl, lyDo: 'KiotViet không có mã này' }); continue }
            const t = thieu.get(d.sku)
            if (t) { boQua.push({ sku: d.sku, sl: d.sl, lyDo: `tồn KiotViet còn ${t.ton}, các đơn MII cần ${t.can} — để kho kiểm lại` }); continue }
            const tien = Number.isFinite(d.thanhTien) && d.thanhTien > 0 ? d.thanhTien : 0
            dong.push({ sku: d.sku, idKv: h.id, maKv: h.ma, tenKv: h.ten, sl: d.sl, donGia: Math.round(tien / d.sl) })
        }
        const soCai = dong.reduce((s, d) => s + d.sl, 0)
        const tien = dong.reduce((s, d) => s + d.sl * d.donGia, 0)
        hoaDon.push({ sn: p.sn, soPhieu: p.soPhieu, ngay: p.ngay, vanDon: p.vanDon, dong, boQua, soCai, tien })
    }
    const coDong = hoaDon.filter(h => h.dong.length)
    return {
        hoaDon,
        maThieuTon: maThieuTon.sort((a, b) => b.can - a.can),
        maKhongCo: maKhongCo.sort(),
        soHoaDon: coDong.length,
        soCai: coDong.reduce((s, h) => s + h.soCai, 0),
        tien: coDong.reduce((s, h) => s + h.tien, 0),
    }
}

/** Giờ Việt Nam dạng KiotViet dùng ('YYYY-MM-DDTHH:mm:ss', không múi) — hoá đơn sàn KiotViet tự lập mang đúng giờ VN. */
export function ngayGioKv(d: Date): string {
    return new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 19)
}

export interface CauHinhKv {
    chiNhanh: number
    nguoiBan: number
    kenh: number | null
    doiTacGiao: number | null
}

/** Thân POST /invoices cho MỘT phiếu MII. THUẦN. */
export function thanHoaDonKv(hd: HoaDonKvDuKien, ch: CauHinhKv): Record<string, any> {
    return {
        code: maHoaDonKvMii(hd.sn),
        branchId: ch.chiNhanh,
        purchaseDate: ngayGioKv(hd.ngay),
        soldById: ch.nguoiBan,
        ...(ch.kenh ? { saleChannelId: ch.kenh } : {}),
        isApplyVoucher: false,
        discount: 0,
        totalPayment: 0,
        usingCod: true,
        description: `Đơn Shopee MII ${hd.sn} (S-Retail) — Kengi lập để trừ tồn kho, không thu tiền`,
        invoiceDetails: hd.dong.map(d => ({
            productId: d.idKv,
            productCode: d.maKv,
            productName: d.tenKv,
            quantity: d.sl,
            price: d.donGia,
            discount: 0,
            note: ghiChuDongMii(hd.sn),
        })),
        deliveryDetail: {
            ...(hd.vanDon ? { deliveryCode: hd.vanDon } : {}),
            status: GIAO_DANG_GIAO,
            price: 0,
            receiver: TEN_KHACH_MII,
            ...(ch.doiTacGiao ? { partnerDeliveryId: ch.doiTacGiao } : {}),
            usingPriceCod: true,
        },
    }
}

/** Hàng KiotViet từ bản ghi GET /products/code/{code}: tồn lấy ĐÚNG chi nhánh; không có dòng tồn của chi nhánh ⇒ tồn 0. */
export function hangKvTu(b: any, chiNhanh: number): HangKv | null {
    const id = Number(b?.id)
    if (!Number.isSafeInteger(id) || id <= 0) return null
    const inv = Array.isArray(b?.inventories) ? b.inventories.find((i: any) => Number(i?.branchId) === chiNhanh) : null
    const ton = Number(inv?.onHand)
    return { id, ma: String(b?.code || ''), ten: String(b?.name || b?.fullName || ''), ton: Number.isFinite(ton) ? ton : 0 }
}
