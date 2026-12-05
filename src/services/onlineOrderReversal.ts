// ═══════════════════════════════════════════════════════════════════════════════
//  ONLINE ORDER REVERSAL — đảo mọi hiệu ứng khi đơn sàn bị HỦY/HOÀN:
//    (a) hoàn kho theo items của đơn (nếu đã trừ — cờ stockDeducted)
//    (b) void Transaction đã convert từ đơn (receiptNumber ONLINE-<orderNumber>)
//    (c) đảo bút toán SALE-/VAT-/DISC-/COGS-/COLLECT- (reference REV-<refGốc>)
//
//  PHIẾU ĐANG CHỜ HÀNG HOÀN VỀ (05/12/2026) — phiếu bán mang dấu chờ của đường đảo theo tiền sàn hoàn
//  (services/daoPhieuDonHoanTien, công tắc DAO_PHIEU_HOAN_TIEN=khi-hang-ve) ⇒ KHÔNG làm (a) và KHÔNG đảo COGS-:
//  kho + giá vốn chỉ trạm quay mở, lúc ghi hàng về NGUYÊN VẸN (congKhoKhiHangVeNguyenVen). Trước ngày này webhook /
//  đổi trạng thái tay tới SAU lúc đảo vẫn giành cờ stockDeducted và cộng kho sớm cho phiếu đang chờ.
//  opts.choHangVe = chính lời gọi này huỷ phiếu KÈM dấu chờ (returnSync qua daoDonSanDaHoanTien).
//
//  IDEMPOTENT — gọi nhiều lần vô hại:
//    - kho:      updateMany({ stockDeducted: true → false }) là atomic claim,
//                lần 2 count=0 → bỏ qua (chống race hoàn 2 lần)
//    - hóa đơn:  chỉ void khi status chưa 'voided'
//    - bút toán: reference @unique → create trùng ném P2002 = đã đảo rồi, bỏ qua
//
//  Gọi từ: webhook Shopee/TikTok khi đơn hủy, returnSync khi refunded (qua daoDonSanDaHoanTien — theo
//  công tắc), PUT /online-orders/:id/status + bulk-update khi chuyển cancelled/returned, MCP.
// ═══════════════════════════════════════════════════════════════════════════════

import { adjustSellableStock } from '../lib/warehouseHelper'
import { moTaLoi } from '../lib/gomLoi'
import { cheDoKhoTuBien, DAU_DAO_HOAN_TIEN, DAU_CHO_HANG_VE, DAU_DA_CONG_KHO } from '../lib/donHoanTienSan'
import { khoaThuTach } from '../lib/autoJournal'
import { ngayButToan } from '../lib/vnTime'

type StorePrisma = any

// Trạng thái CHUNG CUỘC cần đảo hiệu ứng. IN_CANCEL/cancelling là "chờ duyệt hủy"
// — chưa đảo (sàn có thể từ chối, đơn quay lại trạng thái cũ).
const REVERSAL_STATUSES = new Set(['CANCELLED', 'cancelled', 'TO_RETURN', 'returned'])

/** Đơn đã huỷ / hoàn hoặc đang trả hàng — chỉ để NHẬN DIỆN (vd phiếu nhặt hàng báo "đơn đã huỷ"), KHÔNG quyết định
 *  đảo sổ. Đảo hay không thì hỏi isReversalStatus. */
export function laTrangThaiHuyHoan(status?: string | null): boolean {
    return !!status && REVERSAL_STATUSES.has(status)
}

/**
 * Có ĐẢO SỔ đơn sàn khi đơn mang trạng thái này không.
 *
 * TO_RETURN (đổi 02/12/2026): TO_RETURN = khách MỚI YÊU CẦU trả — vụ còn có thể bị sàn đóng, khiếu nại thắng, hay
 * chỉ trả một phần. Đảo cả đơn ngay lúc đó đã làm sai trên dữ liệu thật (đo 22/10/2026): có đơn KHÔNG được hoàn mà
 * vẫn bị đảo, đơn bị đảo sớm khi vụ còn mở, đơn chỉ trả một phần món mà bị đảo cả đơn; và vụ kết thúc không hoàn
 * thì không có đường ghi lại doanh thu.
 * Đường đúng là đảo theo TIỀN sàn hoàn thật (services/daoPhieuDonHoanTien) — đường đó chỉ GHI khi bật công tắc
 * DAO_PHIEU_HOAN_TIEN=khi-hang-ve|cong-kho. Nên:
 *   - công tắc BẬT ⇒ TO_RETURN KHÔNG đảo nữa (đường tiền lo, đúng đơn đúng lúc);
 *   - công tắc TẮT ⇒ giữ cách cũ: với Shopee đây là đường DUY NHẤT tới đảo (không có REFUND_PAID) — bỏ khi công tắc
 *     còn tắt thì đơn hoàn tiền thật giữ nguyên doanh thu.
 * Bật công tắc = chuyển hẳn sang đảo theo tiền, một bước. `env` truyền vào được chỉ cho bộ soát.
 */
export function isReversalStatus(status?: string | null, env: string | null | undefined = process.env.DAO_PHIEU_HOAN_TIEN): boolean {
    if (!status) return false
    if (status === 'TO_RETURN') return cheDoKhoTuBien(env) === null
    return REVERSAL_STATUSES.has(status)
}

// Các prefix bút toán tự sinh cho 1 receiptNumber (xem src/lib/autoJournal.ts —
// KHÔNG đổi các prefix này, DELETE /api/tax/auto-journal dọn theo chúng)
const JOURNAL_PREFIXES = ['SALE-', 'VAT-', 'DISC-', 'COGS-', 'COLLECT-'] as const

export interface ReversalOptions {
    userId?: string | null
    reason?: string
    /** Sàn đã hoàn tiền, chế độ khi-hang-ve: huỷ phiếu KÈM dấu chờ hàng về (cùng dấu daoMotPhieu ghi), đảo doanh thu,
     *  GIỮ kho + giá vốn tới khi trạm quay ghi hàng về nguyên vẹn. Phiếu đã huỷ / đã trả từ trước ⇒ không gắn dấu. */
    choHangVe?: boolean
}

export interface ReversalResult {
    stockRestored: boolean
    transactionVoided: boolean
    journalsReversed: number
    /** phiếu đang chờ hàng hoàn về ⇒ lần này KHÔNG cộng kho, KHÔNG đảo COGS- */
    giuKhoChoHangVe?: boolean
}

/* Bút toán đảo mang ngày HÔM NAY theo giờ VN (04/12/2026, hàm chung lib/vnTime) — bản cũ cắt UTC: huỷ đơn lúc
 * 00:00–06:59 sáng ghi đảo sang hôm trước, mùng 1 rơi về kỳ trước (có thể đã khoá sổ). */
const fmtDate = (d?: unknown) => ngayButToan(d)

/** Phiếu bán đã huỷ theo tiền sàn hoàn mà hàng CHƯA về: mang dấu chờ, chưa mang dấu đã cộng. Kho + giá vốn của phiếu này
 *  chỉ trạm quay mở (services/daoPhieuDonHoanTien.congKhoKhiHangVeNguyenVen). */
export function phieuDangChoHangVe(notes?: string | null): boolean {
    const n = String(notes ?? '')
    return n.includes(DAU_CHO_HANG_VE) && !n.includes(DAU_DA_CONG_KHO)
}

/** Huỷ phiếu bán KÈM dấu chờ hàng về — chuỗi y hệt daoMotPhieu ghi, nên trạm quay nhận ra phiếu và lần đảo sau không
 *  cộng kho sớm. Chốt bằng trạng thái + ghi chú CŨ: đường khác vừa sửa phiếu thì đọc lại, thử lại. Phiếu đã huỷ / đã trả
 *  ⇒ không đụng (đường đã huỷ nó lo kho). Trả bản phiếu mới nhất. */
async function huyPhieuChoHangVe(sp: StorePrisma, tx: any, lyDo: string, maDon: string, result: ReversalResult): Promise<any> {
    let t = tx
    for (let lan = 0; lan < 3 && t; lan++) {
        if (t.status === 'voided' || t.status === 'returned') return t
        const them = ` | ${DAU_DAO_HOAN_TIEN} ${fmtDate(new Date())}: ${lyDo}`.slice(0, 700) + ` ${DAU_CHO_HANG_VE}`
        const notes = `${String(t.notes ?? '')}${them}`
        const n = await sp.transaction.updateMany({
            where: { id: t.id, status: t.status, notes: t.notes ?? null },
            data: { status: 'voided', notes },
        })
        if (n.count === 1) {
            result.transactionVoided = true
            console.log(`[OrderReversal] ✅ Huỷ phiếu ${t.receiptNumber} (đơn ${maDon}) — chờ hàng hoàn về mới cộng kho`)
            return { ...t, status: 'voided', notes }
        }
        t = await sp.transaction.findFirst({ where: { id: t.id } })
    }
    if (t && t.status !== 'voided' && t.status !== 'returned') {
        console.warn(`[OrderReversal] ${maDon}: phiếu bị sửa liên tục, không gắn được dấu chờ hàng về — đảo theo đường cũ`)
    }
    return t
}

/**
 * Đảo toàn bộ hiệu ứng của một đơn sàn đã hủy/hoàn. `order` cần tối thiểu
 * { id, orderNumber } — items sẽ được nạp lại nếu thiếu. An toàn gọi lặp lại.
 */
export async function reverseOnlineOrderEffects(
    sp: StorePrisma,
    order: { id: string; orderNumber?: string; items?: any[] },
    opts: ReversalOptions = {},
    deps: { chinhKho?: typeof adjustSellableStock } = {},
): Promise<ReversalResult> {
    const result: ReversalResult = { stockRestored: false, transactionVoided: false, journalsReversed: 0, giuKhoChoHangVe: false }
    const chinhKho = deps.chinhKho || adjustSellableStock

    // Nạp bản mới nhất kèm items (caller thường chỉ có bản ghi không include items)
    const full = await sp.onlineOrder.findUnique({
        where: { id: order.id },
        include: { items: true },
    })
    if (!full) return result

    /* Shopee MII (lib/miiShopee.ts): phiếu bán CHỊU cho S-Retail ⇒ huỷ phải xoá NỢ khách và đảo bút toán bằng VOID- (cùng
     * nút Huỷ phiếu), cộng kho đúng số thẻ kho đã xuất. Đường chung bên dưới không xoá nợ và đảo bằng REV- — chạy cả hai là
     * đảo sổ hai lần. Giao hẳn cho lối huỷ của MII. */
    if (String((full as any).platform || '') === 'mii') {
        const { huyDonMiiTheoDon } = await import('./miiShopee')
        const daHuy = await huyDonMiiTheoDon(sp, full as any, opts.userId)
        return { stockRestored: daHuy, transactionVoided: daHuy, journalsReversed: 0 }
    }

    // ── Phiếu bán đã convert — đọc TRƯỚC bước kho (phiếu chờ hàng hoàn về thì không được cộng kho) ──────
    // orderSync đặt receiptNumber = `ONLINE-<orderNumber>` (orderNumber tự mang
    // prefix sàn SPE-/TIK-...). Quét thêm orderNumber trần đề phòng dữ liệu cũ.
    const receiptCandidates = [`ONLINE-${full.orderNumber}`, full.orderNumber].filter(Boolean) as string[]
    let tx = await sp.transaction.findFirst({
        where: { receiptNumber: { in: receiptCandidates } },
    })
    if (opts.choHangVe && tx) {
        tx = await huyPhieuChoHangVe(sp, tx, opts.reason || `Đơn ${full.orderNumber} sàn hoàn tiền`, full.orderNumber, result)
    }
    const giuKho = tx?.status === 'voided' && phieuDangChoHangVe(tx.notes)
    result.giuKhoChoHangVe = giuKho

    if (giuKho) {
        console.log(`[OrderReversal] ${full.orderNumber}: phiếu bán chờ hàng hoàn về — giữ kho + giá vốn, trạm quay ghi hàng về nguyên vẹn mới cộng`)
    } else {
        // ── (a) Hoàn kho — chỉ khi đơn ĐÃ trừ (stockDeducted=true) ──────────────
        // updateMany điều kiện stockDeducted:true là atomic: 2 request đồng thời chỉ
        // 1 bên claim được → không hoàn kho 2 lần. Đơn cũ trước khi có cờ (đã trừ
        // nhưng stockDeducted=false) không hoàn tự động được — chấp nhận, chỉnh tay.
        /* KHO MẸ — hoàn lại bên cửa hàng cho mượn tồn. Chủ shop: "khi hoàn về thì báo
         * cho HUTI hoàn trả lại sản phẩm" (10/09/2026).
         *
         * Chạy NGOÀI cờ `stockDeducted` và có cờ RIÊNG của nó: hai kho ở hai schema
         * nên có thể lệch trạng thái (con đã trừ, mẹ chưa, hoặc ngược lại). Buộc chung
         * một cờ là một bên hoàn hụt vĩnh viễn.
         *
         * Cộng lại ĐÚNG BẰNG phiếu đã xuất chứ không tính lại từ dòng hàng — đường trừ
         * dùng số đã quy đổi, đường hoàn ở dưới dùng `item.quantity` thô, hai số khác
         * nhau (lỗi tồn đọng ghi 09/09). Xem lib/khoMe.ts. */
        try {
            const { moKhoMe, hoanKhoMe } = await import('../lib/khoMe')
            const khoMe = await moKhoMe(sp)
            if (khoMe) {
                const kq = await hoanKhoMe(sp, khoMe, full.id, full.orderNumber)
                if (kq.daHoan > 0) console.log(`[KhoMe] ${full.orderNumber}: hoàn ${kq.daHoan} dòng về kho mẹ ${khoMe.ma}`)
                for (const b of kq.boQua) console.warn(`[KhoMe] ${full.orderNumber}: ${b}`)
            }
        } catch (e: any) {
            console.error(`[KhoMe] ${full.orderNumber}: hoàn kho mẹ hỏng — ${moTaLoi(e)}`)
        }

        const claim = await sp.onlineOrder.updateMany({
            where: { id: full.id, stockDeducted: true },
            data: { stockDeducted: false },
        })
        if (claim.count > 0) {
            result.stockRestored = true
            /* Thẻ kho 'in' cho MỌI dòng ĐÃ cộng (05/12/2026). Bản cũ chỉ ghi dòng có sẵn item.productId: dòng khớp theo SKU
             * được cộng tồn mà thẻ kho không có dòng nào, trong khi đường trừ (PUT status — lib/theKhoXuatDonSan) ghi thẻ xuất
             * cho cả dòng khớp SKU ⇒ thẻ kho lệch đúng số đó. Cộng hỏng ⇒ không ghi thẻ (thẻ phải nói đúng việc đã làm). */
            const daCong: Array<{ productId: string; item: any }> = []
            for (const item of full.items || []) {
                try {
                    // Ưu tiên productId (chính xác), fallback resolve từ SKU — mirror kho
                    // main qua adjustSellableStock. Đơn sàn không có branchId → null
                    // (kho main null-branch, khớp cách trừ kho ở PUT status/convert).
                    let productId: string | null = item.productId ?? null
                    if (!productId && item.sku) {
                        const p = await sp.product.findFirst({ where: { sku: item.sku } })
                        productId = p?.id ?? null
                    }
                    if (productId) {
                        await chinhKho(sp, productId, null, item.quantity)
                        daCong.push({ productId, item })
                    }
                } catch (e: any) {
                    console.error(`[OrderReversal] Hoàn kho lỗi cho item ${item.productName} (đơn ${full.orderNumber}):`, e.message)
                }
            }
            // Log sổ kho (best-effort) cho các dòng đã cộng
            for (const { productId, item } of daCong) {
                try {
                    await sp.inventoryTransaction.create({
                        data: {
                            type: 'in',
                            productId,
                            productName: item.productName,
                            productSku: item.sku || '',
                            quantity: item.quantity,
                            reason: 'Hoàn kho do hủy/hoàn đơn online',
                            note: opts.reason || `Đơn ${full.orderNumber} hủy/hoàn`,
                            referenceId: `ONLINE-${full.orderNumber}`,
                            referenceType: 'sale',
                            userId: opts.userId || null,
                            userName: 'Hệ thống',
                        },
                    })
                } catch { /* log kho không được phép chặn luồng đảo */ }
            }
            console.log(`[OrderReversal] ✅ Hoàn kho ${full.items?.length || 0} items cho đơn ${full.orderNumber}`)
        }
    }

    // ── (b) Void Transaction đã convert (đã đọc ở trên) ─────────────────────
    if (tx && tx.status !== 'voided') {
        const voided = await sp.transaction.updateMany({
            where: { id: tx.id, NOT: { status: 'voided' } },
            data: { status: 'voided' },
        })
        result.transactionVoided = voided.count > 0
        // KHÔNG hoàn kho TransactionItem ở đây: cả 2 đường trừ kho (PUT status
        // và convert trong orderSync) đều claim chung cờ stockDeducted trước khi
        // trừ → cờ là NGUỒN SỰ THẬT DUY NHẤT, bước (a) đã hoàn đủ. Hoàn thêm
        // theo TransactionItem sẽ thành hoàn 2 lần.
        if (result.transactionVoided) {
            console.log(`[OrderReversal] ✅ Voided transaction ${tx.receiptNumber} (đơn ${full.orderNumber})`)
        }
    }

    // ── (c) Đảo bút toán SALE-/VAT-/DISC-/COGS-/COLLECT- ────────────────────
    // Với mỗi ref đang tồn tại → tạo bút toán đảo (đổi chỗ Nợ/Có, cùng amount),
    // reference = 'REV-' + refGốc. Ref @unique → P2002 = đã đảo rồi, bỏ qua.
    const refs: string[] = []
    const receiptSet = new Set<string>(receiptCandidates)
    if (tx?.receiptNumber) receiptSet.add(tx.receiptNumber)
    for (const rn of receiptSet) {
        for (const p of JOURNAL_PREFIXES) {
            if (giuKho && p === 'COGS-') continue   // giá vốn giữ tới khi hàng về — trạm quay đảo cùng lúc cộng kho
            refs.push(`${p}${rn}`)
        }
        // Thu tách theo tài khoản (COLLECT-<số>-111 / -112, autoJournal 04/12/2026) — đơn sàn hiện không sinh khoá này
        // (Nợ 131-<SÀN>), nhưng phiếu nào có thì đảo hụt một vế là tiền thu còn treo trên sổ sau khi đơn đã huỷ.
        refs.push(...khoaThuTach(rn))
    }
    try {
        const entries = await sp.journalEntry.findMany({ where: { reference: { in: refs } } })
        const today = fmtDate(new Date())
        for (const e of entries) {
            try {
                await sp.journalEntry.create({
                    data: {
                        date: today,
                        description: `Đảo bút toán do hủy/hoàn đơn ${full.orderNumber}`,
                        // Đổi chỗ Nợ/Có so với bút toán gốc (vd SALE Nợ 131-SHOPEE /
                        // Có 511 → đảo thành Nợ 511 / Có 131-SHOPEE, giảm phải thu sàn)
                        debitAccount: e.creditAccount,
                        debitAccountName: e.creditAccountName,
                        creditAccount: e.debitAccount,
                        creditAccountName: e.debitAccountName,
                        amount: e.amount,
                        reference: `REV-${e.reference}`,
                        referenceType: e.referenceType, // giữ nhóm 'online'/'sale' như bản gốc
                        branchId: e.branchId,
                        createdBy: opts.userId || null,
                    },
                })
                result.journalsReversed++
            } catch (err: any) {
                if (err?.code !== 'P2002') {
                    console.error(`[OrderReversal] Đảo bút toán ${e.reference} lỗi:`, err.message)
                }
                // P2002 = REV- đã tồn tại (đảo rồi) — im lặng bỏ qua
            }
        }
    } catch (e: any) {
        // Bảng JournalEntry có thể chưa tồn tại ở schema cũ — không chặn luồng
        console.warn(`[OrderReversal] Không quét được bút toán cho đơn ${full.orderNumber}:`, e.message)
    }

    if (result.journalsReversed > 0) {
        console.log(`[OrderReversal] ✅ Đảo ${result.journalsReversed} bút toán cho đơn ${full.orderNumber}`)
    }
    return result
}
