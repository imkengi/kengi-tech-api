/**
 * ĐỒNG BỘ DỮ LIỆU KIOTVIET → KENGI (2026-08-05)
 *
 * NGUYÊN TẮC AN TOÀN (đây là dữ liệu sản xuất, đọc hết trước khi sửa):
 *
 *  1. MẶC ĐỊNH CHẠY THỬ. Không truyền `apply: true` thì chỉ đếm và liệt kê,
 *     không ghi một dòng nào. Giống hệt /admin/adjust-stock.
 *
 *  2. KHÔNG GHI ĐÈ dữ liệu Kengi trừ khi người dùng bật cờ tương ứng
 *     (overwriteNames/Prices/Stock). Mặc định chỉ TẠO MỚI và ĐIỀN CHỖ TRỐNG.
 *     Lý do: cửa hàng đã sửa giá/tên trên Kengi thì một lần đồng bộ không được
 *     phép nuốt mất công sức đó.
 *
 *  3. CHỐNG TRÙNG bằng bảng KiotVietMap (kvId ↔ localId) + khoá nghiệp vụ
 *     (sku/code/receiptNumber). Chạy lại đợt đồng bộ cũ phải ra "cập nhật",
 *     KHÔNG được đẻ thêm bản ghi.
 *
 *  4. BẤT BIẾN TỒN KHO: Product.stock phải bằng tổng WarehouseStock của các kho
 *     `main`. Mọi thay đổi tồn đều ghi CẢ HAI nơi trong một transaction, kèm
 *     một dòng InventoryTransaction để còn truy vết được ai/khi nào/tại sao.
 *
 *  5. HOÁ ĐƠN KHÔNG TRỪ KHO. Tồn lấy từ `onHand` của KiotViet vốn ĐÃ trừ các
 *     hoá đơn đó rồi; trừ thêm lần nữa là âm kho khống. Hoá đơn nhập vào chỉ để
 *     có lịch sử doanh thu.
 */

import crypto from 'crypto'
import { createJournalEntriesForTransaction, reverseJournalEntriesForTransaction } from '../lib/autoJournal'
import { postImportReceiptJournal, postReturnJournal, postExpenseJournal, refsDieuChinhNhap } from '../lib/autoJournalPurchase'
import { khoaSoChan } from '../lib/periodLock'
import { moTaLoi } from '../lib/gomLoi'
import { thuGhiSo, coKhauTruVat } from '../lib/ghiSoDongBo'
import { KV, kvDate } from './kiotviet'
import { tongPhieuChuaTraTheoNcc, soDuDauKyTuKV } from '../lib/congNoNcc'
import { dongNgayTuKV, ghiNgayPhieuThu, type DongNgayPhieuThu } from '../lib/phieuThuKiotViet'
import { chuyenPhieuSuaSangDonMoi } from '../lib/chuyenPhieuSuaDonMoi'

export interface SyncCounters {
    fetched: number
    created: number
    updated: number
    skipped: number
    failed: number
    errors: string[]
    samples: any[]
}

export function newCounters(): SyncCounters {
    return { fetched: 0, created: 0, updated: 0, skipped: 0, failed: 0, errors: [], samples: [] }
}

function noteError(c: SyncCounters, msg: string) {
    c.failed++
    if (c.errors.length < 20) c.errors.push(msg.slice(0, 200))
}

function noteSample(c: SyncCounters, s: any) {
    if (c.samples.length < 10) c.samples.push(s)
}

/**
 * Bỏ qua CÓ GHI LÝ DO. Bỏ qua im lặng làm nhật ký chỉ còn con số "bỏ qua 1",
 * không ai lần ra được vì sao webhook hoá đơn về mà không lưu (dính 08/08/2026).
 */
function boQua(c: SyncCounters, lyDo: string) {
    c.skipped++
    if (c.errors.length < 20) c.errors.push(`bỏ qua — ${lyDo}`.slice(0, 200))
}

/** Hàng Kengi của một dòng chứng từ KiotViet — Y NHƯ đồng bộ hàng hoá: bảng nối mã KiotViet (entity 'product') TRƯỚC, rồi
 *  SKU. Lỗi đọc DB NÉM ra (không biến thành "không có mã"). Dùng chung cho dòng hoá đơn, phiếu nhập, trả hàng (18/10/2026). */
export async function timHangKV(sp: any, kvProductId: string | null, sku: string): Promise<{ id: string; name: string; sku: string } | null> {
    if (kvProductId) {
        const noi = await sp.kiotVietMap.findUnique({ where: { entity_kvId: { entity: 'product', kvId: kvProductId } }, select: { localId: true } })
        if (noi?.localId) {
            const p = await sp.product.findUnique({ where: { id: noi.localId }, select: { id: true, name: true, sku: true } })
            if (p) return p
        }
    }
    return sku ? sp.product.findUnique({ where: { sku }, select: { id: true, name: true, sku: true } }) : null
}

/**
 * Dựng dòng hàng Kengi từ `invoiceDetails` của KiotViet — dùng chung cho cả
 * nhánh tạo mới lẫn nhánh dựng lại (rebuildLines), để hai đường không bao giờ
 * lệch quy ước nhau.
 *
 * GIẢM GIÁ: KiotViet tính theo MỖI ĐƠN VỊ, Kengi theo CẢ DÒNG.
 *
 * Bê thẳng con số qua là hoá đơn không cộng ra tổng. Đo trên HĐ HD030345
 * (11/08/2026): KiotViet ghi giảm 35.333 cho mã BS1112TV — đúng 39,7% của đơn
 * giá 89.000, tức mỗi cái. Kengi lưu y số đó rồi hiểu là giảm cho cả 20 cái,
 * nên dòng thành 1.744.667 thay vì 1.073.340. Ba dòng cộng lại 4.510.104
 * trong khi tổng phiếu vẫn là 2.817.040 lấy từ kv.total — lệch 1,7 triệu.
 *
 * `subTotal` mới là số tiền dòng có thẩm quyền bên KiotViet nên suy ngược
 * giảm giá từ nó: đúng dù họ có đổi quy ước. Không có subTotal thì mới nhân
 * số giảm mỗi đơn vị với số lượng.
 */
export async function dungDongHoaDon(sp: any, kv: any): Promise<{ lines: any[]; missing: string[]; thieu: { sku: string; kvProductId: string | null; ten: string }[] }> {
    const details: any[] = Array.isArray(kv?.invoiceDetails) ? kv.invoiceDetails : []
    const lines: any[] = []
    const missing: string[] = []
    const thieu: { sku: string; kvProductId: string | null; ten: string }[] = []
    for (const d of details) {
        const sku = String(d?.productCode || '').trim()
        if (!sku) continue
        /* TRA HÀNG Y NHƯ ĐỒNG BỘ HÀNG HOÁ: bảng nối (mã KiotViet) TRƯỚC, rồi mới SKU (18/10/2026). Bản cũ chỉ tra SKU khớp
         * tuyệt đối — hàng mà đồng bộ hàng hoá đã nối qua mã vạch / do người dùng đổi SKU bên Kengi thì mỗi lần bán đều RƠI
         * DÒNG, hoá đơn vẫn tạo với tổng KiotViet (HUTI HD031632 17/10: rơi EDH-SZP125-E6 3.325.000đ; đo 62 phiếu / 128,7tr).
         * Và KHÔNG nuốt lỗi đọc thành "không có mã": DB trục trặc một nhịp là dòng mất vĩnh viễn — ném ra để cả phiếu
         * hỏng có ghi lý do, lượt sau làm lại. */
        const kvPid = d?.productId != null ? String(d.productId) : null
        const p = await timHangKV(sp, kvPid, sku)
        if (!p) { missing.push(sku); thieu.push({ sku, kvProductId: kvPid, ten: String(d?.productName || '') }); continue }
        const qty = Math.round(Number(d?.quantity) || 0)
        const unitPrice = Number(d?.price) || 0
        const giamMoiCai = Number(d?.discount) || 0
        const gop = qty * unitPrice
        const sub = Number(d?.subTotal)
        const disc = Number.isFinite(sub) && sub > 0
            ? Math.min(gop, Math.max(0, gop - sub))
            : Math.min(gop, giamMoiCai * qty)
        lines.push({
            productId: p.id, productName: p.name, sku: p.sku,
            quantity: qty, unitPrice, discount: disc,
            // Luôn cho khớp với discount ở trên, đừng lấy subTotal thô:
            // hai số lệch nhau là giao diện lại hiện một đằng, tổng một nẻo
            lineTotal: gop - disc,
        })
    }
    return { lines, missing, thieu }
}

/** Mã KiotViet đã xoá: KiotViet đổi mã thành "<mã>{DEL}" / "<mã>{DEL1}"… khi xoá hàng */
export const laMaDaXoaKV = (sku: string) => /\{DEL\d*\}/i.test(String(sku || ''))

/**
 * LÝ DO KHÔNG TẠO một chứng từ còn thiếu mã hàng SAU KHI đã kéo mã (14/11/2026). Trước đây hoá đơn / phiếu nhập vẫn được tạo
 * với các dòng còn lại — tổng theo KiotViet, dòng thiếu ⇒ thẻ kho thiếu dòng nhập/xuất, giá vốn thiếu, bút toán 156/331 theo
 * tổng mà không có dòng nào chống lưng; và phiếu đã có thì lượt sau chỉ đi nhánh cập nhật thanh toán ⇒ thiếu VĨNH VIỄN.
 * Nay chứng từ đó KHÔNG được tạo, ghi lỗi có lý do, lượt sau làm lại. Mã đã XOÁ bên KiotViet ({DEL}) thì kéo không bao giờ
 * được (keoMaThieu cố ý bỏ qua) ⇒ nói thẳng cách gỡ. Vừa 200 ký tự của noteError: cắt bớt DANH SÁCH MÃ, không cắt lý do.
 * `chayThu`: chạy thử chỉ báo trước điều lượt chạy thật CHẮC CHẮN gặp (mã {DEL}).
 */
export function lyDoChuaDuMa(nhan: string, thieu: { sku: string; kvProductId?: string | null }[], chayThu = false): string {
    const ma = thieu.map(t => t.sku || (t.kvProductId ? `#${t.kvProductId}` : '?'))
    const soXoa = thieu.filter(t => laMaDaXoaKV(t.sku)).length
    const viSao = soXoa && soXoa === thieu.length
        ? 'mã đã XOÁ bên KiotViet — khôi phục mã bên đó rồi đồng bộ lại'
        : soXoa
            ? `${soXoa} mã đã XOÁ bên KiotViet (khôi phục rồi đồng bộ lại), mã còn lại kéo chưa được`
            : 'kéo mã từ KiotViet chưa được — lượt sau làm lại'
    const dau = `${nhan}: ${chayThu ? 'chạy thật sẽ KHÔNG TẠO' : 'CHƯA TẠO'} (không tạo phiếu thiếu dòng) — thiếu ${thieu.length} mã`
    const ghep = (ds: string) => `${dau} (${ds}): ${viSao}`
    for (const n of [3, 2, 1]) {
        const s = ghep(ma.slice(0, n).join(', ') + (ma.length > n ? '…' : ''))
        if (s.length <= 200) return s
    }
    return ghep(`${String(ma[0] ?? '').slice(0, 20)}…`).slice(0, 200)
}

/**
 * KÉO NGAY các mã hàng chứng từ đang thiếu (18/10/2026). Hoá đơn / phiếu nhập về qua webhook mà hàng chưa sang Kengi (lượt
 * kéo mã mới chỉ chạy 0h) thì trước đây dòng đó rơi luôn. Nay hỏi KiotViet đúng mã đó (`/products/{id}` hoặc
 * `/products/code/{mã}`) rồi đi đường TẠO MỚI của syncProducts (chiTaoMoi — hàng đã có tuyệt đối không đụng, chỉ nối bảng
 * mã). Chỉ chạy thật (apply) và khi có creds. Lỗi từng mã chỉ ghi nhật ký — bên gọi dựng lại dòng và tự quyết.
 */
export async function keoMaThieu(sp: any, opts: SyncOptions, thieu: { sku: string; kvProductId: string | null }[], c: SyncCounters): Promise<number> {
    if (!opts.apply || !opts.creds || !thieu.length) return 0
    const { KV } = await import('./kiotviet')
    const items: any[] = []
    /* Mã ĐÃ XOÁ bên KiotViet mang đuôi {DEL} (đo HUTI 18/10: 32 phiếu 2024–2025, vd L4007{DEL}, FPC20L{DEL}) — KHÔNG kéo về:
     * kéo là đẻ ra hàng mới tên "…{DEL}" trong danh mục đang bán. Phiếu cũ đó để nguyên, báo cho người dùng. */
    for (const t of thieu.filter(x => !laMaDaXoaKV(x.sku)).slice(0, 20)) {
        try {
            const r: any = t.kvProductId
                ? await KV.raw(opts.creds, `/products/${encodeURIComponent(t.kvProductId)}`)
                : await KV.raw(opts.creds, `/products/code/${encodeURIComponent(t.sku)}`)
            const kvSp = r?.id ? r : r?.data?.id ? r.data : null
            if (kvSp) items.push(kvSp)
        } catch (e: any) {
            noteError(c, `Kéo mã ${t.sku} từ KiotViet hỏng: ${String(e?.message || e).slice(0, 120)}`)
        }
    }
    if (!items.length) return 0
    // bộ đếm RIÊNG — đếm chung là hàng mới tạo lẫn vào số "hoá đơn tạo mới" của lượt
    const cSp = newCounters()
    await syncProducts(sp, items, { ...opts, chiTaoMoi: true, onProgress: undefined }, cSp)
    for (const e of cSp.errors.slice(0, 5)) if (c.errors.length < 20) c.errors.push(`Kéo mã thiếu: ${e}`.slice(0, 200))
    return cSp.created + cSp.skipped   // skipped = hàng đã có, vừa được nối bảng mã
}

export interface SyncOptions {
    apply: boolean
    overwriteNames?: boolean
    overwritePrices?: boolean
    overwriteStock?: boolean
    /**
     * DỰNG LẠI DÒNG HÀNG của hoá đơn ĐÃ CÓ trong sổ.
     *
     * Công tắc riêng vì đây là ghi đè phá huỷ: xoá sạch dòng cũ rồi tạo lại
     * theo KiotViet. Mặc định TẮT — nhánh cập nhật chỉ đụng thanh toán.
     *
     * Có nó vì trước đây nhánh cập nhật `continue` trước khi tới đoạn dựng
     * dòng, nên hoá đơn nào nhập thiếu dòng thì đồng bộ lại bao nhiêu lần cũng
     * đứng yên vĩnh viễn (đo 11/08/2026: 1.392 phiếu ở HUTI có dòng hàng
     * không cộng ra tổng, ví dụ HD030283 tổng 3.957.860 mà dòng chỉ 480.000).
     */
    rebuildLines?: boolean
    /**
     * CHỈ CẬP NHẬT phiếu đã có, không tạo mới.
     *
     * Dùng khi quét lát ngày cũ để sửa phiếu hỏng: vùng 2024–2025 có hàng
     * nghìn hoá đơn KiotViet chưa từng nhập vào Kengi — không có cờ này thì
     * lát quét "đi sửa 35 phiếu" sẽ tiện tay ĐẺ THÊM cả nghìn phiếu cũ, đúng
     * vụ mở rộng phạm vi 9.012 phiếu đang treo quyết định (11/08/2026).
     */
    updateOnly?: boolean
    /**
     * CHỈ TẠO MÃ HÀNG MỚI — hàng đã có (theo bảng nối / SKU / mã vạch) thì bỏ qua tuyệt đối, kể cả khi cấu
     * hình bật ghi đè. Dùng cho lượt "kéo mã hàng mới lúc 0h" (services/kiotvietMaMoi.ts, 12/10/2026).
     */
    chiTaoMoi?: boolean
    defaultCategoryId?: string | null
    defaultWarehouseId?: string | null
    branchIds?: number[]
    /** Người tạo cho bản ghi nhập từ KiotViet (bắt buộc với hoá đơn) */
    systemUserId?: string | null
    /**
     * NHỊP TIM. Gọi sau mỗi vài bản ghi để đóng dấu "còn sống" vào nhật ký.
     * Không có nó thì đợt chạy nền chết giữa chừng vẫn hiện "đang chạy" mãi mãi
     * và người dùng không biết nên chờ hay bấm lại (dính 06/08/2026).
     * Bên gọi tự giới hạn tần suất ghi DB.
     */
    onProgress?: (c: SyncCounters) => void
    /**
     * Mã phiếu thu ĐÃ tính vào hoá đơn trong CHÍNH lượt chạy này.
     * Bảng map chỉ được ghi khi chạy thật, nên chạy thử cần chỗ nhớ tạm — thiếu
     * nó thì số liệu chạy thử lệch hẳn với chạy thật ở phần sổ quỹ.
     */
    invoicePaymentCodes?: Set<string>
    /**
     * CHẠY THỬ: phần phiếu thu mà hoá đơn trong lượt này SẼ mang (số hoá đơn → mã phiếu → số tiền, theo
     * KiotViet). Chạy thật đã ghi Payment nên CSDL là sự thật; chạy thử chưa ghi gì nên phép tính "phiếu
     * còn thiếu bao nhiêu" (tienPhieuTrenHoaDon) phải đọc chỗ này — thiếu nó chạy thử báo dòng trả nợ ảo
     * cho phần sẽ gắn được vào hoá đơn (18/11/2026).
     */
    manhTrongLuot?: Map<string, Map<string, number>>
    /** Nhận từng quyết định về dòng trả nợ riêng của phiếu thu khách (tạo / sửa / gỡ) — để lệnh kéo bù in ra ĐỦ
     *  danh sách sẽ đổi, không chỉ 10 mẫu. truoc/sau = số tiền dòng trả nợ riêng trước/sau (0 = không có). */
    ghiPhanDu?: (d: { ma: string; soTienKV: number; trenHoaDon: number; truoc: number; sau: number }) => void
    /**
     * Khách được TẠO MỚI trong chính lượt chạy này, với debt seed = số dư
     * KiotViet. Số dư đó ĐÃ GỒM các hoá đơn nợ sắp nhập ngay sau trong cùng
     * lượt — bước hoá đơn mà cộng nợ cho họ nữa là ĐẾM ĐÔI. Bước hoá đơn phải
     * tra tập này và bỏ qua phần cộng nợ cho khách vừa seed.
     */
    seededCustomerIds?: Set<string>
    /** Creds KiotViet — để hỏi lại số dư khách ngay khi chứng từ đụng tới họ */
    creds?: any
    /** Khách đã làm tươi trong lượt này — khỏi hỏi KV trùng */
    daTuoiNo?: Set<string>
    /**
     * GẮN THẺ KHO CHO PHIẾU NHẬP (25/08/2026) — hai mốc thời gian, cả hai do
     * runner đặt trước khi chạy các pha:
     *
     * `mocBatDauDot` — thời điểm bắt đầu CHÍNH đợt này. Pha tồn kho (products)
     * chạy TRƯỚC pha phiếu nhập, nên phần tồn của phiếu mới đã bị hấp thụ vào
     * một dòng `adjustment` VÔ DANH sinh sau mốc này. Pha phiếu nhập sẽ TÁCH
     * NHÃN dòng đó: đẻ dòng `import` mang mã phiếu + để phần dư lại — tổng theo
     * dấu không đổi một li, tồn kho không bị đụng, thẻ kho thì kể được sự thật
     * "Nhập kho theo phiếu PN00xxxx" thay vì một con số không tên.
     *
     * `mocPhienTruocProducts` — mốc của lượt đồng bộ tồn GẦN NHẤT TRƯỚC đợt này.
     * Phiếu có ngày chứng từ TRƯỚC mốc đó đã bị lượt trước hấp thụ rồi; gắn nữa
     * là ăn gian dòng của đợt này (đẻ ra một cặp +/− bịa). Backfill nhiều tháng
     * phiếu cũ vì thế tự động bị loại — đúng như phải thế.
     */
    mocBatDauDot?: Date
    mocPhienTruocProducts?: Date | null
    /**
     * Bản ghi đến từ WEBHOOK — payload customer/supplier.update của KiotViet KHÔNG mang
     * Debt (18/08/2026). Bật cờ này là KHÔNG BAO GIỜ lấy công nợ từ payload (kể cả khi
     * họ gửi `Debt: 0` cho có) — khách thì hỏi lại KV bằng lamTuoiNoKhach, NCC để cron
     * đối chiếu 24h. Đường REST (danh sách mang debt thật) không bật cờ.
     */
    tuWebhook?: boolean
    /**
     * PHIẾU NHẬP — chốt TẠO MỚI cho lượt đêm quét TOÀN BỘ phiếu nhập (07/12/2026). Phiếu ĐÃ CÓ vẫn theo KV ở mọi
     * ngày (sửa / thanh toán / báo huỷ); chốt này chỉ quyết phiếu CHƯA có:
     *  · `tuNgay`: chỉ tạo phiếu có ngày nhập từ mốc này. Trước mốc = lịch sử trước khi dùng Kengi (đo HUTI 07/12:
     *    hàng nghìn phiếu trước phiếu đồng bộ đầu tiên) ⇒ không đẻ ra. Thiếu ngày nhập thì không đoán — để nguyên, báo.
     *  · `cuaSoCu` + `tranCu`: phiếu ngày nhập trước `cuaSoCu` (cửa sổ 45 ngày cũ) mà một lượt định tạo QUÁ `tranCu`
     *    phiếu = bất thường (vd ai đó đồng bộ tay một lát cũ làm mốc lùi xa) ⇒ không tạo phiếu nào của nhóm đó, báo một
     *    dòng; phiếu trong cửa sổ cũ vẫn tạo như trước.
     * Không đặt = tạo mọi phiếu trong danh sách (đồng bộ tay — người dùng tự chọn khoảng ngày).
     */
    taoMoiPhieuNhap?: { tuNgay: Date; cuaSoCu: Date; tranCu: number } | null
}

/**
 * ĐỌC CÔNG NỢ TỪ MỘT BẢN GHI KIOTVIET — THIẾU ≠ 0.
 *
 * Trả về số khi bản ghi có `debt` hữu hạn; trả về null khi KHÔNG có (undefined/
 * null/không phải số). Bản cũ viết `Number(kv?.debt) || 0` — biến "không biết"
 * thành "0", và webhook customer.update/supplier.update của KiotViet KHÔNG mang
 * Debt, nên mỗi lần khách được sửa hồ sơ bên KV là Kengi ghi đè 0 lên nợ thật
 * (bắt quả tang 18/08/2026, HUTI: 7 khách về 0 đúng mili-giây webhook; gốc của
 * 39 khách / 857,7tr giấu nợ). Bên gọi: null → KHÔNG đụng debt/payable.
 */
export function docCongNoKV(kv: any): number | null {
    const raw = kv?.debt ?? kv?.data?.debt
    if (raw === undefined || raw === null || raw === '') return null
    const n = Number(raw)
    return Number.isFinite(n) ? n : null
}

/** Đập nhịp mỗi 25 bản ghi — đủ dày để thấy tiến độ, đủ thưa để không nghẽn DB. */
function beat(opts: SyncOptions, c: SyncCounters) {
    if (opts.onProgress && c.fetched % 25 === 0) opts.onProgress(c)
}

/**
 * Lấy MỘT số điện thoại dùng được từ ô liên hệ của KiotViet.
 *
 * Ô đó là văn bản tự do, khách hay nhập 2 số: "02563 847 745 - 0903 596 729".
 * Bóc thô kiểu bỏ hết ký tự không phải số sẽ dán chúng lại thành chuỗi 21 chữ
 * số vô nghĩa, gọi không được mà đối chiếu trùng khách cũng hỏng (đo 06/08/2026).
 * Ở đây tách theo dấu phân cách rồi lấy số ĐẦU TIÊN có độ dài hợp lệ.
 */
export function firstPhone(raw: any): string {
    const s = String(raw || '').trim()
    if (!s) return ''
    const parts = s.split(/[^\d+]{2,}|[,;/|]|\s-\s|–|—/).map(p => p.replace(/[^\d+]/g, '')).filter(Boolean)
    for (const p of parts) {
        const digits = p.replace(/\D/g, '')
        if (digits.length >= 8 && digits.length <= 12) return p
    }
    // Không tách được: chỉ nhận khi cả chuỗi đã là một số hợp lệ, còn lại bỏ
    const all = s.replace(/[^\d+]/g, '')
    const d = all.replace(/\D/g, '')
    return d.length >= 8 && d.length <= 12 ? all : ''
}

// ─── Bản đồ id KiotViet ↔ id Kengi ──────────────────────────────────────────

/**
 * id Kengi đã nối với một id KiotViet; chưa nối ⇒ null. LỖI ĐỌC NÉM RA (14/11/2026).
 *
 * Bản cũ `.catch(() => null)` biến "đọc hỏng" thành "chưa nối" — mà CSDL prod chập chờn thật (nhật ký HUTI 09/10–12/11:
 * "Transaction not found", "Can't reach database server", "Timed out fetching a new connection", pool 1). Hệ quả không tự lành:
 * hoá đơn tạo KHÔNG gắn khách, phiếu nhập KHÔNG gắn NCC (nhánh "đã có" không bao giờ gắn lại); sổ quỹ tưởng phiếu thu của hoá
 * đơn là phiếu lạ ⇒ ghi tiền lần hai; hàng / khách / NCC tưởng chưa nối ⇒ tạo BẢN SAO rồi nối bảng mã sang bản sao.
 * Mọi chỗ gọi đều nằm trong try/catch của TỪNG chứng từ ⇒ chứng từ đó hỏng, có ghi lý do, lượt sau làm lại.
 */
async function findMap(sp: any, entity: string, kvId: string | number): Promise<string | null> {
    const row = await sp.kiotVietMap.findUnique({
        where: { entity_kvId: { entity, kvId: String(kvId) } },
        select: { localId: true },
    })
    return row?.localId || null
}

/** Bản nối đang được một lượt khác GIÀNH mà quá hạn này chưa ghi xong ⇒ coi như lượt đó đã chết. */
const HAN_GIU_MAP_MS = 10 * 60_000

/**
 * GIÀNH QUYỀN GHI một chứng từ KiotViet TRƯỚC khi tạo bản ghi (23/10/2026).
 *
 * `findMap` rồi mới tạo là kiểm-rồi-làm: hai lượt chạy cùng lúc (webhook khách + nhịp 2 giờ +
 * lượt đêm, trên 2–3 bản Cloud Run, prod KHÔNG có Redis để khoá) cùng thấy "chưa có" và cùng tạo
 * ⇒ một phiếu thu thành hai dòng trả nợ. Khoá duy nhất (entity, kvId) của bảng nối thì chỉ cho
 * MỘT lượt tạo được dòng giữ chỗ (localId rỗng); lượt kia nhận P2002 và bỏ qua.
 * Dòng giữ chỗ quá HAN_GIU_MAP_MS mà vẫn rỗng = lượt kia chết giữa chừng ⇒ được giành lại, không
 * để phiếu kẹt vĩnh viễn. Lỗi đọc/ghi khác NÉM ra — đây là chốt chống trùng, không được nuốt.
 */
async function giuMap(sp: any, entity: string, kvId: string): Promise<boolean> {
    try {
        await sp.kiotVietMap.create({ data: { entity, kvId, kvCode: kvId, localId: '', syncedAt: new Date() } })
        return true
    } catch (e: any) {
        if (e?.code !== 'P2002') throw e
    }
    const r = await sp.kiotVietMap.updateMany({
        where: { entity, kvId, localId: '', syncedAt: { lt: new Date(Date.now() - HAN_GIU_MAP_MS) } },
        data: { syncedAt: new Date() },
    })
    return r.count === 1
}

/** Trả lại chỗ đã giành khi tạo bản ghi hỏng — lượt sau còn làm lại được. */
async function nhaMap(sp: any, entity: string, kvId: string): Promise<void> {
    await sp.kiotVietMap.deleteMany({ where: { entity, kvId, localId: '' } })
}

/* ─── PHIẾU THU KHÁCH: PHẦN TRÊN HOÁ ĐƠN + PHẦN TRẢ NỢ RIÊNG = SỐ KIOTVIET GHI (18/11/2026) ─────────────────
 * KiotViet chia một phiếu TT… vào nhiều hoá đơn còn nợ. Kengi giữ mỗi phần là một Payment trên hoá đơn đó; phần
 * nào KHÔNG gắn được (hoá đơn KiotViet "Đang xử lý" — Kengi không nhập; hoá đơn chưa được hỏi lại) là DebtEntry
 * "Trả nợ — phiếu thu … (KiotViet)" mang ĐÚNG PHẦN DƯ. Trước bản này hai đường coi "có MỘT mẩu" là "đủ":
 *   - syncCashflow bỏ cả phiếu khi đã có mẩu ⇒ phần dư không ghi ở đâu (đo 18/11/2026: phiếu chia 5 hoá đơn, một
 *     hoá đơn KiotViet "Đang xử lý" cả năm ⇒ Kengi thiếu đúng phần đó, Dòng Tiền hiện ~90% phiếu);
 *   - nhánh dựng lại phiếu thu của syncInvoices XOÁ CẢ dòng trả nợ riêng khi một mẩu gắn lên hoá đơn ⇒ phiếu chia
 *     6 hoá đơn chỉ còn 2 mẩu (~10%), 4 hoá đơn cũ còn lại không ai hỏi nữa vì phiếu đã "có mặt".
 * Luật nay: dòng trả nợ riêng = số KiotViet − Σ mẩu trên hoá đơn Kengi CÒN HIỆU LỰC; mẩu gắn thêm thì trừ dòng đó
 * đúng phần tăng, đủ mới xoá. Bản nối debtPayment mà dòng đã bị xoá có chủ đích (khoá sổ trước 01/01/2026 —
 * admin.ts, phiếu gộp vào dư nợ đầu kỳ) = ĐỦ, không đụng. */

/** Σ phần từng phiếu đang nằm trên hoá đơn Kengi CÒN HIỆU LỰC (khớp Dòng Tiền + Lịch sử công nợ: bỏ hoá đơn
 *  'voided', bỏ dòng 'credit'). Chạy thử: hoá đơn lượt này sẽ dựng lại thì lấy theo KiotViet (opts.manhTrongLuot).
 *  Lỗi đọc NÉM ra — đây là chốt quyết định ghi bao nhiêu tiền. */
export async function tienPhieuTrenHoaDon(sp: any, opts: SyncOptions, ma: string[]): Promise<Map<string, number>> {
    const kq = new Map<string, number>()
    const ds = [...new Set(ma.filter(Boolean).map(String))]
    if (!ds.length) return kq
    const trongLuot = opts.apply ? null : (opts.manhTrongLuot ?? null)
    for (let i = 0; i < ds.length; i += 500) {
        const lo = ds.slice(i, i + 500)
        const dong: any[] = await sp.payment.findMany({ where: { reference: { in: lo } }, select: { reference: true, amount: true, type: true, transactionId: true } })
        const ids = [...new Set(dong.map((d: any) => String(d.transactionId)))]
        const hd: any[] = ids.length ? await sp.transaction.findMany({ where: { id: { in: ids } }, select: { id: true, status: true, receiptNumber: true } }) : []
        const theoId = new Map<string, any>(hd.map((h: any) => [String(h.id), h]))
        for (const d of dong) {
            const h = theoId.get(String(d.transactionId))
            const tien = Number(d.amount) || 0
            if (!h || h.status === 'voided' || d.type === 'credit' || tien <= 0) continue
            if (trongLuot?.has(String(h.receiptNumber))) continue   // lấy theo KiotViet ở dưới
            kq.set(String(d.reference), (kq.get(String(d.reference)) || 0) + tien)
        }
    }
    if (trongLuot) {
        const can = new Set(ds)
        for (const m of trongLuot.values()) for (const [maPhieu, tien] of m) {
            if (can.has(maPhieu)) kq.set(maPhieu, (kq.get(maPhieu) || 0) + tien)
        }
    }
    return kq
}

/** Dòng trả nợ riêng (qua bản nối debtPayment) của từng mã. 'giu' = lượt khác đang giành chỗ;
 *  amount null = bản nối còn mà dòng đã xoá (khoá sổ có chủ đích) ⇒ coi là ĐỦ, không đụng. */
type DongTraNoRieng = { id: string; amount: number | null } | 'giu'
async function docDongTraNoRieng(sp: any, ma: string[]): Promise<Map<string, DongTraNoRieng>> {
    const kq = new Map<string, DongTraNoRieng>()
    const ds = [...new Set(ma.filter(Boolean).map(String))]
    for (let i = 0; i < ds.length; i += 500) {
        const lo = ds.slice(i, i + 500)
        const noi: any[] = await sp.kiotVietMap.findMany({ where: { entity: 'debtPayment', kvId: { in: lo } }, select: { kvId: true, localId: true } })
        const ids = noi.filter((r: any) => r.localId).map((r: any) => String(r.localId))
        const dong: any[] = ids.length ? await sp.debtEntry.findMany({ where: { id: { in: ids } }, select: { id: true, amount: true } }) : []
        const theoId = new Map<string, any>(dong.map((d: any) => [String(d.id), d]))
        for (const r of noi) {
            if (!r.localId) { kq.set(String(r.kvId), 'giu'); continue }
            const d = theoId.get(String(r.localId))
            kq.set(String(r.kvId), { id: String(r.localId), amount: d ? Number(d.amount) || 0 : null })
        }
    }
    return kq
}

/** Phần mỗi mã phiếu TĂNG THÊM trên một hoá đơn khi dựng lại phiếu thu (mới − cũ, chỉ dòng có mã, bỏ 'credit'). */
function phanTangThem(cu: any[], moi: any[]): Map<string, number> {
    const cong = (ds: any[], dau: number, m: Map<string, number>) => {
        for (const p of ds) {
            if (!p?.reference || p?.type === 'credit') continue
            const k = String(p.reference)
            m.set(k, (m.get(k) || 0) + dau * (Number(p.amount) || 0))
        }
        return m
    }
    return cong(cu, -1, cong(moi, 1, new Map()))
}

/** Mẩu vừa gắn thêm lên hoá đơn ⇒ trừ đúng phần đó khỏi dòng trả nợ riêng của mã; còn ≤ 1đ thì xoá dòng + bản nối.
 *  Dùng updateMany/deleteMany để chạy được trong giao dịch dựng lại phiếu thu (dòng đã khoá sổ ⇒ count 0, giữ nguyên). */
async function truDongTraNoRieng(db: any, tang: Map<string, number>): Promise<void> {
    for (const [ma, them] of tang) {
        if (!(them > 0.5)) continue
        const noi = await db.kiotVietMap.findUnique({ where: { entity_kvId: { entity: 'debtPayment', kvId: ma } }, select: { localId: true } })
        if (!noi?.localId) continue
        const r = await db.debtEntry.updateMany({ where: { id: noi.localId }, data: { amount: { decrement: them } } })
        if (!r?.count) continue
        const con = await db.debtEntry.findUnique({ where: { id: noi.localId }, select: { amount: true } })
        if (con && Number(con.amount) > 1) continue
        await db.debtEntry.deleteMany({ where: { id: noi.localId } })
        await db.kiotVietMap.deleteMany({ where: { entity: 'debtPayment', kvId: ma, localId: noi.localId } })
    }
}

/** Chạy thử: nhớ phần phiếu thu hoá đơn này SẼ mang (xem SyncOptions.manhTrongLuot). */
function nhoManhChayThu(opts: SyncOptions, soHoaDon: string, kvPayments: any[]): void {
    if (opts.apply) return
    if (!opts.manhTrongLuot) opts.manhTrongLuot = new Map()
    const m = new Map<string, number>()
    for (const p of kvPayments) {
        const tien = Number(p?.amount) || 0
        if (!p?.code || Number(p?.status) === 1 || tien <= 0) continue
        m.set(String(p.code), (m.get(String(p.code)) || 0) + tien)
    }
    opts.manhTrongLuot.set(soHoaDon, m)
}

/**
 * LÀM TƯƠI SỐ DƯ MỘT KHÁCH TỪ KIOTVIET.
 *
 * Đây là cách duy nhất giữ Customer.debt đúng theo thời gian thực mà không
 * drift: chứng từ về (hoá đơn/thu nợ) thì hỏi thẳng KV "khách này giờ nợ
 * bao nhiêu" — KHÔNG tự cộng trừ (đã trả giá 12/08/2026: lịch sử Kengi
 * thiếu hoá đơn cũ nên cộng trừ theo chứng từ ăn dần công nợ về 0).
 * KV lỗi thì giữ số cũ, không đoán.
 */
/** Key KiotViet nào đã từng trả `debt` cho một khách trong tiến trình này — bằng chứng key có quyền xem
 *  công nợ. Có nó thì bản ghi khách BỎ TRỐNG debt được hiểu là 0 (KV bỏ khoá khi = 0, đo 18/08/2026), để
 *  khách trả hết không bị treo nợ cũ mãi; chưa có thì giữ số cũ (không đoán). */
const keyDaThayDebt = new Set<string>()

export async function lamTuoiNoKhach(sp: any, opts: SyncOptions, kvCustomerId: any) {
    const key = String(kvCustomerId || '')
    if (!key || !opts.creds || !opts.apply) return
    if (!opts.daTuoiNo) opts.daTuoiNo = new Set()
    if (opts.daTuoiNo.has(key)) return
    opts.daTuoiNo.add(key)
    try {
        /* Thử lại MỘT lần sau 600ms: KiotViet hay hụt một nhịp; hụt là khách kẹt số cũ
         * cho tới chứng từ kế tiếp — mà khách ít mua thì "kế tiếp" là hàng tuần. */
        let kvCus: any
        try { kvCus = await KV.customerById(opts.creds, key) }
        catch (e1) { await new Promise(r => setTimeout(r, 600)); kvCus = await KV.customerById(opts.creds, key) }
        let debt = docCongNoKV(kvCus)
        const keyId = String(opts.creds?.clientId || opts.creds?.retailer || '')
        if (debt !== null) keyDaThayDebt.add(keyId)
        const localId = await findMap(sp, 'customer', key)
        if (!localId) return
        if (debt === null && kvCus && typeof kvCus === 'object' && kvCus.id !== undefined && keyDaThayDebt.has(keyId)) {
            // Bản ghi khách thật, key có quyền thấy debt, mà bỏ trống ⇒ KV nói 0 (khách đã trả hết).
            // Bảo hiểm: nếu sổ Kengi đang ≠ 0 thì hỏi KV LẦN HAI — bỏ trống thoáng qua không được phép xoá nợ thật.
            const hienTai = await sp.customer.findUnique({ where: { id: localId }, select: { debt: true } }).catch(() => null)
            if (!hienTai) return   // đọc sổ hỏng ≠ sổ đang 0 — giữ nguyên, không ghi 0 (rà soát 19/08)
            if (Math.round(Number(hienTai.debt) || 0) !== 0) {
                await new Promise(r => setTimeout(r, 600))
                const kv2 = await KV.customerById(opts.creds, key).catch(() => null)
                const d2 = docCongNoKV(kv2)
                if (d2 !== null) debt = d2
                else if (kv2 && typeof kv2 === 'object' && kv2.id !== undefined) debt = 0   // hai lần đều trống → 0
                else return   // lần hai lỗi/không phải khách → giữ số cũ, không đoán
            } else debt = 0
        }
        if (debt === null) return   // KV bỏ trống mà chưa có bằng chứng key thấy debt = không biết, giữ số cũ
        /* KHÔNG nuốt lỗi ở lệnh GHI này (21/08/2026): `.catch(() => {})` cũ khiến `catch` bên dưới
         * KHÔNG BAO GIỜ chạy, tức là **chống lại đúng ý định ghi trong chú thích của chính nó**
         * ("giữ số cũ — nhưng PHẢI ĐỂ DẤU VẾT"). Ghi nợ hỏng thì lặng thinh, khách kẹt số cũ mà
         * không một dòng log — đúng ca Phúc Hải mô tả ngay dưới. Nay để ném, `catch` ghi cảnh báo. */
        await sp.customer.update({ where: { id: localId }, data: { debt } })
    } catch (e: any) {
        /* Giữ số cũ — nhưng PHẢI ĐỂ DẤU VẾT. Bản đầu nuốt im lặng: Phúc Hải (HUTI, HN73)
         * kẹt 0 trong khi KiotViet nói 220 triệu, không một dòng log nào để lần
         * (phát hiện 18/08/2026 nhờ hỏi thẳng KiotViet qua /admin/kiotviet-no-khach). */
        console.warn(`[KiotViet] làm tươi nợ khách kvId=${key} thất bại — giữ số cũ: ${String(e?.message || e).slice(0, 160)}`)
    }
}

/**
 * Hoá đơn đồng bộ về xong → TỰ GẮN phiếu sửa chữa ĐÃ XONG của đúng khách đó
 * (bán bên KiotViet là luồng chính của cửa hàng nối KV — khách lấy máy sửa
 * xong, nhân viên lên đơn bên KV, không đi qua POS Kengi; báo 13/08/2026).
 *
 * Chỉ khớp theo DẤU VẾT CHẮC: customerId đã nối hoặc SĐT trùng (so số trần).
 * KHÔNG so tên — đồng bộ chạy hàng loạt không có người nhìn, trùng tên là
 * gắn nhầm hồ sơ tiền nong. Các rào còn lại:
 *   - đơn cũ quá 7 ngày (re-import lịch sử) không gắn
 *   - phiếu xong SAU ngày đơn quá 1 ngày không gắn (không phải đơn trả máy này)
 *   - phiếu đổi-mới đang giữ kho (replacedStockAt) để luồng tay xử — tự flip
 *     'returned' ở đây sẽ nhảy cóc bước xuất kho máy mới
 * Ghi MỘT lần (transactionId đã có thì thôi), lỗi nuốt tại chỗ — gắn hụt
 * không được phá đợt đồng bộ.
 */
async function ganPhieuSuaChuaKhiSync(sp: any, opts: SyncOptions, localCustomerId: any, txId: string, code: string, ngayDon: Date) {
    /* 11/11/2026 — hoá đơn này là bản RA LẠI (HD….01, .02…) của một hoá đơn đã huỷ ⇒ phiếu sửa chữa đang gắn bản đã huỷ chuyển
     * sang bản này (lib/chuyenPhieuSuaDonMoi.ts). Chạy TRƯỚC các rào bên dưới: chuyển là sửa một liên kết đã có, không phải gắn
     * mới — không lệ thuộc tuổi đơn hay có mã khách. Lỗi nuốt tại chỗ như phần gắn: gắn hụt không được phá đợt đồng bộ. */
    if (opts.apply && txId) await chuyenPhieuSuaSangDonMoi(sp, { txId, apply: true }).catch(() => { })
    if (!opts.apply || !localCustomerId || !txId) return
    try {
        const ngay = ngayDon && !isNaN(ngayDon.getTime()) ? ngayDon.getTime() : Date.now()
        if (Date.now() - ngay > 7 * 864e5) return
        const kh = await sp.customer.findUnique({ where: { id: String(localCustomerId) }, select: { phone: true } }).catch(() => null)
        const soDT = String(kh?.phone || '').replace(/\D/g, '')
        const phieux: any[] = await sp.repair.findMany({
            where: { status: 'done', transactionId: null, replacedStockAt: null },
            take: 50,
        }).catch(() => [])
        for (const p of phieux) {
            const khopId = p.customerId && String(p.customerId) === String(localCustomerId)
            const khopSDT = soDT.length >= 8 && String(p.customerPhone || '').replace(/\D/g, '') === soDT
            if (!khopId && !khopSDT) continue
            if (p.completedDate && new Date(p.completedDate).getTime() > ngay + 864e5) continue
            await sp.repair.update({
                where: { id: p.id },
                data: { status: 'returned', transactionId: txId, soldReceiptNumber: code },
            }).catch(() => { })
        }
    } catch { /* không phá đồng bộ */ }
}

async function saveMap(sp: any, entity: string, kvId: string | number, kvCode: string | null, localId: string) {
    await sp.kiotVietMap.upsert({
        where: { entity_kvId: { entity, kvId: String(kvId) } },
        create: { entity, kvId: String(kvId), kvCode: kvCode || null, localId, syncedAt: new Date() },
        update: { localId, kvCode: kvCode || null, syncedAt: new Date() },
    }).catch(() => { /* bảng map hỏng không được giết cả đợt đồng bộ */ })
}

// ─── Danh mục ───────────────────────────────────────────────────────────────

/**
 * Id giả dùng trong CHẠY THỬ khi nhóm hàng chưa tồn tại.
 *
 * Chạy thử không được tạo nhóm thật, nhưng cũng KHÔNG được báo lỗi: lần chạy
 * thật sẽ tạo nhóm đó và sản phẩm vào bình thường. Trước đây trả null ở đây làm
 * cửa hàng chưa có nhóm hàng nào bị báo lỗi 100% sản phẩm khi chạy thử — nhìn
 * như hỏng nặng trong khi thực ra chạy thật là chạy được (dính 06/08/2026).
 * Chỉ xuất hiện khi apply=false nên không bao giờ chạm tới DB.
 */
const DRYRUN_CATEGORY = '__CHAY_THU_SE_TAO_NHOM__'

/** Id của nhóm tạm "Chưa phân loại" (do luồng nhập liệu khác tạo). null nếu chưa có.
 *  Tra một lần rồi nhớ trong cache — vòng lặp hàng hoá chạy hàng nghìn lượt, pool prod = 1. */
async function idNhomTam(sp: any, cache: Map<string, string>): Promise<string | null> {
    const dem = '#nhomtam'
    if (cache.has(dem)) return cache.get(dem) || null
    const c = await sp.category
        .findFirst({ where: { name: { equals: 'Chưa phân loại', mode: 'insensitive' } }, select: { id: true } })
        .catch(() => null)
    cache.set(dem, c?.id || '')
    return c?.id || null
}

/**
 * Lấy/tạo Category cho một mặt hàng KiotViet. Có bộ nhớ đệm trong một đợt đồng bộ.
 *
 * THỨ TỰ TRA CÓ Ý NGHĨA — **mã KiotViet trước, TÊN sau**:
 *
 * KiotViet để danh mục **3 cấp**, mà bản trước chỉ đọc `categoryName` (một chuỗi phẳng) nên
 * cây bị ép về 1 cấp. Nay `dongBoCayDanhMuc()` dựng lại cây và ghi ánh xạ `KiotVietMap`
 * (`entity='category'`), nên tra theo **`categoryId`** là bám đúng nhánh lá — kể cả khi hai
 * nhánh khác nhau có cùng tên lá ("Bình 12kg" nằm dưới cả "Gas" lẫn "Vỏ bình" chẳng hạn).
 * Tra theo tên chỉ còn là đường lùi cho cửa hàng chưa chạy đồng bộ danh mục.
 */
async function resolveCategory(
    sp: any, name: string | undefined, fallbackId: string | null | undefined,
    cache: Map<string, string>, apply: boolean, kvCategoryId?: any,
): Promise<string | null> {
    /* ĐỌC HỎNG ≠ KHÔNG CÓ. Ba câu tra dưới đây từng `.catch(() => null)`: CSDL chập chờn (P1001 "Can't reach
     * database server", engine chưa nối lúc máy chủ vừa khởi động) thì "không thấy" ⇒ rơi xuống TẠO MỚI ⇒ đẻ
     * danh mục gốc trùng tên, không ánh xạ (đo HUTI 28/10/2026: 27 nhóm như vậy, toàn sinh đúng lúc hộp thư
     * webhook chạy giữa cơn lỗi CSDL). Nay để lỗi lan ra: syncProducts ghi lỗi cho đúng mã hàng đó, hộp thư
     * webhook / lượt đêm chạy lại — KHÔNG tạo danh mục khi chưa tra được. (scripts/check-kv-doc-hong-khong-tao.ts) */
    // 1) Theo mã KiotViet — chắc chắn nhất, phân biệt được lá trùng tên khác nhánh
    const kvId = String(kvCategoryId ?? '').trim()
    if (kvId) {
        const dem = `#kv:${kvId}`
        if (cache.has(dem)) return cache.get(dem)!
        const anhXa = await sp.kiotVietMap.findUnique({
            where: { entity_kvId: { entity: 'category', kvId } },
            select: { localId: true },
        })
        if (anhXa?.localId) {
            const con = await sp.category.findUnique({ where: { id: anhXa.localId }, select: { id: true } })
            if (con) { cache.set(dem, con.id); return con.id }   // ánh xạ có thể trỏ danh mục đã xoá
        }
    }

    // 2) Đường lùi: theo tên (hành vi cũ, giữ nguyên cho cửa hàng chưa đồng bộ cây danh mục)
    const key = (name || '').trim() || 'Nhập từ KiotViet'
    if (cache.has(key)) return cache.get(key)!

    const found = await sp.category.findFirst({ where: { name: key }, select: { id: true } })
    if (found) { cache.set(key, found.id); return found.id }

    // Chưa có nhóm này: chạy thật thì tạo, chạy thử thì coi như sẽ tạo được
    if (!apply) return fallbackId || DRYRUN_CATEGORY

    const created = await sp.category.create({ data: { name: key, description: 'Đồng bộ từ KiotViet' } })
        .catch(() => null)
    if (created) { cache.set(key, created.id); return created.id }
    return fallbackId || null
}

/**
 * Lấy/tạo Thương hiệu theo `tradeMarkName` của KiotViet.
 *
 * KiotViet LƯỢC BỎ trường khi hàng không gắn thương hiệu, nên đừng kết luận
 * "API không trả" chỉ vì xem trúng vài mã trống. Product.brandId cho phép rỗng
 * nên không tìm thấy thì để trống — không phải lỗi.
 */
async function resolveBrand(
    sp: any, name: string | undefined, cache: Map<string, string | null>, apply: boolean,
): Promise<string | null> {
    const key = String(name || '').trim()
    if (!key) return null
    if (cache.has(key)) return cache.get(key)!

    // Đọc hỏng thì để lỗi lan ra, KHÔNG tạo thương hiệu trùng (cùng lý do với resolveCategory ở trên)
    const found = await sp.brand.findFirst({ where: { name: key }, select: { id: true } })
    if (found) { cache.set(key, found.id); return found.id }

    if (!apply) { cache.set(key, null); return null }   // chạy thử không tạo thật
    const created = await sp.brand.create({ data: { name: key, description: 'Đồng bộ từ KiotViet' } })
        .catch(() => null)
    cache.set(key, created?.id || null)
    return created?.id || null
}

// ─── HÀNG HOÁ ───────────────────────────────────────────────────────────────

/**
 * KiotViet `code` chính là SKU nghiệp vụ → ánh xạ thẳng sang Product.sku.
 * Thứ tự dò: bảng map (chắc nhất) → sku → barcode. Không tìm thấy thì tạo mới.
 */
export async function syncProducts(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    const catCache = new Map<string, string>()
    const brandCache = new Map<string, string | null>()

    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            const name = String(kv?.name || '').trim()
            if (!kvId || !code || !name) { c.skipped++; continue }

            // Dịch vụ / combo của KiotViet: productType 1=combo, 2=hàng thường, 3=dịch vụ
            const productType = Number(kv?.productType) === 3 ? 'service' : 'goods'

            /* ĐỌC HỎNG ≠ CHƯA CÓ (14/11/2026). Ba câu tra này từng `.catch(() => null)` ⇒ CSDL chập một nhịp là "chưa có" ⇒ TẠO
             * hàng mới: hàng nối qua bảng mã mà SKU bên Kengi đã khác thì không vấp khoá SKU ⇒ ra BẢN SAO, rồi saveMap nối bảng mã
             * sang bản sao. Lượt kéo mã thiếu của hoá đơn / phiếu nhập (keoMaThieu) đi đúng đường này. Nay lỗi lan ra: mã đó ghi
             * lỗi, lượt sau làm lại (scripts/check-kv-chua-du-ma-khong-tao.ts). */
            let localId = await findMap(sp, 'product', kvId)
            let existing = localId
                ? await sp.product.findUnique({ where: { id: localId } })
                : null
            if (!existing) {
                existing = await sp.product.findUnique({ where: { sku: code } })
            }
            if (!existing && kv?.barCode) {
                existing = await sp.product.findFirst({ where: { barcode: String(kv.barCode) } })
            }

            // Tồn: cộng onHand của các chi nhánh được chọn (không chọn = cộng hết)
            const invs: any[] = Array.isArray(kv?.inventories) ? kv.inventories : []
            const picked = opts.branchIds?.length
                ? invs.filter(i => opts.branchIds!.includes(Number(i?.branchId)))
                : invs
            const onHand = Math.round(picked.reduce((s, i) => s + (Number(i?.onHand) || 0), 0))

            const price = Number(kv?.basePrice) || 0
            /**
             * GIÁ VỐN NẰM TRONG `inventories`, KHÔNG Ở CẤP SẢN PHẨM.
             *
             * Đo trên dữ liệu thật (HUTI 08/08/2026): `cost`/`costPrice` ở cấp
             * sản phẩm luôn null, còn `inventories[i].cost` mới có số thật
             * (NA105 → 3.720). Đọc sai chỗ nên mọi mặt hàng nhập vào đều giá
             * vốn 0 — hỏng luôn lãi gộp và giá trị tồn kho.
             *
             * Nhiều chi nhánh thì lấy giá vốn của chi nhánh có tồn (giá vốn
             * bình quân chỉ có nghĩa khi còn hàng); không chi nhánh nào có tồn
             * thì lấy giá vốn khác 0 đầu tiên.
             */
            const cost = (() => {
                const coTon = picked.find(i => (Number(i?.onHand) || 0) > 0 && (Number(i?.cost) || 0) > 0)
                if (coTon) return Number(coTon.cost)
                const batKy = picked.find(i => (Number(i?.cost) || 0) > 0)
                if (batKy) return Number(batKy.cost)
                return Number(kv?.cost ?? kv?.costPrice) || 0
            })()
            const brandName = String(kv?.tradeMarkName || '').trim()

            if (existing) {
                if (opts.chiTaoMoi) {
                    // Lượt "mã hàng mới": hàng đã có thì để nguyên tuyệt đối; chạy thật thì chỉ nối mã cho chắc
                    c.skipped++
                    if (opts.apply) await saveMap(sp, 'product', kvId, code, existing.id)
                    continue
                }
                const data: any = {}
                if (opts.overwriteNames && name && name !== existing.name) data.name = name
                if (opts.overwritePrices) {
                    if (price > 0 && price !== existing.sellingPrice) data.sellingPrice = price
                    if (cost > 0 && cost !== existing.costPrice) data.costPrice = cost
                } else {
                    // Không ghi đè: chỉ ĐIỀN CHỖ TRỐNG
                    if (!existing.sellingPrice && price > 0) data.sellingPrice = price
                    if (!existing.costPrice && cost > 0) data.costPrice = cost
                }
                if (!existing.barcode && kv?.barCode) data.barcode = String(kv.barCode)
                // Thương hiệu: điền khi hàng bên Kengi đang trống. Không ghi đè
                // trừ khi người dùng bật, vì cửa hàng có thể đã tự gán khác.
                if (brandName && (!existing.brandId || opts.overwriteNames)) {
                    const bId = await resolveBrand(sp, brandName, brandCache, opts.apply)
                    if (bId && bId !== existing.brandId) data.brandId = bId
                }

                /* DANH MỤC — nhánh CẬP NHẬT trước đây KHÔNG hề gán, chỉ nhánh tạo mới có.
                 * Hệ quả: hàng đã có sẵn trong Kengi thì đồng bộ bao nhiêu lần cũng vẫn
                 * "Chưa phân loại". Đo HUTI 22/08/2026: 431 sản phẩm chưa phân loại,
                 * chiếm 88% doanh thu — báo cáo theo nhóm hàng gần như vô dụng.
                 *
                 * CHỈ ĐIỀN KHI TRỐNG, hoặc khi đang nằm ở nhóm tạm "Chưa phân loại"
                 * (nhóm đó là chỗ đổ khi chưa biết xếp đâu, KHÔNG phải cách xếp của người
                 * dùng). Cách xếp thật của người dùng thì không đụng vào. */
                if (!existing.categoryId || existing.categoryId === (await idNhomTam(sp, catCache))) {
                    const cId = await resolveCategory(
                        sp, kv?.categoryName, opts.defaultCategoryId, catCache, opts.apply, kv?.categoryId,
                    )
                    if (cId && cId !== existing.categoryId && cId !== DRYRUN_CATEGORY) data.categoryId = cId
                }

                // Thiếu ≠ 0 (cùng bài công nợ 18/08/2026): bản ghi KHÔNG mang `inventories` thì
                // onHand=0 chỉ là "không biết" — không được coi là hết hàng mà ghi đè tồn.
                const coTonKho = Array.isArray(kv?.inventories)
                const stockChanged = coTonKho && opts.overwriteStock && onHand !== existing.stock

                if (!Object.keys(data).length && !stockChanged) {
                    c.skipped++
                    await saveMap(sp, 'product', kvId, code, existing.id)
                    continue
                }

                if (opts.apply) {
                    if (Object.keys(data).length) {
                        await sp.product.update({ where: { id: existing.id }, data })
                    }
                    if (stockChanged) {
                        await applyStock(sp, existing, onHand, opts, `KiotViet đồng bộ tồn (mã ${code})`)
                    }
                    await saveMap(sp, 'product', kvId, code, existing.id)
                }
                c.updated++
                noteSample(c, { sku: code, name, hanhDong: 'cập nhật', truong: Object.keys(data), tonCu: existing.stock, tonMoi: stockChanged ? onHand : existing.stock })
            } else {
                const categoryId = await resolveCategory(sp, kv?.categoryName, opts.defaultCategoryId, catCache, opts.apply, kv?.categoryId)
                if (!categoryId) {
                    noteError(c, `Mã ${code}: chưa có nhóm hàng mặc định để gán`)
                    continue
                }

                const brandId = await resolveBrand(sp, brandName, brandCache, opts.apply)
                if (opts.apply) {
                    const created = await sp.product.create({
                        data: {
                            name,
                            sku: code,
                            barcode: kv?.barCode ? String(kv.barCode) : null,
                            categoryId,
                            brandId,
                            productType,
                            sellingPrice: price,
                            costPrice: cost,
                            stock: 0,          // đặt qua applyStock để giữ bất biến kho
                            baseUnit: String(kv?.unit || 'cái').slice(0, 50),
                            // Hàng NGỪNG KINH DOANH vẫn phải nhập: hoá đơn cũ
                            // tham chiếu tới nó, bỏ đi là mất dòng hàng. Kengi
                            // chưa có cờ ngừng bán nên ghi vào mô tả để nhìn ra.
                            description: [
                                kv?.isActive === false ? '[NGỪNG KINH DOANH bên KiotViet]' : '',
                                kv?.description ? String(kv.description) : '',
                            ].filter(Boolean).join(' ').slice(0, 1000) || null,
                        },
                    })
                    if (onHand > 0) {
                        await applyStock(sp, { ...created, stock: 0 }, onHand, opts, `KiotViet nhập tồn ban đầu (mã ${code})`)
                    }
                    await saveMap(sp, 'product', kvId, code, created.id)
                }
                c.created++
                noteSample(c, { sku: code, name, hanhDong: 'tạo mới', ton: onHand, gia: price, thuongHieu: brandName || '(không có)' })
            }
        } catch (e: any) {
            noteError(c, `Mã ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
}

/**
 * Đặt tồn cho một sản phẩm, GIỮ BẤT BIẾN Product.stock == tổng kho `main`.
 * Ghi cả WarehouseStock lẫn Product.stock trong một transaction, kèm thẻ kho.
 */
async function applyStock(sp: any, product: any, target: number, opts: SyncOptions, reason: string): Promise<void> {
    const whId = opts.defaultWarehouseId
    const delta = target - (Number(product.stock) || 0)
    if (!delta) return

    await sp.$transaction(async (tx: any) => {
        if (whId) {
            /* Tồn hiện tại đọc hỏng KHÔNG được coi là 0: newQty sẽ thành đúng `delta`, tức là
             * GHI ĐÈ tồn kho bằng một con số bịa. Trong transaction nên ném là an toàn — cả lượt
             * bị huỷ, tồn giữ nguyên (20/08/2026). */
            const cur = await tx.warehouseStock.findUnique({
                where: { warehouseId_productId: { warehouseId: whId, productId: product.id } },
                select: { quantity: true },
            })
            const newQty = (Number(cur?.quantity) || 0) + delta
            await tx.warehouseStock.upsert({
                where: { warehouseId_productId: { warehouseId: whId, productId: product.id } },
                create: {
                    warehouseId: whId, productId: product.id,
                    productName: product.name, productSku: product.sku,
                    quantity: newQty < 0 ? 0 : newQty,
                },
                update: { quantity: newQty < 0 ? 0 : newQty },
            })
        }
        await tx.product.update({ where: { id: product.id }, data: { stock: target < 0 ? 0 : target } })
        await tx.inventoryTransaction.create({
            data: {
                /**
                 * SỐ LƯỢNG CÓ DẤU — cả hệ thống quy ước vậy.
                 * Thẻ kho chia cột Nhập/Xuất theo DẤU của quantity (dương = nhập,
                 * âm = xuất), `runningBalance` và Tổng nhập/Tổng xuất cũng cộng
                 * theo dấu. Ghi Math.abs() thì dòng giảm tồn vẫn nhảy vào cột
                 * Nhập, tổng nhập phồng lên và tồn luỹ kế ra số âm vô nghĩa
                 * (đã thấy trên SHD4568 ngày 09/08/2026).
                 *
                 * `adjustment` là đúng bản chất: đây là điều chỉnh tồn cho khớp
                 * KiotViet, không phải nhập mua hay bán ra. Dùng đúng từ vựng
                 * của app ('in'/'out' không có trong các báo cáo lọc theo type).
                 */
                type: 'adjustment',
                productId: product.id,
                productName: product.name,
                productSku: product.sku,
                quantity: delta,
                reason,
                referenceType: 'kiotviet',
                userName: 'KiotViet Sync',
            },
        }).catch(() => { /* thẻ kho lỗi không được cuộn ngược cả tồn */ })
    })
}

// ─── KHÁCH HÀNG ─────────────────────────────────────────────────────────────

/** THÔNG TIN XUẤT HOÁ ĐƠN của khách KiotViet — ĐO 09/10/2026 trên 20 khách HUTI (đọc
 *  /api/kiotviet/peek): taxCode 11/20, type 0 cá nhân (14) / 1 công ty (6), organization =
 *  tên đơn vị, nameEInvoice / addressEInvoice / contactNumberEInvoice = tên / địa chỉ / SĐT
 *  in trên HĐ. administrativeAreaIdEInvoice là mã nội bộ KiotViet, không có bảng tra nên
 *  KHÔNG lấy; legalName luôn rỗng. Bên KV trống thì không có gì để ghi (thiếu ≠ xoá). */
export function hoaDonTuKV(kv: any): Record<string, string> {
    const s = (v: any) => String(v ?? '').trim()
    const ra: Record<string, string> = {}
    if (s(kv?.taxCode)) ra.taxCode = s(kv.taxCode).replace(/\s+/g, '').slice(0, 20)
    // Loại chỉ ghi khi có ý nghĩa cho hoá đơn — gắn 'personal' cho mọi khách lẻ là ghi thừa
    if (kv?.type === 1) ra.invoiceType = 'company'
    else if (kv?.type === 0 && ra.taxCode) ra.invoiceType = 'personal'
    if (s(kv?.organization)) ra.invoiceCompanyName = s(kv.organization).slice(0, 300)
    if (s(kv?.nameEInvoice)) ra.invoiceBuyerName = s(kv.nameEInvoice).slice(0, 300)
    if (s(kv?.addressEInvoice)) ra.invoiceAddress = s(kv.addressEInvoice).slice(0, 500)
    if (s(kv?.contactNumberEInvoice)) ra.invoicePhone = s(kv.contactNumberEInvoice).slice(0, 30)
    return ra
}

/** Trường hoá đơn nào được ghi: Kengi đang TRỐNG thì điền; đã có thì chỉ đè khi bật
 *  ghi đè (overwriteNames — cùng công tắc với tên, vì KiotViet là nơi gõ gốc). */
export function hoaDonCanGhi(existing: any, tuKV: Record<string, string>, ghiDe: boolean): Record<string, string> {
    const data: Record<string, string> = {}
    for (const [k, v] of Object.entries(tuKV)) {
        const cu = String(existing?.[k] ?? '').trim()
        if (!cu || (ghiDe && cu !== v)) data[k] = v
    }
    return data
}

/** ĐỔ BÙ thông tin xuất HĐ cho khách ĐÃ CÓ (09/10/2026). Đồng bộ thường chạy theo phần
 *  thay đổi nên khách cũ không sửa gì trên KV sẽ không bao giờ có MST. CHỈ ghi các cột
 *  hoá đơn — không đụng công nợ / tên / SĐT. `apply` false = chạy thử, chỉ đếm. */
export async function donHoaDonKhach(sp: any, items: any[], opts: { apply: boolean; ghiDe: boolean }) {
    const kq = { tongKV: items.length, coThongTinHD: 0, khongThayKhach: 0, daDu: 0, canGhi: 0, daGhi: 0, loi: 0, mau: [] as any[], mauLoi: [] as string[] }
    for (const kv of items) {
        const tuKV = hoaDonTuKV(kv)
        if (!Object.keys(tuKV).length) continue
        kq.coThongTinHD++
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            const phone = firstPhone(kv?.contactNumber)
            // Đọc hỏng ≠ không thấy khách (14/11/2026): lỗi đọc rơi xuống `kq.loi`, không đếm lẫn vào "không thấy khách".
            const localId = kvId ? await findMap(sp, 'customer', kvId) : null
            let kh = localId ? await sp.customer.findUnique({ where: { id: localId } }) : null
            if (!kh && code) kh = await sp.customer.findUnique({ where: { code } })
            if (!kh && phone) kh = await sp.customer.findFirst({ where: { phone } })
            if (!kh) { kq.khongThayKhach++; continue }
            const data = hoaDonCanGhi(kh, tuKV, opts.ghiDe)
            if (!Object.keys(data).length) { kq.daDu++; continue }
            kq.canGhi++
            if (kq.mau.length < 15) kq.mau.push({ ma: kh.code, truong: Object.keys(data) })
            if (opts.apply) {
                await sp.customer.update({ where: { id: kh.id }, data })
                kq.daGhi++
            }
        } catch (e: any) {
            kq.loi++
            if (kq.mauLoi.length < 10) kq.mauLoi.push(`${kv?.code || kv?.id}: ${String(e?.message || e).slice(0, 160)}`)
        }
    }
    return kq
}

export async function syncCustomers(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            const name = String(kv?.name || '').trim()
            if (!kvId || !name) { c.skipped++; continue }

            const phone = firstPhone(kv?.contactNumber)

            /* Đọc hỏng ≠ chưa có (14/11/2026): ba câu tra từng `.catch(() => null)` ⇒ CSDL chập một nhịp là TẠO khách mới — khách
             * đã nối theo SĐT / mã Kengi khác thì không vấp khoá mã ⇒ KHÁCH TRÙNG mang luôn công nợ KiotViet (tổng nợ đếm đôi).
             * Nay lỗi lan ra: khách đó ghi lỗi, lượt sau làm lại. */
            let localId = await findMap(sp, 'customer', kvId)
            let existing = localId
                ? await sp.customer.findUnique({ where: { id: localId } })
                : null
            if (!existing && code) {
                existing = await sp.customer.findUnique({ where: { code } })
            }
            // Trùng số điện thoại = cùng một người → gộp, KHÔNG đẻ khách trùng
            if (!existing && phone) {
                existing = await sp.customer.findFirst({ where: { phone } })
            }

            // CÔNG NỢ lấy từ KiotViet — hệ thống đang là nguồn gốc dữ liệu.
            // Chỉ ĐIỀN khi bên Kengi đang là 0 (chưa ai đụng tới), hoặc khi
            // người dùng bật ghi đè giá/công nợ. Đè bừa là xoá mất khoản thu nợ
            // mà cửa hàng đã ghi trên Kengi.
            //
            // ⛔ THỦ PHẠM GIẤU NỢ (bắt quả tang 18/08/2026, HUTI): payload webhook
            // customer.update KHÔNG mang Debt → bản cũ `Number(kv.debt) || 0` = 0 →
            // với overwritePrices bật là ghi đè 0 lên nợ thật. 7 khách vừa được đối
            // chiếu về đúng số lúc 08:56Z (HN06 96,6tr, HN01 64,1tr…) bị về 0 lại đúng
            // mili-giây các webhook 09:12–09:19Z (updatedAt ↔ log). Đây cũng là gốc
            // của 39 khách / 857,7tr "Kengi giấu nợ" đo buổi sáng — không phải
            // lamTuoiNoKhach hụt nhịp như đoán ban đầu.
            // Luật mới: KHÔNG có debt hữu hạn trong bản ghi → KHÔNG đụng debt (thiếu
            // ≠ 0). Có creds (đường webhook) thì hỏi lại KV số dư thật ngay sau.
            const noKV = opts.tuWebhook ? null : docCongNoKV(kv)   // webhook: không tin debt trong payload
            const coDebt = noKV !== null
            const kvDebt = noKV ?? 0

            if (existing) {
                const data: any = {}
                if (opts.overwriteNames && name !== existing.name) data.name = name
                if (!existing.phone && phone) data.phone = phone
                if (!existing.address && kv?.address) data.address = String(kv.address).slice(0, 500)
                if (!existing.email && kv?.email) data.email = String(kv.email)
                // Thông tin xuất hoá đơn (09/10/2026): trống thì điền, ghi đè theo overwriteNames
                Object.assign(data, hoaDonCanGhi(existing, hoaDonTuKV(kv), !!opts.overwriteNames))
                if (coDebt && kvDebt !== existing.debt && (!existing.debt || opts.overwritePrices)) data.debt = kvDebt

                if (!Object.keys(data).length) {
                    c.skipped++
                    if (opts.apply) await saveMap(sp, 'customer', kvId, code, existing.id)
                    if (!coDebt && opts.tuWebhook) await lamTuoiNoKhach(sp, opts, kvId)   // webhook không mang debt → hỏi KV. REST bỏ trống debt: KHÔNG ghi 0 ở đây (cron đối chiếu đêm xử với gác hai lượt)
                    continue
                }
                if (opts.apply) {
                    await sp.customer.update({ where: { id: existing.id }, data })
                    await saveMap(sp, 'customer', kvId, code, existing.id)
                }
                c.updated++
                noteSample(c, { code, name, hanhDong: 'cập nhật', truong: Object.keys(data) })
                if (!coDebt && opts.tuWebhook) await lamTuoiNoKhach(sp, opts, kvId)   // REST thiếu debt = nợ rỗng, khỏi hỏi lại
            } else {
                // code là @unique — thiếu thì tự sinh để không đụng bản ghi khác
                const finalCode = code || `KV${kvId}`
                if (opts.apply) {
                    const created = await sp.customer.create({
                        data: {
                            code: finalCode,
                            name,
                            phone,                       // Kengi bắt buộc có trường này (chuỗi rỗng vẫn hợp lệ)
                            email: kv?.email ? String(kv.email) : null,
                            address: kv?.address ? String(kv.address).slice(0, 500) : null,
                            gender: kv?.gender === true ? 'male' : kv?.gender === false ? 'female' : null,
                            debt: kvDebt,
                            ...hoaDonTuKV(kv),
                            notes: 'Đồng bộ từ KiotViet',
                        },
                    })
                    await saveMap(sp, 'customer', kvId, finalCode, created.id)
                    // Đánh dấu để bước hoá đơn KHÔNG cộng nợ lần nữa — xem SyncOptions
                    opts.seededCustomerIds?.add(created.id)
                    // Khách mới từ webhook (payload không mang debt) → seed 0 rồi hỏi KV số dư thật
                    if (!coDebt && opts.tuWebhook) await lamTuoiNoKhach(sp, opts, kvId)   // REST thiếu debt = nợ rỗng, khỏi hỏi lại
                }
                c.created++
                noteSample(c, { code: finalCode, name, phone, congNo: coDebt ? kvDebt : 'không có trong payload', hanhDong: 'tạo mới' })
            }
        } catch (e: any) {
            noteError(c, `Khách ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
}

// ─── NHÀ CUNG CẤP ───────────────────────────────────────────────────────────

export async function syncSuppliers(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            const name = String(kv?.name || '').trim()
            if (!kvId || !name) { c.skipped++; continue }

            /* Đọc hỏng ≠ chưa có (14/11/2026): hai câu tra từng `.catch(() => null)` ⇒ CSDL chập một nhịp là đi nhánh TẠO —
             * NCC đã nối dưới mã Kengi khác thì thành NCC TRÙNG mang luôn công nợ phải trả KiotViet. Nay lỗi lan ra: NCC đó
             * ghi lỗi, lượt sau làm lại. */
            let localId = await findMap(sp, 'supplier', kvId)
            let existing = localId
                ? await sp.supplier.findUnique({ where: { id: localId } })
                : null
            if (!existing && code) {
                existing = await sp.supplier.findUnique({ where: { code } })
            }

            // CÔNG NỢ PHẢI TRẢ + tổng đã mua, lấy từ KiotViet (nguồn gốc dữ liệu).
            // Cùng quy tắc với công nợ khách: chỉ điền khi Kengi đang là 0, hoặc
            // khi người dùng bật ghi đè giá/công nợ.
            // Thiếu ≠ 0: webhook supplier.update không mang Debt (cùng bệnh giấu nợ khách, 18/08/2026)
            // → không đụng payable; danh sách REST mang debt thì so như cũ.
            const noNccKV = opts.tuWebhook ? null : docCongNoKV(kv)   // webhook: không tin debt trong payload
            const coPayable = noNccKV !== null
            const kvPayable = noNccKV ?? 0
            const kvBought = Number(kv?.totalInvoiced) || 0

            if (existing) {
                const data: any = {}
                if (opts.overwriteNames && name !== existing.name) data.name = name
                if (!existing.phone && firstPhone(kv?.contactNumber)) data.phone = firstPhone(kv.contactNumber)
                if (!existing.address && kv?.address) data.address = String(kv.address).slice(0, 500)
                if (!existing.taxCode && kv?.taxCode) data.taxCode = String(kv.taxCode)
                if (!existing.email && kv?.email) data.email = String(kv.email)
                /* payable = SỐ DƯ ĐẦU KỲ (app cộng thêm Σ phiếu chưa trả khi hiển thị). kv.debt là TỔNG nợ
                 * hiện tại đã gồm các PO đã thành phiếu ⇒ phải ghi PHẦN DƯ = kv.debt − Σ phiếu chưa trả,
                 * nếu không là đếm đôi (HUTI 18/08/2026: hiện 40,49 tỷ trong khi KV nói 20,15). lib/congNoNcc.ts */
                if (coPayable) {
                    // Không đọc được phiếu ⇒ KHÔNG ghi payable (không đọc được ≠ 0) — chỉ noteError, các trường khác vẫn cập nhật
                    let phieu: number | null = null
                    try { phieu = (await tongPhieuChuaTraTheoNcc(sp, [existing.id])).get(existing.id)?.tong || 0 }
                    catch (e: any) { noteError(c, `NCC ${code}: không đọc được phiếu chưa trả — giữ payable cũ (${e?.message || e})`) }
                    if (phieu !== null) {
                        const soDuDauKy = soDuDauKyTuKV(kvPayable, phieu)
                        if (soDuDauKy !== existing.payable && (!existing.payable || opts.overwritePrices)) data.payable = soDuDauKy
                    }
                }
                if (kvBought && kvBought !== existing.totalValue && (!existing.totalValue || opts.overwritePrices)) data.totalValue = kvBought

                if (!Object.keys(data).length) {
                    c.skipped++
                    if (opts.apply) await saveMap(sp, 'supplier', kvId, code, existing.id)
                    continue
                }
                if (opts.apply) {
                    await sp.supplier.update({ where: { id: existing.id }, data })
                    await saveMap(sp, 'supplier', kvId, code, existing.id)
                }
                c.updated++
                noteSample(c, { code, name, hanhDong: 'cập nhật' })
            } else {
                const finalCode = code || `KVNCC${kvId}`
                if (opts.apply) {
                    const created = await sp.supplier.create({
                        data: {
                            code: finalCode, name,
                            phone: firstPhone(kv?.contactNumber) || null,
                            email: kv?.email ? String(kv.email) : null,
                            address: kv?.address ? String(kv.address).slice(0, 500) : null,
                            taxCode: kv?.taxCode ? String(kv.taxCode) : null,
                            payable: kvPayable,
                            totalValue: kvBought,
                            notes: 'Đồng bộ từ KiotViet',
                        },
                    })
                    await saveMap(sp, 'supplier', kvId, finalCode, created.id)
                }
                c.created++
                noteSample(c, { code: finalCode, name, phaiTra: kvPayable, daMua: kvBought, hanhDong: 'tạo mới' })
            }
        } catch (e: any) {
            noteError(c, `NCC ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
}

// ─── HOÁ ĐƠN BÁN ────────────────────────────────────────────────────────────

/**
 * KHÔNG TRỪ KHO (xem nguyên tắc 5 đầu file). Dòng hàng nào chưa có sản phẩm
 * tương ứng bên Kengi thì BỎ QUA DÒNG ĐÓ và ghi rõ trong lỗi — chứ không tự
 * đẻ sản phẩm ma từ hoá đơn.
 */
export async function syncInvoices(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    if (!opts.systemUserId) {
        noteError(c, 'Chưa xác định được người dùng hệ thống để gán cho hoá đơn — bỏ qua toàn bộ')
        return
    }
    /* NGÀY THẬT CỦA TỪNG PHIẾU THU (23/10/2026, lib/phieuThuKiotViet.ts). `payments[]` của hoá đơn
     * mang `transDate`; Payment bên mình không có cột ngày, nên thiếu bước này lịch sử công nợ chỉ
     * hiện được phiếu ở NGÀY HOÁ ĐƠN. Gom rồi ghi theo mẻ — lượt đêm có lúc quét cả nghìn hoá đơn.
     * Ghi hỏng không chặn đồng bộ: đây là siêu dữ liệu hiển thị, tiền vẫn ở Payment. */
    const ngayCho: DongNgayPhieuThu[] = []
    const xaNgay = async () => {
        if (!ngayCho.length) return
        const lo = ngayCho.splice(0)
        try {
            await ghiNgayPhieuThu(sp, lo)
        } catch (e: any) {
            noteError(c, `Ghi ngày ${lo.length} phiếu thu: ${String(e?.message || e).slice(0, 120)} — lịch sử công nợ sẽ hiện các phiếu này ở ngày hoá đơn`)
        }
    }
    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            if (!kvId || !code) { boQua(c, 'thiếu id hoặc mã hoá đơn'); continue }

            // CHỈ LẤY HOÁ ĐƠN HOÀN THÀNH.
            // Trạng thái đo trên dữ liệu thật (HUTI 06/08/2026):
            //   1 = "Hoàn thành" · 2 = "Đã hủy" · 3 = "Đang xử lý"
            // Bản trước tôi ghi 3 là huỷ → hoá đơn ĐÃ HUỶ (2) lọt vào sổ như
            // doanh thu thật, còn đơn đang xử lý bị gắn nhãn huỷ. Sai cả hai đầu.
            if (Number(kv?.status) !== 1) {
                // ĐÃ VÀO SỔ RỒI MÀ NAY BỊ HUỶ/QUAY LẠI XỬ LÝ → phải rút khỏi
                // doanh thu. Webhook `invoice.update` bắn đúng lúc này; bỏ qua
                // im lặng là để lại doanh thu ma trong sổ.
                const daCo = await sp.transaction.findUnique({
                    where: { receiptNumber: code },
                    select: { id: true, status: true, customerId: true, total: true, amountReceived: true },
                })   // đọc hỏng ⇒ tưởng không có phiếu ⇒ BỎ QUA lệnh huỷ: hoá đơn đã huỷ bên KV
                     // vẫn nằm trong doanh thu Kengi (20/08/2026)
                if (daCo && daCo.status !== 'voided') {
                    if (opts.apply) {
                        await sp.transaction.update({ where: { id: daCo.id }, data: { status: 'voided' } })
                        // 11/11/2026: phiếu sửa chữa đang gắn hoá đơn vừa huỷ ⇒ chuyển sang bản ra lại nếu ĐÃ về (lib/chuyenPhieuSuaDonMoi.ts)
                        await chuyenPhieuSuaSangDonMoi(sp, { donHuyId: daCo.id, apply: true }).catch(() => { })
                        /* SỔ: hoá đơn ĐÃ HUỶ (2) bên KiotViet phải rút khỏi 511/3331/632/131 — trước 14/10/2026 chỉ
                         * đổi trạng thái, đo HUTI: ~295 phiếu voided còn SALE- chưa đảo (T8–T10). CHỈ huỷ thật: "Đang
                         * xử lý" (3, đơn HDTTS) quay về hoàn thành ở lượt sau, đảo rồi không ghi lại được (SALE- là
                         * khoá unique) ⇒ để nguyên sổ. Lỗi đảo thì ghi vào lượt, không chặn đồng bộ. */
                        if (Number(kv?.status) === 2) {
                            try {
                                await reverseJournalEntriesForTransaction(sp, code, { branchId: null, userId: opts.systemUserId ?? null })
                            } catch (e: any) {
                                c.errors.push(`HĐ ${code}: đã huỷ bên KiotViet nhưng KHÔNG đảo được bút toán — ${String(e?.message || e).slice(0, 160)}`)
                            }
                        }
                        await lamTuoiNoKhach(sp, opts, kv?.customerId)
                        // Đơn nợ bị huỷ thì phần chưa thu phải RÚT khỏi số dư khách,
                        // không thì khách gánh nợ của một hoá đơn không còn tồn tại
                        const noTreo = Math.max(0, (daCo.total || 0) - (daCo.amountReceived ?? 0))
                        if (noTreo > 0 && daCo.customerId) {
                            /* HOTFIX 12/08/2026: NGUNG cong-tru debt theo chung tu — so du chi lay tu dong bo khach (kvDebt). Doc-driven drift lam cong no an dan ve 0. */
                        }
                    }
                    c.updated++
                    noteSample(c, { code, hanhDong: 'huỷ khỏi sổ', trangThaiKiotViet: kv?.status })
                } else {
                    boQua(c, `HĐ ${code}: trạng thái ${kv?.status} (chỉ nhận hoàn thành = 1)`)
                }
                continue
            }

            const kvPayments: any[] = Array.isArray(kv?.payments) ? kv.payments : []
            // Ghi mã phiếu thu vào bộ nhớ lượt chạy TRƯỚC khi kiểm hoá đơn đã
            // tồn tại. Hoá đơn cũ vẫn `continue` ở dưới, nhưng phiếu thu của nó
            // thì bước sổ quỹ vẫn phải biết mà tránh — nếu không, đổ lại sổ quỹ
            // trên nền hoá đơn đã có sẽ nhân đôi tiền y như cũ.
            for (const p of kvPayments) {
                if (p?.code) opts.invoicePaymentCodes?.add(String(p.code))
                if (opts.apply) {
                    const d = dongNgayTuKV(p, 'hoa-don')
                    if (d) ngayCho.push(d)
                }
            }
            if (ngayCho.length >= 200) await xaNgay()

            /* Đây là CHỐT CHỐNG TRÙNG. Nuốt lỗi đọc thành null ⇒ tưởng hoá đơn chưa có ⇒ tạo thêm
             * một phiếu nữa cho cùng mã KiotViet ⇒ doanh thu đếm đôi, đúng họ với vụ 40 tỷ NCC.
             * Đọc không được thì để lượt đồng bộ sau làm lại (20/08/2026). */
            const existing = await sp.transaction.findUnique({ where: { receiptNumber: code } })
            if (existing) {
                if (opts.apply) {
                    await saveMap(sp, 'invoice', kvId, code, existing.id)
                    // Hoá đơn nhập bằng bản cũ chưa có bản đồ phiếu thu — vá lại
                    for (const p of kvPayments) {
                        if (p?.code) await saveMap(sp, 'invoicePayment', String(p.code), String(p.code), existing.id)
                    }
                }

                /**
                 * HOÁ ĐƠN ĐÃ CÓ VẪN PHẢI CẬP NHẬT.
                 * `invoice.update` nghĩa là hoá đơn THAY ĐỔI — thường là vừa
                 * thu thêm tiền. Bản trước chỉ biết TẠO MỚI, gặp hoá đơn đã có
                 * là bỏ qua, nên webhook về đều đặn mà sổ không nhúc nhích.
                 */
                const thuMoi = kvPayments
                    .filter((p: any) => Number(p?.status) !== 1)
                    .reduce((s: number, p: any) => s + (Number(p?.amount) || 0), 0)
                const data: any = {}
                /**
                 * PHẢI CHỈNH CẢ KHI THU VỀ 0.
                 *
                 * Bản trước để `thuMoi > 0` mới đụng vào. Nghe hợp lý nhưng nó
                 * khoá đúng những hoá đơn cần sửa nhất: hoá đơn KHÔNG có phiếu
                 * thu nào (thuMoi = 0) mà bản cũ đã lỡ ghi "đã thu đủ" thì chạy
                 * lại bao nhiêu lần cũng không nhúc nhích (đo 10/08/2026 khi đi
                 * sửa vụ HD030321 — Duy Khương ghi thu 14.332.320 trong khi
                 * KiotViet totalPayment = 0).
                 *
                 * Nay: số đã thu LUÔN kéo về đúng tổng phiếu thu thật.
                 */
                if (thuMoi !== existing.amountReceived) {
                    data.amountReceived = thuMoi
                    data.change = thuMoi > existing.total ? thuMoi - existing.total : 0
                }
                const trangThaiDung = thuMoi >= existing.total ? 'completed' : 'partial'
                // 'voided' = huỷ rồi mở lại; các trạng thái khác cũng kéo về cho
                // khớp số tiền vừa tính, đừng để 'completed' treo trên đơn chưa thu
                if (existing.status !== trangThaiDung) data.status = trangThaiDung

                /**
                 * GIỮ Customer.debt SỐNG THEO CHỨNG TỪ — như luồng POS gốc
                 * (bán nợ increment, thu nợ decrement). Trước đây sync ghi hoá
                 * đơn nợ mà không đụng số dư khách → khách có đơn ghi nợ mới
                 * qua webhook nhưng debt vẫn là ảnh chụp cũ; lịch sử công nợ
                 * neo dòng cuối vào debt nên CẢ SỔ trượt xuống đúng phần thiếu,
                 * và "Nợ cũ" trên hoá đơn in ra số âm vô nghĩa (đo 11/08/2026:
                 * Phượng Dung debt=0, đơn nợ 2.817.040 → in "Nợ cũ −2.817.040").
                 *
                 * Delta từ số đang lưu về số đúng nên chạy lại bao nhiêu lần
                 * cũng không cộng trùng; đơn đang 'voided' coi nợ cũ = 0.
                 */
                const noCu = existing.status === 'voided' ? 0
                    : Math.max(0, existing.total - (existing.amountReceived ?? 0))
                const noMoi = Math.max(0, existing.total - thuMoi)
                const deltaNo = noMoi - noCu

                /**
                 * DỰNG LẠI DÒNG HÀNG (chỉ khi bật rebuildLines).
                 *
                 * Ba cổng phải qua HẾT mới được đụng vào dòng cũ — thiếu cổng
                 * nào cũng là đổi "thiếu một phần" thành "hỏng nặng hơn":
                 *   1. đủ 100% mã hàng (thiếu mã mà xoá dòng cũ là mất thêm dòng)
                 *   2. có ít nhất một dòng
                 *   3. dòng cộng ra ĐÚNG tổng phiếu (± giảm giá phiếu)
                 * Không qua thì để nguyên và ghi lý do — sửa xong danh mục chạy
                 * lại sẽ vào.
                 */
                let dongMoi: any[] | null = null
                if (opts.rebuildLines) {
                    let dung = await dungDongHoaDon(sp, kv)
                    if (dung.missing.length && opts.apply && (await keoMaThieu(sp, opts, dung.thieu, c)) > 0) dung = await dungDongHoaDon(sp, kv)
                    const tongDong = dung.lines.reduce((s: number, l: any) => s + l.lineTotal, 0)
                    const giamHD = Number(kv?.discount) || 0
                    if (dung.missing.length) {
                        noteError(c, `HĐ ${code}: KHÔNG dựng lại dòng — thiếu ${dung.missing.length} mã hàng (${dung.missing.slice(0, 3).join(', ')}…) — đồng bộ hàng hoá trước rồi chạy lại`)
                    } else if (!dung.lines.length) {
                        noteError(c, `HĐ ${code}: KHÔNG dựng lại dòng — payload KiotViet không có dòng nào`)
                    } else if (Math.abs(tongDong - giamHD - (Number(kv?.total) || 0)) > 1) {
                        noteError(c, `HĐ ${code}: KHÔNG dựng lại — dòng cộng ${Math.round(tongDong)} − giảm ${Math.round(giamHD)} ≠ tổng ${Math.round(Number(kv?.total) || 0)}`)
                    } else {
                        dongMoi = dung.lines
                        data.subtotal = tongDong
                    }
                }

                /* TỔNG KHỚP MÀ DÒNG PHIẾU THU VẪN SAI (12/11/2026). Đo HUTI: 8/9 hoá đơn có phiếu thu đã huỷ bên KiotViet vẫn
                 * giữ dòng Payment mang mã huỷ trong khi amountReceived đã đúng ⇒ "không có gì đổi" ⇒ không bao giờ dựng lại,
                 * sổ quỹ (tính từ bảng Payment) đếm tiền không có thật. CHỈ coi là lệch khi Kengi còn giữ dòng mang ĐÚNG mã
                 * mà chính hoá đơn KiotViet ghi "Đã hủy" — không đụng các khác biệt khác. */
                const maHuyTrenHD = new Set(kvPayments.filter((p: any) => p?.code && Number(p?.status) === 1).map((p: any) => String(p.code)))
                let conGiuPhieuHuy = false
                if (maHuyTrenHD.size) {
                    const tienDangCo: any[] = await sp.payment.findMany({ where: { transactionId: existing.id }, select: { reference: true } })
                    conGiuPhieuHuy = tienDangCo.some((r: any) => r?.reference && maHuyTrenHD.has(String(r.reference)))
                }
                if (!Object.keys(data).length && !dongMoi && !conGiuPhieuHuy) {
                    boQua(c, `HĐ ${code}: đã có trong sổ và không có gì đổi`)
                    continue
                }
                nhoManhChayThu(opts, code, kvPayments)
                if (opts.apply) {
                    if (dongMoi) {
                        // Xoá rồi tạo lại trong CÙNG transaction — đứt giữa chừng
                        // không được để hoá đơn trắng dòng
                        await sp.$transaction(async (tx: any) => {
                            await tx.transactionItem.deleteMany({ where: { transactionId: existing.id } })
                            await tx.transactionItem.createMany({
                                data: dongMoi!.map((l: any) => ({ ...l, transactionId: existing.id })),
                            })
                        })
                    }
                    await sp.transaction.update({ where: { id: existing.id }, data })
                    await lamTuoiNoKhach(sp, opts, kv?.customerId)
                    await ganPhieuSuaChuaKhiSync(sp, opts, existing.customerId, existing.id, code, existing.createdAt)
                    if (deltaNo !== 0 && existing.customerId) {
                        /* HOTFIX 12/08/2026: NGUNG cong-tru debt theo chung tu — so du chi lay tu dong bo khach (kvDebt). Doc-driven drift lam cong no an dan ve 0. */
                    }
                    // Dựng lại phiếu thu cho khớp KiotViet. XOÁ TRƯỚC, kể cả khi
                    // KiotViet không còn phiếu nào — phiếu thu bị huỷ bên đó mà
                    // Kengi vẫn giữ thì sổ quỹ tiếp tục đếm tiền không có thật.
                    /* KHÔNG nuốt lỗi ở lệnh XOÁ (21/08/2026) — chính chú thích ngay trên đã nói vì
                     * sao phải xoá. Xoá hỏng mà bị nuốt thì `createMany` bên dưới **cộng thêm** dòng
                     * mới vào dòng cũ ⇒ **phiếu thu bị TRÙNG**, và từ 21/08 sổ quỹ tiền mặt S6 tính
                     * tiền THẲNG TỪ bảng `Payment` ⇒ **tiền mặt trong sổ nhân đôi**.
                     * Ném ra là đúng: vòng ngoài đã có `catch` ghi `noteError(c, 'HĐ …')`, nên hỏng
                     * thì chỉ hoá đơn đó bị bỏ qua VÀ ĐƯỢC GHI LẠI, không im lặng. */
                    const rows = kvPayments
                        .filter((p: any) => Number(p?.status) !== 1 && (Number(p?.amount) || 0) > 0)
                        .map((p: any) => ({
                            transactionId: existing.id,
                            type: /transfer|bank/i.test(String(p?.method || '')) ? 'bank_transfer' : 'cash',
                            amount: Number(p.amount) || 0,
                            reference: p?.code ? String(p.code) : null,
                        }))
                    /* XOÁ + TẠO trong MỘT giao dịch, khoá theo hoá đơn (23/10/2026). Webhook hoá đơn, lượt
                     * kéo phiếu thu theo khách và lượt đêm có thể cùng dựng lại phiếu thu của MỘT hoá đơn trên
                     * hai bản Cloud Run: xen kẽ "xoá, xoá, tạo, tạo" là phiếu thu nhân đôi. Khoá advisory bắt
                     * hai lượt xếp hàng; tạo hỏng thì lệnh xoá lùi lại theo — hoá đơn không mất phiếu thu. */
                    /* Phiếu thu từng ghi ĐỘC LẬP (dòng trả nợ riêng — sổ quỹ tới trước, hoặc phần KiotViet chia vào hoá
                     * đơn Kengi chưa giữ) nay có mẩu gắn lên hoá đơn này ⇒ trừ dòng đó ĐÚNG phần tăng thêm, gắn đủ mới
                     * xoá — cùng giao dịch với lệnh dựng lại, không thì tiền đếm hai lần (mẩu + dòng riêng). Trước
                     * 18/11/2026 chỗ này xoá CẢ dòng khi chỉ một mẩu về ⇒ phần còn lại của phiếu mất khỏi sổ (xem
                     * tienPhieuTrenHoaDon). Hoá đơn đang 'voided' thì mẩu cũ không được tính ở đâu ⇒ phần cũ = 0. */
                    await sp.$transaction(async (tx: any) => {
                        await tx.$queryRawUnsafe(`SELECT 1 AS ok FROM pg_advisory_xact_lock(hashtext($1))`, `kv-payment:${existing.id}`)
                        const cu: any[] = existing.status === 'voided' ? []
                            : await tx.payment.findMany({ where: { transactionId: existing.id }, select: { reference: true, amount: true, type: true } })
                        await tx.payment.deleteMany({ where: { transactionId: existing.id } })
                        if (rows.length) await tx.payment.createMany({ data: rows })
                        await truDongTraNoRieng(tx, phanTangThem(cu, rows))
                    })
                }
                c.updated++
                noteSample(c, {
                    code,
                    hanhDong: dongMoi ? 'cập nhật + DỰNG LẠI DÒNG' : 'cập nhật thanh toán',
                    daThu: thuMoi,
                    ...(dongMoi ? { soDong: dongMoi.length } : {}),
                    truong: Object.keys(data),
                })
                continue
            }

            // Từ đây trở xuống là ĐƯỜNG TẠO MỚI — updateOnly thì dừng ở đây
            if (opts.updateOnly) {
                boQua(c, `HĐ ${code}: chưa có trong sổ — updateOnly nên không tạo mới`)
                continue
            }

            const details: any[] = Array.isArray(kv?.invoiceDetails) ? kv.invoiceDetails : []
            let { lines, missing, thieu } = await dungDongHoaDon(sp, kv)
            // Thiếu mã ⇒ kéo ngay đúng các mã đó từ KiotViet rồi dựng lại (18/10/2026 — trước đây dòng rơi luôn)
            if (missing.length && opts.apply && (await keoMaThieu(sp, opts, thieu, c)) > 0) {
                ({ lines, missing, thieu } = await dungDongHoaDon(sp, kv))
            }
            // CHẠY THỬ: hàng hoá chưa được tạo (chạy thử không ghi gì) nên mọi
            // dòng đều "không tìm thấy". Báo lỗi ở đây là báo oan — chạy thật
            // đồng bộ hàng hoá trước thì có đủ (dính 06/08/2026: 24462 lỗi ảo).
            // TRỪ mã đã XOÁ bên KiotViet ({DEL}): chạy thật chắc chắn không kéo được ⇒ báo trước đúng như chạy thật sẽ ghi.
            if (!opts.apply) {
                if (thieu.some(t => laMaDaXoaKV(t.sku))) { noteError(c, lyDoChuaDuMa(`HĐ ${code}`, thieu, true)); continue }
                if (missing.length && c.errors.length < 3) {
                    c.errors.push(`Chạy thử: ${missing.length} mã hàng của HĐ ${code} chưa có bên Kengi — chạy thật sẽ có sau khi đồng bộ hàng hoá`)
                }
                nhoManhChayThu(opts, code, kvPayments)
                c.created++
                noteSample(c, { code, tong: Number(kv?.total) || 0, soDong: details.length, hanhDong: 'sẽ tạo' })
                continue
            }
            /* ĐÃ KÉO MÀ VẪN THIẾU MÃ ⇒ KHÔNG TẠO (14/11/2026). Bản cũ ghi lỗi rồi VẪN tạo hoá đơn với các dòng còn lại (tổng theo
             * KiotViet) — dòng thiếu mất vĩnh viễn vì lượt sau thấy "đã có" chỉ cập nhật thanh toán (HUTI: 32 HĐ / 45,3tr rơi dòng
             * vì mã {DEL}). Không tạo thì lượt sau (webhook / đêm, cửa sổ 3 ngày) làm lại khi mã đã về. */
            if (missing.length) {
                noteError(c, lyDoChuaDuMa(`HĐ ${code}`, thieu))
                continue
            }
            if (!lines.length) {
                boQua(c, `HĐ ${code}: không dựng được dòng hàng nào` +
                    `${details.length ? ` (${details.length} dòng nhưng không khớp mã bên Kengi)` : ' — payload không có invoiceDetails'}`)
                continue
            }

            // Khách: chỉ GẮN nếu đã có, không tự đẻ khách từ hoá đơn
            let customerId: string | null = null
            if (kv?.customerId) customerId = await findMap(sp, 'customer', kv.customerId)

            /**
             * ĐÃ THU HAY CHƯA THU LÀ VIỆC CỦA PHIẾU THU, KHÔNG SUY DIỄN.
             *
             * Bản trước ở đây có quy tắc "khách không còn nợ thì hoá đơn coi
             * như đã thu đủ" — dựng lên để chặn 82 khách nợ ảo hồi 07/08/2026.
             * Nó SAI và đã gây hậu quả ngược (đo 10/08/2026):
             *
             *   KiotViet HD030321 — Duy Khương: total 14.332.320,
             *   totalPayment = 0, KHÔNG có phiếu thu nào, khách đang nợ
             *   89.751.811. Vậy mà Kengi ghi amountReceived = total,
             *   status 'completed', không có dòng Payment nào → sổ quỹ thấy
             *   "đơn hoàn thành mà không có phiếu thu" liền coi là đã thu đủ
             *   và cộng 14.332.320 vào TIỀN VÀO. Tiền chưa hề về.
             *
             * `khachConNo` còn hỏng thêm một nước: khách chưa map thì
             * customerId = null → mặc định coi như KHÔNG nợ → mọi hoá đơn của
             * khách lạ đều thành "đã thu".
             *
             * Còn lý do dựng nó lên thì nay không còn: /debts/summary đã đọc
             * thẳng `Customer.debt` (số KiotViet đồng bộ sang), chứ không suy
             * người nợ từ hoá đơn chưa thu nữa; lịch sử công nợ cũng neo dòng
             * cuối vào `Customer.debt` bằng dòng dư đầu kỳ. Nên để hoá đơn
             * 'partial' KHÔNG đẻ ra khách nợ ảo.
             *
             * Từ đây: có phiếu thu bao nhiêu ghi bấy nhiêu.
             */
            const total = Number(kv?.total) || 0
            const when = kv?.purchaseDate ? new Date(kv.purchaseDate) : new Date()

            /**
             * THANH TOÁN LÀ PHIẾU THU, KHÔNG PHẢI MỘT CON SỐ.
             *
             * `payments[]` của hoá đơn chính là các phiếu thu — mã dạng
             * `TTHD016712` (gắn hoá đơn) hoặc `TT011815` (thu chung). CHÍNH
             * NHỮNG MÃ ẤY CŨNG NẰM TRONG /cashflow. Bản trước tôi vừa đặt
             * amountReceived trên hoá đơn vừa tạo phiếu thu riêng từ sổ quỹ →
             * cùng một khoản tiền vào sổ HAI LẦN (đo 07/08/2026).
             *
             * Nay: phiếu thu của hoá đơn thành Payment gắn vào hoá đơn, và mã
             * của chúng được ghi vào bảng map để bước sổ quỹ BỎ QUA.
             */
            const paymentRows = kvPayments
                .filter(p => Number(p?.status) !== 1)          // bỏ phiếu đã huỷ
                .map(p => ({
                    type: /transfer|bank/i.test(String(p?.method || '')) ? 'bank_transfer' : 'cash',
                    amount: Number(p?.amount) || 0,
                    reference: p?.code ? String(p.code) : null,
                }))
                .filter(p => p.amount > 0)
            // Không có phiếu thu nào thì hoá đơn CHƯA thu tiền — dù KiotViet có
            // điền totalPayment, vì tiền thật nằm ở phiếu thu.
            const paid = paymentRows.reduce((s, p) => s + p.amount, 0)
            // Có phiếu thu bao nhiêu ghi bấy nhiêu — xem khối ghi chú ở trên
            const thuDu = paid >= total
            const amountReceived = paid

            /**
             * CHỐT TỰ KIỂM: dòng hàng phải cộng ra đúng tổng phiếu.
             *
             * Tổng lấy thẳng từ `kv.total` còn dòng hàng thì tự dựng, nên khi
             * hiểu sai quy ước một trường nào đó (đã dính với `discount`) hoá
             * đơn vẫn lưu trót lọt, chỉ vỡ ra lúc người dùng mở phiếu. Lệch thì
             * ghi vào nhật ký — KHÔNG tính là hỏng, phiếu vẫn tạo, nhưng phải
             * có dấu vết để lần ra thay vì im lặng như lần trước.
             */
            const tongDong = lines.reduce((s, l) => s + l.lineTotal, 0)
            const giamHoaDon = Number(kv?.discount) || 0
            if (Math.abs(tongDong - giamHoaDon - total) > 1 && c.errors.length < 20) {
                c.errors.push(
                    `⚠ HĐ ${code}: dòng hàng cộng ${Math.round(tongDong)} − giảm ${Math.round(giamHoaDon)} ` +
                    `≠ tổng ${Math.round(total)} (lệch ${Math.round(tongDong - giamHoaDon - total)}) — soát lại quy ước giảm giá`,
                )
            }

            if (opts.apply) {
                const created = await sp.transaction.create({
                    include: {
                        // Bút toán cần dòng hàng (giá vốn) và cách trả (chọn 111/112/131)
                        items: { include: { product: { select: { costPrice: true } } } },
                        payments: true,
                    },
                    data: {
                        receiptNumber: code,
                        customerId,
                        customerName: kv?.customerName ? String(kv.customerName) : null,
                        subtotal: lines.reduce((s, l) => s + l.lineTotal, 0),
                        discount: Number(kv?.discount) || 0,
                        total,
                        amountReceived,
                        // Khách đưa dư (một lần trả cho nhiều hoá đơn) thì phần
                        // dư là tiền thối, không phải doanh thu
                        change: amountReceived > total ? amountReceived - total : 0,
                        // CHƯA THU ĐỦ = 'partial'. Kengi suy công nợ ra từ đơn
                        // 'partial' (total − amountReceived); nhập tất cả thành
                        // 'completed' là báo cáo công nợ ra 0 trong khi khách
                        // vẫn đang nợ thật (đo 07/08/2026: 14/40 khách có nợ).
                        status: thuDu ? 'completed' : 'partial',
                        createdBy: opts.systemUserId,
                        createdByName: 'KiotViet Sync',
                        // Người dùng bỏ ghi chú nguồn trên hoá đơn (12/08/2026)
                        // — bản in từng hiện "*GC: Nhập từ KiotViet (mã ...)"
                        notes: null,
                        transactionDate: isNaN(when.getTime()) ? new Date() : when,
                        // NGÀY CHỨNG TỪ, KHÔNG PHẢI NGÀY ĐỒNG BỘ. Báo cáo doanh
                        // thu lọc theo `createdAt` chứ không phải transactionDate,
                        // để mặc định now() là 24 nghìn hoá đơn cũ dồn hết vào
                        // "hôm nay" (dính 06/08/2026).
                        createdAt: isNaN(when.getTime()) ? new Date() : when,
                        channel: 'direct',
                        items: { create: lines },
                        ...(paymentRows.length ? { payments: { create: paymentRows } } : {}),
                    },
                })
                await saveMap(sp, 'invoice', kvId, code, created.id)

                /* GHI SỔ (03/09/2026 — điểm đứt 1). Trước bản này đồng bộ KiotViet
                 * tạo hoá đơn rồi dừng, không sinh bút toán nào; đo trên HUTI thì
                 * sổ TK 511 chỉ có 35% doanh thu thật. Khoá SALE-<số phiếu> lo phần
                 * chống ghi hai lần nên chạy lại đồng bộ không đẻ thêm bút toán. */
                await thuGhiSo(`HĐ ${code}`, () => createJournalEntriesForTransaction(sp, created as any, {
                    branchId: (created as any).branchId ?? null,
                    userId: opts.systemUserId ?? null,
                }))
                /* Tổng mua của khách là số TỔNG HỢP SẴN mà chỉ đường POS duy
                 * trì — đồng bộ KiotViet trước nay không đụng tới, nên cửa hàng
                 * nhập bán từ KiotViet có khách mua hàng tỷ mà danh sách hiện
                 * "0 đơn · 0đ" (đo HUTI 16/08/2026). TÍNH LẠI chứ không cộng
                 * dồn: đồng bộ chạy lại hay lỗi giữa chừng thì cộng dồn sai
                 * vĩnh viễn, còn tính lại chạy bao nhiêu lần cũng một kết quả. */
                if (customerId) {
                    const { tinhLaiChoKhach } = await import('../lib/tinhLaiTongMuaKhach')
                    await tinhLaiChoKhach(sp, customerId)
                }
                await lamTuoiNoKhach(sp, opts, kv?.customerId)
                await ganPhieuSuaChuaKhiSync(sp, opts, customerId, created.id, code, when)
                /**
                 * Đơn nợ mới → Customer.debt tăng theo, như luồng POS gốc.
                 *
                 * TRỪ khách vừa được seed trong CHÍNH lượt này: debt seed lấy từ
                 * KiotViet đã GỒM các hoá đơn nợ sắp nhập đây — cộng nữa là đếm
                 * đôi (khách mới 10 đơn nợ sẽ thành nợ ×2).
                 */
                const noDonMoi = Math.max(0, total - amountReceived)
                if (noDonMoi > 0 && customerId && !opts.seededCustomerIds?.has(customerId)) {
                    /* HOTFIX 12/08/2026: NGUNG cong-tru debt theo chung tu — so du chi lay tu dong bo khach (kvDebt). Doc-driven drift lam cong no an dan ve 0. */
                }
                // Đánh dấu các mã phiếu thu đã tính vào hoá đơn, để bước sổ quỹ
                // không tạo lại chúng thành phiếu thu độc lập (tránh nhân đôi)
                for (const p of paymentRows) {
                    if (p.reference) await saveMap(sp, 'invoicePayment', p.reference, p.reference, created.id)
                }
                // Phiếu thu từng ghi ĐỘC LẬP trước khi hoá đơn về (webhook sổ quỹ nhanh chân hơn): trừ dòng trả nợ
                // riêng đúng phần nay nằm trên hoá đơn mới, đủ mới xoá — xem ghi chú ở nhánh cập nhật (18/11/2026)
                await truDongTraNoRieng(sp, phanTangThem([], paymentRows))
            }
            c.created++
            noteSample(c, { code, total, daThu: paid, soDong: lines.length, hanhDong: 'tạo mới', ngay: when.toISOString().slice(0, 10) })
        } catch (e: any) {
            noteError(c, `HĐ ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
    await xaNgay()
}

// ─── PHIẾU NHẬP HÀNG ────────────────────────────────────────────────────────

/**
 * "Nhập hàng" của KiotViet → PHIẾU NHẬP KHO (ImportReceipt) của Kengi.
 *
 * VÌ SAO KHÔNG PHẢI PurchaseOrder: Kengi tách hai module — `PurchaseOrder` là
 * ĐƠN ĐẶT hàng nhập (có cổng kiểm hàng draft→pending→checking→received), còn
 * `ImportReceipt` mới là PHIẾU NHẬP KHO đã hoàn tất (có giá vốn, công nợ NCC,
 * hoá đơn VAT). `/purchaseorders` của KiotViet là chứng từ hàng ĐÃ VỀ, nên
 * thuộc về ImportReceipt. Bản trước đổ vào PurchaseOrder nên trang "Phiếu nhập
 * hàng" trống trơn dù đã nhập 758 phiếu (dính 09/08/2026).
 *
 * KHÔNG CỘNG KHO (cùng lý do với hoá đơn: `onHand` bên KiotViet đã tính rồi,
 * cộng thêm lần nữa là tồn khống gấp đôi).
 */
/**
 * Tách nhãn dòng `adjustment` vô danh của CHÍNH đợt này thành dòng `import` mang
 * mã phiếu nhập + phần dư. KHÔNG đụng tồn kho — chỉ đổi cách thẻ kho kể chuyện.
 *
 * Trả 'ok' khi gắn được; 'giu' khi giữ nguyên dạng điều chỉnh (phiếu cũ đã bị
 * lượt trước hấp thụ, tồn không đổi trong đợt này, hoặc pha tồn kho không chạy).
 * 'giu' KHÔNG phải lỗi — nó nghĩa là không có dòng nào của đợt này để tách.
 */
async function ganTheKhoPhieuNhap(
    sp: any, opts: SyncOptions,
    phieu: { code: string; ngay: Date; supplierId: string | null; supplierName: string },
    line: { productId: string; productName: string; productSku: string; quantity: number; costPrice: number },
): Promise<'ok' | 'giu'> {
    if (!opts.mocBatDauDot || !(line.quantity > 0)) return 'giu'
    if (opts.mocPhienTruocProducts && phieu.ngay < opts.mocPhienTruocProducts) return 'giu'
    const adj = await sp.inventoryTransaction.findFirst({
        where: {
            productId: line.productId,
            referenceType: 'kiotviet',
            type: 'adjustment',
            createdAt: { gte: opts.mocBatDauDot },
        },
        orderBy: { createdAt: 'desc' },
    }).catch(() => null)
    if (!adj) return 'giu'

    const conLai = (Number(adj.quantity) || 0) - line.quantity
    await sp.$transaction(async (tx: any) => {
        await tx.inventoryTransaction.create({
            data: {
                type: 'import',
                productId: line.productId,
                productName: line.productName,
                productSku: line.productSku,
                // SỐ LƯỢNG CÓ DẤU — dương = nhập, đúng quy ước cả hệ thống
                quantity: line.quantity,
                reason: `Nhập kho theo phiếu ${phieu.code} (KiotViet)`,
                referenceId: phieu.code,
                referenceType: 'import_receipt',
                unitPrice: line.costPrice || 0,
                supplierId: phieu.supplierId,
                supplierName: phieu.supplierName,
                userName: 'KiotViet Sync',
                /* Cùng thời điểm với dòng điều chỉnh gốc: tồn luỹ kế của thẻ kho
                 * cộng theo thứ tự thời gian — đặt lệch là cong lịch sử. */
                createdAt: adj.createdAt,
            },
        })
        if (conLai === 0) {
            await tx.inventoryTransaction.delete({ where: { id: adj.id } })
        } else {
            await tx.inventoryTransaction.update({ where: { id: adj.id }, data: { quantity: conLai } })
        }
    })
    return 'ok'
}

/**
 * Dựng dòng phiếu nhập từ `purchaseOrderDetails` (18/10/2026). Cùng lỗi với hoá đơn: bản cũ tra SKU khớp tuyệt đối và
 * NUỐT lỗi đọc DB (`.catch(() => null)`) ⇒ hàng nối qua bảng mã / DB trục trặc một nhịp là phiếu nhập tạo THIẾU DÒNG: thẻ
 * kho thiếu dòng nhập, bút toán 156/331 vẫn theo tổng KiotViet. Nay tra qua timHangKV (bảng nối trước, lỗi đọc ném ra).
 */
export async function dungDongPhieuNhap(sp: any, kv: any): Promise<{ lines: any[]; missing: string[]; thieu: { sku: string; kvProductId: string | null; ten: string }[] }> {
    const details: any[] = Array.isArray(kv?.purchaseOrderDetails) ? kv.purchaseOrderDetails
        : Array.isArray(kv?.details) ? kv.details : []
    const lines: any[] = []
    const missing: string[] = []
    const thieu: { sku: string; kvProductId: string | null; ten: string }[] = []
    for (const d of details) {
        const sku = String(d?.productCode || '').trim()
        const kvPid = d?.productId != null ? String(d.productId) : null
        if (!sku && !kvPid) continue
        const p = await timHangKV(sp, kvPid, sku)
        if (!p) { missing.push(sku || `#${kvPid}`); thieu.push({ sku, kvProductId: kvPid, ten: String(d?.productName || '') }); continue }
        /* THÀNH TIỀN DÒNG: dòng phiếu nhập KiotViet KHÔNG có subTotal và `discount` là giảm MỖI CÁI (đo 599 phiếu HUTI 18/10:
         * 30/30 phiếu có giảm dòng khớp tổng theo "mỗi cái", vd PN004014 273.902.200 − Σ SL×giảm = 200.770.313 = tổng). Bản cũ
         * ghi total = SL × giá ⇒ dòng có chiết khấu ghi CAO hơn thật. Nay như dòng hoá đơn: giảm cả dòng, total = gộp − giảm.
         * Tiền tính theo SL THỰC (KV cho số lẻ), cột quantity Int mới làm tròn. */
        const slThuc = Number(d?.quantity) || 0
        const gia = Number(d?.price) || 0
        const gop = slThuc * gia
        const sub = Number(d?.subTotal)
        const giam = Number.isFinite(sub) && sub > 0 ? Math.min(gop, Math.max(0, gop - sub)) : Math.min(gop, (Number(d?.discount) || 0) * slThuc)
        lines.push({
            productId: p.id,
            productName: p.name,
            productSku: p.sku,
            quantity: Math.round(slThuc),
            costPrice: gia,
            discount: giam,
            total: gop - giam,
        })
    }
    return { lines, missing, thieu }
}

/* ─── PHIẾU NHẬP BỊ SỬA BÊN KIOTVIET SAU KHI ĐỒNG BỘ ─────────────────────────────────────────────────────────────────────────
 * Sửa phiếu hoàn thành bên KV = KV xoá bản cũ ("PN003958_1015005760{DEL}") rồi tạo bản mới CÙNG mã, giữ ngày nhập. Nhánh «phiếu
 * đã có» của đồng bộ trước đây chỉ BÁO lệch (18/10/2026) — phải có người chạy POST /admin/cap-nhat-pn-da-sua thì Kengi mới theo.
 * Không ai chạy ⇒ Kengi giữ mãi bản cũ (07/12/2026: bản đầu một phiếu bên KV gõ giá thiếu ba số 0, Kengi chép đúng bản đó; KV sửa
 * lại mà Kengi vẫn giữ bản sai, nợ NCC hụt theo — cùng lượt đo còn một phiếu KV sửa số lượng). Nay đồng bộ gọi thẳng
 * `capNhatPhieuNhapTheoKV` (công cụ tay cũng vậy).
 *
 * Cổng — không qua thì ĐỂ NGUYÊN và trả lý do: đã ghi trả NCC trên dòng (dựng lại là mất số trả) · thiếu mã sau khi kéo · số dòng /
 * Σ dòng − giảm phiếu + chi phí trả NCC ≠ tổng KV · (tuDong) kỳ của bút toán gốc đã khoá — đồng bộ không tự đổi phiếu kỳ đã khoá.
 * SỔ: Σ đã ghi vào 156 theo phiếu (IMP- ± các ADJ-IMP-) khác giá trị kho mới (cùng công thức postImportReceiptJournal) ⇒ ghi THÊM
 * bút toán điều chỉnh khoá trống đầu tiên của refsDieuChinhNhap, CÙNG ngày bút toán gốc, trong CÙNG transaction với việc thay dòng
 * — hỏng thì không đổi gì, lượt sau làm lại. Không sửa bút toán gốc. Phiếu chưa vào sổ ⇒ chỉ đổi phiếu (ghi bù sau lấy tổng mới).
 * Tồn kho KHÔNG đụng: tồn KiotViet là ảnh chụp onHand, lượt đồng bộ tồn đã theo bản sửa.
 */
export type KetQuaSuaPN = {
    ma: string; ngay: string; tongCu: number; tongMoi: number; chenh: number; soDongCu: number; soDongKV: number
    viec: 'da-cap-nhat' | 'se-cap-nhat' | 'thieu-ma' | 'co-tra-ncc' | 'khong-khop' | 'ky-da-khoa' | 'loi'; lyDo?: string
    soDongMoi?: number; daTraCu?: number; daTraMoi?: number
    soSach?: 'da-ghi' | 'se-ghi' | 'chua-vao-so' | 'da-co-dieu-chinh' | 'ky-da-khoa' | 'loi-ghi'
    butToan?: { ref: string; no: string; co: string; tien: number }
}

/** Dòng phiếu KiotViet có mã hàng hoặc mã KV — số dòng để so với Kengi */
export const dongPhieuNhapKV = (po: any): any[] => (Array.isArray(po?.purchaseOrderDetails) ? po.purchaseOrderDetails : [])
    .filter((d: any) => String(d?.productCode || '').trim() || d?.productId != null)

const ngayVNPhieu = (d: any) => new Date(new Date(d).getTime() + 7 * 3600_000).toISOString().slice(0, 10)
/** Đã trả THEO KENGI — cùng thước với PUT /import-receipts/:id/pay và POST /tra-nhom: 'paid' = trả đủ tổng (phiếu cũ có thể để
 *  paidAmount 0), còn lại = paidAmount. Đồng bộ KiotViet không bao giờ kéo số đã trả XUỐNG dưới số này (07/12/2026). */
export const daTraTheoKengi = (trangThai: any, tong: any, daTra: any): number =>
    trangThai === 'paid' ? (Number(tong) || 0) : (Number(daTra) || 0)

/** Phiếu nhập KiotViet đang có bên Kengi (trừ đã huỷ), kèm số dòng / số đã trả NCC / chi phí cấp phiếu — dùng chung cho đồng bộ
 *  (một phiếu, theo id) và bộ đo / bộ chữa ở kiotvietRoiDong (theo ngày / mã). */
export async function docPhieuNhapKengi(sp: any, loc: { tuNgay?: Date | null; ma?: string[]; id?: string } = {}): Promise<any[]> {
    const ts: any[] = []
    const dk = [`(r."userName" = 'KiotViet Sync' OR r.note ILIKE '%KiotViet%')`, `r.status <> 'cancelled'`]
    if (loc.tuNgay) { ts.push(loc.tuNgay); dk.push(`r."createdAt" >= $${ts.length}`) }
    if (loc.ma?.length) { ts.push(loc.ma); dk.push(`r.code = ANY($${ts.length}::text[])`) }
    if (loc.id) { ts.push(loc.id); dk.push(`r.id = $${ts.length}`) }
    return sp.$queryRawUnsafe(`
        SELECT r.id, r.code AS ma, r."createdAt" AS ngay, r."totalCost"::float8 AS tong, r."hasVatInvoice" AS "coHdVat",
               coalesce(r."paidAmount",0)::float8 AS "daTra", r."paymentStatus" AS "ttTra", r."supplierName" AS ncc, r.note, r."branchId",
               (coalesce(r."shippingFee",0) + coalesce(r."importTax",0) + coalesce(r."otherFees",0) - coalesce(r."totalDiscount",0))::float8 AS "phiKhac",
               coalesce(r."vatAmount",0)::float8 AS vat,
               coalesce(sum(i.total),0)::float8 AS "tongDong", count(i.id)::int AS "soDong",
               coalesce(sum(i."returnedQuantity"),0)::int AS "daTraNcc",
               coalesce(array_agg(i."productId") FILTER (WHERE i.id IS NOT NULL), '{}') AS "hang"
          FROM "ImportReceipt" r LEFT JOIN "ImportReceiptItem" i ON i."receiptId" = r.id
         WHERE ${dk.join(' AND ')}
         GROUP BY r.id`, ...ts)
}

/**
 * Cập nhật MỘT phiếu nhập Kengi (`r` — dòng của docPhieuNhapKengi) theo bản KiotViet hiện tại (`po`). Xem khối chú thích trên.
 * `tuDong`: gọi từ lượt đồng bộ — kỳ đã khoá thì không đụng gì. Công cụ tay (/admin/cap-nhat-pn-da-sua) giữ cách cũ: vẫn đổi
 * phiếu, không ghi sổ, báo 'ky-da-khoa'. Chạy thử (opts.apply false): chỉ báo 'se-cap-nhat', không ghi gì.
 */
export async function capNhatPhieuNhapTheoKV(
    sp: any, opts: SyncOptions, r: any, po: any, c: SyncCounters,
    o: { tuDong?: boolean; vatKhauTru?: boolean } = {},
): Promise<KetQuaSuaPN> {
    const tongMoi = Number(po?.total) || 0
    const kq: KetQuaSuaPN = {
        ma: r.ma, ngay: ngayVNPhieu(r.ngay), tongCu: Math.round(Number(r.tong) || 0), tongMoi: Math.round(tongMoi),
        chenh: Math.round(tongMoi - (Number(r.tong) || 0)), soDongCu: Number(r.soDong) || 0, soDongKV: dongPhieuNhapKV(po).length, viec: 'loi',
    }
    try {
        if (Number(r.daTraNcc) > 0) { kq.viec = 'co-tra-ncc'; kq.lyDo = `Phiếu đã có ${r.daTraNcc} cái trả NCC ghi trên dòng — dựng lại là mất số trả, để nguyên`; return kq }
        let dung = await dungDongPhieuNhap(sp, po)
        if (dung.missing.length && opts.apply && (await keoMaThieu(sp, opts, dung.thieu, c)) > 0) dung = await dungDongPhieuNhap(sp, po)
        if (dung.missing.length) {
            kq.viec = 'thieu-ma'
            kq.lyDo = `Thiếu mã ${dung.missing.slice(0, 3).join(', ')}${dung.thieu.some(t => laMaDaXoaKV(t.sku)) ? ' (có mã đã xoá bên KV)' : opts.apply ? ' — kéo từ KV vẫn không ra' : ' — chạy thật sẽ kéo từ KV'}`
            return kq
        }
        const tongDong = dung.lines.reduce((s: number, l: any) => s + l.total, 0)
        const kiem = tongDong - (Number(po?.discount) || 0) + (Number(po?.exReturnSuppliers) || 0)
        if (!dung.lines.length || dung.lines.length !== kq.soDongKV || Math.abs(kiem - tongMoi) > 2) {
            kq.viec = 'khong-khop'
            kq.lyDo = `Dòng KV ${dung.lines.length}/${kq.soDongKV} · Σ dòng ${Math.round(tongDong)} − giảm phiếu ${Math.round(Number(po?.discount) || 0)} + chi phí trả NCC ${Math.round(Number(po?.exReturnSuppliers) || 0)} ≠ tổng ${Math.round(tongMoi)}`
            return kq
        }
        kq.soDongMoi = dung.lines.length
        /* Đã trả: KV trả NHIỀU hơn thì theo, KHÔNG BAO GIỜ kéo xuống dưới số Kengi đã ghi (chủ shop trả NCC trong Kengi mà KV
         * không biết — xem nhánh «phiếu đã có» của syncPurchaseOrders, 07/12/2026). Phần của Kengi tính tối đa bằng tổng MỚI. */
        const kvTra = po?.totalPayment != null && Number.isFinite(Number(po.totalPayment)) ? Number(po.totalPayment) : null
        const traKengi = Math.min(daTraTheoKengi(r.ttTra, r.tong, r.daTra), tongMoi)
        const daTraMoi = kvTra == null ? traKengi : Math.max(kvTra, traKengi)
        kq.daTraCu = Math.round(Number(r.daTra) || 0); kq.daTraMoi = Math.round(daTraMoi)

        /* SỔ: bao nhiêu đã vào 156 theo phiếu này (IMP- gốc ± điều chỉnh trước) so với giá trị kho mới — cùng công thức
         * postImportReceiptJournal (tổng + chi phí − chiết khấu cuối phiếu, cộng VAT khi KHÔNG được khấu trừ). */
        const refDc = refsDieuChinhNhap(r.ma)
        const bt: any[] = await sp.journalEntry.findMany({
            where: { reference: { in: [`IMP-${r.ma}`, ...refDc] } },
            select: { reference: true, date: true, branchId: true, debitAccount: true, creditAccount: true, amount: true },
        })
        const goc = bt.find(b => b.reference === `IMP-${r.ma}`) ?? null
        const vatKhauTru = o.vatKhauTru ?? await coKhauTruVat(sp)
        const giaTriKhoMoi = Math.round(tongMoi + (Number(r.phiKhac) || 0) + (vatKhauTru ? 0 : Math.round(Number(r.vat) || 0)))
        const daVao156 = Math.round(bt.reduce((s, b) => s + (b.debitAccount === '156' ? 1 : b.creditAccount === '156' ? -1 : 0) * (Number(b.amount) || 0), 0))
        const chenhSo = giaTriKhoMoi - daVao156
        const ngayGoc = goc ? String(goc.date).slice(0, 10) : null
        const khoa = ngayGoc ? await khoaSoChan(sp, goc.branchId ?? r.branchId ?? null, ngayGoc) : null
        const refTrong = refDc.find(ref => !bt.some(b => b.reference === ref)) ?? null
        let butToan: any = null
        if (!goc) kq.soSach = 'chua-vao-so'
        else if (khoa) kq.soSach = 'ky-da-khoa'
        else if (chenhSo === 0) kq.soSach = 'da-co-dieu-chinh'
        else if (!refTrong) { kq.soSach = 'loi-ghi'; kq.lyDo = `Phiếu đã điều chỉnh ${refDc.length} lần — hết khoá bút toán điều chỉnh, cần kế toán ghi tay ${chenhSo}đ` }
        else {
            const tang = chenhSo > 0
            kq.butToan = { ref: refTrong, no: tang ? '156' : '331', co: tang ? '331' : '156', tien: Math.abs(chenhSo) }
            kq.soSach = opts.apply ? 'da-ghi' : 'se-ghi'
            butToan = {
                date: ngayGoc, branchId: goc.branchId ?? r.branchId ?? null, referenceType: 'import', createdBy: opts.systemUserId ?? null,
                description: `Điều chỉnh nhập hàng ${r.ma} — phiếu đã sửa bên KiotViet sau khi đồng bộ${r.ncc ? ` - NCC: ${r.ncc}` : ''}`,
                debitAccount: kq.butToan.no, debitAccountName: tang ? 'Hàng hóa' : 'Phải trả người bán',
                creditAccount: kq.butToan.co, creditAccountName: tang ? 'Phải trả người bán' : 'Hàng hóa',
                amount: kq.butToan.tien, reference: refTrong,
                notes: `Tổng phiếu ${kq.tongCu.toLocaleString('vi-VN')}đ → ${kq.tongMoi.toLocaleString('vi-VN')}đ theo KiotViet`,
            }
        }
        if (khoa && o.tuDong) {
            kq.viec = 'ky-da-khoa'
            kq.lyDo = `Kỳ của bút toán gốc (${ngayGoc}) đã khoá — đồng bộ không tự đổi phiếu; mở khoá hoặc chạy công cụ cập nhật phiếu nhập đã sửa`
            return kq
        }
        if (kq.soSach === 'loi-ghi' && o.tuDong) { kq.viec = 'loi'; return kq }   // đổi phiếu mà không vào sổ được ⇒ để nguyên, báo

        if (!opts.apply) { kq.viec = 'se-cap-nhat'; c.updated++; return kq }
        await sp.$transaction(async (tx: any) => {
            await tx.importReceiptItem.deleteMany({ where: { receiptId: r.id } })
            await tx.importReceiptItem.createMany({ data: dung.lines.map((l: any) => ({ ...l, receiptId: r.id })) })
            await tx.importReceipt.update({ where: { id: r.id }, data: {
                totalCost: tongMoi, totalItems: dung.lines.reduce((s: number, l: any) => s + l.quantity, 0),
                paidAmount: daTraMoi, paymentStatus: daTraMoi >= tongMoi ? 'paid' : daTraMoi > 0 ? 'partial' : 'unpaid',
            } })
            if (butToan) await tx.journalEntry.create({ data: butToan })
        })
        kq.viec = 'da-cap-nhat'
        c.updated++
    } catch (e: any) {
        kq.viec = 'loi'
        kq.lyDo = moTaLoi(e).slice(0, 300)
        if (kq.soSach === 'da-ghi') kq.soSach = 'loi-ghi'
    }
    return kq
}

export async function syncPurchaseOrders(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    /* Hộ kinh doanh không được khấu trừ VAT đầu vào → VAT nằm trong giá vốn.
     * Đọc MỘT lần cho cả lượt: pool prod mỗi cửa hàng chỉ 1 kết nối. */
    const khauTruVat = await coKhauTruVat(sp)
    let ganOk = 0, ganGiu = 0
    // mã phiếu đang HOÀN THÀNH trong lượt — để nhận ra bản {DEL} chỉ là bản cũ bị thay khi sửa phiếu (xem dưới)
    const songTrenKV = new Set<string>(items.filter(x => Number(x?.status) === 3 && !/\{DEL/i.test(String(x?.code || ''))).map(x => String(x.code).trim()))
    /* CHỐT TẠO MỚI (lượt đêm quét TOÀN BỘ phiếu nhập, 07/12/2026) — xem SyncOptions.taoMoiPhieuNhap. Danh sách KV lúc này gồm
     * cả lịch sử trước khi dùng Kengi (đo HUTI: gấp ~6 lần số phiếu Kengi có) ⇒ đọc mã phiếu Kengi MỘT lần; phiếu trước mốc mà
     * Kengi không có mã (kể cả mã gốc của bản {DEL}) thì bỏ ngay, không tốn truy vấn. Lỗi đọc NÉM ra — đoán "chưa có" là đẻ trùng. */
    const tm = opts.taoMoiPhieuNhap
        && Number.isFinite(new Date(opts.taoMoiPhieuNhap.tuNgay).getTime())
        && Number.isFinite(new Date(opts.taoMoiPhieuNhap.cuaSoCu).getTime()) ? opts.taoMoiPhieuNhap : null
    const mocMs = tm ? new Date(tm.tuNgay).getTime() : NaN
    const cuaSoCuMs = tm ? new Date(tm.cuaSoCu).getTime() : NaN
    const maKengi: Set<string> | null = tm
        ? new Set<string>((await sp.importReceipt.findMany({ select: { code: true } }) as any[]).map(r => String(r.code)))
        : null
    const ngayNhap = (x: any) => (x?.purchaseDate ? new Date(x.purchaseDate).getTime() : NaN)
    // phiếu CŨ (trước cửa sổ 45 ngày cũ, từ mốc) sẽ được tạo — đếm TRƯỚC khi tạo cái nào: quá trần thì giữ CẢ nhóm
    const cuSeTao = tm && maKengi ? items.filter(x => {
        const ma = String(x?.code || '').trim(), t = ngayNhap(x)
        return ma && Number(x?.status) === 3 && !/\{DEL\d*\}/i.test(ma) && !maKengi.has(ma) && Number.isFinite(t) && t >= mocMs && t < cuaSoCuMs
    }).length : 0
    const giuCu = !!tm && cuSeTao > tm.tranCu
    let truocMoc = 0
    const giuTraKengi = { so: 0, tien: 0, ma: [] as string[] }   // phiếu Kengi ghi đã trả nhiều hơn KV — giữ số Kengi
    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            if (!kvId || !code) { c.skipped++; continue }
            const ngayNhapMs = ngayNhap(kv)
            if (tm && maKengi && Number.isFinite(ngayNhapMs) && ngayNhapMs < mocMs
                && !maKengi.has(code) && !maKengi.has(code.replace(/(_\d+)?\{DEL\d*\}$/i, ''))) {
                if (Number(kv?.status) === 3 && !/\{DEL\d*\}/i.test(code)) truocMoc++
                c.skipped++
                continue
            }

            const existing = await sp.importReceipt.findUnique({ where: { code }, select: { id: true, supplierId: true, totalCost: true, paidAmount: true, paymentStatus: true, status: true } })   // chốt chống trùng: nuốt lỗi đọc ⇒ tạo bản ghi thứ hai (20/08/2026)
            /* PHIẾU ĐÃ SANG KENGI RỒI MỚI BỊ HUỶ / XOÁ BÊN KIOTVIET (đo HUTI 18/10: 8 phiếu 98,9tr đều status 4). Trước đây nhánh dưới
             * chỉ đụng thanh toán rồi `continue` — huỷ không bao giờ sang, phiếu vẫn 'completed' + bút toán IMP- (Nợ 156 · Có 331).
             * KHÔNG tự huỷ ở đây (đụng sổ 156/331, đã trả tiền thì còn chuyện NCC hoàn) — báo rõ để người dùng xử lý
             * (POST /admin/huy-pn-kv-da-huy). Mã xoá mang đuôi {DEL} ⇒ tra theo mã gốc.
             * SỬA phiếu đã hoàn thành bên KV = XOÁ bản cũ (mã thành "PN003958_1015005760{DEL}") + TẠO bản mới CÙNG mã (đo HUTI
             * 18/10) ⇒ bản {DEL} có bản sống cùng mã trong lượt là bản bị THAY, không phải bị xoá — im lặng bỏ qua. */
            const huyBenKV = /\{DEL\d*\}/i.test(code) || Number(kv?.status) !== 3
            if (huyBenKV) {
                const maGoc = code.replace(/(_\d+)?\{DEL\d*\}$/i, '')
                if (maGoc !== code && songTrenKV.has(maGoc)) { c.skipped++; continue }
                const conGiu = existing ?? await sp.importReceipt.findUnique({ where: { code: maGoc }, select: { id: true, status: true } })
                if (conGiu && conGiu.status !== 'cancelled') {
                    boQua(c, `Phiếu nhập ${maGoc}: ĐÃ ${/\{DEL/i.test(code) ? 'XOÁ' : `HUỶ (status ${kv?.status})`} bên KiotViet mà Kengi vẫn giữ — cần huỷ bên Kengi`)
                    continue
                }
                if (conGiu) { c.skipped++; continue }   // đã huỷ cả hai bên
            }
            /* Phiếu đã có mà TỔNG bên KV đã khác = KV SỬA phiếu sau khi đồng bộ (đo 18/10: 6 phiếu). Trước 07/12/2026 chỉ báo rồi
             * chờ người chạy công cụ ⇒ không ai chạy, Kengi giữ bản cũ (một phiếu giá gõ thiếu ba số 0 mà KV đã sửa lại). Nay cập
             * nhật dòng + tổng + đã trả + bút toán điều chỉnh theo KV ngay trong lượt — cổng ở capNhatPhieuNhapTheoKV; không qua
             * cổng thì để nguyên và ghi lý do. Chỉ phiếu do đồng bộ KiotViet tạo. */
            if (existing && existing.status !== 'cancelled' && Number.isFinite(Number(kv?.total))
                && Math.abs(Number(kv.total) - (Number(existing.totalCost) || 0)) > 1) {
                const [r] = await docPhieuNhapKengi(sp, { id: existing.id })
                if (!r) {
                    boQua(c, `Phiếu nhập ${code}: KiotViet đã sửa (tổng ${Math.round(Number(existing.totalCost) || 0)} → ${Math.round(Number(kv.total))}) nhưng phiếu bên Kengi không do đồng bộ KiotViet tạo — không tự sửa`)
                    continue
                }
                const kq = await capNhatPhieuNhapTheoKV(sp, opts, r, kv, c, { tuDong: true, vatKhauTru: khauTruVat })
                if (kq.viec === 'da-cap-nhat' || kq.viec === 'se-cap-nhat') {
                    noteSample(c, { code, hanhDong: opts.apply ? 'cập nhật theo bản KiotViet đã sửa' : 'sẽ cập nhật theo bản KiotViet đã sửa',
                        tongCu: kq.tongCu, tongMoi: kq.tongMoi, soSach: kq.soSach, butToan: kq.butToan ?? null })
                    if (opts.apply) await saveMap(sp, 'purchaseOrder', kvId, code, existing.id)
                } else {
                    boQua(c, `Phiếu nhập ${code}: KiotViet đã sửa (tổng ${kq.tongCu} → ${kq.tongMoi}) — CHƯA cập nhật: ${kq.lyDo || kq.viec}`)
                }
                continue
            }
            if (existing) {
                /* PHIẾU ĐÃ CÓ: bản đầu bỏ qua hoàn toàn ⇒ paidAmount/paymentStatus chỉ ghi lúc tạo, phiếu HUTI đã
                 * trả bên KV vẫn "chưa trả" mãi trên Hạn Thanh Toán / MCP / Lịch tiền (rà soát độc lập 19/08/2026).
                 * Nay: KV `totalPayment` khác paidAmount → cập nhật đúng hai trường thanh toán (không đụng dòng
                 * hàng/tổng), rồi làm tươi phần dư payable của NCC để sổ = KV. Thiếu ≠ 0: KV bỏ trống totalPayment thì
                 * không đụng.
                 * 07/12/2026: CHỈ KÉO LÊN, KHÔNG KÉO XUỐNG. Chủ shop trả NCC ngay trong Kengi (PUT /import-receipts/:id/pay,
                 * POST /tra-nhom — có phiếu chi + bút toán + nhật ký pay_supplier) mà KiotViet không biết khoản đó ⇒ KV vẫn
                 * totalPayment 0, kéo theo KV là XOÁ khoản trả của Kengi. Đo HUTI 07/12: 17/17 phiếu «Kengi đã trả, KV 0» đều
                 * trả trong Kengi; phiếu trong cửa sổ đêm thì bị đưa về «chưa trả» mỗi đêm ⇒ một phiếu có 3 phiếu chi 3 ngày
                 * liền. KV trả NHIỀU hơn thì theo; ÍT hơn thì giữ số Kengi, gộp một dòng báo cuối lượt. */
                const kvDaTra = kv?.totalPayment
                if (kvDaTra !== undefined && kvDaTra !== null && Number.isFinite(Number(kvDaTra))) {
                    const daTraMoi = Number(kvDaTra)
                    const tong = Number(existing.totalCost) || 0
                    const daTraKengi = daTraTheoKengi(existing.paymentStatus, tong, existing.paidAmount)
                    const ttMoi = daTraMoi >= tong ? 'paid' : daTraMoi > 0 ? 'partial' : 'unpaid'
                    if (Math.round(daTraMoi) < Math.round(daTraKengi)) {
                        giuTraKengi.so++; giuTraKengi.tien += daTraKengi - daTraMoi
                        if (giuTraKengi.ma.length < 3) giuTraKengi.ma.push(code)
                    } else if (Math.round(daTraMoi) !== Math.round(Number(existing.paidAmount) || 0) || ttMoi !== existing.paymentStatus) {
                        if (opts.apply) await sp.importReceipt.update({ where: { id: existing.id }, data: { paidAmount: daTraMoi, paymentStatus: ttMoi } })
                        c.updated++
                        noteSample(c, { code, hanhDong: 'cập nhật thanh toán', daTraCu: existing.paidAmount, daTraMoi, paymentStatus: ttMoi })
                        if (opts.apply) await saveMap(sp, 'purchaseOrder', kvId, code, existing.id)
                        continue
                    }
                }
                c.skipped++
                if (opts.apply) await saveMap(sp, 'purchaseOrder', kvId, code, existing.id)
                continue
            }

            // CHỈ LẤY PHIẾU NHẬP HOÀN THÀNH.
            // Phiếu đã xoá vẫn được KiotViet trả về, gắn hậu tố {DEL} vào mã;
            // 10/10 phiếu {DEL} đều status 4 (đo HUTI 06/08/2026). Status 3 là
            // nhóm phiếu bình thường (60/60). Chỉ nhận 3, bỏ hết phần còn lại —
            // nuốt phiếu huỷ vào là thổi phồng lịch sử mua hàng.
            if (/\{DEL\}/i.test(code) || Number(kv?.status) !== 3) { c.skipped++; continue }
            // Chốt tạo mới theo mốc (chốt THẬT — bộ lọc đầu vòng chỉ để đỡ truy vấn). Thiếu ngày nhập: không đoán là mới hay cũ.
            if (tm) {
                if (!Number.isFinite(ngayNhapMs)) { boQua(c, `Phiếu nhập ${code}: KiotViet không trả ngày nhập — lượt quét toàn bộ không đoán ngày, chưa nhập`); continue }
                if (ngayNhapMs < mocMs) { truocMoc++; c.skipped++; continue }
                if (giuCu && ngayNhapMs < cuaSoCuMs) { c.skipped++; continue }   // báo gộp một dòng ở cuối
            }

            // NHÀ CUNG CẤP: KiotViet LƯỢC BỎ trường khi phiếu không gắn NCC, nên
            // có phiếu thấy supplierName/supplierCode, có phiếu không. Đừng kết
            // luận "API không trả NCC" chỉ vì xem trúng một phiếu cũ không gắn.
            // (`purchaseName` là NGƯỜI TẠO PHIẾU — không phải nhà cung cấp.)
            let supplierId: string | null = null
            if (kv?.supplierId) supplierId = await findMap(sp, 'supplier', kv.supplierId)
            const supplierName = String(
                kv?.supplierName || kv?.supplierCode || 'Không rõ (phiếu không gắn NCC)'
            ).slice(0, 200)

            // ImportReceiptItem.productId là KHOÁ NGOẠI BẮT BUỘC → chỉ dựng được
            // dòng cho mã đã có bên Kengi. Thiếu mã thì kéo ngay từ KiotViet rồi dựng lại; vẫn thiếu thì ghi rõ, không đẻ SP ma.
            let { lines, missing, thieu } = await dungDongPhieuNhap(sp, kv)
            if (missing.length && opts.apply && (await keoMaThieu(sp, opts, thieu, c)) > 0) {
                ({ lines, missing, thieu } = await dungDongPhieuNhap(sp, kv))
            }
            /* KHÔNG TẠO PHIẾU NHẬP THIẾU DÒNG (14/11/2026). Bản cũ ghi lỗi rồi VẪN tạo phiếu với tổng KiotViet + các dòng còn lại
             * (kể cả 0 dòng): bút toán Nợ 156 / Có 331 đủ tổng mà thẻ kho thiếu dòng nhập, giá vốn hàng thiếu không cập nhật — và
             * phiếu đã có thì lượt sau chỉ cập nhật thanh toán ⇒ thiếu VĨNH VIỄN (HUTI PN004025 rơi dòng SKK 320 cái). Nay: còn
             * thiếu mã sau khi kéo, hay KiotViet không trả dòng nào ⇒ không tạo, ghi lỗi có lý do; lượt đêm (cửa sổ 45 ngày theo
             * ngày nhập) làm lại. Chạy thử: mã thường thì chưa kéo được (chạy thử không ghi) — chỉ báo trước mã {DEL}. */
            if (!lines.length && !missing.length) {
                noteError(c, `Phiếu nhập ${code}: CHƯA TẠO — KiotViet không trả dòng hàng nào dựng được (tổng ${Math.round(Number(kv?.total) || 0)}); không tạo phiếu rỗng`)
                continue
            }
            if (missing.length) {
                if (opts.apply || thieu.some(t => laMaDaXoaKV(t.sku))) {
                    noteError(c, lyDoChuaDuMa(`Phiếu nhập ${code}`, thieu, !opts.apply))
                    continue
                }
                if (c.errors.length < 3) {
                    c.errors.push(`Chạy thử: ${missing.length} mã hàng của phiếu nhập ${code} chưa có bên Kengi — chạy thật sẽ kéo mã rồi mới tạo`)
                }
            }

            const total = Number(kv?.total) || 0
            const daTra = Number(kv?.totalPayment) || 0
            const when = kv?.purchaseDate ? new Date(kv.purchaseDate) : null
            const ngay = when && !isNaN(when.getTime()) ? when : new Date()

            if (opts.apply) {
                const created = await sp.importReceipt.create({
                    data: {
                        code, supplierId, supplierName,
                        totalCost: total,
                        totalItems: lines.reduce((s, l) => s + l.quantity, 0),
                        status: 'completed',          // KiotViet status 3 = đã hoàn tất
                        // Công nợ NCC suy từ số đã trả — mặc định của model là
                        // 'paid', để nguyên là mọi phiếu nợ đều biến mất khỏi báo cáo
                        paidAmount: daTra,
                        paymentStatus: daTra >= total ? 'paid' : daTra > 0 ? 'partial' : 'unpaid',
                        note: 'Nhập từ KiotViet',
                        userId: opts.systemUserId || '',
                        userName: 'KiotViet Sync',
                        transactionDate: ngay,
                        createdAt: ngay,              // ngày chứng từ gốc
                        ...(lines.length ? { items: { create: lines } } : {}),
                    },
                })
                await saveMap(sp, 'purchaseOrder', kvId, code, created.id)
                // GHI SỔ: Nợ 156 / Có 331 (+ 1331 nếu được khấu trừ) — điểm đứt 1
                await thuGhiSo(`Phiếu nhập ${code}`, () => postImportReceiptJournal(sp, created as any, {
                    branchId: (created as any).branchId ?? null,
                    userId: opts.systemUserId ?? null,
                    vatKhauTru: khauTruVat,
                }))
                // Thẻ kho: tách nhãn dòng điều chỉnh vô danh của đợt này (xem helper)
                for (const l of lines) {
                    const kq = await ganTheKhoPhieuNhap(sp, opts, { code, ngay, supplierId, supplierName }, l)
                    if (kq === 'ok') ganOk++
                    else ganGiu++
                }
            }
            c.created++
            noteSample(c, { code, ncc: supplierName, tong: total, daTra, soDong: lines.length, ngay: ngay.toISOString().slice(0, 10) })
        } catch (e: any) {
            noteError(c, `Phiếu nhập ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
    /* Không dùng noteError — nó tăng failed, mà đây là dòng THÔNG TIN. 'giữ' không
     * phải lỗi: phiếu cũ đã bị lượt trước hấp thụ thì đúng ra là phải giữ. */
    if (ganOk || ganGiu) {
        c.errors.push(`Thẻ kho: gắn ${ganOk} dòng theo mã phiếu nhập · giữ ${ganGiu} dòng dạng điều chỉnh (đã hấp thụ từ trước / tồn không đổi)`)
    }
    // Dòng THÔNG TIN (không tăng failed): giải thích vì sao "bỏ qua" vọt lên hàng nghìn từ khi quét toàn bộ
    if (tm && truocMoc) {
        c.errors.push(`Phiếu nhập: ${truocMoc} phiếu KiotViet có ngày nhập trước mốc đồng bộ ${ngayVNPhieu(tm.tuNgay)} — lịch sử trước khi dùng Kengi, không nhập`)
    }
    if (giuTraKengi.so) {
        c.errors.push(`Phiếu nhập: ${giuTraKengi.so} phiếu Kengi ghi đã trả nhiều hơn KiotViet (Σ ${Math.round(giuTraKengi.tien).toLocaleString('vi-VN')}đ, vd ${giuTraKengi.ma.join(', ')}) — giữ số Kengi (trả NCC trong Kengi, KiotViet không biết khoản đó)`)
    }
    if (tm && giuCu) {
        c.errors.push(`⚠ Phiếu nhập: ${cuSeTao} phiếu KiotViet ngày nhập trước ${ngayVNPhieu(tm.cuaSoCu)} chưa có trong Kengi — quá trần ${tm.tranCu} phiếu cũ/lượt nên KHÔNG tự nhập (bất thường: xem lại mốc đồng bộ ${ngayVNPhieu(tm.tuNgay)}, rồi nhập tay theo khoảng ngày)`)
    }
}

// ─── TRẢ HÀNG BÁN (khách trả lại) ───────────────────────────────────────────

/**
 * KiotViet `/returns` → ReturnOrder + ReturnItem của Kengi.
 *
 * KHÔNG CỘNG KHO (`restocked: false`): tồn lấy từ `onHand` của KiotViet vốn đã
 * tính hàng trả về rồi. Chỉ lấy phiếu ĐÃ TRẢ XONG (status 1 = "Đã trả", đo trên
 * dữ liệu thật HUTI 06/08/2026).
 *
 * TRẢ HÀNG MUA (trả lại nhà cung cấp) KHÔNG CÓ trong Public API của KiotViet —
 * đã thử /purchaseReturns, /returnsupplier, /purchasereturns, /returnSuppliers,
 * /supplierreturns đều lỗi, và danh sách phiếu nhập chỉ có tiền tố PN (không có
 * phiếu trả trộn vào). Không dựng được thì nói thẳng, không bịa.
 */
export async function syncReturns(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            if (!kvId || !code) { c.skipped++; continue }
            // Chỉ nhận phiếu đã trả xong
            if (Number(kv?.status) !== 1) { c.skipped++; continue }

            const existing = await sp.returnOrder.findUnique({ where: { code } })   // chốt chống trùng: nuốt lỗi đọc ⇒ tạo bản ghi thứ hai (20/08/2026)
            if (existing) {
                c.skipped++
                if (opts.apply) await saveMap(sp, 'return', kvId, code, existing.id)
                continue
            }

            // Gắn về hoá đơn gốc nếu hoá đơn đó đã được đồng bộ
            let transactionId: string | null = null
            let originalInvoice = kv?.invoiceId ? `KV#${kv.invoiceId}` : code
            if (kv?.invoiceId) {
                transactionId = await findMap(sp, 'invoice', kv.invoiceId)
                if (transactionId) {
                    // Lỗi đọc ném ra (14/11/2026): nuốt là phiếu trả ghi VĨNH VIỄN "KV#…" thay số hoá đơn gốc (phiếu trả chỉ tạo một lần)
                    const tx = await sp.transaction.findUnique({
                        where: { id: transactionId }, select: { receiptNumber: true },
                    })
                    if (tx?.receiptNumber) originalInvoice = tx.receiptNumber
                }
            }

            const details: any[] = Array.isArray(kv?.returnDetails) ? kv.returnDetails : []
            const lines: any[] = []
            for (const d of details) {
                const sku = String(d?.productCode || '').trim()
                // productId của ReturnItem cho phép rỗng → thiếu hàng vẫn giữ được dòng. Tra như hoá đơn (bảng nối trước,
                // lỗi đọc ném ra — nuốt là dòng trả mất liên kết hàng vĩnh viễn, 18/10/2026)
                const p = await timHangKV(sp, d?.productId != null ? String(d.productId) : null, sku)
                lines.push({
                    productId: p?.id || null,
                    productName: String(d?.productName || sku || 'Hàng trả').slice(0, 200),
                    sku: sku || null,
                    quantity: Math.round(Number(d?.quantity) || 0),
                    unitPrice: Number(d?.price ?? d?.sellPrice) || 0,
                    restocked: false,   // kho đã phản ánh bên KiotViet, xem ghi chú trên
                })
            }
            if (!lines.length) { c.skipped++; continue }

            const when = kv?.returnDate ? new Date(kv.returnDate) : new Date()
            const date = isNaN(when.getTime()) ? new Date() : when
            const total = Number(kv?.returnTotal) || 0

            if (opts.apply) {
                const created = await sp.returnOrder.create({
                    data: {
                        code,
                        originalInvoice,
                        transactionId,
                        customerName: String(kv?.customerName || 'Khách lẻ').slice(0, 200),
                        status: 'refunded',            // đã trả xong bên KiotViet
                        reason: 'Nhập từ KiotViet',
                        refundAmount: Number(kv?.totalPayment) || total,
                        totalRefund: total,
                        notes: `Phí trả hàng: ${Number(kv?.returnFee) || 0}`,
                        processedAt: date,
                        refundedAt: date,
                        createdAt: date,               // ngày chứng từ gốc
                        items: { create: lines },
                    },
                })
                await saveMap(sp, 'return', kvId, code, created.id)
                /* GHI SỔ: Nợ 5212 / Có 111|131 + nhập lại kho — điểm đứt 1.
                 * KiotViet không cho biết giá vốn hàng trả nên KHÔNG ghi vế nhập
                 * lại kho (Nợ 156 / Có 632): ghi bừa một con số là làm sai giá vốn,
                 * còn bỏ trống thì bộ đối chiếu soi ra được. */
                await thuGhiSo(`Trả hàng ${code}`, () => postReturnJournal(sp, {
                    code,
                    customerName: String(kv?.customerName || '') || null,
                    originalInvoice,
                    totalRefund: total,
                    refundMethod: 'cash',
                    costValue: 0,
                    createdAt: date,
                }, { userId: opts.systemUserId ?? null }))
            }
            c.created++
            noteSample(c, { code, khach: kv?.customerName, tien: total, soDong: lines.length, ngay: date.toISOString().slice(0, 10) })
        } catch (e: any) {
            noteError(c, `Trả hàng ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
}

// ─── SỔ QUỸ: PHIẾU THU / PHIẾU CHI ──────────────────────────────────────────

/**
 * Một bản ghi sổ quỹ KiotViet ra PHIẾU THU (CashReceipt) hoặc PHIẾU CHI
 * (Expense) tuỳ chiều tiền.
 *
 * Tài liệu công khai không mô tả rõ trường nào chỉ chiều, nên dò theo nhiều dấu
 * hiệu và KHÔNG ĐOÁN BỪA: không suy được chiều thì BỎ QUA. Ghi nhầm chiều tiền
 * còn tệ hơn không ghi vì nó lặng lẽ làm lệch sổ quỹ.
 *
 * Phiếu chi vào trạng thái 'pending' (chờ duyệt) — giống phiếu bóc từ email —
 * để tiền chỉ vào sổ sau khi người dùng soát.
 */
export async function syncCashflow(sp: any, items: any[], opts: SyncOptions, c: SyncCounters): Promise<void> {
    // Ngày thật của phiếu thu khách — xem cùng khối ở syncInvoices (lib/phieuThuKiotViet.ts)
    const ngayCho: DongNgayPhieuThu[] = []
    for (const kv of items) {
        c.fetched++
        beat(opts, c)
        try {
            const kvId = kv?.id
            const code = String(kv?.code || '').trim()
            const amount = Math.abs(Number(kv?.amount) || 0)
            if (!kvId || !code || !amount) { c.skipped++; continue }

            // TRẠNG THÁI — đo trên dữ liệu thật của HUTI (06/08/2026):
            //   status 0 = "Đã thanh toán"  ← HỢP LỆ
            //   status 1 = "Đã hủy"          ← bỏ
            // Bản đầu tôi làm NGƯỢC (loại status 0), nên loại sạch 515/523 phiếu
            // hợp lệ và chỉ nhận đúng mấy phiếu đã huỷ. Đừng đảo lại lần nữa.
            if (Number(kv?.status) === 1 || /hủy|huỷ|cancel|void/i.test(String(kv?.statusValue || ''))) { c.skipped++; continue }

            const dir = cashflowDirection(kv)
            if (!dir) {
                noteError(c, `Sổ quỹ ${code}: không xác định được thu hay chi — bỏ qua để khỏi lệch sổ`)
                continue
            }

            /* Ghi ngày TRƯỚC mọi lối bỏ qua bên dưới: phiếu đã gắn hoá đơn (bị bỏ qua ngay sau đây)
             * chính là loại cần ngày nhất — Payment trên hoá đơn không có cột ngày. */
            if (opts.apply && dir === 'in' && String(kv?.partnerType || '').toUpperCase() === 'C') {
                const d = dongNgayTuKV(kv, 'so-quy')
                if (d) ngayCho.push(d)
                if (ngayCho.length >= 200) {
                    const lo = ngayCho.splice(0)
                    await ghiNgayPhieuThu(sp, lo).catch((e: any) => noteError(c, `Ghi ngày ${lo.length} phiếu thu: ${String(e?.message || e).slice(0, 120)}`))
                }
            }

            const entity = dir === 'in' ? 'cashReceipt' : 'expense'
            const mapped = await findMap(sp, entity, kvId)
            if (mapped) { c.skipped++; continue }

            const when = kv?.transDate ? new Date(kv.transDate) : new Date()
            const date = isNaN(when.getTime()) ? new Date() : when
            // Tên đối tác nằm ở partnerName (đã đo trên dữ liệu thật)
            const partner = String(kv?.partnerName || kv?.contactName || '').trim()
            const note = [String(kv?.cashGroup || 'Sổ quỹ KiotViet'), partner].filter(Boolean).join(' — ').slice(0, 300)
            const viaBank = /transfer|bank|chuy/i.test(String(kv?.method || ''))

            /**
             * KHÁCH TRẢ NỢ → DebtEntry, KHÔNG PHẢI CashReceipt.
             *
             * Kengi ghi việc thu nợ vào sổ công nợ (DebtEntry type='payment') —
             * đó là thứ trang "Lịch sử công nợ" đọc. Bản trước tôi đổ hết phiếu
             * thu vào CashReceipt nên tiền có trong sổ quỹ nhưng lịch sử công nợ
             * TRỐNG TRƠN, khách nợ bao nhiêu cũng không thấy đã trả lần nào
             * (dính 07/08/2026).
             *
             * Customer.debt GIẢM theo phiếu thu — đổi thiết kế 11/08/2026.
             * Trước đây chỗ này ghi "không đụng debt vì số dư lấy thẳng từ
             * KiotViet", nhưng ảnh chụp đó chỉ tươi tại thời điểm đồng bộ
             * khách; webhook ghi chứng từ mới mà debt đứng yên là sổ trượt
             * (vụ in "Nợ cũ −2.817.040"). Nay MỌI chứng từ nợ qua sync đều
             * chỉnh debt như luồng POS gốc; chống trùng đã có map debtPayment.
             * `balance` để 0 vì trang tự tính lại luỹ kế khi hiển thị.
             */
            const laKhachTraNo = dir === 'in'
                && String(kv?.partnerType || '').toUpperCase() === 'C'
                && kv?.partnerId
            if (laKhachTraNo) {
                const localCus = await findMap(sp, 'customer', kv.partnerId)
                if (localCus) {
                    /**
                     * CÙNG MỘT PHIẾU THU về qua HAI cửa: gắn trên hoá đơn (invoice.payments) VÀ nằm trong sổ quỹ —
                     * không được đếm hai lần (đo 11/08/2026: một khách bị trừ nợ hai lần). Nhưng "đã có MỘT mẩu trên hoá
                     * đơn" KHÔNG có nghĩa là đủ (18/11/2026, xem tienPhieuTrenHoaDon): dòng trả nợ riêng = số KiotViet
                     * − Σ mẩu trên hoá đơn còn hiệu lực (đọc thẳng bảng Payment — bản nối invoicePayment không phải
                     * nguồn duy nhất, 23/10/2026). Tạo khi thiếu, sửa khi lệch, gỡ khi các mẩu đã đủ. Lỗi đọc NÉM ra.
                     */
                    const rieng = (await docDongTraNoRieng(sp, [code])).get(code)
                    if (rieng === 'giu') { boQua(c, `Phiếu thu ${code}: lượt đồng bộ khác đang/đã ghi — không ghi lần hai`); continue }
                    if (rieng && rieng.amount === null) { c.skipped++; continue }   // dòng đã khoá sổ (gộp dư nợ đầu kỳ) — giữ nguyên
                    const trenHD = (await tienPhieuTrenHoaDon(sp, opts, [code])).get(code) || 0
                    const con = Math.max(0, Math.round(amount - trenHD))
                    if (rieng) {
                        const cu = Number(rieng.amount) || 0
                        if (Math.abs(cu - con) <= 1) { c.skipped++; continue }
                        if (opts.apply) {
                            if (con <= 1) {
                                await sp.$transaction(async (tx: any) => {
                                    await tx.debtEntry.deleteMany({ where: { id: rieng.id } })
                                    await tx.kiotVietMap.deleteMany({ where: { entity: 'debtPayment', kvId: code, localId: rieng.id } })
                                })
                            } else {
                                await sp.debtEntry.updateMany({ where: { id: rieng.id }, data: { amount: con } })
                            }
                            await lamTuoiNoKhach(sp, opts, kv.partnerId)
                        }
                        c.updated++
                        opts.ghiPhanDu?.({ ma: code, soTienKV: amount, trenHoaDon: trenHD, truoc: cu, sau: con <= 1 ? 0 : con })
                        noteSample(c, { code, chieu: 'THU NỢ', hanhDong: con <= 1 ? 'gỡ dòng trả nợ riêng — các mẩu trên hoá đơn đã đủ' : 'sửa dòng trả nợ riêng theo phần chưa nằm trên hoá đơn', tu: cu, thanh: con <= 1 ? 0 : con, soTienKV: amount, trenHoaDon: trenHD })
                        continue
                    }
                    if (con <= 1) {
                        // Đã nằm đủ trên hoá đơn. Hoá đơn nhập bằng bản cũ thiếu bản nối 'invoicePayment' ⇒ vá lại
                        if (opts.apply && trenHD > 0 && !(await findMap(sp, 'invoicePayment', code))) {
                            const daTrenHoaDon = await sp.payment.findFirst({ where: { reference: code }, select: { transactionId: true } })
                            if (daTrenHoaDon) await saveMap(sp, 'invoicePayment', code, code, daTrenHoaDon.transactionId)
                        }
                        boQua(c, `Phiếu thu ${code}: đã nằm trên hoá đơn — không ghi lần hai`)
                        continue
                    }
                    if (opts.apply) {
                        // Giành chỗ trước rồi mới tạo — xem giuMap. Dòng trả nợ + bản nối đi chung MỘT giao dịch:
                        // tạo xong mà nối hỏng thì lượt sau tưởng chưa có và ghi lần hai.
                        if (!(await giuMap(sp, 'debtPayment', code))) {
                            boQua(c, `Phiếu thu ${code}: lượt đồng bộ khác đang/đã ghi — không ghi lần hai`)
                            continue
                        }
                        try {
                            const cus = await sp.customer.findUnique({
                                where: { id: localCus }, select: { name: true, phone: true },
                            }).catch(() => null)
                            await sp.$transaction(async (tx: any) => {
                                const created = await tx.debtEntry.create({
                                    data: {
                                        customerId: localCus,
                                        customerName: cus?.name || partner || 'Khách hàng',
                                        phone: cus?.phone || null,
                                        type: 'payment',
                                        amount: con,   // PHẦN chưa nằm trên hoá đơn — cả phiếu khi chưa mẩu nào gắn
                                        description: `Trả nợ — phiếu thu ${code} (KiotViet)`,
                                        balance: 0,
                                        createdAt: date,
                                    },
                                })
                                await tx.kiotVietMap.update({
                                    where: { entity_kvId: { entity: 'debtPayment', kvId: code } },
                                    data: { localId: created.id, kvCode: code, syncedAt: new Date() },
                                })
                            })
                        } catch (e) {
                            await nhaMap(sp, 'debtPayment', code).catch(() => { /* hết hạn giữ chỗ thì lượt sau tự giành lại */ })
                            throw e
                        }
                        await lamTuoiNoKhach(sp, opts, kv.partnerId)
                        /* HOTFIX 12/08/2026: NGUNG cong-tru debt theo chung tu — so du chi lay tu dong bo khach (kvDebt). Doc-driven drift lam cong no an dan ve 0. */
                    }
                    c.created++
                    opts.ghiPhanDu?.({ ma: code, soTienKV: amount, trenHoaDon: trenHD, truoc: 0, sau: con })
                    noteSample(c, { code, chieu: 'THU NỢ', soTien: con, ...(trenHD > 0 ? { soTienKV: amount, trenHoaDon: trenHD } : {}), khach: partner, ngay: date.toISOString().slice(0, 10) })
                    continue
                }
            }

            // PHIẾU THU CỦA HOÁ ĐƠN ĐÃ TÍNH RỒI (khách chưa nối / không phải khách) — bỏ qua, nếu không cùng một
            // khoản tiền vào sổ hai lần (xem ghi chú trong syncInvoices).
            if (dir === 'in' && (opts.invoicePaymentCodes?.has(code) || await findMap(sp, 'invoicePayment', code))) {
                c.skipped++; continue
            }

            if (dir === 'in') {
                const dup = await sp.cashReceipt.findFirst({ where: { reference: code } })   // chốt chống trùng: nuốt lỗi đọc ⇒ tạo bản ghi thứ hai (20/08/2026)
                if (dup) { c.skipped++; if (opts.apply) await saveMap(sp, entity, kvId, code, dup.id); continue }
                if (opts.apply) {
                    const created = await sp.cashReceipt.create({
                        data: {
                            description: note, amount, category: 'other', date,
                            receivedVia: viaBank ? 'Chuyển khoản' : 'Tiền mặt',
                            customerName: partner ? partner.slice(0, 200) : null,
                            reference: code, status: 'active',
                            createdAt: date,   // ngày chứng từ gốc
                        },
                    })
                    await saveMap(sp, entity, kvId, code, created.id)
                }
            } else {
                const dup = await sp.expense.findFirst({ where: { sourceRef: `KV|${code}` } })   // chốt chống trùng: nuốt lỗi đọc ⇒ tạo bản ghi thứ hai (20/08/2026)
                if (dup) { c.skipped++; if (opts.apply) await saveMap(sp, entity, kvId, code, dup.id); continue }
                if (opts.apply) {
                    /* KHÔNG ghi sổ ở đây (điểm đứt 1 — cố ý chừa lại): phiếu chi
                     * này vào trạng thái `pending` = CHỜ DUYỆT, chưa được tính vào
                     * thống kê. Ghi bút toán cho một khoản chưa duyệt là đưa chi phí
                     * chưa ai xác nhận vào báo cáo lãi lỗ. Bút toán sinh khi chủ shop
                     * duyệt phiếu, theo đúng đường expenses.ts. */
                    const created = await sp.expense.create({
                        data: {
                            description: note, amount, category: 'Sổ quỹ KiotViet', date,
                            status: 'pending',        // CHỜ DUYỆT — chưa vào thống kê
                            supplierName: partner ? partner.slice(0, 200) : null,
                            sourceRef: `KV|${code}`,
                            createdAt: date,   // ngày chứng từ gốc
                        },
                    })
                    await saveMap(sp, entity, kvId, code, created.id)
                }
            }
            c.created++
            noteSample(c, { code, chieu: dir === 'in' ? 'THU' : 'CHI', soTien: amount, ngay: date.toISOString().slice(0, 10) })
        } catch (e: any) {
            noteError(c, `Sổ quỹ ${kv?.code || kv?.id}: ${e?.message || e}`)
        }
    }
    if (ngayCho.length) {
        await ghiNgayPhieuThu(sp, ngayCho).catch((e: any) =>
            noteError(c, `Ghi ngày ${ngayCho.length} phiếu thu: ${String(e?.message || e).slice(0, 120)} — lịch sử công nợ sẽ hiện các phiếu này ở ngày hoá đơn`))
    }
}

// ─── KÉO PHIẾU THU KHÁCH — GẮN ĐÚNG HOÁ ĐƠN KIOTVIET ĐÃ PHÂN BỔ (23/10/2026) ──

export interface GioiHanKeoPhieuThu {
    /** Tổng số hoá đơn được hỏi lại KiotViet trong một lượt. */
    hoaDonToiDa?: number
    /** Số hoá đơn còn nợ cũ nhất được hỏi cho MỘT khách. */
    moiKhach?: number
    /** Nghỉ giữa hai lần hỏi hoá đơn (ms) — cùng nhịp với fetchAllPages. */
    nghiMs?: number
    /** Mốc (ms epoch) phải thôi hỏi hoá đơn — lệnh kéo bù và nhịp cron chạy trong hạn request. */
    hanChot?: number
}

export interface KetQuaKeoPhieuThu {
    /** Phiếu thu KHÁCH hợp lệ trong mẻ */
    phieuThuKhach: number
    /** Phiếu chưa có mặt ĐỦ ở Kengi trước lượt này (Σ mẩu trên hoá đơn + dòng trả nợ riêng < số KiotViet) */
    phieuLa: number
    /** Số lần hỏi lại /invoices/code */
    hoaDonHoiLai: number
    /** Hoá đơn được dựng lại phiếu thu theo KiotViet */
    hoaDonCapNhat: number
    /** Hoá đơn được gỡ phiếu thu ĐÃ HUỶ bên KiotViet mà Kengi còn giữ (12/11/2026) */
    hoaDonGoPhieuHuy?: number
    /** Mã mà phần còn thiếu vẫn không thấy trên hoá đơn Kengi nào ⇒ sổ quỹ ghi phần đó thành dòng trả nợ riêng, đúng ngày */
    conLa: string[]
    /** Chạm trần hoá đơn / hạn giờ — phần còn lại đi đường dòng trả nợ riêng */
    hetNganSach: boolean
    /** Dòng trả nợ riêng được tạo / sửa / gỡ (tối đa 300) — truoc/sau là số tiền dòng đó (0 = không có) */
    phanDu?: { ma: string; soTienKV: number; trenHoaDon: number; truoc: number; sau: number }[]
}

/** Hỏi một hoá đơn KiotViet theo mã — tách ra để bộ kiểm thay bằng bản giả. */
export type LayHoaDonKV = (ma: string) => Promise<any | null>

/**
 * KÉO PHIẾU THU KHÁCH TỪ SỔ QUỸ KIOTVIET — dùng chung cho webhook khách, nhịp 2 giờ, lượt đêm,
 * đồng bộ tay và lệnh kéo bù. `banGhi` = bản ghi /cashflow đã lấy về (mọi loại).
 *
 * Vì sao không chỉ syncCashflow: KiotViet PHÂN BỔ mỗi phiếu thu vào các hoá đơn còn nợ cũ nhất,
 * và hoá đơn KHÔNG đổi `modifiedDate` khi được phân bổ (đo 23/10/2026) — không đường quét theo
 * ngày nào bắt được. Chỉ ghi phiếu thành dòng trả nợ riêng thì lịch sử đúng nhưng hoá đơn cũ vẫn
 * "còn nợ" ở Kengi trong khi KiotViet đã gạch (tuổi nợ, phiếu chưa trả hết đọc sai).
 *
 *  1. Phiếu thu khách nào CHƯA có mặt ở Kengi (không bản nối, không Payment.reference): hỏi lại
 *     các hoá đơn CÒN NỢ cũ nhất của đúng khách đó, dừng khi đã thấy đủ chỗ phân bổ; nhánh cập
 *     nhật của syncInvoices dựng lại Payment theo KiotViet (kèm ngày thật).
 *  2. syncCashflow cho cả mẻ: phiếu đã gắn hoá đơn thì bỏ qua (chỉ ghi ngày); phiếu vẫn lạ ⇒ dòng
 *     trả nợ đúng ngày như trước. Hoá đơn về sau mới được hỏi lại thì nhánh "buLai" của
 *     syncInvoices tự xoá dòng trả nợ riêng — không đếm đôi.
 * Không đụng Customer.debt: số dư vẫn chỉ lấy từ KiotViet (lamTuoiNoKhach).
 */
export async function keoPhieuThuKhach(
    sp: any, opts: SyncOptions, banGhi: any[], c: SyncCounters,
    gioiHan: GioiHanKeoPhieuThu = {}, layHoaDon?: LayHoaDonKV,
): Promise<KetQuaKeoPhieuThu> {
    const hoaDonToiDa = gioiHan.hoaDonToiDa ?? 60
    const moiKhach = gioiHan.moiKhach ?? 15
    const nghiMs = gioiHan.nghiMs ?? 120
    const lay: LayHoaDonKV | null = layHoaDon ?? (opts.creds
        ? (ma: string) => KV.raw(opts.creds, `/invoices/code/${encodeURIComponent(ma)}`, { includePayment: true })
        : null)
    const hetGio = () => !!gioiHan.hanChot && Date.now() > gioiHan.hanChot

    const phieu = (banGhi || []).filter((kv: any) => kv?.code && kv?.partnerId != null
        && Number(kv?.status) !== 1
        && String(kv?.partnerType || '').toUpperCase() === 'C'
        && cashflowDirection(kv) === 'in')
    const kq: KetQuaKeoPhieuThu = { phieuThuKhach: phieu.length, phieuLa: 0, hoaDonHoiLai: 0, hoaDonCapNhat: 0, conLa: [], hetNganSach: false, phanDu: [] }

    /* PHẦN CÒN THIẾU của từng phiếu = số KiotViet − Σ mẩu trên hoá đơn còn hiệu lực − dòng trả nợ riêng (18/11/2026).
     * Trước đây "có MỘT mẩu / có bản nối" là coi như đủ ⇒ phiếu chia nhiều hoá đơn mà mới gắn được vài mẩu thì phần
     * còn lại không bao giờ được hỏi lại (đo 18/11/2026: còn ~10% phiếu). Đọc theo LÔ, lỗi đọc NÉM ra (bước quyết
     * định có ghi hay không). Dòng trả nợ riêng tính là CÓ MẶT: phần đó KiotViet chia vào hoá đơn Kengi không giữ /
     * chưa hỏi tới — hỏi lại mỗi lượt chỉ tốn hạn mức mà không đổi được gì. */
    // Chạy thử: tạo chỗ nhớ TRƯỚC khi chép opts cho syncInvoices bên dưới — tạo muộn thì bản chép giữ Map riêng
    if (!opts.apply && !opts.manhTrongLuot) opts.manhTrongLuot = new Map()
    const ma = [...new Set(phieu.map((kv: any) => String(kv.code)))]
    const trenHD = await tienPhieuTrenHoaDon(sp, opts, ma)
    const rieng = await docDongTraNoRieng(sp, ma)
    const conThieu = new Map<string, number>()
    for (const kv of phieu) {
        const m = String(kv.code)
        if (conThieu.has(m)) continue
        const r = rieng.get(m)
        if (r === 'giu' || (r && r.amount === null)) continue   // lượt khác đang ghi / dòng đã khoá sổ có chủ đích
        const thieu = Math.abs(Number(kv.amount) || 0) - (trenHD.get(m) || 0) - (r ? Number(r.amount) || 0 : 0)
        if (thieu > 1) conThieu.set(m, thieu)
    }
    const la = phieu.filter((kv: any) => conThieu.has(String(kv.code)))
    kq.phieuLa = la.length
    const timDu = new Set<string>()   // mã đã thấy đủ phần còn thiếu trên các hoá đơn hỏi lại
    const trongLuot = opts.apply ? null : (opts.manhTrongLuot ?? null)

    const theoKhach = new Map<string, any[]>()
    for (const kv of la) {
        const k = String(kv.partnerId)
        if (!theoKhach.has(k)) theoKhach.set(k, [])
        theoKhach.get(k)!.push(kv)
    }
    for (const [kvKhach, ds] of theoKhach) {
        if (!lay) break
        if (kq.hoaDonHoiLai >= hoaDonToiDa || hetGio()) { kq.hetNganSach = true; break }
        const localKhach = await findMap(sp, 'customer', kvKhach)
        if (!localKhach) continue   // khách chưa nối ⇒ sổ quỹ ghi phiếu thu chung như cũ
        // Mã → số tiền chưa thấy được phân bổ (chỉ PHẦN còn thiếu — mẩu Kengi đã giữ không tính lại)
        const conTim = new Map<string, number>(ds.map((kv: any) => [String(kv.code), conThieu.get(String(kv.code)) || 0]))
        const hoaDonNo: any[] = await sp.transaction.findMany({
            where: { customerId: localKhach, status: 'partial' },
            select: { id: true, receiptNumber: true },
            orderBy: { createdAt: 'asc' },
            take: moiKhach * 2,
        })
        // Chỉ hoá đơn đến từ KiotViet (có bản nối) — phiếu bán tạo tại Kengi thì KiotViet không biết
        const noiHd: any[] = hoaDonNo.length
            ? await sp.kiotVietMap.findMany({ where: { entity: 'invoice', localId: { in: hoaDonNo.map((h: any) => h.id) } }, select: { localId: true } })
            : []
        const tuKV = new Set(noiHd.map((r: any) => String(r.localId)))
        const canHoi = hoaDonNo.filter((h: any) => tuKV.has(String(h.id))).slice(0, moiKhach)
        // Mẩu Kengi ĐANG giữ trên các hoá đơn sắp hỏi (chạy thử: hoá đơn lượt này sẽ dựng lại thì theo KiotViet) —
        // chỉ phần KiotViet ghi NHIỀU HƠN mới là phần mới tìm thấy
        const dangGiu = new Map<string, number>()
        if (canHoi.length) {
            const g: any[] = await sp.payment.findMany({
                where: { transactionId: { in: canHoi.map((h: any) => h.id) }, reference: { in: [...conTim.keys()] } },
                select: { transactionId: true, reference: true, amount: true, type: true },
            })
            for (const p of g) {
                if (p.type === 'credit') continue
                const k = `${p.transactionId}|${p.reference}`
                dangGiu.set(k, (dangGiu.get(k) || 0) + (Number(p.amount) || 0))
            }
        }
        const giuTren = (hd: any, m: string) => trongLuot?.has(String(hd.receiptNumber))
            ? (trongLuot.get(String(hd.receiptNumber))!.get(m) || 0)
            : (dangGiu.get(`${hd.id}|${m}`) || 0)
        const layVe: any[] = []
        for (const hd of canHoi) {
            if (kq.hoaDonHoiLai >= hoaDonToiDa || hetGio()) { kq.hetNganSach = true; break }
            kq.hoaDonHoiLai++
            let kvHd: any = null
            try {
                kvHd = await lay(hd.receiptNumber)
            } catch (e: any) {
                noteError(c, `Hỏi lại HĐ ${hd.receiptNumber} để gắn phiếu thu mới: ${String(e?.message || e).slice(0, 120)}`)
                continue
            } finally {
                if (nghiMs) await new Promise(r => setTimeout(r, nghiMs))
            }
            if (!kvHd?.code) continue
            layVe.push(kvHd)
            const kvTheoMa = new Map<string, number>()
            for (const p of Array.isArray(kvHd.payments) ? kvHd.payments : []) {
                const m = String(p?.code || '')
                if (!conTim.has(m) || Number(p?.status) === 1) continue
                kvTheoMa.set(m, (kvTheoMa.get(m) || 0) + (Number(p?.amount) || 0))
            }
            for (const [m, tien] of kvTheoMa) {
                const moi = tien - giuTren(hd, m)
                if (moi <= 0) continue
                const con = conTim.get(m)! - moi
                if (con <= 1) { conTim.delete(m); timDu.add(m) }
                else conTim.set(m, con)
            }
            if (!conTim.size) break   // đã thấy đủ chỗ KiotViet phân bổ mọi phiếu lạ của khách này
        }
        if (layVe.length) {
            const cHd = newCounters()
            await syncInvoices(sp, layVe, { ...opts, rebuildLines: false, updateOnly: true }, cHd)
            kq.hoaDonCapNhat += cHd.updated
            for (const e of cHd.errors) if (!e.startsWith('bỏ qua')) noteError(c, e)
        }
    }

    /* PHIẾU THU ĐÃ HUỶ BÊN KIOTVIET MÀ KENGI VẪN GIỮ TRÊN HOÁ ĐƠN (12/11/2026).
     * Đo HUTI HD032073: thu ngân huỷ phiếu TTHD032073 (4.956.000) ⇒ KiotViet giữ hoá đơn "Hoàn thành", totalPayment 0,
     * phiếu trong sổ quỹ status 1 "Đã hủy". Nhưng hoá đơn KHÔNG có modifiedDate và không bắn invoice.update ⇒ lượt đêm
     * không kéo lại; còn đoạn trên chỉ tìm phiếu MỚI (bỏ status 1) ⇒ Kengi giữ phiếu ma mãi: sổ quỹ đếm tiền không có
     * thật, đơn "đã thu đủ" trong khi khách còn nợ. Nay: mã huỷ nào còn nằm trên Payment ⇒ hỏi lại hoá đơn, CHỈ dựng lại
     * khi chính hoá đơn KiotViet cũng ghi phiếu đó đã huỷ (đường dựng lại phiếu thu sẵn có của syncInvoices). */
    const maHuy = [...new Set((banGhi || []).filter((kv: any) => kv?.code
        && (Number(kv?.status) === 1 || /hủy|huỷ|cancel|void/i.test(String(kv?.statusValue || '')))
        && String(kv?.partnerType || '').toUpperCase() === 'C'
        && cashflowDirection(kv) === 'in').map((kv: any) => String(kv.code)))]
    if (maHuy.length && lay) {
        const conGiu: any[] = []
        for (let i = 0; i < maHuy.length; i += 500) {
            conGiu.push(...await sp.payment.findMany({ where: { reference: { in: maHuy.slice(i, i + 500) } }, select: { transactionId: true, reference: true } }))
        }
        const txIds = [...new Set(conGiu.map((p: any) => String(p.transactionId)).filter(Boolean))]
        const noiHuy: any[] = txIds.length
            ? await sp.kiotVietMap.findMany({ where: { entity: 'invoice', localId: { in: txIds } }, select: { localId: true } })
            : []
        const tuKVHuy = new Set(noiHuy.map((r: any) => String(r.localId)))
        const layVeHuy: any[] = []
        for (const id of txIds.filter(x => tuKVHuy.has(x))) {
            if (kq.hoaDonHoiLai >= hoaDonToiDa || hetGio()) { kq.hetNganSach = true; break }
            const hd = await sp.transaction.findUnique({ where: { id }, select: { receiptNumber: true } })
            if (!hd?.receiptNumber) continue
            kq.hoaDonHoiLai++
            let kvHd: any = null
            try {
                kvHd = await lay(hd.receiptNumber)
            } catch (e: any) {
                noteError(c, `Hỏi lại HĐ ${hd.receiptNumber} để gỡ phiếu thu đã huỷ: ${String(e?.message || e).slice(0, 120)}`)
                continue
            } finally {
                if (nghiMs) await new Promise(r => setTimeout(r, nghiMs))
            }
            if (!kvHd?.code) continue
            const maGiu = new Set(conGiu.filter((p: any) => String(p.transactionId) === id).map((p: any) => String(p.reference)))
            const hoaDonXacNhan = (Array.isArray(kvHd.payments) ? kvHd.payments : [])
                .some((p: any) => maGiu.has(String(p?.code)) && Number(p?.status) === 1)
            if (hoaDonXacNhan) layVeHuy.push(kvHd)
        }
        if (layVeHuy.length) {
            const cHd = newCounters()
            await syncInvoices(sp, layVeHuy, { ...opts, rebuildLines: false, updateOnly: true }, cHd)
            kq.hoaDonCapNhat += cHd.updated
            kq.hoaDonGoPhieuHuy = layVeHuy.length
            for (const e of cHd.errors) if (!e.startsWith('bỏ qua')) noteError(c, e)
        }
    }

    const ghiNgoai = opts.ghiPhanDu
    await syncCashflow(sp, banGhi, {
        ...opts,
        ghiPhanDu: (d) => { if (kq.phanDu!.length < 300) kq.phanDu!.push(d); ghiNgoai?.(d) },
    }, c)
    kq.conLa = [...new Set(la.map((kv: any) => String(kv.code)))].filter(m => !timDu.has(m))
    noteSample(c, { phieuThu: kq.phieuThuKhach, la: kq.phieuLa, hoiLaiHoaDon: kq.hoaDonHoiLai, capNhatHoaDon: kq.hoaDonCapNhat, conLa: kq.conLa.length })
    return kq
}

/**
 * Khách vừa đổi bên KiotViet ⇒ kéo phiếu thu mới của ĐÚNG các khách đó. KiotViet KHÔNG có webhook
 * cho phiếu thu: khách trả nợ thì nó chỉ bắn `customer.update` (đo nhật ký HUTI 23/10/2026).
 * Một lần /cashflow cho `soNgay` gần nhất, lọc theo partnerId. null = không có phiếu nào của họ.
 */
export async function keoPhieuThuTheoKhach(
    sp: any, opts: SyncOptions, kvKhachIds: (string | number)[], c: SyncCounters, soNgay = 2,
): Promise<KetQuaKeoPhieuThu | null> {
    const ids = new Set(kvKhachIds.map(x => String(x ?? '').trim()).filter(Boolean))
    if (!ids.size || !opts.creds) return null
    const bayGio = Date.now()
    const { items } = await KV.cashflow(opts.creds, {
        startDate: kvDate(new Date(bayGio - soNgay * 86400_000)),
        endDate: kvDate(new Date(bayGio + 3600_000)),
    }, { pageSize: 100, maxPages: 5 })
    const cuaKhach = (items || []).filter((kv: any) => ids.has(String(kv?.partnerId ?? '')))
    if (!cuaKhach.length) return null
    return keoPhieuThuKhach(sp, opts, cuaKhach, c, { hoaDonToiDa: 15 })
}

/**
 * GOM WEBHOOK KHÁCH DỒN DẬP mà KHÔNG LÀM RƠI PHIẾU (11/11/2026).
 *
 * KiotViet bắn vài `customer.update` liền nhau cho một lần thu nợ. Bản 23/10 bỏ mọi webhook của cùng khách tới trong 20 giây
 * sau lượt kéo trước. Đo HUTI 11/11/2026 (khách trả 30,4 triệu): thu ngân gõ nhầm số tiền (phiếu TT…489, huỷ ngay), nhập lại
 * phiếu đúng TT…490 sau ~50 giây — ba webhook tới trong 14 giây; lượt kéo chạy theo webhook ĐẦU (lúc phiếu đúng chưa có), hai
 * webhook sau bị bỏ ⇒ phiếu đúng không về, lịch sử công nợ thiếu phiếu thu tới nhịp 2 giờ kế.
 *
 * Luật mới: chỉ bỏ webhook khi khách đó ĐANG CÓ một lượt kéo XẾP HÀNG CHƯA CHẠY (lượt ấy chạy sau, sẽ thấy hết). Lượt đã BẮT
 * ĐẦU chạy thì webhook tới thêm được xếp MỘT lượt nữa sau nó — không bao giờ có webhook nào tới sau lần đọc sổ quỹ cuối cùng mà
 * không được đọc lại. Mỗi khách nhiều nhất một lượt đang chạy + một lượt chờ.
 */
export function taoBoGomKeoPhieuThu() {
    const dangCho = new Set<string>()
    return {
        /** Khoá nào CẦN xếp một lượt kéo mới (và đánh dấu chúng đang chờ). */
        nhan(khoa: string[]): string[] {
            const can = [...new Set(khoa)].filter(k => k && !dangCho.has(k))
            for (const k of can) dangCho.add(k)
            return can
        },
        /** Gọi NGAY KHI lượt kéo bắt đầu chạy (trước khi đọc sổ quỹ). */
        batDau(khoa: string[]): void {
            for (const k of khoa) dangCho.delete(k)
        },
        get soDangCho() { return dangCho.size },
    }
}

const hangChoPhieuThu = new WeakMap<object, Promise<unknown>>()

/**
 * Mỗi cửa hàng MỘT hàng đợi trong tiến trình cho việc kéo phiếu thu: webhook khách dồn dập (cả
 * chục khách trong một phút khi thu ngân nhập phiếu hàng loạt) và nhịp 2 giờ không chạy chồng nhau
 * trên cùng hoá đơn. Giữa các bản Cloud Run thì chốt ở DB (giuMap + khoá advisory) lo.
 */
export function xepHangPhieuThu<T>(sp: any, viec: () => Promise<T>): Promise<T> {
    const truoc = hangChoPhieuThu.get(sp) ?? Promise.resolve()
    const sau = truoc.catch(() => { /* lượt trước hỏng đã tự ghi lỗi của nó */ }).then(viec)
    hangChoPhieuThu.set(sp, sau.catch(() => { /* như trên */ }))
    return sau
}

/**
 * Dò chiều tiền của bản ghi sổ quỹ. Không chắc thì trả null (xem ghi chú trên).
 *
 * CHỐT TỪ DỮ LIỆU THẬT (HUTI, 06/08/2026 — không phải suy diễn từ tài liệu):
 *   THU: code TT…/TTHD… · cashGroup "Tiền khách trả" · origin "Pay"      ·
 *        partnerType "C" · amount DƯƠNG
 *   CHI: code PC…        · cashGroup "Tiền trả NCC"   · origin "Purchase" ·
 *        partnerType "S" · amount ÂM
 * Năm dấu hiệu này đi cùng nhau; xét lần lượt để một trường đổi tên bên KiotViet
 * không làm câm cả bộ.
 */
function cashflowDirection(kv: any): 'in' | 'out' | null {
    // 1. Nhóm sổ quỹ — chuỗi người đọc được, rõ nghĩa nhất
    const g = String(kv?.cashGroup || '').toLowerCase()
    if (/trả ncc|tra ncc|chi/.test(g)) return 'out'
    if (/khách trả|khach tra|thu/.test(g)) return 'in'

    // 2. Nguồn phát sinh
    const o = String(kv?.origin || '').toLowerCase()
    if (o === 'purchase') return 'out'
    if (o === 'pay') return 'in'

    // 3. Tiền tố mã phiếu
    const code = String(kv?.code || '').toUpperCase()
    if (/^(PC|CT|TC)/.test(code)) return 'out'
    if (/^TT/.test(code)) return 'in'

    // 4. Đối tác: S = nhà cung cấp (chi), C = khách hàng (thu)
    const p = String(kv?.partnerType || '').toUpperCase()
    if (p === 'S') return 'out'
    if (p === 'C') return 'in'

    // 5. Dấu của số tiền
    const raw = Number(kv?.amount)
    if (Number.isFinite(raw) && raw !== 0) return raw > 0 ? 'in' : 'out'

    return null
}

// ─── WEBHOOK ────────────────────────────────────────────────────────────────

/**
 * Chuẩn hoá payload webhook. KiotViet gửi khoá VIẾT HOA (`Notifications`,
 * `Action`, `Data`) nhưng tài liệu công khai không cam kết — nhận cả hai kiểu
 * để một lần đổi chữ hoa/thường bên họ không làm câm cả cổng nhận.
 */
export function parseWebhookPayload(body: any): { action: string; data: any[] }[] {
    const notis = body?.Notifications || body?.notifications
    if (!Array.isArray(notis)) return []
    return notis.map((n: any) => ({
        action: String(n?.Action || n?.action || '').toLowerCase(),
        data: Array.isArray(n?.Data || n?.data) ? (n.Data || n.data).map(chuanHoaKhoa) : [],
    })).filter(n => n.action)
}

/**
 * ĐƯA TÊN TRƯỜNG WEBHOOK VỀ CÙNG DẠNG VỚI REST API.
 *
 * KiotViet dùng HAI kiểu đặt tên tuỳ sự kiện (đo trên payload thật 08/08/2026):
 *   customer.update → PascalCase: Id, Code, Name, ContactNumber, TaxCode…
 *   stock.update    → PascalCase: ProductId, ProductCode, OnHand…
 *   invoice.update  → camelCase : id, code, purchaseDate, invoiceDetails…
 *
 * Các hàm đồng bộ viết theo REST API (camelCase), nên payload PascalCase vào là
 * mọi trường đều `undefined` → bản ghi bị bỏ qua lặng lẽ. Webhook khách hàng vì
 * vậy CHƯA BAO GIỜ chạy được. Hạ chữ đầu của mọi khoá là xong, và làm luôn cho
 * cả cấp con để phòng khi họ đổi thêm chỗ khác.
 */
function chuanHoaKhoa(v: any): any {
    if (Array.isArray(v)) return v.map(chuanHoaKhoa)
    if (!v || typeof v !== 'object' || v instanceof Date) return v
    const out: any = {}
    for (const [k, val] of Object.entries(v)) {
        if (k.startsWith('__')) continue          // __type: rác của .NET, bỏ
        const key = k.charAt(0).toLowerCase() + k.slice(1)
        // Giữ cả khoá gốc nếu đụng nhau, ưu tiên khoá đã chuẩn hoá
        out[key] = chuanHoaKhoa(val)
    }
    return out
}

/**
 * Kiểm chữ ký webhook.
 *
 * Tài liệu công khai của KiotViet KHÔNG mô tả công thức ký (đã tra 05/08/2026);
 * nguồn cộng đồng nói `x-signature` = HMAC-SHA256 của (data + timestamp +
 * retailerCode + secretKey) nhưng không rõ đâu là KHOÁ đâu là THÔNG ĐIỆP.
 * Nên ở đây thử vài biến thể hợp lý; khớp một cái là đạt.
 *
 * LỚP BẢO VỆ CHÍNH KHÔNG PHẢI CHỮ KÝ mà là TOKEN BÍ MẬT TRONG URL (32 byte
 * ngẫu nhiên) — kẻ lạ không đoán được đường dẫn thì không gọi tới được. Chữ ký
 * là lớp thứ hai: chưa bật `strictSignature` thì sai chữ ký vẫn nhận nhưng ghi
 * cờ để soi lại; bật rồi thì từ chối thẳng.
 */
export function verifyWebhookSignature(
    rawBody: string, signature: string, timestamp: string, retailer: string, secret: string,
): boolean {
    if (!secret || !signature) return false
    const candidates = [
        // (thông điệp, khoá)
        [rawBody + timestamp + retailer, secret],
        [rawBody + timestamp + retailer + secret, secret],
        [rawBody, secret],
        [rawBody + timestamp, secret],
        [timestamp + rawBody, secret],
    ]
    const given = signature.trim().toLowerCase()
    for (const [msg, key] of candidates) {
        const hex = crypto.createHmac('sha256', key).update(msg, 'utf8').digest('hex').toLowerCase()
        const b64 = crypto.createHmac('sha256', key).update(msg, 'utf8').digest('base64')
        if (given === hex || signature.trim() === b64) return true
    }
    return false
}
