/**
 * MÃ ĐANG CHẶN HOÁ ĐƠN — luật CHUNG giữa lượt tự xuất HĐĐT 20:30 (cron/einvoiceQueue.ts),
 * đường xuất từng phiếu (issueInvoiceForTransaction) và màn «Mã đang chặn hoá đơn»
 * (GET /api/einvoice/ma-chan-hoa-don).
 *
 * Vì sao có tệp này (02/12/2026): cron gom lỗi "Thiếu TỒN KHO THUẾ" thành danh sách mã rồi
 * báo MỘT lần mỗi tối; chủ shop muốn xem danh sách đó BẤT CỨ LÚC NÀO để đi nhập chứng từ
 * đầu vào. Màn hình đó chỉ đáng tin khi nó tính ĐÚNG như lượt đêm — cùng phiếu đủ điều
 * kiện, cùng chốt tồn kho thuế, cùng thứ tự trừ tồn. Nên mọi mẩu luật nằm ở đây, và cả
 * ba nơi gọi cùng một hàm; không chép lại luật ở chỗ khác.
 *
 * Tệp này KHÔNG tự đọc CSDL, không ghi gì: luật là hàm thuần; riêng `chayLuotDem` (trình tự cả lượt)
 * nhận phần đọc/xuất qua tham số — đêm thật (cron) đưa đường xuất thật, màn hình đưa bản chỉ đọc.
 * Phần đọc CSDL nằm ở routes/einvoice.ts.
 */
import { laPhieuMii, NEN_TANG_MII } from './miiShopee'
import { mocTuXuatMii } from './hoaDonMii'

/** Cửa sổ quét khi chưa bật tự xuất (nhánh phiếu khách yêu cầu HĐ). */
export const SO_NGAY_NHIN_LAI_DEM = 7
/**
 * TRẦN SỐ LẦN GỌI NHÀ CUNG CẤP HĐĐT (VNPT) một cửa hàng mỗi đêm — phần tốn kém của lượt (mỗi lần gọi
 * còn nghỉ 300ms). Phiếu KHÔNG tới nhà cung cấp — thiếu tồn kho thuế, có trả hàng, chờ duyệt, đã có số —
 * KHÔNG tính vào trần.
 *
 * Vì sao (17/12/2026): trần cũ đếm 300 PHIẾU ĐẦU HÀNG ĐỢI. Phiếu bị chặn và phiếu có trả hàng nằm lại
 * hàng đợi mãi nên cứ chiếm chỗ; khi chúng gần 300 thì phiếu mới xuất được không bao giờ tới lượt — giữa
 * 12/2026 mỗi đêm chỉ xuất được một phần nhỏ trong khi hàng đợi phình ra.
 */
export const TRAN_GOI_NCC_MOI_DEM = 300
/** Trần số phiếu hàng đợi lượt đêm ĐỌC — chống đọc vô hạn khi phiếu bị chặn dồn đống. Cắt ở đây thì
 *  PHẢI báo (chamTranQuet), không được im như thể đã xét hết. */
export const TRAN_QUET_MOI_DEM = 2000
/** Cỡ một trang khi ĐỌC hàng đợi — findInvoiceQueue nhận tối đa 1000 phiếu một lần. */
export const CO_TRANG_DOC_DEM = 1000
/** Cỡ một đoạn khi XÉT: hỏi Shopee thông tin HĐ khách khai + đọc cờ chờ duyệt theo từng đoạn, nên lượt
 *  dừng vì đủ trần gọi thì các đoạn sau không tốn lượt hỏi Shopee. Bằng cửa sổ của trần cũ. */
export const CO_DOAN_XET_DEM = 300
/** Cờ trên vatBuyerInfo: thông tin HĐ khách khai (trang công khai, bảng đối soát S-Retail), chờ nhân viên duyệt. */
export const CO_CHO_DUYET = '"choDuyet":true'

/**
 * Mốc quét của lượt đêm.
 * - autoFrom: mốc đủ điều kiện = ĐÚNG lúc bật nút tự xuất, KHÔNG kẹp về 7 ngày. Bản cũ kẹp
 *   `anchor > lookback ? anchor : lookback` rồi quét từ lookback → đơn giao xong muộn (trạng
 *   thái sàn về trễ), đêm cron lỗi, hay chạm trần vài đêm liền là rơi khỏi cửa sổ 7 ngày
 *   VĨNH VIỄN — sót hoá đơn với CQT.
 * - sweepFrom: quét từ mốc bật nút để gom hết tồn đọng; tự xuất tắt thì giữ cửa sổ 7 ngày
 *   cho nhánh khách-yêu-cầu-HĐ.
 * - autoFromMii: mốc riêng của đơn Shopee MII (lib/hoaDonMii mocTuXuatMii) — công tắc riêng, không theo autoFrom.
 */
export function mocQuetDem(extra: any, now: Date): { lookback: Date; autoFrom: Date | null; autoFromMii: Date | null; sweepFrom: Date } {
    const lookback = new Date(now.getTime() - SO_NGAY_NHIN_LAI_DEM * 86400_000)
    const anchor = extra?.autoIssueSince ? new Date(extra.autoIssueSince) : null
    const autoFrom = extra?.autoIssueOnDelivery && anchor ? anchor : null
    const autoFromMii = mocTuXuatMii(extra)
    const sweepFrom = [autoFrom, autoFromMii].reduce<Date>((som, m) => (m && m < som ? m : som), lookback)
    return { lookback, autoFrom, autoFromMii, sweepFrom }
}

export const laDongMii = (r: any) => laPhieuMii(r.receiptNumber) || String(r.platform ?? '').trim().toLowerCase() === NEN_TANG_MII

/** Đơn có trả hàng/hoàn tiền KHÔNG tự xuất — chỉ hiện trên hàng đợi để xử lý tay. */
export function boPhieuCoTraHang<T>(all: T[]): T[] {
    return all.filter((r: any) => !r.hasReturn)
}

/**
 * Phiếu lượt đêm SẼ xuất: có thông tin người mua (khách yêu cầu HĐ) hoặc giao từ mốc bật
 * tự xuất (phiếu Shopee MII: mốc autoFromMii, không bao giờ theo autoFrom). Thông tin HĐ chờ duyệt — hoặc ĐỌC CỜ HỎNG (docCoHong) — thì để lại mọi phiếu có
 * thông tin người mua: thà xuất muộn một đêm còn hơn xuất HĐ thật theo MST người lạ khai.
 */
export function locPhieuXuatDem<T>(
    clean: T[],
    o: { autoFrom: Date | null; autoFromMii?: Date | null; choDuyet: Set<string>; docCoHong: boolean },
): T[] {
    return clean.filter((r: any) => {
        if (r.hasBuyerInfo && (o.docCoHong || o.choDuyet.has(String(r.id)))) return false
        const moc = laDongMii(r) ? o.autoFromMii : o.autoFrom
        return r.hasBuyerInfo || (moc && new Date(r.deliveredAt || r.orderDate) >= moc)
    })
}

// ─── Tồn kho thuế ────────────────────────────────────────────────────────────

export interface DongHangThue {
    sku?: string | null
    productName?: string | null
    quantity?: number | null
    baseQuantity?: number | null
}

/** Tồn kho thuế theo khoá mã (chữ thường): nhập có HĐ VAT / đã xuất HĐ / trả lại đã điều chỉnh HĐ. */
export interface TonThue {
    imp: Record<string, number>
    out: Record<string, number>
    back: Record<string, number>
}

export interface ThieuMotMa { sku: string; name: string; thieu: number }

/** Khoá so khớp mã — y như SQL `LOWER(TRIM(sku))`. */
export function khoaMa(sku: unknown): string {
    return String(sku || '').trim().toLowerCase()
}

/** Các khoá mã cần đọc tồn cho một (hay nhiều) phiếu. */
export function khoaMaCuaDong(items: DongHangThue[]): string[] {
    return [...new Set(items.map(i => khoaMa(i.sku)).filter(Boolean))]
}

/** Nhu cầu của CHÍNH phiếu đang xuất, gộp theo mã. */
export function nhuCauTheoMa(items: DongHangThue[]): Record<string, { qty: number; sku: string; name: string }> {
    const need: Record<string, { qty: number; sku: string; name: string }> = {}
    for (const it of items) {
        const k = khoaMa(it.sku)
        if (!k) continue
        if (!need[k]) need[k] = { qty: 0, sku: String(it.sku).trim(), name: it.productName || '' }
        // baseQuantity = số lượng theo ĐƠN VỊ GỐC (bán 1 vỉ = 10 cái). Bản ghi cũ
        // chưa có thì rơi về quantity.
        need[k].qty += Number(it.baseQuantity) || Number(it.quantity) || 0
    }
    return need
}

/**
 * CHỐT TỒN KHO THUẾ của một phiếu: mã nào có tồn khả dụng < nhu cầu của phiếu thì thiếu.
 * tồn khả dụng = nhập có HĐ VAT − đã bán (đã xuất HĐ) + trả lại (đã điều chỉnh HĐ).
 * Đây là luật DUY NHẤT — đường xuất HĐ (taxStockShortages) và màn «Mã đang chặn hoá đơn»
 * cùng gọi hàm này.
 */
export function thieuTonThue(items: DongHangThue[], ton: TonThue): ThieuMotMa[] {
    const shortages: ThieuMotMa[] = []
    for (const [k, n] of Object.entries(nhuCauTheoMa(items))) {
        const conLai = (ton.imp[k] || 0) - (ton.out[k] || 0) + (ton.back[k] || 0)
        if (conLai < n.qty) shortages.push({ sku: n.sku, name: n.name, thieu: n.qty - conLai })
    }
    return shortages
}

/**
 * Lượng mà MỘT phiếu trừ khỏi tồn kho thuế SAU KHI đã xuất HĐ — y như truy vấn "đã bán"
 * trong docTonKhoThue: cộng theo dòng hàng GỐC của phiếu (`COALESCE(NULLIF(baseQuantity,0),
 * quantity)` theo `LOWER(TRIM(sku))`). Dòng combo cũ được bung khi KIỂM, nhưng truy vấn
 * "đã bán" vẫn đếm theo dòng gốc — mô phỏng phải trừ giống hệt thế thì mới khớp đêm thật.
 */
export function luongTruKhiXuat(itemsGoc: DongHangThue[]): Record<string, number> {
    const tru: Record<string, number> = {}
    for (const it of itemsGoc) {
        const k = khoaMa(it.sku)
        if (!k) continue
        tru[k] = (tru[k] || 0) + (Number(it.baseQuantity) || Number(it.quantity) || 0)
    }
    return tru
}

// ─── Mô phỏng lượt đêm ───────────────────────────────────────────────────────

export interface PhieuMoPhong {
    id: string
    receiptNumber?: string | null
    /** Đã có bản ghi HĐ CÓ SỐ (ISSUING/issued/SIGNED/SENT) — đường xuất trả "skipped". */
    daCoSo: boolean
    /** VNPT đã cấp số mà chưa phát hành xong: đường xuất chỉ hỏi lại tờ đó nên không xét tồn, và hàng của nó đã trừ sẵn ở vế «đã bán» (daBanCoHoaDonSql › giuCho). */
    giuSo?: boolean
    /** Dòng hàng gốc của phiếu (để trừ tồn sau khi xuất). */
    itemsGoc: DongHangThue[]
    /** Dòng hàng đã bung combo (để kiểm tồn — đúng thứ đường xuất kiểm). */
    itemsXuat: DongHangThue[]
}

export type KetQuaMotPhieu = 'qua' | 'chan' | 'da-co-so'

export interface KetQuaPhieu {
    id: string
    receiptNumber: string | null
    ketQua: KetQuaMotPhieu
    thieu: ThieuMotMa[]
}

/**
 * BỘ XÉT TỒN KHO THUẾ THEO THỨ TỰ LƯỢT ĐÊM — một bộ cho cả đêm thật (cron) lẫn mô phỏng (màn hình).
 *  - `xet(p)`: phiếu này xuất NGAY LÚC NÀY thì chốt tồn nói gì. Không đổi tồn.
 *  - `daXuat(p)`: phiếu đã phát hành được ⇒ trừ tồn cho các phiếu sau (đêm thật trừ vì bản ghi HĐ SENT
 *    vừa tạo lọt vào truy vấn "đã bán"). Phiếu bị chặn, hay gọi NCC mà hỏng, KHÔNG trừ gì — phiếu sau
 *    cần cùng mã vẫn còn tồn.
 * Tồn đầu lượt đọc MỘT lần trước khi xuất phiếu nào, rồi trừ dần ở đây: đọc lại giữa lượt thì tồn đã
 * gồm các phiếu vừa xuất ⇒ trừ hai lần.
 */
export interface BoXetTonThue {
    xet(p: PhieuMoPhong): KetQuaPhieu
    daXuat(p: PhieuMoPhong): void
    /** Tồn hiện tại (sau các phiếu đã ghi nhận xuất). */
    readonly ton: TonThue
}

export function taoBoXetTonThue(tonBanDau: TonThue): BoXetTonThue {
    const ton: TonThue = { imp: { ...tonBanDau.imp }, out: { ...tonBanDau.out }, back: { ...tonBanDau.back } }
    const daXuatId = new Set<string>()
    return {
        ton,
        xet(p) {
            const goc = { id: p.id, receiptNumber: p.receiptNumber ?? null }
            if (p.daCoSo || daXuatId.has(p.id)) return { ...goc, ketQua: 'da-co-so', thieu: [] }
            const thieu = p.giuSo ? [] : thieuTonThue(p.itemsXuat, ton)
            return thieu.length ? { ...goc, ketQua: 'chan', thieu } : { ...goc, ketQua: 'qua', thieu: [] }
        },
        daXuat(p) {
            if (daXuatId.has(p.id)) return
            if (!p.giuSo) for (const [k, q] of Object.entries(luongTruKhiXuat(p.itemsGoc))) ton.out[k] = (ton.out[k] || 0) + q
            daXuatId.add(p.id)
        },
    }
}

/**
 * Chạy lại lượt đêm TRÊN GIẤY, đúng thứ tự hàng đợi (cũ trước): phiếu qua chốt thì coi như
 * đã xuất ⇒ trừ tồn cho các phiếu sau; phiếu bị chặn không trừ gì. Không mô phỏng thì màn hình
 * báo THIẾU HỤT: hai phiếu cùng cần 2 cái mà tồn có 3 thì từng phiếu "đủ", nhưng đêm thật phiếu
 * thứ hai bị chặn.
 *
 * Giả định duy nhất: phiếu qua chốt tồn thì NCC phát hành thành công. Lỗi phía NCC/mạng
 * không đoán trước được — lỗi đó chỉ làm tồn còn NHIỀU hơn, tức màn hình nghiêng về báo dư
 * một phiếu chứ không bỏ sót mã đang thiếu thật.
 */
export function moPhongXuatDem(phieu: PhieuMoPhong[], tonBanDau: TonThue): { ketQua: KetQuaPhieu[]; tonSau: TonThue } {
    const bo = taoBoXetTonThue(tonBanDau)
    const ketQua: KetQuaPhieu[] = []
    for (const p of phieu) {
        const kq = bo.xet(p)
        if (kq.ketQua === 'qua') bo.daXuat(p)
        ketQua.push(kq)
    }
    return { ketQua, tonSau: bo.ton }
}

// ─── Trình tự cả lượt đêm ────────────────────────────────────────────────────

/** Các trường của một dòng hàng đợi (findInvoiceQueue) mà luật đọc. */
export interface DongHangDoiDem {
    id: string
    receiptNumber?: string | null
    hasReturn?: boolean | null
    hasBuyerInfo?: boolean | null
    platform?: string | null
    deliveredAt?: Date | string | null
    orderDate?: Date | string | null
}

/** Kết quả xuất THẬT một phiếu (đêm thật). Màn hình không xuất — nó giả định NCC phát hành thành công. */
export interface KetQuaXuatThat {
    /** Đã gọi nhà cung cấp HĐĐT ⇒ tính vào trần — thành công hay hỏng đều tính. Không chắc ⇒ true. */
    goiNcc: boolean
    /** Phát hành được ⇒ trừ tồn kho thuế cho các phiếu sau. */
    daPhatHanh: boolean
    /** Chốt tồn của CHÍNH đường xuất chặn (tồn đổi giữa lượt) — kèm danh sách thiếu có cấu trúc. */
    chan?: boolean
    thieu?: ThieuMotMa[]
    /** Đường xuất thấy phiếu đã có số (vừa có người xuất tay) — không gọi nhà cung cấp. */
    daCoSo?: boolean
}

/** Phần đọc / xuất của một lượt — đêm thật và màn hình đưa vào khác nhau, LUẬT thì chung (chayLuotDem). */
export interface NguonLuotDem<R extends DongHangDoiDem> {
    /** Một trang hàng đợi, xếp CŨ TRƯỚC, thứ tự xác định (để phân trang không lặp / sót). */
    docTrang(offset: number, limit: number): Promise<R[]>
    /** Phiếu đã có số, dòng hàng gốc + đã bung combo của từng phiếu, và TỒN KHO THUẾ ĐẦU LƯỢT cho mọi mã liên quan. */
    docChotTon(phieu: R[]): Promise<{ phieu: Map<string, PhieuMoPhong>; ton: TonThue }>
    /** Phiếu (trong danh sách id) mang cờ thông tin HĐ chờ duyệt. Hỏng thì NÉM. */
    docChoDuyet(ids: string[]): Promise<Set<string>>
    /** Đọc cờ chờ duyệt hỏng: 'nem' (màn hình — thà báo lỗi), 'de-lai' (đêm — để lại mọi phiếu có thông tin người mua). */
    khiChoDuyetHong: 'nem' | 'de-lai'
    /** Đêm thật: hỏi thêm (thông tin HĐ khách khai trên Shopee) trước khi lọc một đoạn — được đổi `hasBuyerInfo`. */
    truocKhiLoc?(doan: R[]): Promise<void>
    /** Đêm thật: xuất một phiếu đã qua chốt tồn. Không có ⇒ mô phỏng. */
    xuat?(r: R, p: PhieuMoPhong): Promise<KetQuaXuatThat>
    /** Đêm thật: hỏi TRƯỚC mỗi đoạn và mỗi phiếu — trả lý do ⇒ dừng lượt tại đây (hỏng liên tiếp, lượt đã bị gỡ vì kẹt). */
    dungSom?(): string | null
}

export interface KetQuaLuotDem {
    /** Số phiếu đã đọc (không trùng, ≤ tranQuet). */
    soQuet: number
    /** Hàng đợi dài hơn trần quét — phần giao sau chưa được đọc. */
    chamTranQuet: boolean
    soCoTraHang: number
    /** Để lại vì thông tin HĐ chờ duyệt (gồm cả phiếu để lại vì đọc cờ hỏng — đêm). */
    soChoDuyet: number
    /** Trong đó: để lại vì ĐỌC CỜ chờ duyệt hỏng (chỉ đêm). */
    soDeLaiDocCoHong: number
    soNgoaiDieuKien: number
    /** Phiếu chưa được xét vì lượt đã đủ trần gọi NCC hoặc dừng sớm (kể cả mọi phiếu ở các đoạn sau). */
    soChuaToiLuot: number
    /** Lượt dừng vì đủ trần gọi NCC mà vẫn còn phiếu chưa xét. */
    chamTranGoiNcc: boolean
    soLanGoiNcc: number
    /** Lý do lượt dừng giữa chừng theo `dungSom` của nguồn (chỉ đêm thật); null = chạy hết hoặc chạm trần. */
    dungSom: string | null
    /** Kết quả từng phiếu ĐÃ XÉT, đúng thứ tự; `phieu` cùng thứ tự. */
    ketQua: KetQuaPhieu[]
    phieu: PhieuMoPhong[]
    tonSau: TonThue
}

/**
 * MỘT LƯỢT TỰ XUẤT HĐĐT ĐÊM — trình tự dùng chung cho cron 20:30 (xuất thật) và màn «Mã đang chặn
 * hoá đơn» (mô phỏng). Đổi trình tự ở đây thì cả hai đổi cùng lúc.
 *  1. Đọc hàng đợi theo trang, cũ trước, tới hết hoặc chạm trần quét (đọc dư 1 phiếu để BIẾT có bị cắt).
 *  2. Bỏ phiếu có trả hàng.
 *  3. Đọc dữ liệu chốt tồn MỘT lần cho mọi phiếu, trước khi xuất phiếu nào.
 *  4. Xét từng đoạn: (đêm: hỏi Shopee) → cờ chờ duyệt → lọc phiếu đủ điều kiện → từng phiếu: đã có số /
 *     thiếu tồn ⇒ bỏ qua, KHÔNG tính vào trần; qua chốt ⇒ xuất (đêm) hoặc coi như xuất được (màn hình).
 *     Đủ trần gọi NCC thì dừng; phần còn lại là "chưa tới lượt".
 */
export async function chayLuotDem<R extends DongHangDoiDem>(
    nguon: NguonLuotDem<R>,
    o: { autoFrom: Date | null; autoFromMii?: Date | null; tranGoiNcc?: number; tranQuet?: number; coTrangDoc?: number; coDoanXet?: number },
): Promise<KetQuaLuotDem> {
    const tranGoi = o.tranGoiNcc ?? TRAN_GOI_NCC_MOI_DEM
    const tranQuet = o.tranQuet ?? TRAN_QUET_MOI_DEM
    const coTrang = Math.max(1, o.coTrangDoc ?? CO_TRANG_DOC_DEM)
    const coDoan = Math.max(1, o.coDoanXet ?? CO_DOAN_XET_DEM)

    // 1. Đọc theo trang. offset = số dòng đã đọc (trước khi bỏ trùng) — khớp OFFSET của SQL.
    const doc: R[] = []
    let chamTranQuet = false
    for (;;) {
        const conCho = tranQuet - doc.length
        const xin = Math.min(coTrang, conCho + 1)
        const trang = await nguon.docTrang(doc.length, xin)
        if (trang.length > conCho) { doc.push(...trang.slice(0, conCho)); chamTranQuet = true; break }
        doc.push(...trang)
        if (trang.length < xin) break
    }
    const daGap = new Set<string>()
    const hangDoi = doc.filter(r => { const id = String(r.id); if (daGap.has(id)) return false; daGap.add(id); return true })

    // 2. Đơn có trả hàng/hoàn tiền KHÔNG tự xuất.
    const clean = boPhieuCoTraHang(hangDoi)
    const kq: KetQuaLuotDem = {
        soQuet: hangDoi.length, chamTranQuet, soCoTraHang: hangDoi.length - clean.length,
        soChoDuyet: 0, soDeLaiDocCoHong: 0, soNgoaiDieuKien: 0, soChuaToiLuot: 0,
        chamTranGoiNcc: false, soLanGoiNcc: 0, dungSom: null, ketQua: [], phieu: [], tonSau: { imp: {}, out: {}, back: {} },
    }
    if (!clean.length) return kq

    // 3. Dữ liệu chốt tồn — một lần, trước khi xuất phiếu nào.
    const { phieu: theoId, ton } = await nguon.docChotTon(clean)
    const bo = taoBoXetTonThue(ton)

    // 4. Xét từng đoạn, cũ trước.
    xet: for (let i = 0; i < clean.length; i += coDoan) {
        kq.dungSom = nguon.dungSom?.() ?? null
        if (kq.dungSom) { kq.soChuaToiLuot += clean.length - i; break }
        if (kq.soLanGoiNcc >= tranGoi) { kq.chamTranGoiNcc = true; kq.soChuaToiLuot += clean.length - i; break }
        const doan = clean.slice(i, i + coDoan)
        if (nguon.truocKhiLoc) await nguon.truocKhiLoc(doan)
        const idsCoTt = doan.filter(r => r.hasBuyerInfo).map(r => String(r.id))
        let choDuyet = new Set<string>()
        let docCoHong = false
        if (idsCoTt.length) {
            try {
                choDuyet = await nguon.docChoDuyet(idsCoTt)
            } catch (e) {
                if (nguon.khiChoDuyetHong === 'nem') throw e
                docCoHong = true
                kq.soDeLaiDocCoHong += idsCoTt.length
            }
        }
        const du = locPhieuXuatDem(doan, { autoFrom: o.autoFrom, autoFromMii: o.autoFromMii, choDuyet, docCoHong })
        const deLai = doan.filter(r => r.hasBuyerInfo && (docCoHong || choDuyet.has(String(r.id)))).length
        kq.soChoDuyet += deLai
        kq.soNgoaiDieuKien += doan.length - du.length - deLai
        for (let j = 0; j < du.length; j++) {
            kq.dungSom = nguon.dungSom?.() ?? null
            if (kq.dungSom) {
                kq.soChuaToiLuot += (du.length - j) + (clean.length - i - doan.length)
                break xet
            }
            if (kq.soLanGoiNcc >= tranGoi) {
                kq.chamTranGoiNcc = true
                kq.soChuaToiLuot += (du.length - j) + (clean.length - i - doan.length)
                break xet
            }
            const r = du[j]
            const p = theoId.get(String(r.id))
            if (!p) throw new Error(`Thiếu dữ liệu chốt tồn của phiếu ${r.receiptNumber || r.id}`)
            let k = bo.xet(p)
            if (k.ketQua === 'qua') {
                if (!nguon.xuat) {
                    kq.soLanGoiNcc++
                    bo.daXuat(p)
                } else {
                    const that = await nguon.xuat(r, p)
                    if (that.goiNcc) kq.soLanGoiNcc++
                    if (that.daPhatHanh) bo.daXuat(p)
                    else if (that.chan) k = { ...k, ketQua: 'chan', thieu: that.thieu || [] }
                    else if (that.daCoSo) k = { ...k, ketQua: 'da-co-so', thieu: [] }
                }
            }
            kq.ketQua.push(k)
            kq.phieu.push(p)
        }
    }
    kq.tonSau = bo.ton
    return kq
}

/** Câu nói rõ lượt đêm KHÔNG xét hết hàng đợi vì trần nào — chung cho tin tổng kết đêm và màn «Mã đang
 *  chặn hoá đơn». '' = không chạm trần nào. */
export function moTaChamTran(o: { chamTranGoiNcc: boolean; chamTranQuet: boolean; soChuaToiLuot: number; tranGoiNcc?: number; tranQuet?: number }): string {
    const so = (n: number) => n.toLocaleString('vi-VN')
    const phan: string[] = []
    if (o.chamTranGoiNcc) {
        const tran = so(o.tranGoiNcc ?? TRAN_GOI_NCC_MOI_DEM)
        phan.push(`Lượt 20:30 dừng khi đủ ${tran} lần gọi nhà cung cấp hoá đơn — ${so(o.soChuaToiLuot)} phiếu giao sau chưa tới lượt `
            + `(phiếu bị chặn vì thiếu tồn kho thuế không tính vào ${tran} lần này).`)
    }
    if (o.chamTranQuet) {
        const tran = so(o.tranQuet ?? TRAN_QUET_MOI_DEM)
        phan.push(`Hàng đợi dài hơn ${tran} phiếu: lượt 20:30 chỉ đọc ${tran} phiếu giao sớm nhất — phiếu giao sau chưa được xét.`)
    }
    return phan.join(' ')
}

export interface MaChan {
    sku: string
    /** Tên hàng như trên dòng phiếu (thành phần combo thì là tên thành phần). */
    ten: string
    /**
     * Còn thiếu bao nhiêu (đơn vị gốc) để MỌI phiếu mã này đang chặn đủ tồn = tổng nhu cầu
     * của các phiếu đó − tồn kho thuế còn lại sau lượt. KHÔNG cộng dồn "thiếu" của từng
     * phiếu như tin tổng kết đêm: cộng dồn đếm lặp phần tồn âm ở mỗi phiếu (tồn −3, hai phiếu
     * cần 1 ⇒ cộng dồn ra 8, thật ra cần 5).
     */
    thieu: number
    /** Số phiếu (không trùng) bị chặn vì mã này — đếm như tin tổng kết đêm. */
    soPhieu: number
    /** Tổng nhu cầu của các phiếu đó. */
    canChoCacPhieu: number
    /** Tồn kho thuế còn lại của mã sau lượt (có thể âm). */
    tonThue: number
}

const tron = (n: number) => Math.round(n * 1000) / 1000

/** Gộp kết quả mô phỏng thành danh sách mã đang chặn — mã chặn nhiều phiếu nhất lên đầu. */
export function gomMaChan(ketQua: KetQuaPhieu[], phieu: PhieuMoPhong[], tonSau: TonThue): MaChan[] {
    const theoId = new Map(phieu.map(p => [p.id, p]))
    const daDem = new Set<string>()
    const bang = new Map<string, { sku: string; ten: string; soPhieu: number; can: number }>()
    for (const kq of ketQua) {
        if (kq.ketQua !== 'chan' || daDem.has(kq.id)) continue
        daDem.add(kq.id)
        const need = nhuCauTheoMa(theoId.get(kq.id)?.itemsXuat || [])
        for (const s of kq.thieu) {
            const k = khoaMa(s.sku)
            const cu = bang.get(k) || { sku: s.sku, ten: s.name, soPhieu: 0, can: 0 }
            cu.soPhieu++
            cu.can += need[k]?.qty || 0
            if (!cu.ten && s.name) cu.ten = s.name
            bang.set(k, cu)
        }
    }
    const ds: MaChan[] = []
    for (const [k, x] of bang) {
        const conLai = (tonSau.imp[k] || 0) - (tonSau.out[k] || 0) + (tonSau.back[k] || 0)
        ds.push({
            sku: x.sku,
            ten: x.ten,
            thieu: tron(Math.max(0, x.can - conLai)),
            soPhieu: x.soPhieu,
            canChoCacPhieu: tron(x.can),
            tonThue: tron(conLai),
        })
    }
    return ds.sort((a, b) => b.soPhieu - a.soPhieu || b.thieu - a.thieu || a.sku.localeCompare(b.sku))
}

/** Đếm phiếu KHÔNG TRÙNG theo kết quả lần đầu gặp (phiếu lặp sau khi đã qua = "đã có số"). */
export function demKetQua(ketQua: KetQuaPhieu[]): { kiem: number; chan: number; du: number; daCoSo: number } {
    const dau = new Map<string, KetQuaMotPhieu>()
    for (const kq of ketQua) if (!dau.has(kq.id)) dau.set(kq.id, kq.ketQua)
    let chan = 0, du = 0, daCoSo = 0
    for (const v of dau.values()) {
        if (v === 'chan') chan++
        else if (v === 'qua') du++
        else daCoSo++
    }
    return { kiem: dau.size, chan, du, daCoSo }
}
