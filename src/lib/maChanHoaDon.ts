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
 * Toàn bộ là HÀM THUẦN (không đọc CSDL, không ghi gì) — phần đọc CSDL nằm ở routes/einvoice.ts.
 */

/** Cửa sổ quét khi chưa bật tự xuất (nhánh phiếu khách yêu cầu HĐ). */
export const SO_NGAY_NHIN_LAI_DEM = 7
/** Trần số phiếu MỘT cửa hàng mỗi đêm — hàng đợi xếp phiếu giao sớm trước, phần vượt trần chờ
 *  các đêm sau (phiếu bị chặn vẫn nằm lại hàng đợi và vẫn chiếm chỗ trong trần). */
export const TRAN_PHIEU_MOI_DEM = 300
/** Cờ trên vatBuyerInfo: thông tin HĐ có MST gửi qua trang công khai, chờ nhân viên duyệt. */
export const CO_CHO_DUYET = '"choDuyet":true'

/**
 * Mốc quét của lượt đêm.
 * - autoFrom: mốc đủ điều kiện = ĐÚNG lúc bật nút tự xuất, KHÔNG kẹp về 7 ngày. Bản cũ kẹp
 *   `anchor > lookback ? anchor : lookback` rồi quét từ lookback → đơn giao xong muộn (trạng
 *   thái sàn về trễ), đêm cron lỗi, hay chạm trần vài đêm liền là rơi khỏi cửa sổ 7 ngày
 *   VĨNH VIỄN — sót hoá đơn với CQT.
 * - sweepFrom: quét từ mốc bật nút để gom hết tồn đọng; tự xuất tắt thì giữ cửa sổ 7 ngày
 *   cho nhánh khách-yêu-cầu-HĐ.
 */
export function mocQuetDem(extra: any, now: Date): { lookback: Date; autoFrom: Date | null; sweepFrom: Date } {
    const lookback = new Date(now.getTime() - SO_NGAY_NHIN_LAI_DEM * 86400_000)
    const anchor = extra?.autoIssueSince ? new Date(extra.autoIssueSince) : null
    const autoFrom = extra?.autoIssueOnDelivery && anchor ? anchor : null
    const sweepFrom = autoFrom && autoFrom < lookback ? autoFrom : lookback
    return { lookback, autoFrom, sweepFrom }
}

/** Đơn có trả hàng/hoàn tiền KHÔNG tự xuất — chỉ hiện trên hàng đợi để xử lý tay. */
export function boPhieuCoTraHang<T>(all: T[]): T[] {
    return all.filter((r: any) => !r.hasReturn)
}

/**
 * Phiếu lượt đêm SẼ xuất: có thông tin người mua (khách yêu cầu HĐ) hoặc giao từ mốc bật
 * tự xuất. Thông tin HĐ chờ duyệt — hoặc ĐỌC CỜ HỎNG (docCoHong) — thì để lại mọi phiếu có
 * thông tin người mua: thà xuất muộn một đêm còn hơn xuất HĐ thật theo MST người lạ khai.
 */
export function locPhieuXuatDem<T>(
    clean: T[],
    o: { autoFrom: Date | null; choDuyet: Set<string>; docCoHong: boolean },
): T[] {
    return clean.filter((r: any) => {
        if (r.hasBuyerInfo && (o.docCoHong || o.choDuyet.has(String(r.id)))) return false
        return r.hasBuyerInfo || (o.autoFrom && new Date(r.deliveredAt || r.orderDate) >= o.autoFrom)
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
 * Chạy lại lượt đêm TRÊN GIẤY, đúng thứ tự hàng đợi (cũ trước): phiếu qua chốt thì coi như
 * đã xuất ⇒ trừ tồn cho các phiếu sau (đêm thật trừ vì bản ghi HĐ SENT vừa tạo lọt vào truy
 * vấn "đã bán"); phiếu bị chặn không trừ gì. Không mô phỏng thì màn hình báo THIẾU HỤT:
 * hai phiếu cùng cần 2 cái mà tồn có 3 thì từng phiếu "đủ", nhưng đêm thật phiếu thứ hai bị chặn.
 *
 * Giả định duy nhất: phiếu qua chốt tồn thì NCC phát hành thành công. Lỗi phía NCC/mạng
 * không đoán trước được — lỗi đó chỉ làm tồn còn NHIỀU hơn, tức màn hình nghiêng về báo dư
 * một phiếu chứ không bỏ sót mã đang thiếu thật.
 */
export function moPhongXuatDem(phieu: PhieuMoPhong[], tonBanDau: TonThue): { ketQua: KetQuaPhieu[]; tonSau: TonThue } {
    const ton: TonThue = { imp: { ...tonBanDau.imp }, out: { ...tonBanDau.out }, back: { ...tonBanDau.back } }
    const daXuat = new Set<string>()
    const ketQua: KetQuaPhieu[] = []
    for (const p of phieu) {
        const goc = { id: p.id, receiptNumber: p.receiptNumber ?? null }
        if (p.daCoSo || daXuat.has(p.id)) { ketQua.push({ ...goc, ketQua: 'da-co-so', thieu: [] }); continue }
        const thieu = thieuTonThue(p.itemsXuat, ton)
        if (thieu.length) { ketQua.push({ ...goc, ketQua: 'chan', thieu }); continue }
        for (const [k, q] of Object.entries(luongTruKhiXuat(p.itemsGoc))) ton.out[k] = (ton.out[k] || 0) + q
        daXuat.add(p.id)
        ketQua.push({ ...goc, ketQua: 'qua', thieu: [] })
    }
    return { ketQua, tonSau: ton }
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
