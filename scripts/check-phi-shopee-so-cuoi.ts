/**
 * Kiểm LUẬT SỐ CUỐI phí Shopee (30/11/2026, lib/phiShopeeHoanTat) — npx tsx scripts/check-phi-shopee-so-cuoi.ts
 *
 * TOÀN SỐ GIẢ (repo công khai). Chuyện cần canh:
 *   Đơn Shopee hoàn tiền SAU khi đã quyết toán: escrow_amount ÂM (chỉ còn phí bảo vệ vận chuyển) hoặc escrow_amount vẫn
 *   DƯƠNG kèm dòng điều chỉnh "Trả hàng/ Hoàn tiền" âm. Luật cũ (escrow > 0 || phí > 0, thực nhận = escrow_amount) xếp kiểu
 *   thứ nhất là "chưa có số" và ghi kiểu thứ hai bằng số trước điều chỉnh ⇒ sổ ghi LÃI cho đơn LỖ.
 *   A. soCuoiEscrow ra đúng số cuối cho từng kiểu; đơn thường y hệt luật cũ.
 *   B. công tắc DOC_LAI_PHI_SO_CUOI (mặc định BẬT từ 02/12/2026 khi chủ shop duyệt; trước đó TẮT): '0' ⇒ y luật cũ.
 *   C. getEscrowDetail đọc đúng trường thô; nemLoi ⇒ lỗi token / hạn mức NÉM, "không thấy đơn" ⇒ null.
 *   D. lượt theo lịch ở chế độ số cuối: nhặt đơn hoàn tất chưa có phí / quá 45 ngày / đã có dấu mà phiếu trả đổi SAU dấu.
 *   E. quét lại trong bảng: chạy thử KHÔNG ghi gì (kể cả CREATE TABLE); con trỏ không nhảy qua đơn chưa hỏi.
 *   F. quét lại đơn đã dọn (PhiSanDon): dò gian, lỗi mạng ≠ chưa có số, chạy thử không ghi, ghi có điều kiện, chạy lại hội tụ.
 *   G. soát nguồn: mọi đường TỰ GHI phí Shopee đi qua MỘT luật; route admin mặc định chạy thử.
 */
import fs from 'fs'
import path from 'path'
import {
    soCuoiEscrow, soLuatCu, soPhiTuEscrow, dungSoCuoi, docLaiPhiHoanTat, daDocLaiPhiCuoi, soatLaiTrongBang, soatLaiDaDon,
    NGUON_SOAT_MAC_DINH, type EscrowGon,
} from '../src/lib/phiShopeeHoanTat'
import { ShopeeService } from '../src/services/platforms/shopee'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${typeof thucTe === 'string' ? thucTe : JSON.stringify(thucTe)}` : ''}`) }
}
const so = (s: any) => s && `${s.phi}/${s.thucNhan}/${s.loai}`

/* ── số giả ─────────────────────────────────────────────────────────────────────────────────────────────────────────── */
const R1: EscrowGon = { escrowAmount: -2_700, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: -2_700, dieuChinh: 0, lyDoDieuChinh: [], giaBan: 0, hoanTien: -150_000 }
const R2: EscrowGon = { escrowAmount: 120_000, totalFees: 9_000, affiliateFee: 0, escrowSauDieuChinh: -6_000, dieuChinh: -126_000, lyDoDieuChinh: ['Trả hàng/ Hoàn tiền: -126000'], giaBan: 0, hoanTien: 0 }
const THUONG: EscrowGon = { escrowAmount: 86_000, totalFees: 44_000, affiliateFee: 0, escrowSauDieuChinh: 86_000, dieuChinh: 0, lyDoDieuChinh: [], giaBan: 130_000, hoanTien: 0 }
const DIEU_CHINH: EscrowGon = { escrowAmount: 86_000, totalFees: 44_000, affiliateFee: 0, escrowSauDieuChinh: 91_000, dieuChinh: 5_000, lyDoDieuChinh: ['Hoàn phí: 5000'], giaBan: 130_000, hoanTien: 0 }
const BOI_THUONG: EscrowGon = { escrowAmount: -2_700, totalFees: 0, affiliateFee: 0, escrowSauDieuChinh: 10_300, dieuChinh: 13_000, lyDoDieuChinh: ['Bồi thường: 13000'], giaBan: 0, hoanTien: -150_000 }
const HOAN_MOT_PHAN: EscrowGon = { escrowAmount: 50_000, totalFees: 80_000, affiliateFee: 0, escrowSauDieuChinh: 50_000, dieuChinh: 0, lyDoDieuChinh: [], giaBan: 130_000, hoanTien: -60_000 }
const RONG: EscrowGon = { escrowAmount: 0, totalFees: 0, affiliateFee: null, escrowSauDieuChinh: 0, dieuChinh: 0, lyDoDieuChinh: [], giaBan: 0, hoanTien: 0 }
const KIEU_CU: EscrowGon = { escrowAmount: 86_000, totalFees: 44_000, affiliateFee: 0 }

async function main() {
    const envCu = process.env.DOC_LAI_PHI_SO_CUOI
    delete process.env.DOC_LAI_PHI_SO_CUOI

    /* ── A. soCuoiEscrow ───────────────────────────────────────────────────────────────────────────────────────────── */
    console.log('A. số cuối từ escrow')
    ok('A1 escrow ÂM (hoàn toàn bộ, chỉ còn phí bảo vệ vận chuyển) ⇒ thực nhận −2.700, phí 2.700, ĐƠN HOÀN — luật cũ coi là "chưa có số"',
        so(soCuoiEscrow(R1)) === '2700/-2700/hoan-tien' && soLuatCu(R1) === null && /hoàn tiền sau quyết toán/.test(soCuoiEscrow(R1)!.lyDo), soCuoiEscrow(R1))
    ok('A2 escrow DƯƠNG + điều chỉnh "Trả hàng/ Hoàn tiền" âm ⇒ thực nhận sau điều chỉnh −6.000 (luật cũ ghi 120.000)',
        so(soCuoiEscrow(R2)) === '6000/-6000/hoan-tien' && so(soLuatCu(R2)) === '9000/120000/thuong' && /Trả hàng\/ Hoàn tiền/.test(soCuoiEscrow(R2)!.lyDo),
        { moi: soCuoiEscrow(R2), cu: soLuatCu(R2) })
    ok('A3 đơn thường ⇒ y hệt luật cũ từng số', so(soCuoiEscrow(THUONG)) === '44000/86000/thuong' && so(soLuatCu(THUONG)) === '44000/86000/thuong')
    ok('A4 điều chỉnh không phải hoàn ⇒ thực nhận gồm điều chỉnh, phí = giá bán − thực nhận (130.000 − 91.000)',
        so(soCuoiEscrow(DIEU_CHINH)) === '39000/91000/dieu-chinh' && /Hoàn phí/.test(soCuoiEscrow(DIEU_CHINH)!.lyDo), soCuoiEscrow(DIEU_CHINH))
    ok('A5 hoàn tiền rồi được bồi thường ⇒ vẫn là đơn hoàn, thực nhận gồm bồi thường (10.300), phí không âm',
        so(soCuoiEscrow(BOI_THUONG)) === '0/10300/hoan-tien', soCuoiEscrow(BOI_THUONG))
    ok('A6 hoàn MỘT PHẦN (giá bán + escrow còn dương) ⇒ thực nhận escrow, phí = giá bán − thực nhận',
        so(soCuoiEscrow(HOAN_MOT_PHAN)) === '80000/50000/hoan-tien', soCuoiEscrow(HOAN_MOT_PHAN))
    ok('A7 escrow rỗng / null ⇒ null (Shopee chưa có số — KHÔNG ghi 0)', soCuoiEscrow(RONG) === null && soCuoiEscrow(null) === null && soCuoiEscrow(undefined) === null)
    ok('A8 bản đọc kiểu cũ (thiếu trường số cuối) ⇒ y luật cũ, không đoán', so(soCuoiEscrow(KIEU_CU)) === '44000/86000/thuong')
    ok('A9 thiếu escrow_amount_after_adjustment ⇒ escrow + total_adjustment_amount',
        so(soCuoiEscrow({ escrowAmount: 86_000, totalFees: 44_000, affiliateFee: 0, dieuChinh: -90_000, giaBan: 130_000 })) === '134000/-4000/hoan-tien')
    ok('A10 escrow 0 mà có điều chỉnh âm ⇒ CÓ số (không phải "chưa có")',
        so(soCuoiEscrow({ escrowAmount: 0, totalFees: 0, affiliateFee: null, escrowSauDieuChinh: -2_700, dieuChinh: -2_700, giaBan: 0 })) === '2700/-2700/hoan-tien')

    /* ── B. công tắc ───────────────────────────────────────────────────────────────────────────────────────────────── */
    console.log('B. công tắc DOC_LAI_PHI_SO_CUOI')
    ok('B1 mặc định BẬT (02/12/2026, chủ shop duyệt) ⇒ soPhiTuEscrow = số cuối (đơn hoàn escrow âm có số, đơn điều chỉnh gồm điều chỉnh)',
        dungSoCuoi() && so(soPhiTuEscrow(R1)) === '2700/-2700/hoan-tien' && so(soPhiTuEscrow(R2)) === '6000/-6000/hoan-tien' && so(soPhiTuEscrow(THUONG)) === '44000/86000/thuong')
    process.env.DOC_LAI_PHI_SO_CUOI = 'false'
    const tatChuSai = !dungSoCuoi()
    process.env.DOC_LAI_PHI_SO_CUOI = '0'
    ok('B2 chỉ "0" mới tắt ("false" KHÔNG tắt); tắt ⇒ y luật cũ', !tatChuSai && !dungSoCuoi() && soPhiTuEscrow(R1) === null && so(soPhiTuEscrow(R2)) === '9000/120000/thuong' && so(soPhiTuEscrow(THUONG)) === '44000/86000/thuong')
    delete process.env.DOC_LAI_PHI_SO_CUOI

    /* ── C. getEscrowDetail ────────────────────────────────────────────────────────────────────────────────────────── */
    console.log('C. getEscrowDetail')
    class SPGia extends ShopeeService {
        constructor(private tra: any) { super({ apiKey: '2001234', apiSecret: 'bimat', accessToken: 'tok', shopId: '999' }) }
        protected async httpGet(_url: string): Promise<any> { if (this.tra instanceof Error) throw this.tra; return this.tra }
    }
    const tho = (income: any) => ({ response: { order_income: income } })
    const e1 = await new SPGia(tho({
        escrow_amount: -2700, escrow_amount_after_adjustment: -2700, total_adjustment_amount: 0, order_selling_price: 0,
        seller_return_refund: -150000, commission_fee: 0, service_fee: 0, seller_transaction_fee: 0, order_adjustment: [],
    })).getEscrowDetail('SNA')
    ok('C1 đơn hoàn escrow âm: đọc đủ trường số cuối ⇒ soCuoiEscrow ra 2.700 / −2.700',
        e1?.escrowAmount === -2700 && e1?.escrowSauDieuChinh === -2700 && e1?.dieuChinh === 0 && e1?.giaBan === 0 && e1?.hoanTien === -150000
        && so(soCuoiEscrow(e1)) === '2700/-2700/hoan-tien', e1)
    const e2 = await new SPGia(tho({
        escrow_amount: 120000, escrow_amount_after_adjustment: -6000, total_adjustment_amount: -126000, order_selling_price: 0,
        commission_fee: 5000, service_fee: 4000, seller_transaction_fee: 0,
        order_adjustment: [{ adjustment_reason: 'Trả hàng/ Hoàn tiền', amount: -126000, date: 1 }],
    })).getEscrowDetail('SNB')
    ok('C2 điều chỉnh: lý do + số tiền từng dòng; trường CŨ giữ nghĩa (escrowAmount = escrow_amount trước điều chỉnh)',
        e2?.escrowAmount === 120000 && e2?.totalFees === 9000 && e2?.escrowSauDieuChinh === -6000 && e2?.dieuChinh === -126000
        && JSON.stringify(e2?.lyDoDieuChinh) === '["Trả hàng/ Hoàn tiền: -126000"]' && so(soCuoiEscrow(e2)) === '6000/-6000/hoan-tien', e2)
    const e3 = await new SPGia(tho({ escrow_amount: 86000, order_selling_price: 130000 })).getEscrowDetail('SNC')
    ok('C3 Shopee không trả escrow_amount_after_adjustment ⇒ null (không tự bịa 0)', e3?.escrowSauDieuChinh === null && e3?.dieuChinh === 0 && so(soCuoiEscrow(e3)) === '44000/86000/thuong', e3)
    const loiToken = { error: 'error_auth', message: 'Invalid access_token.' }
    const khongThay = { error: 'error_param', message: 'order_sn: order_not_found, the order does not belong to you' }
    let nem1 = ''
    try { await new SPGia(loiToken).getEscrowDetail('SND', { nemLoi: true, imLang: true }) } catch (e: any) { nem1 = String(e?.message || e) }
    ok('C4 nemLoi: token chết / bị bóp hạn mức ⇒ NÉM (báo "lỗi", không lẫn vào "chưa có số"); mặc định vẫn null như cũ',
        /error_auth/.test(nem1) && (await new SPGia(loiToken).getEscrowDetail('SND', { imLang: true })) === null, nem1)
    ok('C5 nemLoi: hỏi nhầm gian (order_not_found / does not belong) ⇒ null để dò gian kế',
        (await new SPGia(khongThay).getEscrowDetail('SNE', { nemLoi: true, imLang: true })) === null)

    /* ── prisma giả chung cho D/E/F ────────────────────────────────────────────────────────────────────────────────── */
    const NGAY = 86_400_000
    const BAY = Date.UTC(2026, 10, 30, 3, 0, 0)
    type Don = { id: string; orderNumber: string; externalOrderId: string | null; channelId: string; status: string; platformFee: number; netRevenue: number; affiliateFee: number | null; createdAt: Date; total: number }
    const don = (id: string, o: Partial<Don> & { tuoiNgay?: number } = {}): Don => ({
        id, orderNumber: `SPE-SN${id.toUpperCase()}`, externalOrderId: `SN${id.toUpperCase()}`, channelId: o.channelId ?? 'g1', status: o.status ?? 'COMPLETED',
        platformFee: o.platformFee ?? 41_300, netRevenue: o.netRevenue ?? 88_700, affiliateFee: o.affiliateFee === undefined ? 0 : o.affiliateFee,
        createdAt: new Date(BAY - (o.tuoiNgay ?? 5) * NGAY), total: o.total ?? 130_000,
    })
    type Tra = { originalInvoice: string; status: string; updatedAt: Date }
    type DongPSD = { orderNumber: string; platform: string; nguon: string; platformFee: number; netRevenue: number; kenhId: string | null; createdAt: Date; phieu: string[] }
    const taoDb = (o: { don?: Don[]; tra?: Tra[]; dau?: any[]; psd?: DongPSD[]; coBang?: boolean; doiSoKhiGhi?: string } = {}) => {
        const ds = o.don || [], tra = o.tra || [], psd = o.psd || []
        const dau = new Map<string, any>((o.dau || []).map(d => [d.orderId, d]))
        let coBang = o.coBang ?? false
        const exec: string[] = [], query: string[] = [], upd: any[] = []
        const traCua = (...ma: string[]) => tra.filter(r => ma.includes(r.originalInvoice))
        const db: any = {
            ds, dau, psd, exec, query, upd,
            async $executeRawUnsafe(sql: string, ...a: any[]) {
                exec.push(sql)
                if (/CREATE TABLE IF NOT EXISTS "PhiSanDocLai"/.test(sql)) { coBang = true; return 0 }
                if (/INSERT INTO "PhiSanDocLai"/.test(sql) && /ON CONFLICT \("orderId"\) DO UPDATE/.test(sql)) {
                    if (!coBang) throw new Error('relation "PhiSanDocLai" does not exist (42P01)')
                    dau.set(a[0], { orderId: a[0], docLuc: a[1], ketQua: a[2], phiCu: a[3], thucNhanCu: a[4], phiMoi: a[5], thucNhanMoi: a[6] })
                    return 1
                }
                if (/^\s*UPDATE "PhiSanDon" SET/.test(sql) && /"platformFee" IS NOT DISTINCT FROM \$5::float8 AND "netRevenue" IS NOT DISTINCT FROM \$6::float8/.test(sql)) {
                    const r = psd.find(x => x.orderNumber === a[0])
                    if (r && o.doiSoKhiGhi === r.orderNumber) r.netRevenue += 1   // đường khác vừa đổi dòng này
                    if (!r || r.platformFee !== a[4] || r.netRevenue !== a[5]) return 0
                    Object.assign(r, { platformFee: a[1], netRevenue: a[2], kenhId: a[3] })
                    r.nguon = /"nguon" = 'doc-lai-cuoi'/.test(sql) ? 'doc-lai-cuoi' : r.nguon
                    return 1
                }
                throw new Error('execute lạ: ' + sql.slice(0, 90))
            },
            async $queryRawUnsafe(sql: string, ...a: any[]) {
                query.push(sql)
                if (/to_regclass\('"PhiSanDocLai"'\)/.test(sql)) return [{ co: coBang }]
                if (!coBang && /"PhiSanDocLai"/.test(sql)) throw new Error('relation "PhiSanDocLai" does not exist (42P01)')
                // lượt theo lịch, chế độ số cuối: $1 kênh, $2 mốc thử lại 24 giờ, $3 trần
                if (/FROM "OnlineOrder" o LEFT JOIN "PhiSanDocLai" d/.test(sql) && /r\."updatedAt" > d\."docLuc"/.test(sql)) {
                    if (/"platformFee" > 0|"createdAt" >= \$/.test(sql)) throw new Error('lượt số cuối vẫn lọc phí > 0 / cửa sổ 45 ngày')
                    // bản giả mô phỏng NGHĨA câu SQL dưới đây — câu đổi nghĩa thì phải đổi bản giả theo, không để xanh oan
                    const NGHIA = [/o\."channelId" = \$1 AND o\.status = 'COMPLETED' AND o\."externalOrderId" IS NOT NULL/,
                        /d\."orderId" IS NULL OR \(d\."ketQua" = 'chua-co' AND d\."docLuc" < \$2\)/,
                        /OR \(d\."ketQua" IN \('doi', 'giong', 'hoan'\) AND EXISTS \(\s*SELECT 1 FROM "ReturnOrder" r WHERE r\."originalInvoice" IN \(o\."orderNumber", o\."externalOrderId"\) AND r\."updatedAt" > d\."docLuc"\)\)/,
                        /ORDER BY o\."createdAt" DESC LIMIT \$3/]
                    const lech = NGHIA.find(re => !re.test(sql))
                    if (lech) throw new Error('câu SQL lượt số cuối đổi nghĩa — sửa bản giả theo: ' + lech)
                    return ds.filter(d => {
                        if (d.channelId !== a[0] || d.status !== 'COMPLETED' || d.externalOrderId == null) return false
                        const m = dau.get(d.id)
                        if (!m) return true
                        if (m.ketQua === 'chua-co') return m.docLuc < a[1]
                        return ['doi', 'giong', 'hoan'].includes(m.ketQua) && traCua(d.orderNumber, d.externalOrderId!).some(r => r.updatedAt > m.docLuc)
                    }).sort((x, y) => +y.createdAt - +x.createdAt).slice(0, a[2])
                        .map(d => ({ id: d.id, externalOrderId: d.externalOrderId, platformFee: d.platformFee, netRevenue: d.netRevenue, affiliateFee: d.affiliateFee }))
                }
                // quét lại trong bảng: $1 gian, $2 con trỏ id, $3 giới hạn, $4 mã
                if (/FROM "OnlineOrder" o\s+WHERE o\."channelId" = ANY\(\$1::text\[\]\)/.test(sql)) {
                    const NGHIA = [/o\.status = 'COMPLETED' AND o\."externalOrderId" IS NOT NULL AND o\.id > \$2/,
                        /\$4::text\[\] IS NULL OR o\."orderNumber" = ANY\(\$4::text\[\]\) OR o\."externalOrderId" = ANY\(\$4::text\[\]\)/, /ORDER BY o\.id LIMIT \$3/]
                    const lech = NGHIA.find(re => !re.test(sql))
                    if (lech) throw new Error('câu SQL quét trong bảng đổi nghĩa — sửa bản giả theo: ' + lech)
                    const coDau = /"PhiSanDocLai"/.test(sql)
                    return ds.filter(d => a[0].includes(d.channelId) && d.status === 'COMPLETED' && d.externalOrderId != null && d.id > a[1]
                        && (a[3] == null || a[3].includes(d.orderNumber) || a[3].includes(d.externalOrderId)))
                        .sort((x, y) => (x.id < y.id ? -1 : 1)).slice(0, a[2])
                        .map(d => ({
                            ...d, phieu: 'completed', tra: traCua(d.orderNumber, d.externalOrderId!).map(r => r.status).join('+') || null,
                            ...(coDau ? { dauCu: dau.get(d.id)?.ketQua ?? null } : {}),
                        }))
                }
                // quét lại đơn đã dọn: $1 nguồn, $2 con trỏ, $3 giới hạn, $4 chỉ có phiếu trả, $5 mã, $6 tạo trước, $7 chỉ phiếu sống
                if (/FROM "PhiSanDon" f/.test(sql)) {
                    const NGHIA = [/f\.platform = 'shopee' AND f\.nguon = ANY\(\$1::text\[\]\) AND f\."orderNumber" > \$2/,
                        /AND NOT EXISTS \(SELECT 1 FROM "OnlineOrder" o WHERE o\."orderNumber" = f\."orderNumber"\)/,
                        /\$4::boolean IS NOT TRUE OR EXISTS \(SELECT 1 FROM "ReturnOrder" r\s+WHERE r\."originalInvoice" IN \(f\."orderNumber", substring\(f\."orderNumber" from 5\)\)\)/,
                        /\$5::text\[\] IS NULL OR f\."orderNumber" = ANY\(\$5::text\[\]\)/, /\$6::timestamp IS NULL OR f\."createdAt" < \$6::timestamp/,
                        /\$7::boolean IS NOT TRUE OR EXISTS \(SELECT 1 FROM "Transaction" t\s+WHERE t\."receiptNumber" = 'ONLINE-' \|\| f\."orderNumber" AND t\.status NOT IN \('voided', 'returned'\)\)/,
                        /ORDER BY f\."orderNumber" LIMIT \$3/]
                    const lech = NGHIA.find(re => !re.test(sql))
                    if (lech) throw new Error('câu SQL quét PhiSanDon đổi nghĩa — sửa bản giả theo: ' + lech)
                    return psd.filter(r => r.platform === 'shopee' && a[0].includes(r.nguon) && r.orderNumber > a[1]
                        && !ds.some(d => d.orderNumber === r.orderNumber)
                        && (a[3] !== true || traCua(r.orderNumber, r.orderNumber.slice(4)).length > 0)
                        && (a[4] == null || a[4].includes(r.orderNumber))
                        && (a[5] == null || r.createdAt < a[5])
                        && (a[6] !== true || r.phieu.some(s => !['voided', 'returned'].includes(s))))
                        .sort((x, y) => (x.orderNumber < y.orderNumber ? -1 : 1)).slice(0, a[2])
                        .map(r => ({ ...r, phieu: r.phieu.join('+') || null, tienPhieu: 130_000, ngayBan: new Date(BAY - 60 * NGAY), tra: null }))
                }
                if (/SELECT "orderId" FROM "PhiSanDocLai" WHERE "orderId" = ANY\(\$1::text\[\]\) AND "ketQua" IN \('doi', 'giong', 'hoan'\)/.test(sql)) {
                    return [...dau.values()].filter(r => a[0].includes(r.orderId) && ['doi', 'giong', 'hoan'].includes(r.ketQua)).map(r => ({ orderId: r.orderId }))
                }
                throw new Error('query lạ: ' + sql.slice(0, 90))
            },
            onlineOrder: {
                async updateMany({ where, data }: any) {
                    upd.push({ where, data })
                    const d = ds.find(x => x.id === where.id)
                    if (d && o.doiSoKhiGhi === d.id) d.platformFee += 1   // đường khác (nút Đồng bộ phí) vừa ghi đơn này
                    if (!d || d.status !== where.status) return { count: 0 }
                    if ('platformFee' in where && d.platformFee !== where.platformFee) return { count: 0 }
                    if ('netRevenue' in where && d.netRevenue !== where.netRevenue) return { count: 0 }
                    Object.assign(d, data)
                    return { count: 1 }
                },
            },
        }
        return db
    }
    const escrowTheo = (theoSn: Record<string, EscrowGon | Error | null>) => {
        const goi: string[] = []
        return { goi, f: async (sn: string) => { goi.push(sn); const v = theoSn[sn]; if (v instanceof Error) throw v; return v ?? null } }
    }

    /* ── D. lượt theo lịch, chế độ số cuối ─────────────────────────────────────────────────────────────────────────── */
    // một khối ném (vd bản giả thấy câu SQL đổi nghĩa) ⇒ ghi thành ca ĐỎ có tên, các khối sau vẫn chạy
    const khoi = async (ma: string, f: () => Promise<void>) => {
        try { await f() } catch (e: any) { ok(`${ma}0 khối ${ma} chạy trọn`, false, String(e?.message || e).slice(0, 300)) }
    }
    console.log('D. lượt đọc lại theo lịch — chế độ số cuối')
    await khoi('D', async () => {
        const ds = [
            don('h1', { platformFee: 0, netRevenue: 0 }),                 // hoàn tất chưa có phí — escrow âm
            don('h2', { tuoiNgay: 80 }),                                    // quá 45 ngày, số đọc sớm
            don('h3', { platformFee: 44_000, netRevenue: 86_000 }),         // đã có dấu 'giong'; phiếu trả đổi SAU dấu ⇒ đọc lại
            don('h4', { platformFee: 44_000, netRevenue: 86_000 }),         // đã có dấu, không phiếu trả ⇒ bỏ
            don('h5', { platformFee: 44_000, netRevenue: 86_000 }),         // đã có dấu, phiếu trả đổi TRƯỚC dấu ⇒ bỏ
            don('h6'),                                                      // đường khác vừa ghi số ⇒ không đè
            don('h7', { status: 'TO_RETURN' }),                             // không hoàn tất ⇒ bỏ
        ]
        const dauCu = (id: string) => ({ orderId: id, docLuc: new Date(BAY - 3 * NGAY), ketQua: 'giong', phiCu: 44_000, thucNhanCu: 86_000, phiMoi: 44_000, thucNhanMoi: 86_000 })
        const db = taoDb({
            don: ds, coBang: true, doiSoKhiGhi: 'h6', dau: [dauCu('h3'), dauCu('h4'), dauCu('h5')],
            tra: [
                { originalInvoice: 'SPE-SNH3', status: 'refunded', updatedAt: new Date(BAY - 1 * NGAY) },
                { originalInvoice: 'SNH5', status: 'refunded', updatedAt: new Date(BAY - 4 * NGAY) },
            ],
        })
        const es = escrowTheo({ SNH1: R1, SNH2: THUONG, SNH3: R2, SNH6: THUONG })
        const kq = await docLaiPhiHoanTat(db, { id: 'g1' }, es.f, { han: Date.now() + 60_000, bayGio: BAY, soCuoi: true })
        const [h1, h2, h3, , , h6] = ds
        ok('D1 nhặt: hoàn tất chưa có phí, quá 45 ngày, đã có dấu mà phiếu trả đổi SAU dấu; bỏ: dấu cũ không có phiếu trả mới, đơn chưa hoàn tất',
            JSON.stringify([...es.goi].sort()) === '["SNH1","SNH2","SNH3","SNH6"]', es.goi)
        ok('D2 escrow âm ⇒ ghi phí 2.700 / thực nhận −2.700 + dấu "hoan"; điều chỉnh hoàn tiền ⇒ −6.000 + dấu "hoan"; đọc sớm ⇒ số cuối + dấu "doi"',
            h1!.platformFee === 2_700 && h1!.netRevenue === -2_700 && db.dau.get('h1')?.ketQua === 'hoan'
            && h3!.netRevenue === -6_000 && h3!.platformFee === 6_000 && db.dau.get('h3')?.ketQua === 'hoan'
            && h2!.netRevenue === 86_000 && db.dau.get('h2')?.ketQua === 'doi' && kq.hoan === 2 && kq.doi === 3,
            { kq, dau: [...db.dau.values()].map((d: any) => `${d.orderId}:${d.ketQua}`) })
        ok('D3 số trên đơn vừa bị đường khác đổi giữa lúc đọc ⇒ KHÔNG đè, không dấu (lượt sau đọc lại)',
            h6!.netRevenue === 88_700 && !db.dau.has('h6') && kq.deLai === 1, { h6, kq })
        const chot = await daDocLaiPhiCuoi(db, ['h1', 'h2', 'h3', 'h6'])
        ok('D4 dấu "hoan" là số cuối cho trang đơn (không hiện lãi dự kiến thay)', chot.has('h1') && chot.has('h3') && chot.has('h2') && !chot.has('h6'), [...chot])
        const es2 = escrowTheo({ SNH6: THUONG })
        await docLaiPhiHoanTat(db, { id: 'g1' }, es2.f, { han: Date.now() + 60_000, bayGio: BAY + 60_000, soCuoi: true })
        ok('D5 lượt sau hội tụ: chỉ còn đơn chưa ghi được', JSON.stringify(es2.goi) === '["SNH6"]', es2.goi)
    })

    /* ── E. quét lại trong bảng ────────────────────────────────────────────────────────────────────────────────────── */
    console.log('E. quét lại đơn còn trong bảng')
    await khoi('E', async () => {
        const taoDs = () => [
            don('a1', { platformFee: 44_000, netRevenue: 86_000 }),         // như cũ
            don('a2', { platformFee: 9_000, netRevenue: 120_000 }),         // điều chỉnh hoàn tiền ⇒ −6.000
            don('a3', { platformFee: 0, netRevenue: 0 }),                   // escrow âm
            don('a4'),                                                      // lỗi token
            don('a5', { channelId: 'g9' }),                                 // gian khác (không trong danh sách)
        ]
        const gian = new Map([['g1', { ten: 'Gian Một', docEscrow: async (sn: string) => ({ SNA1: THUONG, SNA2: R2, SNA3: R1 } as any)[sn] ?? (() => { throw new Error('Shopee error_auth: token hết hạn access_token=tok123') })() }]])
        const db = taoDb({ don: taoDs() })   // CHƯA có bảng dấu
        const kq = await soatLaiTrongBang(db, gian, { apply: false, han: Date.now() + 60_000, gioiHan: 50, bayGio: BAY })
        const theo = (id: string) => kq.dong.find(d => d.id === id)
        ok('E1 chạy thử KHÔNG ghi gì: không CREATE TABLE, không INSERT dấu, không sửa đơn; bảng dấu chưa có thì không đọc tới nó',
            db.exec.length === 0 && db.upd.length === 0 && db.ds[1].netRevenue === 120_000 && db.query.filter((q: string) => /"PhiSanDocLai"/.test(q) && !/to_regclass/.test(q)).length === 0,
            { exec: db.exec, upd: db.upd })
        ok('E2 in từng đơn kèm lý do: đơn đổi ghi số cũ → số mới + loại; lỗi ghi rõ (đã che token); đơn gian khác không nhặt',
            theo('a2')?.hanhDong === 'doi' && theo('a2')?.thucNhanMoi === -6_000 && theo('a2')?.thucNhanCu === 120_000 && theo('a2')?.loai === 'hoan-tien'
            && /Trả hàng/.test(theo('a2')!.lyDo) && theo('a2')?.ma === 'SPE-SNA2' && theo('a2')?.gian === 'Gian Một'
            && theo('a3')?.hanhDong === 'doi' && theo('a3')?.thucNhanMoi === -2_700 && theo('a1')?.hanhDong === 'giong'
            && theo('a4')?.hanhDong === 'loi' && !/tok123/.test(theo('a4')!.lyDo) && !theo('a5')
            && kq.quet === 4 && kq.doi === 2 && kq.hoan === 2 && kq.giong === 1 && kq.loi === 1 && kq.xong === true,
            kq)
        const db2 = taoDb({ don: taoDs() })
        const l1 = await soatLaiTrongBang(db2, gian, { apply: false, han: Date.now() + 60_000, gioiHan: 2, bayGio: BAY })
        const l2 = await soatLaiTrongBang(db2, gian, { apply: false, han: Date.now() + 60_000, gioiHan: 2, sau: l1.tiepTheo, bayGio: BAY })
        const l3 = await soatLaiTrongBang(db2, gian, { apply: false, han: Date.now() - 1, gioiHan: 2, sau: '', bayGio: BAY })
        ok('E3 con trỏ: lô đủ giới hạn ⇒ chưa xong, lô sau đi tiếp; hết giờ NGAY dòng đầu ⇒ con trỏ đứng yên, KHÔNG báo xong',
            l1.xong === false && l1.tiepTheo === 'a2' && JSON.stringify(l2.dong.map(d => d.id)) === '["a3","a4"]'
            && l3.xong === false && l3.tiepTheo === '' && l3.deLai === 2 && l3.dong.every(d => d.chuaHoi), { l1: [l1.tiepTheo, l1.xong], l2: l2.dong.map(d => d.id), l3: [l3.tiepTheo, l3.xong] })
        const db3 = taoDb({ don: taoDs(), doiSoKhiGhi: 'a3' })
        const kq3 = await soatLaiTrongBang(db3, gian, { apply: true, han: Date.now() + 60_000, gioiHan: 50, bayGio: BAY })
        ok('E4 ghi thật: chỉ đơn đổi số; dấu "hoan"/"giong"; số vừa bị đường khác đổi ⇒ không đè; lỗi ⇒ không dấu',
            db3.ds[1].netRevenue === -6_000 && db3.dau.get('a2')?.ketQua === 'hoan' && db3.dau.get('a1')?.ketQua === 'giong'
            && db3.ds[2].netRevenue === 0 && !db3.dau.has('a3') && !db3.dau.has('a4') && kq3.deLai === 1
            && db3.upd.every((u: any) => 'platformFee' in u.where && 'netRevenue' in u.where && u.where.status === 'COMPLETED'), { kq3, dau: [...db3.dau.keys()] })
    })

    /* ── F. quét lại đơn đã dọn (PhiSanDon) ────────────────────────────────────────────────────────────────────────── */
    console.log('F. quét lại đơn đã bị cron dọn (PhiSanDon)')
    await khoi('F', async () => {
        const taoPsd = (): DongPSD[] => [
            { orderNumber: 'SPE-SNF1', platform: 'shopee', nguon: 'chep-truoc-xoa', platformFee: 41_300, netRevenue: 88_700, kenhId: null, createdAt: new Date(BAY - 20 * NGAY), phieu: ['completed'] },
            { orderNumber: 'SPE-SNF2', platform: 'shopee', nguon: 'lay-lai', platformFee: 44_000, netRevenue: 86_000, kenhId: 'g3', createdAt: new Date(BAY - 30 * NGAY), phieu: ['completed'] },
            { orderNumber: 'SPE-SNF3', platform: 'shopee', nguon: 'chep-truoc-xoa', platformFee: 41_300, netRevenue: 88_700, kenhId: null, createdAt: new Date(BAY - 20 * NGAY), phieu: ['completed'] },
            { orderNumber: 'SPE-SNF4', platform: 'shopee', nguon: 'lay-lai', platformFee: 44_000, netRevenue: 86_000, kenhId: null, createdAt: new Date(BAY - 30 * NGAY), phieu: ['completed'] },
            { orderNumber: 'SPE-SNF5', platform: 'shopee', nguon: 'chep-truoc-xoa', platformFee: 41_300, netRevenue: 88_700, kenhId: null, createdAt: new Date(BAY - 40 * NGAY), phieu: ['returned'] },
            { orderNumber: 'SPE-SNF6', platform: 'shopee', nguon: 'chua-lay-duoc', platformFee: 0, netRevenue: 0, kenhId: null, createdAt: new Date(BAY - 20 * NGAY), phieu: ['completed'] },
            { orderNumber: 'TIK-F7', platform: 'tiktok', nguon: 'lay-lai', platformFee: 1, netRevenue: 2, kenhId: null, createdAt: new Date(BAY - 20 * NGAY), phieu: ['completed'] },
        ]
        const goi: string[] = []
        const gianGia = (id: string, theoSn: Record<string, EscrowGon | Error>) => ({
            id, ten: `Gian ${id}`,
            docEscrow: async (sn: string) => { goi.push(`${id}:${sn}`); const v = theoSn[sn]; if (v instanceof Error) throw v; return v ?? null },
        })
        const gian = [
            gianGia('g1', { SNF3: new Error('fetch failed (proxy)') }),
            gianGia('g2', { SNF1: R1, SNF3: THUONG }),
            gianGia('g3', { SNF2: KIEU_CU }),
        ]
        const db = taoDb({ psd: taoPsd() })
        const kq = await soatLaiDaDon(db, gian, { apply: false, han: Date.now() + 60_000, gioiHan: 50 })
        const theo = (ma: string) => kq.dong.find(d => d.id === ma)
        ok('F1 chạy thử KHÔNG ghi; mặc định chỉ nguồn chép-trước-xoá + lấy-lại của Shopee, chỉ dòng còn phiếu sống',
            db.exec.length === 0 && JSON.stringify(NGUON_SOAT_MAC_DINH) === '["chep-truoc-xoa","lay-lai"]'
            && JSON.stringify(kq.dong.map(d => d.id)) === '["SPE-SNF1","SPE-SNF2","SPE-SNF3","SPE-SNF4"]', { exec: db.exec, dong: kq.dong.map(d => d.id) })
        ok('F2 dò gian: hỏi gian đã biết TRƯỚC (1 lời gọi); không biết thì lần lượt; hỏi nhầm gian ⇒ sang gian kế, không lấy số của đơn khác',
            goi.filter(g => g.endsWith(':SNF2')).join() === 'g3:SNF2' && goi.filter(g => g.endsWith(':SNF1')).join() === 'g1:SNF1,g2:SNF1'
            && theo('SPE-SNF1')?.gian === 'Gian g2' && theo('SPE-SNF1')?.hanhDong === 'doi' && theo('SPE-SNF1')?.thucNhanMoi === -2_700
            && theo('SPE-SNF2')?.hanhDong === 'giong', { goi, f1: theo('SPE-SNF1') })
        ok('F3 lỗi mạng ở một gian ⇒ "lỗi", KHÔNG hỏi tiếp / không coi là "chưa có số"; không gian nào có ⇒ "chưa có số"',
            theo('SPE-SNF3')?.hanhDong === 'loi' && !goi.includes('g2:SNF3') && theo('SPE-SNF4')?.hanhDong === 'chua-co'
            && kq.loi === 1 && kq.chuaCo === 1 && kq.doi === 1 && kq.giong === 1 && kq.hoan === 1 && kq.xong === true, kq)
        const db2 = taoDb({ psd: taoPsd(), doiSoKhiGhi: 'SPE-SNF2' })
        const kq2 = await soatLaiDaDon(db2, gian, { apply: true, han: Date.now() + 60_000, gioiHan: 50 })
        const f1 = db2.psd[0], f2 = db2.psd[1], f3 = db2.psd[2]
        ok('F4 ghi thật: số cuối + nguồn "doc-lai-cuoi" + gian tìm được; dòng vừa bị đường khác đổi ⇒ không đè; lỗi ⇒ không ghi',
            f1.netRevenue === -2_700 && f1.platformFee === 2_700 && f1.nguon === 'doc-lai-cuoi' && f1.kenhId === 'g2'
            && f2.nguon === 'lay-lai' && kq2.deLai === 1 && f3.netRevenue === 88_700 && f3.nguon === 'chep-truoc-xoa', { kq2, psd: db2.psd })
        const kq3 = await soatLaiDaDon(db2, gian, { apply: false, han: Date.now() + 60_000, gioiHan: 50 })
        ok('F5 chạy lại hội tụ: dòng đã quét ("doc-lai-cuoi") không nhặt lại', !kq3.dong.some(d => d.id === 'SPE-SNF1'), kq3.dong.map(d => d.id))
        const kq4 = await soatLaiDaDon(taoDb({ psd: taoPsd() }), gian, { apply: false, han: Date.now() + 60_000, gioiHan: 50, taoTruoc: new Date(BAY - 25 * NGAY), chiPhieuSong: false })
        ok('F6 lọc "tạo trước" + tắt lọc phiếu sống ⇒ chỉ dòng tạo trước mốc, kể cả phiếu đã trả',
            JSON.stringify(kq4.dong.map(d => d.id)) === '["SPE-SNF2","SPE-SNF4","SPE-SNF5"]', kq4.dong.map(d => d.id))
    })

    /* ── G. soát nguồn ─────────────────────────────────────────────────────────────────────────────────────────────── */
    console.log('G. soát nguồn')
    {
        const GOC = path.resolve(__dirname, '..')
        const doc = (t: string) => fs.readFileSync(path.join(GOC, t), 'utf8')
        const au = doc('src/cron/autoSync.ts'), oo = doc('src/routes/onlineOrders.ts'), ad = doc('src/routes/admin.ts')
        const ll = doc('src/services/layLaiPhiSan.ts'), lib = doc('src/lib/phiShopeeHoanTat.ts')
        const LUAT_CU_SHOPEE = /(e|escrow)\.escrowAmount > 0 \|\| (e|escrow)\.totalFees > 0/
        ok('G1 lượt đối soát chính (cron) ghi phí Shopee qua soPhiTuEscrow — không còn luật nhận viết tay',
            /const s = soPhiTuEscrow\(e\)/.test(au) && !LUAT_CU_SHOPEE.test(au))
        ok('G2 nút "Đồng bộ phí" ghi phí Shopee qua soPhiTuEscrow', /const so = soPhiTuEscrow\(escrow\)/.test(oo) && !LUAT_CU_SHOPEE.test(oo))
        const syncFees = ad.slice(ad.indexOf("router.post('/sync-fees'"), ad.indexOf("router.post('/lay-lai-phi-don-da-xoa'"))
        ok('G3 admin sync-fees ghi phí Shopee qua soPhiTuEscrow', syncFees.length > 0 && /soPhiTuEscrow\(e\)/.test(syncFees) && !LUAT_CU_SHOPEE.test(syncFees))
        ok('G4 lấy lại phí đơn đã dọn: tắt công tắc ⇒ y luật cũ; bật ⇒ số cuối, thực nhận 0 không ghi như số thật',
            /if \(!dungSoCuoi\(\)\) return soTuEscrow\(e\)/.test(ll) && /s && s\.thucNhan !== 0 \?/.test(ll))
        const i = ad.indexOf("router.post('/doc-lai-phi-shopee'")
        const route = i < 0 ? '' : ad.slice(i, ad.indexOf('\nrouter.', i + 10))
        ok('G5 route /admin/doc-lai-phi-shopee mặc định CHẠY THỬ, đọc escrow có nemLoi, giữ client suốt lượt',
            /const apply = b\.apply === true/.test(route) && /nemLoi: true/.test(route) && /nha = giuClient\(store\.schema\)/.test(route) && /finally \{\s*nha\?\.\(\)/.test(route))
        ok('G6 công tắc đọc env DOC_LAI_PHI_SO_CUOI, mặc định bật, chỉ "0" mới tắt', /process\.env\.DOC_LAI_PHI_SO_CUOI !== '0'/.test(lib))
    }

    if (envCu === undefined) delete process.env.DOC_LAI_PHI_SO_CUOI; else process.env.DOC_LAI_PHI_SO_CUOI = envCu
    console.log(`\n${hong ? '✗' : '✓'} check-phi-shopee-so-cuoi: ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exitCode = 1
}

main().catch(e => { console.error('LỖI:', e); process.exitCode = 1 })
