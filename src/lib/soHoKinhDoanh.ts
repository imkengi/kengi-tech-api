/**
 * Sổ kế toán HỘ KINH DOANH (TT152/2025/TT-BTC) — phần đọc phiếu bán KHỐI LỚN cho sổ S2c, S2d.
 *
 * 12/11/2026: chủ shop KENGISTORE chọn "Cả năm" ở sổ S2c ⇒ máy chủ sập 4 lần trong 20 phút
 * ("FATAL ERROR: Reached heap limit … JavaScript heap out of memory"), mỗi lần trả 503 cho MỌI
 * yêu cầu đang chạy trên bản máy đó — kể cả của cửa hàng khác. Tab "Quyết toán thuế" cũng gọi
 * đúng sổ này cho cả năm. Gốc: `include: { items: { include: { product: true } } }` kéo NGUYÊN
 * hàng Product (35 cột, có cả mô tả) cho từng dòng hàng của cả năm (~25 nghìn phiếu) trong MỘT
 * lượt, mà heap V8 của bản 1Gi chỉ ~520MB. Sổ chỉ cần giá vốn / tên / đơn vị của hàng.
 * ⇒ Đọc THEO LÔ (khoá id tăng dần) và CHỈ chọn đúng các cột sổ dùng.
 */

import { tienGiamGiaPhieu } from './autoJournal'
import { daQuyetToanSql } from './phiSanGiuLai'
import { tenPhieuTra } from './traHangPhieu'

/** Số phiếu mỗi lô. Mỗi lô là 3 câu (phiếu, dòng hàng, hàng): đủ nhỏ để không ôm heap,
 *  đủ to để sổ cả năm chỉ hơn chục lô. */
export const LO_PHIEU_SO = 2000

type CoFindMany<T> = { findMany: (args: any) => Promise<T[]> }

/**
 * Đọc MỌI bản ghi khớp `where`, theo lô `lo`, khoá `id` tăng dần.
 * `select` phải là danh sách cột HẸP — đừng truyền `include` cả quan hệ (đó chính là thứ đã làm sập máy chủ).
 * Chạy TUẦN TỰ từng lô: pool Prisma prod chỉ 1 kết nối/cửa hàng, giữa hai lô yêu cầu khác còn chen vào được.
 */
// `= any`: route gọi bằng `p.transaction` kiểu any ⇒ không suy ra được T; thiếu mặc định thì TS
// lấy ràng buộc `{ id: string }` và mọi cột khác thành "không tồn tại" (check:kieu bắt được).
export async function docTheoLo<T extends { id: string } = any>(
    model: CoFindMany<T>,
    where: Record<string, any>,
    select: Record<string, any>,
    lo: number = LO_PHIEU_SO,
): Promise<T[]> {
    if (!(Number.isInteger(lo) && lo >= 1)) throw new Error(`docTheoLo: lô phải là số nguyên ≥ 1 (nhận ${lo})`)
    const ra: T[] = []
    let sau: string | null = null
    for (;;) {
        const trang: T[] = await model.findMany({
            where: sau === null ? where : { AND: [where, { id: { gt: sau } }] },
            select: { ...select, id: true },
            orderBy: { id: 'asc' },
            take: lo,
        })
        for (const x of trang) ra.push(x)
        if (trang.length < lo) return ra
        const cuoi: string = trang[trang.length - 1].id
        // So BẰNG chứ không so lớn/nhỏ: thứ tự chuỗi của Postgres (collation) có thể khác JS.
        if (cuoi === sau) throw new Error('docTheoLo: lô sau trả lại đúng khoá cũ — dừng để khỏi lặp vô tận')
        sau = cuoi
    }
}

const moc = (d: unknown): number => {
    if (d === null || d === undefined || d === '') return NaN
    const t = new Date(d as any).getTime()
    return Number.isFinite(t) ? t : NaN
}

/**
 * Xếp y như `orderBy: [{ transactionDate: 'asc' }, { createdAt: 'asc' }]` của Postgres
 * (ASC ⇒ NULL xếp CUỐI), hoà thì theo id — để thứ tự dòng trong ngày giữ như bản đọc một lượt.
 * Xếp TẠI CHỖ và trả lại chính mảng đó.
 */
export function xepTheoNgayChungTu<T extends { id: string; transactionDate?: unknown; createdAt?: unknown }>(ds: T[]): T[] {
    return ds.sort((a, b) => {
        const ta = moc(a.transactionDate), tb = moc(b.transactionDate)
        const thieuA = Number.isNaN(ta), thieuB = Number.isNaN(tb)
        if (thieuA !== thieuB) return thieuA ? 1 : -1
        if (!thieuA && ta !== tb) return ta - tb
        const ca = moc(a.createdAt), cb = moc(b.createdAt)
        const thieuCa = Number.isNaN(ca), thieuCb = Number.isNaN(cb)
        if (thieuCa !== thieuCb) return thieuCa ? 1 : -1
        if (!thieuCa && ca !== cb) return ca - cb
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
    })
}

/* ── Cột từng sổ dùng ───────────────────────────────────────────────────────────────────────
 * TransactionItem KHÔNG có cột giá vốn / đơn vị / productSku ⇒ giá vốn của dòng bán xưa nay là
 * giá vốn HIỆN TẠI của hàng (`product.costPrice`), đơn vị là `product.baseUnit`. Giữ nguyên cách
 * tính đó — bản vá 12/11 chỉ đổi CÁCH ĐỌC, không đổi con số.
 *
 * 03/12/2026: giá vốn tính theo ĐƠN VỊ GỐC thì số lượng cũng phải là số lượng GỐC (`baseQuantity` —
 * số đã trừ kho), như bút toán giá vốn ở lib/autoJournal. Bản cũ nhân `quantity` (đơn vị BÁN): bán
 * 1 thùng 24 lon chỉ ghi giá vốn 1 lon ⇒ chi phí sổ S2c hụt, "thu nhập" phình, TNCN 17% bị tính
 * trên phần lãi không có thật. Dòng cũ chưa có `baseQuantity` (= 0) thì vẫn dùng `quantity`. */

/** Số lượng theo đơn vị gốc của một dòng bán (khớp `product.costPrice` và `product.baseUnit`). */
export function soLuongGoc(item: { quantity?: number | null; baseQuantity?: number | null } | null | undefined): number {
    const goc = Number(item?.baseQuantity) || 0
    return goc > 0 ? goc : (Number(item?.quantity) || 0)
}

/**
 * Tiền giảm giá của phiếu. `discount` là PHẦN TRĂM khi `discountType = 'percent'` — trừ thẳng như
 * tiền thì phiếu giảm 10% chỉ bị trừ 10đ. Phiếu giảm theo tiền giữ nguyên số như cũ.
 */
export function giamGiaS2c(t: { subtotal?: number | null; discount?: number | null; discountType?: string | null; tax?: number | null; total?: number | null }): number {
    return String(t.discountType || '') === 'percent' ? tienGiamGiaPhieu(t) : (t.discount || 0)
}

/** Sổ S2c (chi tiết doanh thu, chi phí): doanh thu từng phiếu + giá vốn. */
export const CHON_PHIEU_S2C = {
    receiptNumber: true, customerName: true, transactionDate: true, createdAt: true,
    subtotal: true, discount: true, discountType: true, tax: true, total: true,
    items: { select: { quantity: true, baseQuantity: true, product: { select: { costPrice: true } } } },
}

/** Sổ doanh thu S1 (S2b). */
export const CHON_PHIEU_S1 = {
    receiptNumber: true, customerName: true, transactionDate: true, createdAt: true, vatInvoiceNumber: true,
    subtotal: true, discount: true, discountType: true, tax: true, total: true,
    payments: { select: { type: true } },
}

/** Sổ S2d dạng nhật ký (từng dòng nhập/xuất). */
export const CHON_PHIEU_S2D = {
    receiptNumber: true, customerName: true, transactionDate: true, createdAt: true, vatInvoiceNumber: true,
    items: { select: { sku: true, productId: true, productName: true, quantity: true, baseQuantity: true, product: { select: { costPrice: true, name: true, baseUnit: true } } } },
}

/** Sổ S2d tổng hợp theo mã hàng (đầu kỳ / nhập / xuất / cuối kỳ): chỉ cần dòng hàng. */
export const CHON_PHIEU_TON = {
    items: { select: { sku: true, productId: true, productName: true, quantity: true, baseQuantity: true, product: { select: { costPrice: true, baseUnit: true } } } },
}

/** Cột hàng đi kèm dòng PHIẾU NHẬP ở sổ S2d (thay `product: true`). */
export const CHON_HANG_DONG_NHAP = { select: { costPrice: true, name: true, baseUnit: true } }

/* ── Sổ S2c ────────────────────────────────────────────────────────────────────────────── */

/** Map loại chi phí → nhóm chi phí hợp lý theo TT152/2025/TT-BTC (Điều 5). */
export function nhomChiPhiS2c(cat: string): { nhom: string; label: string } {
    const c = (cat || '').toLowerCase()
    if (c === 'a' || c.includes('purchase') || c.includes('hang') || c.includes('nvl') || c.includes('material') || c.includes('hàng hóa') || c.includes('nguyên liệu')) return { nhom: 'a', label: '(a) Nguyên liệu, vật liệu, hàng hóa' }
    if (c === 'b' || c.includes('salary') || c.includes('luong') || c.includes('lương') || c.includes('bh') || c.includes('payroll') || c.includes('labor') || c.includes('nhân công')) return { nhom: 'b', label: '(b) Tiền lương, BHXH, phụ cấp' }
    if (c === 'c' || c.includes('depreciation') || c.includes('khau_hao') || c.includes('khấu hao') || c.includes('tsđ') || c.includes('asset')) return { nhom: 'c', label: '(c) Khấu hao tài sản cố định' }
    if (c === 'd' || c.includes('util') || c.includes('electric') || c.includes('dien') || c.includes('điện') || c.includes('nước') || c.includes('phone') || c.includes('internet') || c.includes('rent') || c.includes('thuê') || c.includes('ship') || c.includes('transport') || c.includes('vận chuyển') || c.includes('service') || c.includes('dịch vụ')) return { nhom: 'd', label: '(d) Dịch vụ mua ngoài' }
    if (c === 'đ' || c.includes('interest') || c.includes('loan') || c.includes('lai') || c.includes('lãi') || c.includes('vay')) return { nhom: 'đ', label: '(đ) Lãi tiền vay' }
    return { nhom: 'e', label: '(e) Chi phí khác' }
}

const NHAN_NHOM_S2C: Record<string, string> = {
    a: '(a) Nguyên liệu, vật liệu, hàng hóa',
    b: '(b) Tiền lương, BHXH, phụ cấp',
    c: '(c) Khấu hao tài sản cố định',
    d: '(d) Dịch vụ mua ngoài',
    'đ': '(đ) Lãi tiền vay',
    e: '(e) Chi phí khác',
}

/* ── Phí sàn TMĐT (nhóm d) và phần shop giảm giá trên đơn sàn (nhóm e) ───────────────────
 * Phiếu ONLINE-<mã đơn> ghi doanh thu theo GIÁ KHÁCH TRẢ (services/orderSync), còn phí sàn (hoa hồng, thanh toán,
 * dịch vụ, vận chuyển shop chịu, affiliate…) bị sàn trừ lúc trả tiền nên KHÔNG nằm trong phiếu chi nào. Trước
 * 03/12/2026 sổ S2c và phần tính TNCN trên thu nhập bỏ quên nó: thu nhập chịu thuế phình đúng bằng phí sàn — với
 * hộ bán sàn là 20–30% doanh thu sàn, TNCN 17% khai thừa tương ứng. Phí sàn là chi phí được trừ khi có hoá đơn của
 * sàn và thanh toán không dùng tiền mặt (Điều 6 NĐ 68/2026/NĐ-CP) — sàn trừ thẳng vào tiền trả nên luôn không tiền mặt.
 *
 * CHỈ lấy phí của đơn ĐÃ QUYẾT TOÁN — cùng luật thẻ Lãi/Lỗ (lib/phiSanGiuLai.daQuyetToanSql): chủ shop đã chốt KHÔNG
 * ước tính phí (06/09/2026). Đơn chưa có số phí thật ⇒ đếm vào `soDonChuaCoPhi` để sổ NÓI chi phí còn thiếu phần
 * đó, không tự điền. Đơn Shopee MII (S-Retail mua theo giá nhập) không có phí sàn ⇒ không tính là đơn sàn.
 *
 * SHOP GIẢM GIÁ (chủ shop duyệt trừ 23/12/2026). Phiếu và hoá đơn Shopee ghi giá hàng TRƯỚC giảm giá combo (chốt
 * 06/09/2026: hoá đơn theo giá hàng, khoản giảm là chi phí khuyến mãi), còn phí Shopee = giá SAU giảm − tiền trả shop.
 * Phần giảm nằm ngoài cả hai số đó nên sổ cũ coi nó là lãi. Nó đúng bằng tiền phiếu − phí − thực nhận của đơn đã quyết
 * toán (tachTienSanGiu) ⇒ nhóm (e) «các khoản chi khác phục vụ trực tiếp» (điểm e khoản 1 Điều 6 NĐ 68/2026).
 * Doanh thu, phiếu bán và hoá đơn GIỮ NGUYÊN — đừng sửa bằng cách hạ doanh thu.
 */

/**
 * Phần thuế sàn khấu trừ nằm LẪN trong platformFee: 1% GTGT + 0,5% TNCN (NĐ 117/2025/NĐ-CP — lib/luatThueHKD.SAN_KHAU_TRU).
 * Shopee: platformFee = giá bán − escrow, gộp cả withholding_vat_tax + withholding_pit_tax (lib/bieuPhiShopee); TikTok
 * (isr_income_tax) và Lazada (dòng thuế trong giao dịch tài chính) cũng gộp vào phí. Đó là TIỀN THUẾ ĐÃ NỘP — được trừ
 * khi quyết toán — không phải chi phí. Sàn tính trên giá sau giảm của đơn; ở đây lấy tiền phiếu làm gốc.
 */
export const TY_LE_THUE_SAN_TRONG_PHI = 0.015

/**
 * Phí sàn tính vào chi phí của MỘT đơn: phí gộp trừ phần thuế sàn khấu trừ, không âm, và KHÔNG vượt tiền phiếu —
 * đơn hoàn tiền đã quyết toán có thể mang "phí" lớn hơn cả đơn (thực nhận âm): phần vượt là tiền trả lại khách,
 * không phải phí dịch vụ.
 */
export function phiSanRong(phiGop: number, tienPhieu: number): number {
    const phi = Number(phiGop) || 0
    const tien = Math.max(0, Number(tienPhieu) || 0)
    if (phi <= 0) return 0
    return Math.min(tien, Math.max(0, phi - tien * TY_LE_THUE_SAN_TRONG_PHI))
}

/** Số sàn báo cho một đơn ĐÃ quyết toán. */
export interface QuyetToanDon {
    /** Phí gộp sàn trừ — lẫn cả thuế sàn khấu trừ */
    phi: number
    /** Tiền shop thực nhận; ÂM = đơn trả, sàn đòi lại tiền */
    nhan: number
}

/**
 * Phần tiền phiếu shop KHÔNG nhận được của một đơn đã quyết toán, tách thành chi phí: `phi` = phí sàn (nhóm d, đã trừ
 * `thue` = thuế sàn khấu trừ), `giam` = shop giảm giá cho khách (nhóm e). Thực nhận dương thì luôn có
 * tiền phiếu = phi + giam + thue + thực nhận:
 *  - phí + thực nhận < tiền phiếu ⇒ phần hụt là shop giảm giá (combo Shopee: phiếu ghi giá trước giảm);
 *  - phí + thực nhận > tiền phiếu ⇒ sàn BÙ giá cho khách rồi trả lại shop (đơn TikTok cũ ghi giá khách trả) — `bu`, đã
 *    bớt vào `phi`: không bỏ qua (chi phí sẽ khai thừa) và không đẻ thêm doanh thu ngoài phiếu;
 *  - sàn không báo phí (0) mà trả thiếu ⇒ tiền sàn giữ, tính vào phí sàn; chưa có gì cho biết đó là giảm giá.
 * Thực nhận âm (đơn trả) ⇒ phần hụt là tiền trả lại khách, không phải giảm giá: chỉ tính phí, kẹp như phiSanRong.
 * ⚠ phiSanKy viết lại đúng luật này bằng SQL — sửa một bên phải sửa cả hai.
 */
export function tachTienSanGiu(tienPhieu: number, qt: QuyetToanDon): { phi: number; giam: number; thue: number; bu: number } {
    const tien = Math.max(0, Number(tienPhieu) || 0)
    const phiGop = Math.max(0, Number(qt.phi) || 0)
    const nhan = Number(qt.nhan) || 0
    const thueToiDa = tien * TY_LE_THUE_SAN_TRONG_PHI
    if (nhan <= 0) return { phi: phiSanRong(phiGop, tien), giam: 0, thue: Math.min(phiGop, thueToiDa), bu: 0 }
    const giu = tien - nhan
    const thue = Math.min(phiGop > 0 ? phiGop : Math.max(0, giu), thueToiDa)
    const giam = phiGop > 0 ? Math.max(0, giu - phiGop) : 0
    return { phi: giu - giam - thue, giam, thue, bu: Math.max(0, phiGop - giu) }
}

/** Mã đơn sàn của phiếu `ONLINE-<mã đơn>`; phiếu khác và phiếu Shopee MII ⇒ null. */
export function maDonCuaPhieu(soPhieu: string | null | undefined): string | null {
    const s = String(soPhieu || '')
    if (!s.startsWith('ONLINE-') || s.length <= 7 || s.startsWith('ONLINE-MII-')) return null
    return s.slice(7)
}

const DO_BANG_GIU = `SELECT to_regclass('"PhiSanDon"') IS NOT NULL AS co`

/**
 * Phí sàn GỘP + tiền thực nhận theo mã đơn, CHỈ đơn đã quyết toán: đơn còn ở OnlineOrder và đã có số thật thì lấy ở
 * đó, không thì lấy số giữ lại ở PhiSanDon (đơn cron đã dọn; netRevenue = 0 ở đó là "đã hỏi mà sàn chưa có số"). Không
 * có số ⇒ không có trong Map. Đọc THEO LÔ 1000 mã (sổ cả năm có hàng chục nghìn đơn). Lỗi thì ném ra — nơi gọi phải
 * NÓI là chưa đọc được phí, không được coi như phí = 0.
 */
export async function docPhiSanTheoMaDon(p: any, maDon: string[]): Promise<Map<string, QuyetToanDon>> {
    const phi = new Map<string, QuyetToanDon>()
    const ds = [...new Set(maDon.filter(Boolean))]
    if (!ds.length) return phi
    /* Dò bảng trước thay vì bắt lỗi: Prisma vẫn in lỗi ra log dù đã bắt (cửa hàng chưa migrate PhiSanDon). */
    const r0: any[] = await p.$queryRawUnsafe(DO_BANG_GIU)
    const coBangGiu = !!r0?.[0]?.co
    for (let i = 0; i < ds.length; i += 1000) {
        const lo = ds.slice(i, i + 1000)
        const don: any[] = await p.$queryRawUnsafe(
            `SELECT o."orderNumber" AS ma, o."platformFee"::float8 AS phi, o."netRevenue"::float8 AS nhan FROM "OnlineOrder" o
             WHERE o."orderNumber" = ANY($1::text[]) AND ${daQuyetToanSql('o')}`,
            lo,
        )
        for (const o of don) phi.set(String(o.ma), { phi: Number(o.phi) || 0, nhan: Number(o.nhan) || 0 })
        const thieu = lo.filter(m => !phi.has(m))
        if (!thieu.length || !coBangGiu) continue
        const giu: any[] = await p.$queryRawUnsafe(
            `SELECT f."orderNumber" AS ma, f."platformFee"::float8 AS phi, f."netRevenue"::float8 AS nhan FROM "PhiSanDon" f
             WHERE f."orderNumber" = ANY($1::text[]) AND f."netRevenue" <> 0`,
            thieu,
        )
        for (const d of giu) phi.set(String(d.ma), { phi: Number(d.phi) || 0, nhan: Number(d.nhan) || 0 })
    }
    return phi
}

/**
 * KỲ CỦA CHỨNG TỪ = NGÀY CHỨNG TỪ (`transactionDate` — ngày bán của phiếu bán, ngày nhập của phiếu nhập); chứng từ
 * không có ngày đó thì lấy ngày tạo. Cùng mốc với sổ S2c (/hkd/s3), sổ S2d và Dòng Tiền.
 *
 * Tờ khai 01/CNKD, 01/GTGT, phép xét ngưỡng, bảng thuế năm và danh sách hoá đơn chọn để khai PHẢI cắt kỳ bằng mốc
 * này. Lịch sử nhập một lần từ phần mềm cũ có `createdAt` = lúc nhập (dồn vào vài tuần): cắt theo ngày tạo thì quý
 * nhập dữ liệu phình ra, quý bán thật teo lại, tờ khai lệch sổ S2c của chính kỳ đó — cả năm vẫn khớp nên khó thấy.
 * Dùng cho Transaction và ImportReceipt (cả hai có `transactionDate`). ĐỪNG trải vào `where` đã có khoá `OR`.
 */
export function theoNgayChungTu(khoang: { gte?: Date; lte?: Date; lt?: Date }): any {
    return { OR: [{ transactionDate: khoang }, { transactionDate: null, createdAt: khoang }] }
}

/** Bản SQL của `theoNgayChungTu({ gte: $1, lte: $2 })`; `bi` là bí danh bảng trong câu. */
export const sqlNgayChungTuTrongKy = (bi = 't') =>
    `((${bi}."transactionDate" >= $1 AND ${bi}."transactionDate" <= $2) OR (${bi}."transactionDate" IS NULL AND ${bi}."createdAt" >= $1 AND ${bi}."createdAt" <= $2))`

export interface PhiSanCuaKy {
    /** Phí tính vào chi phí nhóm (d): đã trừ thuế sàn khấu trừ và phần sàn bù giá */
    phiRong: number
    /** Shop giảm giá cho khách trên đơn sàn — chi phí nhóm (e), KHÔNG nằm trong phiRong */
    giamGia: number
    /** Phí gộp sàn báo (gồm cả thuế sàn khấu trừ) */
    phiGop: number
    soDon: number
    /** Đơn sàn CHƯA có số phí thật — chi phí của kỳ còn thiếu phần này */
    soDonChuaCoPhi: number
}

/**
 * TỔNG phí sàn và phần shop giảm giá của các phiếu ONLINE- BÁN trong [tu, den] (ngày chứng từ — sqlNgayChungTuTrongKy,
 * cùng mốc doanh thu và giá vốn của tờ khai) — cùng luật với sổ S2c (đơn đã quyết toán, `tachTienSanGiu`), trong MỘT
 * câu SQL: cho tờ khai 01/CNKD và bảng chuyển đổi HKD. Nơi gọi PHẢI cộng cả `phiRong` lẫn `giamGia` vào chi phí.
 *
 * `daTra` = số phiếu bán → tiền khách đã trả lại (lib/doanhThuThue.hangTraDonSan), tính tới nay chứ không chỉ trong kỳ. Đơn sàn hoàn một phần: thực
 * nhận đã trừ phần hoàn, doanh thu cũng trừ ở ngày trả ⇒ không bớt nó ra ở đây thì phần hoàn lại thành «shop giảm giá», trừ hai lần.
 */
export async function phiSanKy(p: any, tu: Date, den: Date, daTra: Map<string, number> = new Map()): Promise<PhiSanCuaKy> {
    const r0: any[] = await p.$queryRawUnsafe(DO_BANG_GIU)
    const coBangGiu = !!r0?.[0]?.co
    const dq = daQuyetToanSql('o')
    const coSo = coBangGiu ? `((${dq}) OR COALESCE(f."netRevenue", 0) <> 0)` : `(${dq})`
    const lay = (cot: string) => coBangGiu ? `COALESCE(CASE WHEN ${dq} THEN o."${cot}" ELSE f."${cot}" END, 0)` : `COALESCE(o."${cot}", 0)`
    const r: any[] = await p.$queryRawUnsafe(
        `WITH d AS (
             SELECT ${coSo} AS co, GREATEST(COALESCE(t.total, 0) - COALESCE(tr.tien, 0), 0)::float8 AS tien,
                    GREATEST(${lay('platformFee')}, 0)::float8 AS phi, ${lay('netRevenue')}::float8 AS nhan
             FROM "Transaction" t
             LEFT JOIN "OnlineOrder" o ON o."orderNumber" = substring(t."receiptNumber" from 8)
             ${coBangGiu ? `LEFT JOIN "PhiSanDon" f ON f."orderNumber" = substring(t."receiptNumber" from 8)` : ''}
             LEFT JOIN unnest($3::text[], $4::float8[]) AS tr(so, tien) ON tr.so = t."receiptNumber"
             WHERE t.status IN ('completed','partial','returned')
               AND t."receiptNumber" LIKE 'ONLINE-%' AND t."receiptNumber" NOT LIKE 'ONLINE-MII-%'
               AND ${sqlNgayChungTuTrongKy('t')}
         ), g AS (
             SELECT d.*, CASE WHEN nhan > 0 AND phi > 0 THEN GREATEST(tien - nhan - phi, 0) ELSE 0 END AS giam FROM d
         )
         SELECT COUNT(*)::int AS so,
                COUNT(*) FILTER (WHERE NOT co)::int AS thieu,
                COALESCE(SUM(phi) FILTER (WHERE co), 0)::float8 AS gop,
                COALESCE(SUM(giam) FILTER (WHERE co), 0)::float8 AS giam,
                COALESCE(SUM(CASE
                    WHEN nhan > 0 THEN tien - nhan - giam
                         - LEAST(CASE WHEN phi > 0 THEN phi ELSE GREATEST(tien - nhan, 0) END, tien * ${TY_LE_THUE_SAN_TRONG_PHI})
                    ELSE LEAST(tien, GREATEST(phi - tien * ${TY_LE_THUE_SAN_TRONG_PHI}, 0)) END) FILTER (WHERE co), 0)::float8 AS rong
         FROM g`,
        tu, den, [...daTra.keys()], [...daTra.values()],
    )
    return {
        phiRong: Number(r?.[0]?.rong) || 0,
        giamGia: Number(r?.[0]?.giam) || 0,
        phiGop: Number(r?.[0]?.gop) || 0,
        soDon: Number(r?.[0]?.so) || 0,
        soDonChuaCoPhi: Number(r?.[0]?.thieu) || 0,
    }
}

/**
 * Dựng sổ S2c từ phiếu bán (đã xếp theo ngày chứng từ) + phiếu chi trong kỳ.
 * Mỗi phiếu bán: 1 dòng doanh thu (tiền hàng − chiết khấu) + 1 dòng giá vốn nếu > 0.
 * Phiếu đơn sàn: mỗi ngày MỘT dòng phí sàn ròng, nhóm (d), và MỘT dòng shop giảm giá, nhóm (e) — tachTienSanGiu;
 * `phiSan` = phí gộp + thực nhận theo mã đơn (docPhiSanTheoMaDon). null = ĐÃ thử mà không đọc được ⇒ không thêm dòng
 * nào, summary.phiSan = null để giao diện nói chi phí đang thiếu phần đó; không truyền (undefined) ⇒ không có khoá
 * phiSan (dùng ở bộ kiểm khớp bản cũ).
 * `fmtDate` truyền từ route để ngày in ra y hệt các sổ khác.
 *
 * `hangTra` (31/12/2026): `dong` = hàng khách trả trong kỳ, mỗi phiếu trả một dòng ghi GIẢM doanh thu ở ngày trả và một dòng ghi GIẢM giá vốn ở ngày
 * hàng vào lại kho (hàng hỏng không vào kho thì vốn đã mất ⇒ không có dòng này); `daTra` như ở phiSanKy.
 */
export function tinhSoS2c(txs: any[], expenses: any[], fmtDate: (d: any) => string, phiSan?: Map<string, QuyetToanDon> | null,
    hangTra?: { dong: Array<{ luc: Date; ma: string; khach?: string | null; doanhThu: number; giaVon: number }>; daTra: Map<string, number> }): { rows: any[]; summary: any } {
    const rows: any[] = []
    let soDonSan = 0, soDonChuaCoPhi = 0, phiGop = 0, phiRong = 0, thueTrongPhi = 0, giamGia = 0, soDonGiamGia = 0, sanBu = 0
    const sanTheoNgay = new Map<string, { phi: number; soDonPhi: number; bu: number; giam: number; soDonGiam: number }>()
    for (const t of txs) {
        const ngay = fmtDate(t.transactionDate || t.createdAt)
        const soChungTu = t.receiptNumber || ''
        const tenKH = t.customerName ? ' - ' + t.customerName : ''
        const dtBan = (t.subtotal || 0) - giamGiaS2c(t)
        rows.push({ ngay, soChungTu, dienGiai: `Bán hàng${tenKH}`, doanhThu: dtBan, chiPhi: 0, loiNhuan: dtBan, nhom: '', loaiChiPhi: 'Doanh thu' })
        let cogs = 0
        for (const item of (t.items || [])) cogs += soLuongGoc(item) * (item.product?.costPrice || 0)
        if (cogs > 0) {
            rows.push({ ngay, soChungTu, dienGiai: `Giá vốn hàng bán${tenKH}`, doanhThu: 0, chiPhi: cogs, loiNhuan: -cogs, nhom: 'a', loaiChiPhi: '(a) Nguyên liệu, vật liệu, hàng hóa (COGS)' })
        }
        const maDon = phiSan ? maDonCuaPhieu(t.receiptNumber) : null
        if (maDon) {
            soDonSan++
            const qt = phiSan!.get(maDon)
            if (!qt) { soDonChuaCoPhi++; continue }   // chưa quyết toán: KHÔNG ước tính (chốt 06/09/2026)
            const tach = tachTienSanGiu((Number(t.total ?? dtBan) || 0) - (hangTra?.daTra.get(t.receiptNumber) || 0), qt)
            phiGop += Math.max(0, qt.phi)
            phiRong += tach.phi
            thueTrongPhi += tach.thue
            sanBu += tach.bu
            const b = sanTheoNgay.get(ngay) || { phi: 0, soDonPhi: 0, bu: 0, giam: 0, soDonGiam: 0 }
            b.phi += tach.phi
            b.bu += tach.bu
            if (tach.phi !== 0) b.soDonPhi++
            if (tach.giam > 0) { giamGia += tach.giam; soDonGiamGia++; b.giam += tach.giam; b.soDonGiam++ }
            sanTheoNgay.set(ngay, b)
        }
    }
    for (const x of hangTra?.dong ?? []) {
        const ngay = fmtDate(x.luc), tenKH = x.khach ? ' - ' + x.khach : ''
        if (x.doanhThu) rows.push({ ngay, soChungTu: x.ma, dienGiai: `${tenPhieuTra(x.ma)}${tenKH}`, doanhThu: -x.doanhThu, chiPhi: 0, loiNhuan: -x.doanhThu, nhom: '', loaiChiPhi: 'Doanh thu' })
        if (x.giaVon) rows.push({ ngay, soChungTu: x.ma, dienGiai: `Giảm giá vốn do hàng trả vào lại kho${tenKH}`, doanhThu: 0, chiPhi: -x.giaVon, loiNhuan: x.giaVon, nhom: 'a', loaiChiPhi: '(a) Nguyên liệu, vật liệu, hàng hóa (COGS)' })
    }
    for (const [ngay, b] of sanTheoNgay) {
        /* Ngày sàn bù giá nhiều hơn phí thì dòng này ÂM (ghi giảm chi phí) — bỏ nó đi là chi phí cả kỳ khai thừa. */
        if (b.phi !== 0) {
            const bu = b.bu > 0 ? `, đã bớt ${Math.round(b.bu).toLocaleString('vi-VN')}đ sàn bù giá` : ''
            rows.push({ ngay, soChungTu: 'PHI-SAN', dienGiai: `Phí sàn TMĐT của ${b.soDonPhi} đơn (đã trừ thuế sàn khấu trừ${bu})`, doanhThu: 0, chiPhi: b.phi, loiNhuan: -b.phi, nhom: 'd', loaiChiPhi: '(d) Dịch vụ mua ngoài — phí sàn TMĐT' })
        }
        if (b.giam > 0) {
            rows.push({ ngay, soChungTu: 'GIAM-GIA', dienGiai: `Shop giảm giá cho khách trên ${b.soDonGiam} đơn sàn (combo, mã giảm giá)`, doanhThu: 0, chiPhi: b.giam, loiNhuan: -b.giam, nhom: 'e', loaiChiPhi: '(e) Chi phí khác — shop giảm giá trên đơn sàn' })
        }
    }
    /* Phiếu chi mang tên sàn: nếu đó là HOÁ ĐƠN PHÍ SÀN nhập tay thì đang trùng dòng phí sàn tự động ở trên (phí quảng
     * cáo / nạp ví quảng cáo thì KHÔNG nằm trong phí sàn — được giữ). Chỉ đếm để giao diện nhắc soát, không tự bỏ. */
    let phieuChiMangTenSan = 0
    for (const e of expenses) {
        if (/shopee|tiktok|lazada/i.test(`${e.description || ''} ${e.category || ''} ${e.supplierName || ''}`)) phieuChiMangTenSan++
        const { nhom, label } = nhomChiPhiS2c(e.category || '')
        // Số hoá đơn nằm trong mô tả dạng "[INV-001] Nội dung"
        const hdMatch = (e.description || '').match(/^\[([^\]]+)\]\s*(.+)$/)
        const soChungTu = hdMatch ? hdMatch[1] : `CP-${String(e.id || '').slice(-6)}`
        const dienGiai = hdMatch ? hdMatch[2] : (e.description || e.category || 'Chi phí')
        rows.push({ ngay: fmtDate(e.date), soChungTu, dienGiai, doanhThu: 0, chiPhi: e.amount || 0, loiNhuan: -(e.amount || 0), nhom, loaiChiPhi: label, expenseId: e.id })
    }

    rows.sort((a, b) => a.ngay.localeCompare(b.ngay))
    rows.forEach((r, i) => { r.stt = i + 1 })

    let tongDoanhThu = 0, tongChiPhi = 0
    const chiPhiTheoNhom: Record<string, { label: string; soTien: number }> = {}
    for (const [k, v] of Object.entries(NHAN_NHOM_S2C)) chiPhiTheoNhom[k] = { label: v, soTien: 0 }
    for (const r of rows) {
        tongDoanhThu += r.doanhThu
        tongChiPhi += r.chiPhi
        if (r.nhom && chiPhiTheoNhom[r.nhom]) chiPhiTheoNhom[r.nhom].soTien += r.chiPhi
    }
    const chenhLech = tongDoanhThu - tongChiPhi // Dòng (3) = (1) − (2)
    const summary: any = { tongDoanhThu, tongChiPhi, tongLoiNhuan: chenhLech, chenhLech, chiPhiTheoNhom }
    /* null = chưa đọc được phí sàn và phần giảm giá (chi phí THIẾU cả hai); có số thì `chiPhi` đã nằm trong nhóm (d),
     * `giamGia` đã nằm trong nhóm (e). */
    if (phiSan !== undefined) {
        summary.phiSan = phiSan ? { soDonSan, soDonChuaCoPhi, phiGop, thueTrongPhi, sanBu, chiPhi: phiRong, giamGia, soDonGiamGia, phieuChiMangTenSan } : null
    }
    return { rows, summary }
}
