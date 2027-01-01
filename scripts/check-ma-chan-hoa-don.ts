/**
 * Bộ soát «MÃ ĐANG CHẶN HOÁ ĐƠN» — GET /api/einvoice/ma-chan-hoa-don (02/12/2026).
 *   npx tsx scripts/check-ma-chan-hoa-don.ts
 *
 * Màn hình chỉ đáng tin khi nó nói ĐÚNG điều lượt tự xuất 20:30 sẽ làm. Bộ này canh:
 *  A. LUẬT THUẦN (lib/maChanHoaDon): chốt tồn kho thuế, trừ tồn tuần tự, mốc quét, bộ lọc phiếu.
 *  B. MÀN HÌNH trên CSDL giả (theo select): ca PHẢI KÊU (thiếu tồn, thiếu vì phiếu trước đã
 *     ăn tồn, tồn âm, thành phần combo) và ca PHẢI IM (đủ tồn, phiếu có trả hàng, phiếu đã
 *     xuất HĐ, phiếu chờ duyệt, phiếu đã có số, mã combo ảo). Không ghi gì, không CREATE TABLE.
 *  C. ĐỐI CHIẾU VỚI ĐÊM THẬT: chạy CHÍNH runQueueForStore (cron/einvoiceQueue.ts) trên cùng CSDL
 *     giả, NCC hoá đơn giả ⇒ cùng phiếu được thử, cùng phiếu xuất được, cùng mã + số phiếu bị chặn
 *     như tin tổng kết đêm. Lệch một phiếu là đỏ.
 *  D. Biến thể điều kiện: tự xuất tắt, mốc bật trong cửa sổ 7 ngày, chưa cấu hình, NCC lạ,
 *     hàng đợi rỗng.
 *  E. "THÀ IM CÒN HƠN BÁO SAI": đọc hỏng ở BẤT KỲ bước nào ⇒ lỗi (HTTP 500), không bao giờ "0 mã".
 *  F. HTTP + QUYỀN: y như GET /queue (einvoiceAuth + einvoice.view — từ 10/12/2026; trước chỉ cần
 *     đăng nhập), khai trước /:id, không trả chi tiết từng phiếu, chưa đăng nhập ⇒ 401, thiếu quyền ⇒ 403.
 *  G. SHOPEE MII (18/12/2026 chủ shop cho xuất): phiếu ghi giá S-Retail MUA ⇒ MỌI đường xuất (issueInvoiceForTransaction,
 *     POST /issue, /queue/run theo tick, lượt đêm) phải xuất theo GIÁ KHÁCH TRẢ; chưa đủ điều kiện thì chừa lại kèm lý do —
 *     không bản ghi EInvoice (kể cả ERROR), không gọi NCC, lô chạy tiếp; nháp /from-sale vẫn chặn hẳn. Lượt đêm CHỈ đụng tới
 *     phiếu MII khi công tắc riêng bật (từ mốc của nó) hoặc khách đã gửi thông tin. Phiếu Shopee thường / quầy xuất như cũ.
 *     Xem trước công tắc (xemTuXuatMii) phải ra ĐÚNG những tờ đêm thật xuất; batTuXuatMii chỉ bật khi đúng con số đã gật.
 *  H. TRẦN = SỐ LẦN GỌI NHÀ CUNG CẤP, không phải số phiếu đầu hàng đợi (17/12/2026): phiếu bị chặn ở đầu
 *     hàng ≥ trần vẫn để phiếu mới xuất được; đủ 300 lần gọi thì dừng và BÁO; hàng đợi dài hơn trần quét thì
 *     BÁO; VNPT hỏng không ăn tồn; chốt tồn của đường xuất chặn giữa lượt ⇒ danh sách thiếu có cấu trúc;
 *     mã có dấu cách («AB12 Pro») không dồn thành một dòng trong tin đêm. Trình tự chayLuotDem thử riêng.
 *
 *  K. VÌ SAO MỘT PHIẾU CHƯA CÓ HOÁ ĐƠN (01/01/2027, viSaoChuaHoaDon): câu trả lời trên phiếu bán phải khớp màn hình và lượt đêm cho MỌI phiếu.
 *
 * Dữ liệu toàn bộ là mã giả TEST-… (repo công khai). Không DB, không mạng: máy chủ thử nghe
 * 127.0.0.1 cổng ngẫu nhiên, mọi fetch ra ngoài bị chặn và đếm.
 */
import express from 'express'
import type { AddressInfo } from 'net'
import einvoiceRouter, { findInvoiceQueue, maChanHoaDon, issueInvoiceForTransaction, phieuThuocDonMii, viSaoChuaHoaDon, LOI_CHAN_HD_MII } from '../src/routes/einvoice'
import { ghiChuDonMii } from '../src/lib/miiShopee'
import { batTuXuatMii, xemTuXuatMii } from '../src/services/hoaDonMii'
import { runQueueForStore } from '../src/cron/einvoiceQueue'
import { getProvider } from '../src/services/einvoice'
import {
    thieuTonThue, luongTruKhiXuat, moPhongXuatDem, gomMaChan, demKetQua, mocQuetDem, locPhieuXuatDem,
    boPhieuCoTraHang, chayLuotDem, moTaChamTran, TRAN_GOI_NCC_MOI_DEM, TRAN_QUET_MOI_DEM,
} from '../src/lib/maChanHoaDon'
import type { NguonLuotDem, PhieuMoPhong, TonThue, KetQuaXuatThat } from '../src/lib/maChanHoaDon'
import { doiNamKyHieu, namVN } from '../src/lib/kyHieuHoaDon'

/** Ký hiệu của năm đang chạy. Ký hiệu lệch năm thì đường xuất dừng (lib/kyHieuHoaDon), để cứng một năm là sang năm sau bộ này tự đỏ. */
const KY_HIEU = doiNamKyHieu('C26TTT', namVN(new Date()))

let dat = 0, hongCa = 0
const ok = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hongCa++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)}` : ''}`) }
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

// Mọi fetch ra ngoài bị chặn — bộ soát không được chạm mạng (đường xuất HĐ có tra MST, push FCM…).
// fetch thật giữ riêng, CHỈ dùng gọi máy chủ thử 127.0.0.1 ở phần F.
const fetchGoc: typeof fetch = globalThis.fetch.bind(globalThis)
let soLanGoiMang = 0
;(globalThis as any).fetch = async (url: any) => { soLanGoiMang++; throw new Error(`bộ soát chặn mạng: ${String(url).slice(0, 60)}`) }

// ─── CSDL giả ─────────────────────────────────────────────────────────────────────────────────
type DongHang = {
    id: string; transactionId: string; productId: string; productName: string; sku: string
    quantity: number; baseQuantity: number; lineTotal: number; unitPrice: number; discount: number
}
type Phieu = {
    id: string; receiptNumber: string; status: string; vatBuyerInfo: string | null
    total: number; subtotal: number; tax: number; customerName: string | null; branchId: null
    items: DongHang[]
    // nenTang = OnlineOrder.platform của đơn nối được (receiptNumber = 'ONLINE-' + orderNumber)
    // khachTra = số người mua trả (đơn Shopee MII: nằm ở ghi chú đơn); bỏ trống ⇒ chưa biết
    // doiSoat = «Giá bán» một cái ở bảng đối soát S-Retail; bỏ trống ⇒ đơn chưa lên bảng
    // khachXin = đơn còn trong danh sách khách xin hoá đơn đọc từ bảng đối soát, chưa ai xử lý (MiiXinHoaDon."xong" trống)
    // daDon = đơn đã bị máy dọn xoá khỏi bảng đơn (createdAt khi đó là ngày bán ghi trên phiếu)
    // trangThai: trạng thái đơn bên sàn, bỏ trống ⇒ đã giao xong
    don: { deliveredAt: Date | null; createdAt: Date; traHang: boolean; nenTang: string; khachTra?: number; doiSoat?: number; khachXin?: boolean; daDon?: boolean; trangThai?: string }
}
type Db = {
    config: any | null
    sanPham: Record<string, any>
    combo: Record<string, any>
    phieu: Record<string, Phieu>
    nhap: { sku: string; q: number }[]
    traLai: { sku: string; q: number }[]
    hoaDon: { id: string; transactionId: string; status: string; invoiceNumber: string | null; errorMessage?: string | null; createdAt?: Date }[]
    thongBao: any[]
    // PhiSanDon: số phiếu → tiền sàn trả shop của đơn đã dọn; bỏ trống ⇒ cửa hàng chưa có bảng
    phi?: Record<string, number>
    // lúc máy dọn xoá đơn (PhiSanDon.createdAt); bỏ trống ⇒ từ lâu
    donLuc?: Record<string, Date>
}

const ngayTruoc = (ngay: number, gio = 0) => new Date(Date.now() - ngay * 86400_000 + gio * 3600_000)
const khoa = (s: unknown) => String(s ?? '').trim().toLowerCase()
const ngayVN = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh' }).format(d)

function dbMoi(cauHinh: { provider?: string; extra?: any } | null): Db {
    return {
        config: cauHinh ? {
            id: 'cfg-test', active: true, provider: cauHinh.provider ?? 'vnpt',
            extra: JSON.stringify(cauHinh.extra || {}), companyName: 'Cửa hàng thử', taxCode: '',
            companyAddress: '', serialNo: KY_HIEU, templateId: '1',
        } : null,
        sanPham: {}, combo: {}, phieu: {}, nhap: [], traLai: [], hoaDon: [], thongBao: [],
    }
}
function sp(db: Db, id: string, sku: string, them: Record<string, any> = {}) {
    db.sanPham[id] = { id, sku, name: `Hàng thử ${sku || '(không mã)'}`, bundleId: null, sellingPrice: 10000, baseUnit: 'Cái', invoiceUnit: null, ...them }
}
/** dòng: [mã sản phẩm, số lượng, baseQuantity?]. soPhieu/nenTang: số phiếu + platform đơn online (mặc định ONLINE-TEST-…/'test') */
function phieu(db: Db, so: number, dong: [string, number, number?][], o: { ngay: number; gio?: number; traHang?: boolean; vatBuyerInfo?: string | null; soPhieu?: string; nenTang?: string; khachTra?: number; doiSoat?: number; khachXin?: boolean; daDon?: boolean }) {
    const id = `tx-test-${so}`
    const items: DongHang[] = dong.map(([pid, sl, goc], i) => {
        const p = db.sanPham[pid]
        return {
            id: `${id}-d${i}`, transactionId: id, productId: pid, productName: p.name, sku: p.sku,
            quantity: sl, baseQuantity: goc ?? sl, lineTotal: sl * 10000, unitPrice: 10000, discount: 0,
        }
    })
    const tong = items.reduce((s, x) => s + x.lineTotal, 0)
    db.phieu[id] = {
        id, receiptNumber: o.soPhieu ?? `ONLINE-TEST-${String(so).padStart(4, '0')}`, status: 'completed',
        vatBuyerInfo: o.vatBuyerInfo ?? null, total: tong, subtotal: tong, tax: 0, customerName: 'Khách thử', branchId: null,
        items, don: { deliveredAt: ngayTruoc(o.ngay, o.gio || 0), createdAt: ngayTruoc(o.ngay + 1, o.gio || 0), traHang: !!o.traHang, nenTang: o.nenTang ?? 'test', khachTra: o.khachTra, doiSoat: o.doiSoat, khachXin: o.khachXin, daDon: o.daDon },
    }
    if (o.daDon) db.phieu[id].don.deliveredAt = null
    return id
}

/** Áp `select` như Prisma — kể cả quan hệ lồng `{ select }`. Trả thừa trường từng che lỗi thật. */
function chon(row: any, select: any): any {
    if (!select) return row
    const out: any = {}
    for (const [k, v] of Object.entries(select)) {
        if (!v) continue
        if (v === true) out[k] = row[k]
        else if (typeof v === 'object' && (v as any).select) out[k] = row[k] == null ? null : Array.isArray(row[k]) ? row[k].map((x: any) => chon(x, (v as any).select)) : chon(row[k], (v as any).select)
        else throw new Error(`bộ soát chưa hiểu select.${k}`)
    }
    return out
}
/** Khớp where — chỉ các khoá được khai cho từng bảng; khoá lạ ⇒ ném để thấy ngay truy vấn đã đổi. */
function khop(row: any, where: any, choPhep: string[]): boolean {
    for (const [k, dk] of Object.entries(where || {})) {
        if (!choPhep.includes(k)) throw new Error(`bộ soát chưa hiểu where.${k}`)
        const v = row[k]
        if (dk && typeof dk === 'object' && !(dk instanceof Date)) {
            if ('in' in (dk as any)) { if (!(dk as any).in.includes(v)) return false; continue }
            if ('notIn' in (dk as any)) { if ((dk as any).notIn.includes(v)) return false; continue }
            // LIKE của Postgres phân biệt hoa/thường — như Prisma `contains` không mode
            if ('contains' in (dk as any)) { if (!String(v ?? '').includes((dk as any).contains)) return false; continue }
            if ('not' in (dk as any)) {
                const n = (dk as any).not
                if (n === null ? v === null || v === undefined : v === n) return false
                continue
            }
            throw new Error(`bộ soát chưa hiểu điều kiện where.${k}`)
        }
        if (v !== dk) return false
    }
    return true
}

const TRANG_THAI_BAN = ['completed', 'partial', 'returned']
/** Dòng của đơn trên bảng đối soát giả + tổng tiền theo bảng (null = chưa lên bảng). */
const dongDoiSoat = (t: Phieu) => t.don.doiSoat === undefined ? [] : t.items.map(it => ({ ky: '01/12/2026-06/12/2026', loai: 'ban', modelId: `m-${it.productId}`, soLuong: it.quantity, giaBan: t.don.doiSoat, loi: null }))
const tienDoiSoat = (t: Phieu) => t.don.doiSoat === undefined ? null : t.items.reduce((s, it) => s + it.quantity * t.don.doiSoat!, 0)
const CHO_DUYET = '"choDuyet":true'
/** Khách xin hoá đơn mà phiếu chưa có thông tin người mua. */
const chuaDien = (t: Phieu) => !!t.don.khachXin && t.vatBuyerInfo === null
const laMii = (t: Phieu) => t.don.nenTang.trim().toLowerCase() === 'mii' || t.receiptNumber.startsWith('ONLINE-MII-')
const daXuatHd = (db: Db, txId: string) => db.hoaDon.some(h => h.transactionId === txId && ['issued', 'SENT'].includes(h.status))
const ngayDon = (t: Phieu) => (t.don.deliveredAt || t.don.createdAt).getTime()

type Dem = { ghi: string[]; ddl: number; sql: string[]; thuPhieu: string[]; taoHd: string[]; docDon: string[] }

/**
 * prisma giả. choGhi=false (màn hình): MỌI lệnh ghi / DDL bị đếm và NÉM. choGhi=true (đêm thật):
 * ghi được ghi lại vào db. hong: các bước đọc giả vờ hỏng. sauDocNhap: gọi SAU mỗi lần đọc tồn nhập
 * (lần thứ `lan`) — để đổi tồn giữa lượt (đêm đọc chốt tồn đầu lượt ở lần 1, đường xuất từng phiếu đọc lại).
 */
function taoPrisma(db: Db, o: { choGhi?: boolean; hong?: string[]; sauDocNhap?: (lan: number) => void } = {}) {
    const dem: Dem = { ghi: [], ddl: 0, sql: [], thuPhieu: [], taoHd: [], docDon: [] }
    const hong = new Set(o.hong || [])
    let lanDocNhap = 0
    const vo = (buoc: string) => { if (hong.has(buoc)) throw new Error(`đọc hỏng (giả): ${buoc}`) }
    const ghi = (ten: string) => {
        dem.ghi.push(ten)
        if (!o.choGhi) throw new Error(`BỊ CẤM GHI (màn chỉ đọc): ${ten}`)
    }
    const bangGia = (ten: string, doc: Record<string, any>) => new Proxy(doc, {
        get(t, k) {
            if (typeof k !== 'string' || k === 'then') return undefined
            if (k in t) return t[k]
            return async () => {
                if (/^(create|update|upsert|delete)/.test(k)) { ghi(`${ten}.${k}`); return {} }
                throw new Error(`bộ soát chưa giả ${ten}.${k}`)
            }
        },
    })
    const theoKhoa = (ds: { sku: string; q: number }[], keys: string[]) => {
        const tong: Record<string, number> = {}
        for (const x of ds) { const k = khoa(x.sku); if (keys.includes(k)) tong[k] = (tong[k] || 0) + x.q }
        return Object.entries(tong).map(([k, q]) => ({ k, q }))
    }
    const hangDoi = (sql: string, params: any[]) => {
        const [, from, to] = params
        if (!(from instanceof Date) || !(to instanceof Date)) throw new Error('hàng đợi giả cần from/to kiểu Date')
        const lim = Number((sql.match(/LIMIT (\d+)/) || [])[1] ?? 1e9)
        const off = Number((sql.match(/OFFSET (\d+)/) || [])[1] ?? 0)
        // Phiếu Shopee MII: đúng luật ghi trong câu SQL — khách đã gửi thông tin, hoặc giao từ mốc riêng (nếu câu SQL có mốc) và đã có
        // đơn giá ở bảng đối soát (nếu câu SQL đòi) và không phải đơn khách xin hoá đơn chưa điền (nếu câu SQL đòi)
        const luatMii = sql.match(/AND \(NOT \(.+?\) OR t\."vatBuyerInfo" IS NOT NULL(?: OR \(COALESCE\(o\."deliveredAt", o\."createdAt"\) >= '([^']+)'::timestamp( AND \(SELECT CASE WHEN [\s\S]+?FROM "MiiDoiSoat" d WHERE [^)]+\)\) IS NOT NULL)?( AND NOT \(t\."vatBuyerInfo" IS NULL AND EXISTS \(SELECT 1 FROM "MiiXinHoaDon" x WHERE x\."sn" = SUBSTRING\(o\."orderNumber" FROM 5\) AND x\."xong" IS NULL\)\))?\))?\)/)
        if (!luatMii) throw new Error('hàng đợi không còn lọc phiếu Shopee MII')
        const mocMii = luatMii[1] ? new Date(luatMii[1]).getTime() : Infinity
        const doiGia = !!luatMii[2], boKhachXin = !!luatMii[3]
        // Đơn đã bị dọn không còn trong bảng đơn ⇒ chỉ vào hàng khi câu SQL dựng lại từ PhiSanDon, theo đúng điều kiện ghi trong câu
        const dungLai = sql.match(/LEFT JOIN "PhiSanDon" f ON oo\.id IS NULL AND \('ONLINE-' \|\| f\."orderNumber"\) = t\."receiptNumber"( AND f\."netRevenue" > 0)?(?:\s+AND f\."createdAt" < '([^']+)'::timestamp)?(?: AND COALESCE\(t\."transactionDate", t\."createdAt"\) >= '([^']+)'::timestamp)?/)
        if (dungLai && !db.phi) throw new Error('relation "PhiSanDon" does not exist')
        const noiDuoc = (t: Phieu) => {
            if (!t.don.daDon) return true
            const ve = db.phi?.[t.receiptNumber]
            const donLuc = db.donLuc?.[t.receiptNumber] ?? new Date(0)
            return !!dungLai && ve !== undefined && (!dungLai[1] || ve > 0) && (!dungLai[2] || donLuc.getTime() < new Date(dungLai[2]).getTime())
                && (!dungLai[3] || t.don.createdAt.getTime() >= new Date(dungLai[3]).getTime())
        }
        // Hỏi riêng một phiếu: số thứ tự tham số trong câu phải trỏ đúng vào mã phiếu
        const motPhieu = sql.match(/ AND t\.id = \$(\d+)/)
        if (motPhieu && typeof params[Number(motPhieu[1]) - 1] !== 'string') throw new Error('tham số của «t.id = $n» không phải mã phiếu')
        return Object.values(db.phieu)
            .filter(t => !motPhieu || t.id === params[Number(motPhieu[1]) - 1])
            .filter(t => !t.don.trangThai || !!t.don.deliveredAt || params[0].includes(t.don.trangThai))
            .filter(noiDuoc)
            .filter(t => !laMii(t) || t.vatBuyerInfo !== null || (ngayDon(t) >= mocMii && (!doiGia || tienDoiSoat(t) !== null) && !(boKhachXin && chuaDien(t))))
            .filter(t => TRANG_THAI_BAN.includes(t.status))
            .filter(t => ngayDon(t) >= from.getTime() && ngayDon(t) <= to.getTime())
            .filter(t => !daXuatHd(db, t.id))
            // như SQL: ORDER BY ngày giao, rồi t.id phá hoà (phân trang OFFSET cần thứ tự xác định)
            .sort((a, b) => ngayDon(a) - ngayDon(b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            .slice(off, off + lim)
            .map(t => ({
                id: t.id, receiptNumber: t.receiptNumber, customerName: laMii(t) ? null : t.customerName, customerPhone: null,
                total: laMii(t) ? tienDoiSoat(t) ?? t.don.khachTra ?? null : t.total,
                buyerTaxCode: null, buyerAddress: null, orderDate: t.don.createdAt,
                deliveredAt: t.don.deliveredAt || t.don.createdAt, orderStatus: 'COMPLETED', platform: t.don.nenTang,
                hasReturn: t.don.traHang || (!!t.don.trangThai && params[3].includes(t.don.trangThai)), hasBuyerInfo: t.vatBuyerInfo !== null,
                choDoiSoat: laMii(t) && tienDoiSoat(t) === null,
                ...(sql.includes('AS "choDuyet"') ? { choDuyet: !!t.vatBuyerInfo?.includes(CHO_DUYET) || (laMii(t) && chuaDien(t)) } : {}),
            }))
    }
    // Đơn MII chưa có hoá đơn gom theo ngày giao (miiChoXuatTheoNgay) — mọi đơn, kể cả chưa lên bảng đối soát
    const miiTheoNgay = (params: any[]) => {
        const [, from, to] = params
        const theo = new Map<string, any>()
        for (const t of Object.values(db.phieu)) {
            if (!laMii(t) || !TRANG_THAI_BAN.includes(t.status) || daXuatHd(db, t.id) || ngayDon(t) < from.getTime() || ngayDon(t) > to.getTime()) continue
            const ngay = ngayVN(new Date(ngayDon(t)))
            const d = theo.get(ngay) ?? { ngay, phieu: 0, tien: 0, doiSoat: 0, tienDoiSoat: 0, chuaBietTien: 0, choDuyet: 0, traHang: 0 }
            theo.set(ngay, d)
            if (t.don.traHang) { d.traHang++; continue }
            if (chuaDien(t) || t.vatBuyerInfo?.includes(CHO_DUYET)) { d.choDuyet++; continue }
            const gia = tienDoiSoat(t)
            d.phieu++; d.tien += gia ?? t.don.khachTra ?? 0
            if (gia !== null) { d.doiSoat++; d.tienDoiSoat += gia } else if (t.don.khachTra === undefined) d.chuaBietTien++
        }
        return [...theo.values()].sort((a, b) => a.ngay.localeCompare(b.ngay))
    }
    // "Đã bán" = dòng GỐC của phiếu có HĐ issued/SENT, kể cả phiếu đã huỷ (HĐ còn hiệu lực), COALESCE(NULLIF(baseQuantity,0), quantity)
    const daBan = (keys: string[]) => {
        const tong: Record<string, number> = {}
        for (const t of Object.values(db.phieu)) {
            if (!daXuatHd(db, t.id)) continue
            for (const it of t.items) {
                const k = khoa(it.sku)
                if (!keys.includes(k)) continue
                tong[k] = (tong[k] || 0) + (it.baseQuantity ? it.baseQuantity : it.quantity)
            }
        }
        return Object.entries(tong).map(([k, q]) => ({ k, q }))
    }
    const prisma: any = new Proxy({
        async $queryRawUnsafe(sql: string, ...params: any[]) {
            dem.sql.push(sql.replace(/\s+/g, ' ').slice(0, 60))
            if (/^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(sql)) { ghi(`$queryRawUnsafe ${sql.trim().slice(0, 30)}`); return [] }
            if (sql.includes('JOIN "OnlineOrder" o') && sql.includes('AS "hasBuyerInfo"')) { vo('hangDoi'); return hangDoi(sql, params) }
            if (sql.includes('JOIN "OnlineOrder" o') && sql.includes('AS "tienDoiSoat"')) { vo('miiTheoNgay'); return miiTheoNgay(params) }
            if (/to_regclass\('"MiiNguonDoiSoat"'\)/.test(sql)) return [{ co: false }]
            if (/to_regclass\('"PhiSanDon"'\)/.test(sql)) { vo('bangPhi'); return [{ co: !!db.phi }] }
            if (sql.includes('"ImportReceiptItem"')) {
                vo('tonNhap')
                const kq = theoKhoa(db.nhap, params[0])
                o.sauDocNhap?.(++lanDocNhap)
                return kq
            }
            if (sql.includes(`e."invoiceType" <> 'ADJUSTMENT'`)) { vo('daBan'); return daBan(params[0]) }
            if (sql.includes(`adj."invoiceType" = 'ADJUSTMENT'`)) { vo('traLai'); return theoKhoa(db.traLai, params[0]) }
            if (sql.includes(`LIKE 'ONLINE-SPE-%'`)) return []
            if (sql.includes('"DeviceToken"')) return []
            // Khiếu nại trả hàng của đơn MII nằm ở bảng riêng; bảng tiền từng món chưa có (kịch bản chỉ có đơn một món)
            if (/to_regclass\('"MiiTraHang"'\)/.test(sql)) { vo('bangMii'); return [{ co: true }] }
            if (/to_regclass\('"MiiDoiSoat"'\)/.test(sql)) { vo('bangDoiSoat'); return [{ co: true }] }
            if (/to_regclass\('"MiiXinHoaDon"'\)/.test(sql)) { vo('bangKhachXin'); return [{ co: true }] }
            if (/FROM "MiiXinHoaDon" WHERE "sn" = \$1 AND "xong" IS NULL/.test(sql)) {
                vo('khachXin')
                return Object.values(db.phieu).filter(t => t.receiptNumber === `ONLINE-MII-${params[0]}` && t.don.khachXin).map(() => ({ sn: params[0] }))
            }
            if (/FROM "MiiDoiSoat" WHERE "sn" = \$1/.test(sql)) {
                vo('doiSoat')
                return Object.values(db.phieu).filter(t => t.receiptNumber === `ONLINE-MII-${params[0]}`).flatMap(dongDoiSoat)
            }
            if (/FROM "MiiTraHang" WHERE "sn" = \$1/.test(sql)) {
                vo('traHangMii')
                return Object.values(db.phieu).filter(t => t.receiptNumber === `ONLINE-MII-${params[0]}` && t.don.traHang).map(() => ({ maKhieuNai: 'KN-TEST', trangThai: 'DANG_TRA' }))
            }
            // POST /queue/run theo tick chọn: bỏ phiếu đang trả hàng (t.status 'returned' / phiếu trả đang mở)
            if (sql.includes('t.id = ANY($1::text[])') && sql.includes('"ReturnOrder"')) {
                vo('traHangChon')
                const ids: string[] = params[0] || []
                return Object.values(db.phieu).filter(t => ids.includes(t.id) && (t.status === 'returned' || t.don.traHang))
                    .filter(t => !t.don.daDon || !sql.includes('"OnlineOrder"'))     // nối bảng đơn thì không thấy đơn đã dọn
                    .map(t => ({ id: t.id, receiptNumber: t.receiptNumber }))
            }
            throw new Error(`SQL lạ (bộ soát chưa biết): ${sql.replace(/\s+/g, ' ').slice(0, 80)}`)
        },
        async $executeRawUnsafe(sql: string) { dem.ddl++; ghi(`$executeRawUnsafe ${String(sql).trim().slice(0, 30)}`); return 0 },
        async $executeRaw() { dem.ddl++; ghi('$executeRaw'); return 0 },
        async $transaction() { ghi('$transaction'); return [] },
        eInvoiceConfig: bangGia('eInvoiceConfig', {
            async findFirst(a: any = {}) {
                vo('config')
                if (a.where && !bang(a.where, { active: true })) throw new Error('bộ soát chưa hiểu where cấu hình')
                if (!db.config) return null
                return a.where ? (db.config.active ? db.config : null) : db.config
            },
            async update(a: any) { ghi('eInvoiceConfig.update'); Object.assign(db.config, a.data); return db.config },
        }),
        returnOrder: bangGia('returnOrder', { async findMany() { return [] } }),
        transaction: bangGia('transaction', {
            async findMany(a: any) {
                vo('choDuyet')
                return Object.values(db.phieu).filter(t => khop(t, a.where, ['id', 'vatBuyerInfo'])).map(t => chon(t, a.select))
            },
            async findUnique(a: any) {
                vo('phieu')
                if (!bang(Object.keys(a.where || {}), ['id'])) throw new Error('bộ soát chưa hiểu where phiếu')
                dem.thuPhieu.push(a.where.id)
                const t = db.phieu[a.where.id]
                if (!t) return null
                const { don: _don, ...goc } = t
                return { ...goc, items: t.items.map(it => ({ ...it, product: { ...db.sanPham[it.productId], unitConversions: [] } })), customer: null }
            },
            async findFirst(a: any) {
                vo('phieu')
                const t = Object.values(db.phieu).find(x => khop(x, a.where, ['receiptNumber']))
                return t ? chon(t, a.select) : null
            },
            async update() { ghi('transaction.update'); return {} },
        }),
        transactionItem: bangGia('transactionItem', {
            async findMany(a: any) {
                vo('dongHang')
                const tat = Object.values(db.phieu).flatMap(t => t.items).map(it => ({ ...it, product: { ...db.sanPham[it.productId] } }))
                return tat.filter(it => khop(it, a.where, ['transactionId'])).map(it => chon(it, a.select))
            },
        }),
        eInvoice: bangGia('eInvoice', {
            async findMany(a: any) {
                vo('hdDaCoSo')
                return db.hoaDon.filter(h => khop(h, a.where, ['transactionId', 'status', 'invoiceNumber'])).map(h => chon(h, a.select))
            },
            async findFirst(a: any) {
                vo('hdDaCoSo')
                const ds = db.hoaDon.filter(h => khop(h, a.where, ['transactionId', 'status', 'invoiceNumber']))
                if (a.orderBy?.createdAt === 'desc') ds.sort((x, y) => (y.createdAt?.getTime() ?? 0) - (x.createdAt?.getTime() ?? 0))
                return ds[0] ? chon(ds[0], a.select) : null
            },
            async create(a: any) {
                ghi('eInvoice.create')
                const d = a.data
                const rec = { id: `hd-${db.hoaDon.length + 1}`, transactionId: d.transactionId, status: d.status, invoiceNumber: d.invoiceNumber ?? null }
                db.hoaDon.push(rec)
                if (d.status === 'SENT') dem.taoHd.push(d.transactionId)
                return rec
            },
        }),
        bundle: bangGia('bundle', {
            async findUnique(a: any) { vo('combo'); return db.combo[a.where.id] || null },
        }),
        // Chốt Shopee MII (phieuThuocDonMii) nối phiếu ↔ đơn: receiptNumber = 'ONLINE-' + orderNumber
        onlineOrder: bangGia('onlineOrder', {
            async findUnique(a: any) {
                vo('donOnline')
                if (!bang(Object.keys(a.where || {}), ['orderNumber'])) throw new Error('bộ soát chưa hiểu where đơn online')
                dem.docDon.push(a.where.orderNumber)
                const t = Object.values(db.phieu).find(x => x.receiptNumber === `ONLINE-${a.where.orderNumber}` && !x.don.daDon)
                return t ? chon({
                    orderNumber: a.where.orderNumber, platform: t.don.nenTang, status: 'COMPLETED',
                    note: t.don.khachTra ? ghiChuDonMii({ khachTra: t.don.khachTra, kien: 'K1', lyDoHuy: null, ghiChu: null } as any) : 'Kiện K1',
                    items: t.items.map(it => ({ externalItemId: `m-${it.productId}`, productId: it.productId, quantity: it.quantity })),
                }, a.select) : null
            },
        }),
        product: bangGia('product', {
            async findUnique(a: any) { const p = db.sanPham[a.where.id]; return p ? { ...p, unitConversions: [] } : null },
            async findFirst(a: any) { const p = Object.values(db.sanPham).find((x: any) => x.sku === a.where.sku); return p ? { ...p, unitConversions: [] } : null },
        }),
        notification: bangGia('notification', {
            async create(a: any) { ghi('notification.create'); const t = { id: `tb-${db.thongBao.length + 1}`, ...a.data }; db.thongBao.push(t); return t },
        }),
    }, {
        get(t: any, k) {
            if (typeof k !== 'string' || k === 'then') return undefined
            if (k in t) return t[k]
            // Bảng chưa khai: đọc ⇒ ném (biết ngay có truy vấn mới), ghi ⇒ bẫy ghi
            return new Proxy({}, {
                get(_t2, m) {
                    if (typeof m !== 'string' || m === 'then') return undefined
                    return async () => {
                        if (/^(create|update|upsert|delete)/.test(m)) { ghi(`${k}.${m}`); return {} }
                        throw new Error(`bộ soát chưa giả ${k}.${m}`)
                    }
                },
            })
        },
    })
    return { prisma, dem }
}

// ─── Kịch bản ─────────────────────────────────────────────────────────────────────────────────

/** Kịch bản chính: tự xuất BẬT từ 30 ngày trước. Thứ tự phiếu = thứ tự lượt đêm (cũ trước). */
function kichBanChinh(): Db {
    const db = dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString() } })
    for (const [id, sku] of [['p-a', 'TEST-A'], ['p-b', 'TEST-B'], ['p-d', 'TEST-D'], ['p-e', 'TEST-E'], ['p-f1', 'TEST-F1'],
        ['p-f2', 'TEST-F2'], ['p-g', 'TEST-G'], ['p-h', 'TEST-H'], ['p-i', 'TEST-I'], ['p-j', 'TEST-J'], ['p-khongma', '']]) sp(db, id, sku)
    sp(db, 'p-combo', 'TEST-COMBO', { bundleId: 'bundle-1' })
    sp(db, 'p-combo2', 'TEST-COMBO2', { bundleId: 'bundle-2' })
    db.combo['bundle-1'] = { id: 'bundle-1', items: JSON.stringify([{ productId: 'p-f1', quantity: 1, originalPrice: 10000 }, { productId: 'p-f2', quantity: 2, originalPrice: 5000 }]) }
    db.combo['bundle-2'] = { id: 'bundle-2', items: JSON.stringify([{ productId: 'p-f2', quantity: 2, originalPrice: 5000 }]) }
    // Đầu vào có HĐ VAT. 'test-d ' khác hoa/thường + dấu cách: vẫn là TEST-D (LOWER(TRIM()))
    db.nhap.push({ sku: 'TEST-A', q: 1 }, { sku: 'TEST-B', q: 10 }, { sku: 'test-d ', q: 3 }, { sku: 'TEST-F2', q: 5 })
    // TEST-E đã xuất HĐ 3 cái từ lâu (phiếu ngoài cửa sổ) mà không có đầu vào ⇒ tồn thuế −3
    const cu = phieu(db, 90, [['p-e', 3]], { ngay: 60 })
    db.hoaDon.push({ id: 'hd-cu', transactionId: cu, status: 'SENT', invoiceNumber: '00000090' })

    phieu(db, 1, [['p-a', 3]], { ngay: 5 })                         // chặn: TEST-A cần 3, tồn 1
    phieu(db, 2, [['p-b', 1, 2]], { ngay: 5, gio: 1 })               // qua: 1 vỉ = 2 cái (baseQuantity), tồn 10
    phieu(db, 3, [['p-d', 2, 0]], { ngay: 4 })                       // qua: baseQuantity 0 ⇒ theo quantity 2, tồn 3 → còn 1
    phieu(db, 4, [['p-d', 2]], { ngay: 4, gio: 1 })                  // chặn: phiếu 3 đã ăn tồn, còn 1 < 2
    phieu(db, 5, [['p-e', 1]], { ngay: 3 })                          // chặn: tồn −3
    phieu(db, 6, [['p-e', 1]], { ngay: 3, gio: 1 })                  // chặn: tồn −3
    phieu(db, 7, [['p-combo', 1]], { ngay: 2 })                      // combo cũ: bung ra TEST-F1 (thiếu) + TEST-F2 (đủ)
    phieu(db, 15, [['p-combo2', 1]], { ngay: 2, gio: 1 })            // combo qua: đêm thật trừ theo dòng GỐC (TEST-COMBO2)
    phieu(db, 8, [['p-g', 1]], { ngay: 2, gio: 2, traHang: true })   // có trả hàng ⇒ không tự xuất
    const hd = phieu(db, 9, [['p-h', 1]], { ngay: 2, gio: 3 })       // đã xuất HĐ ⇒ ngoài hàng đợi
    db.hoaDon.push({ id: 'hd-9', transactionId: hd, status: 'SENT', invoiceNumber: '00000009' })
    phieu(db, 10, [['p-i', 1]], { ngay: 2, gio: 4, vatBuyerInfo: JSON.stringify({ name: 'Đơn vị thử', choDuyet: true }) })
    const dangXuat = phieu(db, 11, [['p-j', 1]], { ngay: 2, gio: 5 }) // bản ghi ISSUING đã có số ⇒ "skipped"
    db.hoaDon.push({ id: 'hd-11', transactionId: dangXuat, status: 'ISSUING', invoiceNumber: '00000011' })
    phieu(db, 12, [['p-a', 1], ['p-b', 1]], { ngay: 1, vatBuyerInfo: JSON.stringify({ name: 'Khách thử lấy HĐ' }) }) // qua (TEST-A còn 1 vì phiếu 1 bị chặn)
    phieu(db, 13, [['p-khongma', 5], ['p-b', 1]], { ngay: 1, gio: 1 }) // dòng không mã bị bỏ qua ⇒ qua
    phieu(db, 14, [['p-f2', 4]], { ngay: 1, gio: 2 })                // qua: combo phiếu 15 KHÔNG trừ TEST-F2 ở đêm thật
    return db
}

/** Tự xuất TẮT: đêm chỉ xuất phiếu khách yêu cầu HĐ, cửa sổ 7 ngày. */
function kichBanTatTuXuat(): Db {
    const db = dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: false } })
    sp(db, 'p-a', 'TEST-A')
    db.nhap.push({ sku: 'TEST-A', q: 1 })
    phieu(db, 21, [['p-a', 5]], { ngay: 2 })                                                         // không yêu cầu HĐ ⇒ ngoài điều kiện
    phieu(db, 22, [['p-a', 5]], { ngay: 2, gio: 1, vatBuyerInfo: JSON.stringify({ name: 'Khách thử lấy HĐ' }) }) // chặn
    phieu(db, 23, [['p-a', 5]], { ngay: 10, vatBuyerInfo: JSON.stringify({ name: 'Khách thử lấy HĐ' }) })       // ngoài cửa sổ 7 ngày
    return db
}

/** Bật tự xuất 2 ngày trước: phiếu giao TRƯỚC mốc (trong cửa sổ 7 ngày) không có TT người mua ⇒ không xuất. */
function kichBanMocGan(): Db {
    const db = dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(2).toISOString() } })
    sp(db, 'p-a', 'TEST-A'); sp(db, 'p-d', 'TEST-D')
    db.nhap.push({ sku: 'TEST-A', q: 0 }, { sku: 'TEST-D', q: 3 })
    phieu(db, 31, [['p-a', 5]], { ngay: 4 })   // trước mốc ⇒ ngoài điều kiện, TEST-A phải IM
    phieu(db, 32, [['p-d', 9]], { ngay: 1 })   // sau mốc ⇒ chặn TEST-D thiếu 6
    return db
}

/** Shopee MII: phiếu 10.000đ/cái là giá S-Retail mua, «Giá bán» ở bảng đối soát 18.000đ. Cạnh phiếu Shopee thường + phiếu quầy phải xuất
 *  như cũ. TEST-M đủ tồn kho thuế ⇒ phiếu bị chừa chỉ có thể vì MII. Số phiếu / mã / tiền đều giả (repo công khai). */
function kichBanMii(): Db {
    const db = dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString() } })
    sp(db, 'p-m', 'TEST-M'); sp(db, 'p-thieu', 'TEST-THIEU')
    db.nhap.push({ sku: 'TEST-M', q: 50 })
    phieu(db, 41, [['p-m', 1]], { ngay: 2, soPhieu: 'ONLINE-MII-TEST0041', nenTang: 'mii', khachTra: 18000, doiSoat: 18000 })  // đủ điều kiện ⇒ xuất 18.000đ
    phieu(db, 42, [['p-m', 1]], { ngay: 2, gio: 1, soPhieu: 'ONLINE-TEST-0042', nenTang: 'mii' })         // dấu 2: đơn nối được, platform mii — nhưng không có đơn MII-TEST-0042 ⇒ chừa
    phieu(db, 43, [['p-m', 1]], { ngay: 2, gio: 2, soPhieu: 'ONLINE-SPE-TEST0043', nenTang: 'shopee' })   // Shopee thường ⇒ cho qua
    phieu(db, 44, [['p-m', 1]], { ngay: 2, gio: 3, soPhieu: 'ONLINE-SPE-TEST0044', nenTang: 'shopee' })   // Shopee thường ⇒ cho qua
    phieu(db, 45, [['p-thieu', 1]], { ngay: 2, gio: 4, soPhieu: 'ONLINE-MII-TEST0045', nenTang: 'mii', khachTra: 18000, doiSoat: 18000 })  // MII đủ điều kiện nhưng thiếu tồn thuế
    phieu(db, 46, [['p-m', 1]], { ngay: 2, gio: 5, soPhieu: 'HD-TEST-0046' })                              // phiếu quầy ⇒ cho qua
    phieu(db, 47, [['p-m', 1]], { ngay: 2, gio: 6, soPhieu: 'ONLINE-TEST-0047', nenTang: ' MII ' })        // platform khác hoa/thường + cách
    phieu(db, 48, [['p-m', 1]], { ngay: 2, gio: 7, soPhieu: 'ONLINE-MII-TEST0048', nenTang: 'mii' })                                      // chưa lên bảng đối soát, cũng chưa biết khách trả bao nhiêu ⇒ chừa
    phieu(db, 49, [['p-m', 1]], { ngay: 2, gio: 8, soPhieu: 'ONLINE-MII-TEST0049', nenTang: 'mii', khachTra: 18000, doiSoat: 18000, traHang: true })     // đang khiếu nại trả hàng ⇒ chừa
    phieu(db, 50, [['p-m', 1]], { ngay: 2, gio: 9, soPhieu: 'ONLINE-MII-TEST0050', nenTang: 'mii', khachTra: 18000 })     // chưa lên bảng đối soát ⇒ chừa, người dùng gật thì xuất
    return db
}

/** Lượt đêm với đơn MII. cauHinh = extra của cấu hình HĐĐT. Giao 6 ngày trước (cũ) và 2 ngày trước (mới), cạnh hai phiếu Shopee thường. */
function kichBanMiiDem(cauHinh: any): () => Db {
    return () => {
        const db = dbMoi({ provider: 'vnpt', extra: cauHinh })
        sp(db, 'p-m', 'TEST-M')
        db.nhap.push({ sku: 'TEST-M', q: 50 })
        const M = { nenTang: 'mii', khachTra: 18000, doiSoat: 18000 }
        phieu(db, 81, [['p-m', 1]], { ngay: 6, soPhieu: 'ONLINE-MII-TEST0081', ...M })                    // cũ
        phieu(db, 82, [['p-m', 1]], { ngay: 6, gio: 1, soPhieu: 'ONLINE-SPE-TEST0082', nenTang: 'shopee' })
        phieu(db, 83, [['p-m', 1]], { ngay: 5, soPhieu: 'ONLINE-MII-TEST0083', ...M, vatBuyerInfo: JSON.stringify({ name: 'Khách MII gửi thông tin' }) })
        phieu(db, 84, [['p-m', 1]], { ngay: 2, soPhieu: 'ONLINE-MII-TEST0084', ...M })                    // mới
        phieu(db, 85, [['p-m', 1]], { ngay: 2, gio: 1, soPhieu: 'ONLINE-MII-TEST0085', ...M, traHang: true })
        phieu(db, 86, [['p-m', 1]], { ngay: 2, gio: 2, soPhieu: 'ONLINE-MII-TEST0086', nenTang: 'mii', khachTra: 18000 })  // chưa lên bảng đối soát
        phieu(db, 87, [['p-m', 1]], { ngay: 2, gio: 3, soPhieu: 'ONLINE-SPE-TEST0087', nenTang: 'shopee' })
        phieu(db, 88, [['p-m', 1]], { ngay: 2, gio: 4, soPhieu: 'ONLINE-MII-TEST0088', nenTang: 'mii', khachTra: 18000, vatBuyerInfo: JSON.stringify({ name: 'Khách MII gửi thông tin sớm' }) })  // chưa lên bảng, khách đã gửi thông tin
        // Khách xin hoá đơn mang tên mình: đủ giá, đủ tồn thuế, giao sau mốc — nhưng KHÔNG được tự ra hoá đơn
        phieu(db, 89, [['p-m', 1]], { ngay: 2, gio: 5, soPhieu: 'ONLINE-MII-TEST0089', ...M, khachXin: true })   // phiếu chưa có thông tin
        phieu(db, 90, [['p-m', 1]], { ngay: 2, gio: 6, soPhieu: 'ONLINE-MII-TEST0090', ...M, vatBuyerInfo: JSON.stringify({ name: 'Công ty thử', address: 'Số 90 đường Thử', choDuyet: true }) })   // đã điền, chưa ai duyệt
        return db
    }
}

const tuXuatBat30Ngay = () => dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString() } })

/** ĐƠN ĐÃ BỊ DỌN (25/12/2026): máy dọn từng xoá đơn hoàn tất quá 18 ngày dù phiếu chưa có hoá đơn ⇒ phiếu rớt khỏi hàng đợi. */
function kichBanDonDaDon(coBangPhi = true): Db {
    const db = tuXuatBat30Ngay()
    sp(db, 'p-du', 'TEST-DU'); db.nhap.push({ sku: 'TEST-DU', q: 50 })
    const p = (so: number, o: Parameters<typeof phieu>[3]) => phieu(db, so, [['p-du', 1]], o)
    p(3501, { ngay: 25, daDon: true })                  // sàn đã trả tiền ⇒ vào hàng
    p(3502, { ngay: 24, daDon: true })                  // không có số phí ⇒ không biết khách có nhận hàng
    p(3503, { ngay: 23, daDon: true })                  // âm: đã hoàn tiền
    p(3504, { ngay: 22, daDon: true })                  // 0: sàn chưa có số
    p(3505, { ngay: 40, daDon: true })                  // bán trước mốc bật tự xuất
    p(3506, { ngay: 21, daDon: true, traHang: true })   // có vụ trả hàng
    p(3507, { ngay: 5 })                                // đơn còn trong bảng
    p(3508, { ngay: 20, daDon: true })                  // bị dọn sau khi máy dọn đã biết giữ đơn chờ hoá đơn ⇒ đơn trả hàng / hoá đơn đã huỷ
    if (coBangPhi) {
        db.phi = { 'ONLINE-TEST-3501': 8000, 'ONLINE-TEST-3503': -500, 'ONLINE-TEST-3504': 0, 'ONLINE-TEST-3505': 8000, 'ONLINE-TEST-3506': 8000, 'ONLINE-TEST-3508': 8000 }
        db.donLuc = { 'ONLINE-TEST-3508': new Date('2099-01-01T00:00:00Z') }
    }
    return db
}

/** «PHIẾU CHẶN Ở ĐẦU HÀNG ≥ TRẦN» (17/12/2026): `soChan` phiếu CŨ NHẤT thiếu tồn kho thuế + 9 phiếu có trả hàng,
 *  rồi 5 phiếu mới đủ tồn. Trần cũ (300 phiếu đầu hàng đợi) ⇒ cả 300 chỗ là phiếu bị chặn, đêm xuất 0 hoá đơn
 *  và 5 phiếu mới không bao giờ tới lượt. */
function kichBanChanDauHang(soChan: number): () => Db {
    return () => {
        const db = tuXuatBat30Ngay()
        sp(db, 'p-chan', 'TEST-CHAN'); sp(db, 'p-du', 'TEST-DU'); sp(db, 'p-tra', 'TEST-TRA')
        db.nhap.push({ sku: 'TEST-DU', q: 5 })
        for (let i = 0; i < soChan; i++) phieu(db, 2000 + i, [['p-chan', 1]], { ngay: 20, gio: i / 100 })
        for (let i = 0; i < 9; i++) phieu(db, 2500 + i, [['p-tra', 1]], { ngay: 15, gio: i / 100, traHang: true })
        for (let i = 0; i < 5; i++) phieu(db, 2600 + i, [['p-du', 1]], { ngay: 2, gio: i / 100 })
        return db
    }
}

/** Đủ trần GỌI NCC: `soDu` phiếu đủ tồn (cũ trước) + 3 phiếu bị chặn chen giữa (không được tính vào trần). */
function kichBanDuTranGoi(soDu: number): () => Db {
    return () => {
        const db = tuXuatBat30Ngay()
        sp(db, 'p-du', 'TEST-DU'); sp(db, 'p-chan', 'TEST-CHAN')
        db.nhap.push({ sku: 'TEST-DU', q: 100_000 })
        for (let i = 0; i < soDu; i++) phieu(db, 3000 + i, [['p-du', 1]], { ngay: 20, gio: i / 100 })
        for (let i = 0; i < 3; i++) phieu(db, 3900 + i, [['p-chan', 1]], { ngay: 20, gio: (25 + 50 * i) / 100 + 0.001 })
        return db
    }
}

/** Hàng đợi DÀI HƠN trần quét: TRAN_QUET_MOI_DEM + 1 phiếu, tất cả bị chặn (không gọi NCC ⇒ chỉ chạm trần quét). */
function kichBanHangDoiDai(): Db {
    const db = tuXuatBat30Ngay()
    sp(db, 'p-chan', 'TEST-CHAN')
    for (let i = 0; i <= TRAN_QUET_MOI_DEM; i++) phieu(db, 10000 + i, [['p-chan', 1]], { ngay: 25, gio: i / 1000 })
    return db
}

/** Mã CÓ DẤU CÁCH, cùng chữ cuối («… Pro») — tin đêm phải tách riêng từng mã. Mã bịa (repo công khai). */
function kichBanMaCoDauCach(): Db {
    const db = tuXuatBat30Ngay()
    sp(db, 'p-ab', 'TEST-AB12 Pro'); sp(db, 'p-cd', 'TEST-CD34 Pro'); sp(db, 'p-ef', 'TEST-EF56 Pro Max')
    db.nhap.push({ sku: 'TEST-AB12 Pro', q: 1 })
    phieu(db, 61, [['p-ab', 3]], { ngay: 3 })                          // chặn: TEST-AB12 Pro thiếu 2
    phieu(db, 62, [['p-cd', 1]], { ngay: 3, gio: 1 })                  // chặn: TEST-CD34 Pro thiếu 1
    phieu(db, 63, [['p-cd', 2], ['p-ef', 1]], { ngay: 3, gio: 2 })     // chặn hai mã
    phieu(db, 64, [['p-ab', 1]], { ngay: 3, gio: 3 })                  // qua (phiếu 61 bị chặn không ăn tồn)
    return db
}

/** Tồn ĐỔI GIỮA LƯỢT: chốt đầu lượt thấy đủ, đường xuất từng phiếu đọc lại thấy thiếu (vd vừa huỷ phiếu nhập). */
function kichBanTonDoiGiuaLuot(): Db {
    const db = tuXuatBat30Ngay()
    sp(db, 'p-ab', 'TEST-AB12 Pro'); sp(db, 'p-cd', 'TEST-CD34 Pro'); sp(db, 'p-du', 'TEST-DU')
    db.nhap.push({ sku: 'TEST-AB12 Pro', q: 5 }, { sku: 'TEST-CD34 Pro', q: 5 }, { sku: 'TEST-DU', q: 5 })
    phieu(db, 51, [['p-ab', 2]], { ngay: 3 })
    phieu(db, 52, [['p-cd', 3]], { ngay: 3, gio: 1 })
    phieu(db, 53, [['p-du', 1]], { ngay: 3, gio: 2 })
    return db
}

/** NCC từ chối phiếu đầu: hai phiếu cùng mã, tồn đủ cho MỘT. */
function kichBanNccHong(): Db {
    const db = tuXuatBat30Ngay()
    sp(db, 'p-x', 'TEST-X')
    db.nhap.push({ sku: 'TEST-X', q: 1 })
    phieu(db, 71, [['p-x', 1]], { ngay: 3 })
    phieu(db, 72, [['p-x', 1]], { ngay: 3, gio: 1 })
    return db
}

/** Nguồn giả cho chayLuotDem (thuần, không prisma): `n` phiếu hàng đợi, phiếu ở `canY` cần 1 TEST-Y (tồn `tonY`,
 *  mặc định 0 ⇒ bị chặn), phiếu khác không dòng hàng (luôn qua). Ghi lại mọi lần đọc trang / hỏi trước khi lọc. */
function nguonGia(n: number, o: { canY?: number[]; tonY?: number; trungTrang?: boolean; choDuyetHong?: boolean; coTt?: number[] } = {}) {
    const ds = Array.from({ length: n }, (_, i) => ({
        id: `g${String(i).padStart(3, '0')}`, receiptNumber: `G-${i}`, hasReturn: false,
        hasBuyerInfo: (o.coTt || []).includes(i), deliveredAt: new Date('2026-12-01T00:00:00Z'),
    }))
    const trang: [number, number][] = []
    const truocLoc: number[] = []
    const nguon: NguonLuotDem<typeof ds[number]> = {
        async docTrang(offset, limit) {
            trang.push([offset, limit])
            // trungTrang: trang sau lặp lại phiếu cuối của trang trước (như có phiếu mới chen vào khi đang đọc)
            const tu = o.trungTrang && offset > 0 ? offset - 1 : offset
            return ds.slice(tu, tu + limit)
        },
        async docChotTon(phieu) {
            const m = new Map<string, PhieuMoPhong>()
            for (const r of phieu) {
                const i = Number(r.id.slice(1))
                const items = (o.canY || []).includes(i) ? [{ sku: 'TEST-Y', quantity: 1 }] : []
                m.set(r.id, { id: r.id, receiptNumber: r.receiptNumber, daCoSo: false, itemsGoc: items, itemsXuat: items })
            }
            const ton: TonThue = { imp: { 'test-y': o.tonY ?? 0 }, out: {}, back: {} }
            return { phieu: m, ton }
        },
        async docChoDuyet() { if (o.choDuyetHong) throw new Error('đọc cờ hỏng (giả)'); return new Set<string>() },
        khiChoDuyetHong: 'nem',
        async truocKhiLoc(doan) { truocLoc.push(doan.length) },
    }
    return { nguon, trang, truocLoc }
}

/** Tắt console.* trong lúc chạy fn — route in lỗi ra console.error ở ca CỐ Ý làm hỏng, không cần in ra bộ soát. */
async function imLog<T>(fn: () => Promise<T>): Promise<T> {
    const [l, w, e] = [console.log, console.warn, console.error]
    console.log = console.warn = console.error = () => { }
    try { return await fn() } finally { console.log = l; console.warn = w; console.error = e }
}

/* NCC hoá đơn giả — đêm thật gọi provider.issueInvoice; ở đây không chạm mạng. soGoiNcc đếm MỌI lần gọi (trần đêm
 * đếm theo nó), soHd chỉ lần phát hành được. nccHongLanToi = N ⇒ N lần gọi tới trả lỗi như VNPT từ chối. */
let soHd = 0, soGoiNcc = 0, nccHongLanToi = 0
let nccNhan: { id: string; total: number; buyerName: string }[] = []
const vnpt: any = getProvider('vnpt')
vnpt.issueInvoice = async (_c: any, d: any) => {
    soGoiNcc++
    nccNhan.push({ id: String(d.transactionId), total: d.total, buyerName: String(d.buyerName || '') })
    if (nccHongLanToi > 0) { nccHongLanToi--; return { success: false, errorMessage: 'NCC giả từ chối (ca thử)' } }
    return { success: true, invoiceNumber: String(++soHd).padStart(8, '0'), lookupCode: 'TEST' }
}
vnpt.sendInvoiceEmail = async () => { throw new Error('bộ soát: không được gửi email') }

/** Chạy CHÍNH lượt đêm (cron/einvoiceQueue.ts) trên CSDL giả cho phép ghi; log cron gom lại, không in.
 *  nghiMs: bỏ khoảng nghỉ 300ms sau mỗi lần gọi NCC cho các ca hàng trăm phiếu (mặc định = như cron). */
async function chayDem(db: Db, hong: string[] = [], o: { nghiMs?: number; sauDocNhap?: (lan: number) => void } = {}) {
    const { prisma, dem } = taoPrisma(db, { choGhi: true, hong, sauDocNhap: o.sauDocNhap })
    const log: string[] = []
    const goiTruoc = soGoiNcc
    const [l, w, e] = [console.log, console.warn, console.error]
    console.log = (...a: any[]) => { log.push(a.join(' ')) }
    console.warn = console.log
    console.error = console.log
    try { await runQueueForStore(`test_dem_${Math.random().toString(36).slice(2, 8)}`, 'TEST', prisma, { nghiMs: o.nghiMs }) }
    finally { console.log = l; console.warn = w; console.error = e }
    const tin = db.thongBao.find((t: any) => String(t.title || '').includes('Tự động xuất hoá đơn'))
    return { dem, log, thongBao: db.thongBao, tin, goiNcc: soGoiNcc - goiTruoc }
}

/** Đọc "MÃ (thiếu X, chặn Y phiếu)" trong tin tổng kết đêm (moTaThieuTonThue). Mã ĐƯỢC chứa dấu cách
 *  («TEST-AB12 Pro»): đọc từ sau "Thiếu chứng từ đầu vào N mã: ", tách mục theo ", " — bản cũ bắt
 *  `[^\s,:]+` nên chính bộ soát cũng mù đúng lỗi nó phải canh. */
function docTinDem(tin: string): Record<string, { thieu: number; soPhieu: number }> {
    const out: Record<string, { thieu: number; soPhieu: number }> = {}
    const ds = tin.match(/Thiếu chứng từ đầu vào \d+ mã: ([\s\S]*)$/)
    if (!ds) return out
    for (const m of ds[1].matchAll(/(?:^|, )(.+?) \(thiếu ([\d.]+), chặn (\d+) phiếu\)/g)) out[m[1]] = { thieu: Number(m[2]), soPhieu: Number(m[3]) }
    return out
}
/** Tiêu đề tin đêm có đúng "<n> thành công" (không lẫn "300 thành công" với "0 thành công"). */
const coThanhCong = (title: string, n: number) => title.includes(`: ${n} thành công`)

async function doiChieuVoiDem(ten: string, taoDb: () => Db, o: { nghiMs?: number } = {}) {
    const man = await maChanHoaDon(taoPrisma(taoDb()).prisma)
    const ketQuaDem = await chayDem(taoDb(), [], o)
    const { dem, tin, goiNcc } = ketQuaDem
    const dauTien = new Map<string, any>()
    for (const p of man.phieu) if (!dauTien.has(p.id)) dauTien.set(p.id, p)
    // Từ 17/12/2026 đêm chỉ ĐƯA VÀO ĐƯỜNG XUẤT phiếu qua chốt tồn: phiếu bị chặn / đã có số bỏ qua trước đó.
    const qua = [...dauTien.values()].filter(p => p.ketQua === 'qua').map(p => p.id)
    ok(`${ten}: đêm chỉ đưa vào đường xuất ĐÚNG các phiếu màn hình báo qua, đúng thứ tự (phiếu bị chặn không vào)`, bang(dem.thuPhieu, qua), { dem: dem.thuPhieu, man: qua })
    ok(`${ten}: đêm xuất được ĐÚNG các phiếu màn hình báo qua`, bang(dem.taoHd, qua), { dem: dem.taoHd, man: qua })
    ok(`${ten}: số lần gọi NCC đêm = số phiếu màn hình báo qua`, goiNcc === man.soPhieuDu, { goiNcc, du: man.soPhieuDu })
    const theoDem = docTinDem(String(tin?.message || ''))
    const soPhieuMan = Object.fromEntries(man.ma.map(m => [m.sku, m.soPhieu]))
    ok(`${ten}: cùng danh sách mã + số phiếu bị chặn như tin tổng kết đêm`,
        bang(Object.fromEntries(Object.entries(theoDem).map(([k, v]) => [k, v.soPhieu]).sort()), Object.fromEntries(Object.entries(soPhieuMan).sort())),
        { dem: theoDem, man: soPhieuMan })
    // "thiếu" đêm cộng dồn TỪNG phiếu — cộng lại kết quả từng phiếu của màn hình phải ra đúng số đó
    const congDon: Record<string, number> = {}
    for (const p of dauTien.values()) if (p.ketQua === 'chan') for (const s of p.thieu) congDon[s.sku] = (congDon[s.sku] || 0) + s.thieu
    ok(`${ten}: từng phiếu thiếu đúng bằng số đêm báo (cộng dồn)`,
        Object.keys(theoDem).every(k => theoDem[k].thieu === congDon[k]) && Object.keys(congDon).length === Object.keys(theoDem).length,
        { dem: theoDem, man: congDon })
    // Phiếu bị chặn KHÔNG còn là "lỗi" (17/12/2026): tiêu đề nói "<N> chờ chứng từ đầu vào"; NCC giả không hỏng ⇒ không chữ "lỗi"
    const tieuDe = String(tin?.title || '')
    ok(`${ten}: tiêu đề tin đêm khớp số qua/chặn của màn hình`,
        !tin ? man.soPhieuDu + man.soPhieuBiChan === 0
            : coThanhCong(tieuDe, man.soPhieuDu) && !/lỗi/.test(tieuDe)
            && (man.soPhieuBiChan ? tieuDe.includes(`, ${man.soPhieuBiChan} chờ chứng từ đầu vào`) : !tieuDe.includes('chờ chứng từ')),
        tin?.title)
    // Câu trần (nếu có) — đêm và màn hình nói CÙNG một câu
    const cau = moTaChamTran({ chamTranGoiNcc: man.chamTranGoiNcc, chamTranQuet: man.chamTranQuet, soChuaToiLuot: man.soPhieuChuaToiLuot })
    ok(`${ten}: câu chạm trần đêm = màn hình (${cau ? 'có' : 'không chạm trần'})`,
        cau ? String(tin?.message || '').includes(cau) && String(man.moTaTran || '').startsWith(cau) : man.moTaTran === null && !man.chamTran,
        { tin: tin?.message, man: man.moTaTran })
    return { man, dem: ketQuaDem }
}

async function main() {
    // ═══ A. LUẬT THUẦN ═══
    nhom('A. Luật thuần (lib/maChanHoaDon)')
    const ton = (imp: Record<string, number> = {}, out: Record<string, number> = {}, back: Record<string, number> = {}) => ({ imp, out, back })
    ok('cùng mã khác hoa/thường + dấu cách gộp nhu cầu', bang(thieuTonThue([{ sku: 'TEST-X', quantity: 1 }, { sku: 'test-x ', quantity: 2 }], ton({ 'test-x': 2 })), [{ sku: 'TEST-X', name: '', thieu: 1 }]))
    ok('baseQuantity (đơn vị gốc) được ưu tiên hơn quantity', bang(thieuTonThue([{ sku: 'TEST-X', quantity: 1, baseQuantity: 10 }], ton({ 'test-x': 5 })).map(s => s.thieu), [5]))
    ok('PHẢI IM: tồn đủ đúng bằng nhu cầu', thieuTonThue([{ sku: 'TEST-X', quantity: 2 }], ton({ 'test-x': 2 })).length === 0)
    ok('PHẢI IM: hàng trả đã điều chỉnh HĐ cộng lại tồn', thieuTonThue([{ sku: 'TEST-X', quantity: 2 }], ton({}, {}, { 'test-x': 2 })).length === 0)
    ok('PHẢI KÊU: đã xuất HĐ trừ tồn', bang(thieuTonThue([{ sku: 'TEST-X', quantity: 2 }], ton({ 'test-x': 3 }, { 'test-x': 2 })).map(s => s.thieu), [1]))
    ok('PHẢI IM: dòng không mã không bị chốt', thieuTonThue([{ sku: '', quantity: 9 }, { sku: null, quantity: 9 }], ton()).length === 0)
    ok('lượng trừ sau khi xuất theo dòng gốc, baseQuantity 0 ⇒ quantity', bang(luongTruKhiXuat([{ sku: 'TEST-X', quantity: 2, baseQuantity: 0 }, { sku: 'TEST-X ', quantity: 1, baseQuantity: 3 }, { sku: '', quantity: 4 }]), { 'test-x': 5 }))
    {
        const p = (id: string, can: number) => ({ id, daCoSo: false, itemsGoc: [{ sku: 'TEST-X', quantity: can }], itemsXuat: [{ sku: 'TEST-X', quantity: can }] })
        const a = moPhongXuatDem([p('t1', 2), p('t2', 2)], ton({ 'test-x': 3 }))
        ok('tuần tự: hai phiếu cần 2, tồn 3 ⇒ phiếu SAU bị chặn thiếu 1', bang(a.ketQua.map(k => [k.ketQua, k.thieu.map(s => s.thieu)]), [['qua', []], ['chan', [1]]]), a.ketQua)
        const b = moPhongXuatDem([p('t1', 5), p('t2', 2)], ton({ 'test-x': 3 }))
        ok('tuần tự: phiếu lớn bị chặn KHÔNG ăn tồn, phiếu nhỏ sau vẫn qua', bang(b.ketQua.map(k => k.ketQua), ['chan', 'qua']))
        const c = moPhongXuatDem([p('t1', 1), p('t1', 1)], ton({ 'test-x': 1 }))
        ok('phiếu lặp sau khi đã qua ⇒ "đã có số", không trừ lần hai', bang(c.ketQua.map(k => k.ketQua), ['qua', 'da-co-so']) && bang(demKetQua(c.ketQua), { kiem: 1, chan: 0, du: 1, daCoSo: 0 }))
        const am = moPhongXuatDem([p('t1', 1), p('t2', 1)], ton({}, { 'test-x': 3 }))
        const g = gomMaChan(am.ketQua, [p('t1', 1), p('t2', 1)], am.tonSau)
        ok('tồn âm −3, hai phiếu cần 1 ⇒ thiếu 5 (không phải 8 như cộng dồn)', bang(g, [{ sku: 'TEST-X', ten: '', thieu: 5, soPhieu: 2, canChoCacPhieu: 2, tonThue: -3 }]), g)
    }
    {
        const bay = new Date('2026-12-02T10:00:00Z')
        const cu = mocQuetDem({ autoIssueOnDelivery: true, autoIssueSince: '2026-10-01T00:00:00Z' }, bay)
        ok('mốc bật cũ hơn 7 ngày ⇒ quét từ mốc bật', cu.sweepFrom.toISOString() === '2026-10-01T00:00:00.000Z' && !!cu.autoFrom)
        const gan = mocQuetDem({ autoIssueOnDelivery: true, autoIssueSince: '2026-12-01T00:00:00Z' }, bay)
        ok('mốc bật trong 7 ngày ⇒ quét 7 ngày, đủ điều kiện từ mốc', gan.sweepFrom.toISOString() === '2026-11-25T10:00:00.000Z' && gan.autoFrom?.toISOString() === '2026-12-01T00:00:00.000Z')
        const tat = mocQuetDem({ autoIssueOnDelivery: false, autoIssueSince: '2026-10-01T00:00:00Z' }, bay)
        ok('tự xuất tắt ⇒ không có mốc tự xuất, cửa sổ 7 ngày', tat.autoFrom === null && tat.sweepFrom.toISOString() === '2026-11-25T10:00:00.000Z')
        const ds = [{ id: 'a', hasBuyerInfo: true, deliveredAt: bay }, { id: 'b', hasBuyerInfo: false, deliveredAt: bay }]
        ok('đọc cờ chờ duyệt hỏng ⇒ để lại MỌI phiếu có thông tin người mua', bang(locPhieuXuatDem(ds, { autoFrom: new Date(0), choDuyet: new Set(), docCoHong: true }).map(r => r.id), ['b']))
        ok('phiếu có trả hàng bị bỏ', bang(boPhieuCoTraHang([{ id: 'a', hasReturn: true }, { id: 'b', hasReturn: false }]).map(r => r.id), ['b']))
    }

    // ═══ B. MÀN HÌNH ═══
    nhom('B. Màn hình trên CSDL giả (chỉ đọc)')
    const { prisma: pChinh, dem: demChinh } = taoPrisma(kichBanChinh())
    const kq = await maChanHoaDon(pChinh)
    ok('trạng thái ok, tự xuất bật', kq.trangThai === 'ok' && kq.tuXuatBat === true && kq.nhaCungCap === 'vnpt', [kq.trangThai, kq.tuXuatBat])
    ok('đếm phiếu: hàng đợi 14, trả hàng 1, chờ duyệt 1, ngoài điều kiện 0',
        bang([kq.soPhieuHangDoi, kq.soPhieuCoTraHang, kq.soPhieuChoDuyet, kq.soPhieuNgoaiDieuKien], [14, 1, 1, 0]),
        [kq.soPhieuHangDoi, kq.soPhieuCoTraHang, kq.soPhieuChoDuyet, kq.soPhieuNgoaiDieuKien])
    ok('đếm phiếu: kiểm 12 = chặn 5 + đủ 6 + đã có số 1',
        bang([kq.soPhieuKiem, kq.soPhieuBiChan, kq.soPhieuDu, kq.soPhieuDaCoHoaDon], [12, 5, 6, 1]),
        [kq.soPhieuKiem, kq.soPhieuBiChan, kq.soPhieuDu, kq.soPhieuDaCoHoaDon])
    const ma = Object.fromEntries(kq.ma.map(m => [m.sku, m]))
    ok('PHẢI KÊU: TEST-E tồn âm −3, chặn 2 phiếu, thiếu 5', bang(ma['TEST-E'] && [ma['TEST-E'].soPhieu, ma['TEST-E'].thieu, ma['TEST-E'].tonThue], [2, 5, -3]), ma['TEST-E'])
    ok('PHẢI KÊU: TEST-A chặn 1 phiếu, thiếu 3 (phiếu 12 qua đã ăn nốt tồn)', bang(ma['TEST-A'] && [ma['TEST-A'].soPhieu, ma['TEST-A'].thieu, ma['TEST-A'].canChoCacPhieu], [1, 3, 3]), ma['TEST-A'])
    ok('PHẢI KÊU: TEST-D bị chặn vì phiếu trước đã ăn tồn (xét rời từng phiếu sẽ sót)', bang(ma['TEST-D'] && [ma['TEST-D'].soPhieu, ma['TEST-D'].thieu], [1, 1]), ma['TEST-D'])
    ok('PHẢI KÊU: thành phần combo TEST-F1 (tên hàng của thành phần)', bang(ma['TEST-F1'] && [ma['TEST-F1'].soPhieu, ma['TEST-F1'].thieu, ma['TEST-F1'].ten], [1, 1, 'Hàng thử TEST-F1']), ma['TEST-F1'])
    ok('xếp theo số phiếu bị chặn giảm dần (rồi thiếu, rồi mã)', bang(kq.ma.map(m => m.sku), ['TEST-E', 'TEST-A', 'TEST-D', 'TEST-F1']), kq.ma.map(m => m.sku))
    for (const [ma1, lyDo] of [['TEST-B', 'đủ tồn'], ['TEST-G', 'phiếu có trả hàng'], ['TEST-H', 'phiếu đã xuất HĐ'], ['TEST-I', 'phiếu chờ duyệt TT người mua'],
        ['TEST-J', 'phiếu đã có số HĐ'], ['TEST-COMBO', 'mã combo ảo'], ['TEST-COMBO2', 'mã combo ảo'], ['TEST-F2', 'thành phần đủ tồn'], ['', 'dòng không mã']])
        ok(`PHẢI IM: ${ma1 || '(không mã)'} — ${lyDo}`, !(ma1 in ma))
    ok('CHỈ ĐỌC: không một lệnh ghi, không CREATE/ALTER (ensureTables)', demChinh.ghi.length === 0 && demChinh.ddl === 0, demChinh.ghi)
    ok('CHỈ ĐỌC: không chạm mạng', soLanGoiMang === 0, soLanGoiMang)

    // ═══ C. ĐỐI CHIẾU VỚI ĐÊM THẬT ═══
    nhom('C. Đối chiếu với CHÍNH lượt đêm 20:30 (runQueueForStore + issueInvoiceForTransaction)')
    await doiChieuVoiDem('kịch bản chính', kichBanChinh)
    await doiChieuVoiDem('tự xuất tắt', kichBanTatTuXuat)
    await doiChieuVoiDem('mốc bật gần', kichBanMocGan)
    {
        const r = await chayDem(kichBanTatTuXuat(), ['choDuyet'])
        ok('đêm (sau tái cấu trúc) vẫn để lại phiếu có TT người mua khi đọc cờ chờ duyệt hỏng', r.dem.thuPhieu.length === 0, r.dem.thuPhieu)
    }
    ok('đêm giả không chạm mạng (NCC giả, không MST, không email)', soLanGoiMang === 0, soLanGoiMang)

    // ═══ D. BIẾN THỂ ĐIỀU KIỆN ═══
    nhom('D. Biến thể điều kiện')
    {
        const k = await maChanHoaDon(taoPrisma(kichBanTatTuXuat()).prisma)
        ok('tự xuất tắt: chỉ phiếu khách yêu cầu HĐ được xét', !k.tuXuatBat && bang([k.soPhieuHangDoi, k.soPhieuNgoaiDieuKien, k.soPhieuKiem, k.soPhieuBiChan], [2, 1, 1, 1]), k)
        ok('tự xuất tắt: TEST-A thiếu 4 (cần 5, tồn 1), chặn 1 phiếu', bang(k.ma.map(m => [m.sku, m.thieu, m.soPhieu]), [['TEST-A', 4, 1]]), k.ma)
    }
    {
        const k = await maChanHoaDon(taoPrisma(kichBanMocGan()).prisma)
        ok('mốc bật gần: phiếu giao trước mốc không xét, chỉ TEST-D', k.tuXuatBat && k.soPhieuNgoaiDieuKien === 1 && bang(k.ma.map(m => [m.sku, m.thieu]), [['TEST-D', 6]]), k.ma)
    }
    {
        const { prisma, dem } = taoPrisma(dbMoi(null))
        const k = await maChanHoaDon(prisma)
        ok('chưa cấu hình NCC ⇒ trạng thái riêng, không đọc hàng đợi', k.trangThai === 'chua-cau-hinh' && k.ma.length === 0 && dem.sql.length === 0, [k.trangThai, dem.sql])
    }
    {
        const db = kichBanChinh(); db.config.provider = 'khong-ho-tro-thu'
        const { prisma, dem } = taoPrisma(db)
        const k = await maChanHoaDon(prisma)
        ok('NCC không hỗ trợ API ⇒ trạng thái riêng (đêm hỏng ở bước NCC, chưa tới chốt tồn)', k.trangThai === 'ncc-khong-ho-tro' && k.nhaCungCap === 'khong-ho-tro-thu' && dem.sql.length === 0, k.trangThai)
    }
    {
        const k = await maChanHoaDon(taoPrisma(dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(3).toISOString() } })).prisma)
        ok('hàng đợi rỗng ⇒ ok, 0 phiếu kiểm (màn hình nói "không có phiếu", không nói "không thiếu")', k.trangThai === 'ok' && k.soPhieuKiem === 0 && k.ma.length === 0, k)
    }
    {
        // Trần là SỐ LẦN GỌI NCC (17/12/2026): TRAN+1 phiếu qua chốt (không dòng hàng) ⇒ đọc hết, xét TRAN, 1 phiếu chưa tới lượt
        const db = tuXuatBat30Ngay()
        for (let i = 0; i <= TRAN_GOI_NCC_MOI_DEM; i++) phieu(db, 1000 + i, [], { ngay: 20, gio: i / 100 })
        const k = await maChanHoaDon(taoPrisma(db).prisma)
        const moiNhat = `tx-test-${1000 + TRAN_GOI_NCC_MOI_DEM}`
        ok(`đủ ${TRAN_GOI_NCC_MOI_DEM} lần gọi NCC: chamTran + chamTranGoiNcc (không phải trần quét), đọc cả ${TRAN_GOI_NCC_MOI_DEM + 1} phiếu, xét ${TRAN_GOI_NCC_MOI_DEM}, phiếu mới nhất chưa tới lượt`,
            k.chamTran && k.chamTranGoiNcc && !k.chamTranQuet && k.soPhieuHangDoi === TRAN_GOI_NCC_MOI_DEM + 1 && k.soPhieuKiem === TRAN_GOI_NCC_MOI_DEM
            && k.soPhieuChuaToiLuot === 1 && !k.phieu.some(p => p.id === moiNhat),
            [k.chamTran, k.chamTranGoiNcc, k.chamTranQuet, k.soPhieuHangDoi, k.soPhieuKiem, k.soPhieuChuaToiLuot])
        ok('chạm trần gọi ⇒ moTaTran nói đúng trần nào + số phiếu chưa tới lượt + danh sách chỉ tính phiếu đã xét',
            String(k.moTaTran).includes(`đủ ${TRAN_GOI_NCC_MOI_DEM.toLocaleString('vi-VN')} lần gọi nhà cung cấp`)
            && String(k.moTaTran).includes('1 phiếu giao sau chưa tới lượt') && String(k.moTaTran).includes('chỉ tính các phiếu đã xét'), k.moTaTran)
        // Web (MaChanHoaDonPanel) đặt câu này DƯỚI bảng mã — bản 17/12/2026 ghi «danh sách mã dưới đây», chỉ ngược chiều.
        ok('moTaTran không chỉ vị trí trên màn (web đặt câu dưới bảng mã)',
            !/dưới đây|bên dưới|phía dưới|ở trên|phía trên|bên trên|sau đây/i.test(String(k.moTaTran)), k.moTaTran)
        ok('chưa chạm trần thì không báo chamTran, không câu trần, không phiếu chưa tới lượt',
            kq.chamTran === false && !kq.chamTranGoiNcc && !kq.chamTranQuet && kq.moTaTran === null && kq.soPhieuChuaToiLuot === 0,
            [kq.chamTran, kq.moTaTran, kq.soPhieuChuaToiLuot])
        ok('màn hình báo đúng hai trần đang áp', kq.tran === TRAN_GOI_NCC_MOI_DEM && kq.tranQuet === TRAN_QUET_MOI_DEM, [kq.tran, kq.tranQuet])
    }

    // ═══ E. THÀ IM CÒN HƠN BÁO SAI ═══
    nhom('E. Đọc hỏng ⇒ lỗi, không bao giờ "0 mã"')
    for (const buoc of ['config', 'hangDoi', 'choDuyet', 'hdDaCoSo', 'dongHang', 'combo', 'tonNhap', 'daBan', 'traLai']) {
        let nem = false
        try { await maChanHoaDon(taoPrisma(kichBanChinh(), { hong: [buoc] }).prisma) } catch { nem = true }
        ok(`đọc hỏng bước «${buoc}» ⇒ ném lỗi`, nem)
    }

    // ═══ F. HTTP + QUYỀN ═══
    nhom('F. HTTP thật + quyền')
    let prismaHienTai: any = null
    /* Từ 10/12/2026 tuyến đòi einvoice.view (requirePermission đọc quyền đã gán của nhân viên qua prisma.user) —
     * gắn thêm bảng user giả trả đúng bộ quyền muốn thử, mọi bảng khác vẫn đi CSDL giả của kịch bản. */
    const coQuyen = (p: any, quyen: string[]) => new Proxy(p, {
        get(t, k) { return k === 'user' ? { findUnique: async () => ({ permissions: JSON.stringify(quyen) }) } : t[k] },
    })
    const app = express()
    app.use((req: any, _res, next) => {
        req.storePrisma = prismaHienTai
        req.user = { role: 'staff', userId: 'nv-thu', storeSchema: 'test', branchSchema: 'test' }
        // Đã đăng nhập (đi tắt qua cờ của chính router); header thử ⇒ như khách chưa đăng nhập
        if (!req.headers['x-thu-chua-dang-nhap']) req.__viaAdminKey = true
        next()
    })
    app.use('/api/einvoice', einvoiceRouter)
    const sv = app.listen(0, '127.0.0.1')
    await new Promise(r => sv.once('listening', r))
    const cong = (sv.address() as AddressInfo).port
    const goi = async (them: Record<string, string> = {}) => {
        const r = await fetchGoc(`http://127.0.0.1:${cong}/api/einvoice/ma-chan-hoa-don`, { headers: them })
        return { status: r.status, body: await r.json().catch(() => null) }
    }
    try {
        const p1 = taoPrisma(kichBanChinh()); prismaHienTai = coQuyen(p1.prisma, ['einvoice.view'])
        const r1 = await goi()
        const KHOA = ['trangThai', 'nhaCungCap', 'tuXuatBat', 'tuXuatTu', 'quetTu', 'luc', 'tran', 'tranQuet', 'chamTran',
            'chamTranGoiNcc', 'chamTranQuet', 'moTaTran', 'soPhieuHangDoi', 'soPhieuCoTraHang', 'soPhieuChoDuyet', 'soPhieuNgoaiDieuKien',
            'soPhieuChuaToiLuot', 'soPhieuKiem', 'soPhieuBiChan', 'soPhieuDu', 'soPhieuDaCoHoaDon', 'ma']
        ok('GET 200 {success, data} đúng bộ khoá, KHÔNG kèm chi tiết từng phiếu', r1.status === 200 && r1.body?.success === true && bang(Object.keys(r1.body.data).sort(), [...KHOA].sort()), r1.body && Object.keys(r1.body.data || {}))
        ok('GET trả đúng danh sách mã như gọi hàm', bang(r1.body?.data?.ma, kq.ma))
        ok('GET không ghi gì, không CREATE TABLE', p1.dem.ghi.length === 0 && p1.dem.ddl === 0, p1.dem.ghi)
        const p2 = taoPrisma(kichBanChinh(), { hong: ['tonNhap'] }); prismaHienTai = coQuyen(p2.prisma, ['einvoice.view'])
        const r2 = await goi()
        ok('đọc hỏng ⇒ HTTP 500, success:false, không có data', r2.status === 500 && r2.body?.success === false && r2.body?.data === undefined && !!r2.body?.error, r2)
        prismaHienTai = taoPrisma(kichBanChinh()).prisma
        const r3 = await goi({ 'x-thu-chua-dang-nhap': '1' })
        ok('chưa đăng nhập ⇒ 401', r3.status === 401, r3.status)
        const p4 = taoPrisma(kichBanChinh()); prismaHienTai = coQuyen(p4.prisma, ['pos.view', 'online_orders.view'])
        const r4 = await goi()
        ok('nhân viên KHÔNG có quyền HĐĐT ⇒ 403, không chạy truy vấn nào', r4.status === 403 && p4.dem.sql.length === 0, [r4.status, p4.dem.sql.length])
    } finally { sv.close() }

    const lop = (duong: string) => (einvoiceRouter as any).stack.findIndex((l: any) => l.route?.path === duong && l.route.methods?.get)
    const chuoi = (i: number) => (einvoiceRouter as any).stack[i].route.stack.map((l: any) => l.handle)
    const iMoi = lop('/ma-chan-hoa-don'), iQueue = lop('/queue'), iId = lop('/:id')
    ok('route có mặt và khai TRƯỚC /:id (không bị nuốt thành id)', iMoi >= 0 && iId >= 0 && iMoi < iId, [iMoi, iId])
    const cMoi = chuoi(iMoi), cQueue = chuoi(iQueue)
    ok('cùng chuỗi chặn GET /queue: [einvoiceAuth, requirePermission, xử lý], cùng hàm xác thực', cMoi.length === 3 && cQueue.length === 3 && cMoi[0] === cQueue[0], [cMoi.length, cQueue.length])
    ok('cùng khoá quyền GET /queue (einvoice.view) — ai xem được hàng đợi thì xem được mã chặn',
        bang(cMoi[1]?.quyenCan, ['einvoice.view']) && bang(cQueue[1]?.quyenCan, ['einvoice.view']), [cMoi[1]?.quyenCan, cQueue[1]?.quyenCan])

    // ═══ G. SHOPEE MII — XUẤT THEO GIÁ KHÁCH TRẢ ═══
    nhom('G. Shopee MII — xuất theo giá khách trả, chưa đủ điều kiện thì chừa lại')
    {
        const { prisma, dem } = taoPrisma(kichBanMii())
        const nhan = async (so: unknown) => {
            const truoc = dem.docDon.length
            const la = await phieuThuocDonMii(prisma, so)
            return { la, docDon: dem.docDon.slice(truoc) }
        }
        const a = await nhan('ONLINE-MII-TEST0041')
        ok('NHẬN LÀ MII: số phiếu ONLINE-MII- (nhận ngay, không tốn câu đọc đơn)', a.la === true && a.docDon.length === 0, a)
        const b = await nhan('ONLINE-TEST-0042')
        ok('NHẬN LÀ MII: số phiếu không mang dấu nhưng đơn nối được có platform mii', b.la === true && bang(b.docDon, ['TEST-0042']), b)
        const b2 = await nhan('ONLINE-TEST-0047')
        ok('NHẬN LÀ MII: platform « MII » (khác hoa/thường + dấu cách)', b2.la === true, b2)
        const c = await nhan('ONLINE-SPE-TEST0043')
        ok('PHẢI CHO QUA: phiếu ONLINE-SPE- có đơn platform shopee (đã đọc đơn để soát)', c.la === false && bang(c.docDon, ['SPE-TEST0043']), c)
        const c2 = await nhan('ONLINE-SPE-TEST9999')
        ok('PHẢI CHO QUA: phiếu online không nối được đơn nào', c2.la === false, c2)
        for (const so of ['HD-TEST-0046', '', null, 'ONLINE-']) {
            const r = await nhan(so)
            ok(`PHẢI CHO QUA, không đọc đơn: ${JSON.stringify(so)}`, r.la === false && r.docDon.length === 0, r)
        }
        let nem = false
        try { await phieuThuocDonMii(taoPrisma(kichBanMii(), { hong: ['donOnline'] }).prisma, 'ONLINE-SPE-TEST0043') } catch { nem = true }
        ok('đọc đơn online HỎNG ⇒ ném lỗi, KHÔNG coi là «không phải MII»', nem)
    }
    {
        // issueInvoiceForTransaction trên CSDL giả CẤM GHI (ghi gì cũng ném) — chừa phải xảy ra TRƯỚC mọi bước ghi / gọi NCC
        const chua: [string, string, RegExp, boolean][] = [
            ['tx-test-48', 'chưa biết khách trả bao nhiêu', /chưa biết số tiền người mua đã trả/, true],
            ['tx-test-50', 'chưa lên bảng đối soát', /chưa có trong bảng đối soát của S-Retail nên chưa có đơn giá xuất/, true],
            ['tx-test-49', 'đang khiếu nại trả hàng', /khiếu nại trả hàng KN-TEST/, true],
            ['tx-test-42', 'platform mii mà không có đơn MII', /không có đơn MII này/, true],
            ['tx-test-45', 'đủ điều kiện nhưng thiếu tồn kho thuế', /TỒN KHO THUẾ/, false],
        ]
        for (const [id, ten, mau, vìMii] of chua) {
            const db = kichBanMii(); const { prisma, dem } = taoPrisma(db)
            const nccTruoc = soGoiNcc, mangTruoc = soLanGoiMang
            // Chốt hỏng ⇒ hàm đi tiếp tới bước ghi ⇒ CSDL giả ném "BỊ CẤM GHI": giữ lại thành ca đỏ, đừng để bộ soát sập
            let r: any
            try { r = await issueInvoiceForTransaction(prisma, id, {}, undefined, { thongBaoLe: true }) } catch (e: any) { r = { nem: String(e?.message || e) } }
            ok(`PHẢI CHỪA (${ten}): success:false, nói đúng lý do, ${vìMii ? 'cờ chanMii' : 'cờ thiếu tồn như phiếu thường'}`,
                r.success === false && mau.test(r.error || '') && (vìMii ? r.chanMii === true && !r.stockShort : !!r.stockShort && !r.chanMii) && !r.record, r)
            ok(`PHẢI CHỪA (${ten}): KHÔNG bản ghi EInvoice (kể cả ERROR), không ghi gì, không gọi NCC, không chạm mạng`,
                db.hoaDon.length === 0 && dem.ghi.length === 0 && soGoiNcc === nccTruoc && soLanGoiMang === mangTruoc,
                { ghi: dem.ghi, hd: db.hoaDon, ncc: soGoiNcc - nccTruoc, mang: soLanGoiMang - mangTruoc })
        }
        {
            const db = kichBanMii(); const { prisma, dem } = taoPrisma(db, { choGhi: true })
            nccNhan = []
            const r: any = await issueInvoiceForTransaction(prisma, 'tx-test-41', {}, undefined, { thongBaoLe: false }).catch((e: any) => ({ nem: String(e?.message || e) }))
            ok('PHẢI XUẤT (MII đủ điều kiện): đúng 1 hoá đơn, số tiền là GIÁ KHÁCH TRẢ chứ không phải giá trên phiếu',
                r.success === true && bang(dem.taoHd, ['tx-test-41']) && nccNhan.length === 1 && nccNhan[0].total === 18000 && db.phieu['tx-test-41'].total === 10000, { r, nccNhan })
            ok('PHẢI XUẤT (MII): không ai khai thì ghi «Bán cho người tiêu dùng», không lấy tên khách trên phiếu', /^Bán cho người tiêu dùng/.test(nccNhan[0]?.buyerName || ''), nccNhan)
        }
        const choQua: [string, string, string[]][] = [['tx-test-43', 'ONLINE-SPE- thường', ['SPE-TEST0043']], ['tx-test-46', 'phiếu quầy', []]]
        for (const [id, ten, docDon] of choQua) {
            const db = kichBanMii(); const { prisma, dem } = taoPrisma(db, { choGhi: true })
            const nccTruoc = soHd
            let r: any
            try { r = await issueInvoiceForTransaction(prisma, id, {}, undefined, { thongBaoLe: false }) } catch (e: any) { r = { nem: String(e?.message || e) } }
            ok(`PHẢI CHO QUA (${ten}): xuất được — đúng 1 hoá đơn SENT, gọi NCC đúng 1 lần`,
                r.success === true && !r.chanMii && bang(dem.taoHd, [id]) && soHd === nccTruoc + 1, { success: r.success, error: r.error, taoHd: dem.taoHd })
            ok(`PHẢI CHO QUA (${ten}): ${docDon.length ? 'có đọc đơn online để soát MII' : 'không tốn câu đọc đơn online'}`, bang(dem.docDon, docDon), dem.docDon)
        }
    }
    {
        // HTTP thật: POST /issue/:id, POST /queue/run {transactionIds}, POST /from-sale/:id — vai trò admin
        let pHt: any = null, vaiTro = 'admin'
        const appG = express()
        appG.use(express.json())
        appG.use((req: any, _res, next) => {
            req.storePrisma = pHt
            req.user = { role: vaiTro, userId: 'nv-thu', storeSchema: 'test_mii', branchSchema: 'test_mii' }
            req.__viaAdminKey = true
            next()
        })
        appG.use('/api/einvoice', einvoiceRouter)
        const svG = appG.listen(0, '127.0.0.1')
        await new Promise(r => svG.once('listening', r))
        const congG = (svG.address() as AddressInfo).port
        const gui = async (duong: string, than: any = {}, method = 'POST') => {
            const r = await fetchGoc(`http://127.0.0.1:${congG}/api/einvoice${duong}`, {
                method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(than),
            })
            return { status: r.status, body: await r.json().catch(() => null) as any }
        }
        // Lệnh ghi DỮ LIỆU (bỏ DDL tạo bảng lười của ensureTables lần đầu)
        const ghiDuLieu = (d: Dem) => d.ghi.filter(g => !g.startsWith('$executeRaw'))
        try {
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const nccTruoc = soHd
                const r = await gui('/issue/tx-test-48')
                ok('POST /issue phiếu MII chưa đủ điều kiện ⇒ 400 {success:false, chanMii:true, lý do tiếng Việt}',
                    r.status === 400 && r.body?.success === false && r.body?.chanMii === true && /chưa biết số tiền người mua đã trả/.test(r.body?.error || ''), r)
                ok('POST /issue phiếu MII chưa đủ điều kiện: không ghi hoá đơn / phiếu / thông báo, không gọi NCC',
                    ghiDuLieu(p.dem).length === 0 && db.hoaDon.length === 0 && soHd === nccTruoc, { ghi: ghiDuLieu(p.dem), ncc: soHd - nccTruoc })
            }
            // Đơn chưa lên bảng đối soát: web hỏi lại, người dùng gật từng đơn
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                nccNhan = []
                const hoi = await gui('/issue/tx-test-50')
                const vu = await gui('/issue/tx-test-50', { chapNhanChuaDoiSoat: 'true' })
                const khac = await gui('/issue/tx-test-48', { chapNhanChuaDoiSoat: true })
                ok('POST /issue đơn MII chưa lên bảng đối soát ⇒ 400 kèm số tiền để web hỏi lại; chỉ true mới là gật', hoi.status === 400 && hoi.body?.chanMii === true && hoi.body?.chuaDoiSoat?.khachTra === 18000
                    && vu.status === 400 && khac.status === 400 && !khac.body?.chuaDoiSoat && db.hoaDon.length === 0 && nccNhan.length === 0, { hoi, vu, khac })
                const gat = await gui('/issue/tx-test-50', { chapNhanChuaDoiSoat: true })
                ok('POST /issue kèm chapNhanChuaDoiSoat ⇒ xuất theo số người mua trả ghi ở đơn', gat.status === 200 && bang(p.dem.taoHd, ['tx-test-50']) && nccNhan.length === 1 && nccNhan[0].total === 18000, { gat, nccNhan })
            }
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const lo = (await gui('/queue/run', { transactionIds: ['tx-test-50', 'tx-test-41'], chapNhanChuaDoiSoat: true })).body?.data || {}
                ok('POST /queue/run: lô nhiều phiếu thì cờ gật KHÔNG có tác dụng; trả danh sách phiếu chưa lên bảng kèm số tiền', lo.issued === 1 && bang(p.dem.taoHd, ['tx-test-41']) && bang(lo.miiChuaDoiSoat, [{ id: 'tx-test-50', receiptNumber: 'ONLINE-MII-TEST0050', khachTra: 18000 }]), lo)
                const mot = (await gui('/queue/run', { transactionIds: ['tx-test-50'], chapNhanChuaDoiSoat: true })).body?.data || {}
                ok('POST /queue/run: đúng một phiếu kèm cờ gật ⇒ xuất', mot.issued === 1 && bang(p.dem.taoHd, ['tx-test-41', 'tx-test-50']), mot)
            }
            {
                pHt = taoPrisma(kichBanMii(), { choGhi: true }).prisma
                const xem = async (so: number) => (await gui(`/queue/receipt/tx-test-${so}`, undefined, 'GET')).body?.data
                const [x41, x50, x48, x43] = [await xem(41), await xem(50), await xem(48), await xem(43)]
                ok('GET /queue/receipt: nói giá lấy ở đâu, đơn nào cần hỏi lại; phiếu thường không có phần này',
                    bang([x41?.mii, x50?.mii, x48?.mii, x43?.mii], [{ nguonGia: 'doi-soat', chuaDoiSoat: false }, { nguonGia: 'don', chuaDoiSoat: true }, { nguonGia: null, chuaDoiSoat: false }, null])
                    && x50.warnings.some((w: string) => /chưa có trong bảng đối soát/.test(w)) && !x41.warnings.some((w: string) => /đối soát/.test(w)), [x41?.mii, x50?.mii, x48?.mii, x43?.mii, x50?.warnings])
                const lech = kichBanMii(); lech.phieu['tx-test-41'].don.khachTra = 17000; pHt = taoPrisma(lech, { choGhi: true }).prisma
                const xl = await xem(41)
                ok('GET /queue/receipt: bảng đối soát khác số ghi ở đơn ⇒ nhắc, hoá đơn theo bảng đối soát', xl?.warnings.some((w: string) => /Bảng đối soát ghi 18\.000đ, đơn ghi người mua trả 17\.000đ/.test(w)), xl?.warnings)
            }
            // Đơn khách xin hoá đơn mang tên mình mà chưa ai duyệt: 89 chưa có thông tin trên phiếu, 90 đã điền kèm cờ chờ duyệt
            {
                const db = kichBanMiiDem({})(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                nccNhan = []
                const [r89, r90] = [await gui('/issue/tx-test-89'), await gui('/issue/tx-test-90')]
                ok('POST /issue không đưa người mua ⇒ 400 nói rõ lý do, không gọi NCC', r89.status === 400 && /khách xin hoá đơn mang tên mình mà phiếu chưa có/.test(r89.body?.error || '') && r90.status === 400 && /chưa ai duyệt/.test(r90.body?.error || '') && nccNhan.length === 0 && db.hoaDon.length === 0, [r89, r90])
                const lo = (await gui('/queue/run', { transactionIds: ['tx-test-89', 'tx-test-90', 'tx-test-84'] })).body?.data || {}
                ok('POST /queue/run cả lô ⇒ hai phiếu đó để lại, phiếu khác vẫn ra, không lộ thông tin khách khai', lo.issued === 1 && lo.failed === 0 && bang(p.dem.taoHd, ['tx-test-84']) && lo.errors?.some((e: string) => /CHỜ DUYỆT/.test(e) && e.includes('TEST0090')) && lo.miiBoQua?.some((x: string) => x.includes('TEST0089')) && !JSON.stringify(lo).includes('Số 90'), lo)
                const xem = async (so: number) => (await gui(`/queue/receipt/tx-test-${so}`, undefined, 'GET')).body?.data
                const [x89, x90, x84] = [await xem(89), await xem(90), await xem(83)]
                ok('GET /queue/receipt nhắc kiểm lại rồi bấm Lưu; phiếu không vướng thì không nhắc', x89?.warnings.some((w: string) => /bấm Lưu/.test(w)) && x90?.warnings.some((w: string) => /bấm Lưu/.test(w)) && x90.vatBuyerInfo?.choDuyet === true && !x84?.warnings.some((w: string) => /khách xin/.test(w)), [x89?.warnings, x90?.warnings, x84?.warnings])
                db.phieu['tx-test-87'].vatBuyerInfo = JSON.stringify({ name: 'Công ty thử 87', taxCode: '0987654321', address: 'Số 87 đường Thử', choDuyet: true })
                const x87 = await xem(87), thieu = (x: any) => ['MÃ SỐ THUẾ', 'Thiếu địa chỉ'].map(m => !!x?.warnings.some((w: string) => w.includes(m)))
                ok('GET /queue/receipt: phiếu đã có MST / địa chỉ khách khai thì không báo thiếu, không nói «sẽ xuất dạng khách lẻ»', bang([thieu(x87), thieu(x90), thieu(x89)], [[false, false], [true, false], [true, true]]), [x87?.warnings, x90?.warnings, x89?.warnings])
                const tay = await gui('/queue/run', { transactionIds: ['tx-test-90'], buyer: { buyerName: 'Công ty người duyệt sửa', buyerAddress: 'Số 90 đường Thử' } })
                ok('… người xem lại ở màn phiếu rồi bấm xuất ⇒ ra hoá đơn đúng người mua họ đưa', tay.body?.data?.issued === 1 && nccNhan[nccNhan.length - 1]?.buyerName === 'Công ty người duyệt sửa', tay.body)
            }
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true, hong: ['doiSoat'] }); pHt = p.prisma
                const r = await imLog(() => gui('/issue/tx-test-50', { chapNhanChuaDoiSoat: true }))
                ok('đọc bảng đối soát HỎNG ⇒ chừa lại kể cả đã gật, không coi là «chưa lên bảng»', r.status === 400 && /chưa đọc được bảng đối soát/.test(r.body?.error || '') && !r.body?.chuaDoiSoat && db.hoaDon.length === 0, r)
            }
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const r = await gui('/issue/tx-test-43')
                ok('POST /issue phiếu ONLINE-SPE- thường ⇒ 200, xuất được (SENT) như cũ',
                    r.status === 200 && r.body?.success === true && r.body?.data?.status === 'SENT' && bang(p.dem.taoHd, ['tx-test-43']),
                    { status: r.status, body: r.body, taoHd: p.dem.taoHd })
            }
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true, hong: ['donOnline'] }); pHt = p.prisma
                const nccTruoc = soHd
                const r = await imLog(() => gui('/issue/tx-test-43'))
                ok('POST /issue khi đọc đơn online HỎNG ⇒ 500, KHÔNG xuất hoá đơn',
                    r.status === 500 && r.body?.success === false && db.hoaDon.length === 0 && soHd === nccTruoc, r)
            }
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const r = await gui('/queue/run', { transactionIds: ['tx-test-48', 'tx-test-42', 'tx-test-41', 'tx-test-44'] })
                const d = r.body?.data || {}
                ok('POST /queue/run: CHỪA 2 phiếu MII chưa đủ điều kiện (miiSkipped/miiBoQua), không đếm lỗi, không đếm thiếu tồn',
                    r.status === 200 && d.miiSkipped === 2 && bang(d.miiBoQua, ['ONLINE-TEST-0042', 'ONLINE-MII-TEST0048'])
                    && d.failed === 0 && d.stockSkipped === 0, d)
                ok('POST /queue/run: CHẠY TIẾP — phiếu MII đủ điều kiện và phiếu Shopee thường phía sau vẫn xuất',
                    d.issued === 2 && bang(p.dem.taoHd, ['tx-test-41', 'tx-test-44']) && bang(db.hoaDon.map(h => h.transactionId), ['tx-test-41', 'tx-test-44']),
                    { issued: d.issued, hd: db.hoaDon })
                ok('POST /queue/run: nói rõ lý do từng phiếu MII bị chừa',
                    String(d.errors?.[0] || '').includes('ONLINE-MII-TEST0048') && /chưa biết số tiền người mua đã trả/.test(d.errors?.[0] || '') && d.miiLyDo?.length === 2, d.errors)
                ok('POST /queue/run: câu mở đầu không lặp lại ở từng phiếu', !/Đơn Shopee MII chưa xuất được/.test(JSON.stringify(d)), d.errors)
            }
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const tong = async (ma: string) => { const r = await gui(`/buyer/by-order/${ma}`, undefined, 'GET'); return r.status === 200 ? r.body?.data?.total : r }
                const xem = [await tong('MII-TEST0041'), await tong('MII-TEST0048'), await tong('SPE-TEST0043')]
                ok('GET /buyer/by-order: đơn MII trả số khách trả (chưa biết ⇒ null, không đưa giá S-Retail mua ra), đơn Shopee thường theo phiếu',
                    db.phieu['tx-test-41'].total !== 18000 && bang(xem, [18000, null, db.phieu['tx-test-43'].total]) && ghiDuLieu(p.dem).length === 0, { xem, phieu41: db.phieu['tx-test-41'].total })
            }
            {
                const db = kichBanDonDaDon(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const r = await gui('/queue/run', { transactionIds: ['tx-test-3501', 'tx-test-3506'] })
                ok('POST /queue/run tick đơn đã bị dọn: phiếu đang có vụ trả hàng vẫn bị bỏ, phiếu kia xuất',
                    r.body?.data?.issued === 1 && r.body.data.candidates === 1 && bang(p.dem.taoHd, ['tx-test-3501']), r.body)
            }
            {
                const db = kichBanMii(); pHt = taoPrisma(db, { choGhi: true }).prisma
                const r = await gui('/from-sale/tx-test-41')
                ok('POST /from-sale phiếu MII ⇒ 400 chanMii, không lập hoá đơn nháp',
                    r.status === 400 && r.body?.chanMii === true && r.body?.error === LOI_CHAN_HD_MII && db.hoaDon.length === 0, r)
                const db2 = kichBanMii(); pHt = taoPrisma(db2, { choGhi: true }).prisma
                const r2 = await gui('/from-sale/tx-test-43')
                ok('POST /from-sale phiếu ONLINE-SPE- thường ⇒ 201, hoá đơn nháp DRAFT như cũ',
                    r2.status === 201 && r2.body?.success === true && bang(db2.hoaDon.map(h => h.status), ['DRAFT']), { status: r2.status, body: r2.body, hd: db2.hoaDon })
            }
            // Công tắc riêng của MII: PUT /queue/auto-mii
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const dat = (than: any) => gui('/queue/auto-mii', than, 'PUT')
                const extra = () => JSON.parse(db.config.extra)
                const bat = await dat({ enabled: true, from: '2026-12-01' })
                ok('PUT /queue/auto-mii bật từ một ngày ⇒ mốc = 0h giờ VN ngày đó; công tắc của sàn khác giữ nguyên',
                    bat.status === 200 && bat.body?.data?.autoIssueMiiSince === '2026-11-30T17:00:00.000Z' && extra().autoIssueMii === true && extra().autoIssueOnDelivery === true && !!extra().autoIssueSince, { bat, extra: extra() })
                const truoc = Date.now(); const tuNay = await dat({ enabled: true }); const moc = new Date(tuNay.body?.data?.autoIssueMiiSince).getTime()
                ok('bật không kèm ngày ⇒ chỉ đơn giao từ lúc bật', tuNay.status === 200 && moc >= truoc && moc <= Date.now(), tuNay)
                const tat = await dat({ enabled: false })
                ok('tắt ⇒ không còn tự xuất', tat.status === 200 && extra().autoIssueMii === false && mocQuetDem(extra(), new Date()).autoFromMii === null, extra())
                const ghiTruoc = p.dem.ghi.length
                const sai = [await dat({ enabled: true, from: '2026-13-40' }), await dat({ enabled: true, from: '18/12/2026' }), await dat({ enabled: true, from: '2999-01-01' })]
                ok('ngày sai khuôn / ngày chưa tới ⇒ 400, không lưu gì', sai.every(x => x.status === 400 && x.body?.success === false) && p.dem.ghi.filter(g => !g.startsWith('$executeRaw')).length === ghiTruoc - p.dem.ghi.slice(0, ghiTruoc).filter(g => g.startsWith('$executeRaw')).length, sai.map(x => x.status))
                ok('enabled không phải true ⇒ không bật', (await dat({ enabled: 'true' })).body?.data?.autoIssueMii === false && (await dat({})).body?.data?.autoIssueMii === false)
                vaiTro = 'staff'
                ok('nhân viên thường ⇒ 403, không đổi được công tắc', (await dat({ enabled: true })).status === 403 && extra().autoIssueMii === false)
                vaiTro = 'admin'
            }
        } finally { svG.close() }
        {
            // LƯỢT ĐÊM: chính runQueueForStore
            const batSan = { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString() }
            const batMii = { autoIssueMii: true, autoIssueMiiSince: ngayTruoc(3).toISOString() }
            const dem = async (extra: any) => { nccNhan = []; const r = await chayDem(kichBanMiiDem(extra)(), [], { nghiMs: 0 }); return { ...r, xuat: r.dem.taoHd.map(x => Number(x.slice(-2))).sort(), tien: Object.fromEntries(nccNhan.map(x => [x.id.slice(-2), x.total])) } }
            const a = await dem(batSan)
            ok('đêm, công tắc MII TẮT (sàn khác bật từ 30 ngày trước): chỉ xuất phiếu thường + phiếu MII khách đã gửi thông tin', bang(a.xuat, [82, 83, 87]), a.xuat)
            ok('… phiếu MII đó xuất theo giá khách trả, phiếu thường theo giá trên phiếu', bang([a.tien['83'], a.tien['82'], a.tien['87']], [18000, 10000, 10000]), a.tien)
            const b = await dem({ ...batSan, ...batMii })
            ok('đêm, công tắc MII BẬT từ 3 ngày trước: thêm phiếu MII giao sau mốc đã lên bảng đối soát; phiếu giao trước mốc, phiếu đang trả hàng, phiếu chưa lên bảng để lại', bang(b.xuat, [82, 83, 84, 87]), b.xuat)
            ok('… log và tin tổng kết nói phiếu MII nào bị chừa, vì sao; không đếm là lỗi',
                b.log.some(l => /chừa 1 phiếu Shopee MII/.test(l) && l.includes('ONLINE-MII-TEST0088')) && /1 đơn Shopee MII chưa xuất được, vd ONLINE-MII-TEST0088: .*chưa có trong bảng đối soát/.test(b.tin?.message || '') && !/lỗi/.test(b.tin?.title || ''), { tin: b.tin, log: b.log })
            ok('… phiếu giao sau mốc mà chưa lên bảng đối soát thì chờ ngoài hàng, không báo mỗi đêm', ![...b.log, b.tin?.message || ''].some(l => String(l).includes('TEST0086')))
            {
                const db = kichBanMiiDem({ ...batSan, ...batMii })()
                db.phieu['tx-test-86'].don.doiSoat = 18000; db.phieu['tx-test-88'].don.doiSoat = 18000
                const r = await chayDem(db, [], { nghiMs: 0 })
                ok('… hai phiếu đó lên bảng đối soát ⇒ đêm sau tự xuất', bang(r.dem.taoHd.map(x => Number(x.slice(-2))).sort(), [82, 83, 84, 86, 87, 88]), r.dem.taoHd)
            }
            {
                const db = kichBanMiiDem({ ...batSan, ...batMii })()
                db.phieu['tx-test-89'].vatBuyerInfo = JSON.stringify({ name: 'Công ty thử 89', address: 'Số 89 đường Thử' })
                db.phieu['tx-test-90'].vatBuyerInfo = JSON.stringify({ name: 'Công ty thử 90', address: 'Số 90 đường Thử' })
                const r = await chayDem(db, [], { nghiMs: 0 })
                ok('… nhân viên bấm Lưu (phiếu hết cờ chờ duyệt) ⇒ đêm đó tự xuất', bang(r.dem.taoHd.map(x => Number(x.slice(-2))).sort(), [82, 83, 84, 87, 89, 90]), r.dem.taoHd)
            }
            const c = await dem({ autoIssueOnDelivery: false, ...batMii })
            ok('đêm, chỉ công tắc MII bật: không kéo theo đơn sàn khác', bang(c.xuat, [83, 84]), c.xuat)
            const d = await dem({ autoIssueOnDelivery: false, autoIssueMii: true, autoIssueMiiSince: ngayTruoc(20).toISOString() })
            ok('mốc MII lùi về 20 ngày trước ⇒ xuất bù cả phiếu cũ', bang(d.xuat, [81, 83, 84]), d.xuat)
            for (const [ten, extra] of [['công tắc MII tắt', batSan], ['công tắc MII bật', { ...batSan, ...batMii }], ['chỉ MII bật', batMii]] as const) {
                const man = await maChanHoaDon(taoPrisma(kichBanMiiDem(extra)()).prisma)
                const r = await dem(extra)
                // Màn «mã đang chặn» không soát lý do riêng của MII ⇒ phiếu khách đã gửi thông tin mà chưa lên bảng (88) vẫn tính là qua chốt tồn
                ok(`màn «mã đang chặn» khớp lượt đêm khi ${ten}`, bang(man.phieu.filter(x => x.ketQua === 'qua').map(x => Number(x.id.slice(-2))).filter(x => x !== 88).sort(), r.xuat), { man: man.phieu.map(x => [x.id, x.ketQua]), dem: r.xuat })
            }
            // XEM TRƯỚC + BẬT CÓ CHỐT (19/12/2026): chủ shop gật con số nào thì đúng con số đó mới được bật
            for (const [ten, tonNhap] of [['đủ chứng từ', 50], ['chỉ đủ chứng từ cho 2 phiếu cũ nhất', 2], ['không có chứng từ', 0]] as const) {
                for (const [cum, san] of [['sàn khác bật', batSan], ['sàn khác tắt', { autoIssueOnDelivery: false }]] as const) {
                    const tu = ngayVN(ngayTruoc(3)); const moc = new Date(`${tu}T00:00:00+07:00`).toISOString()
                    const taoDb = (extra: any) => { const db = kichBanMiiDem(extra)(); db.nhap = tonNhap ? [{ sku: 'TEST-M', q: tonNhap }] : []; return db }
                    const dbXem = taoDb(san); const cauHinhCu = dbXem.config.extra
                    const xem: any = await xemTuXuatMii(taoPrisma(dbXem).prisma, tu)   // prisma CHỈ ĐỌC: ghi gì cũng ném
                    const r = await chayDem(taoDb({ ...san, autoIssueMii: true, autoIssueMiiSince: moc }), [], { nghiMs: 0 })
                    const raMii = r.dem.taoHd.filter(id => ['81', '83', '84', '86', '88'].includes(id.slice(-2))).length
                    const k = xem.neuBat?.luotKeTiep
                    ok(`xem trước khi ${ten}, ${cum}: đúng số tờ đêm thật ra (MII và sàn khác), tiền theo bảng đối soát, không ghi gì`,
                        k?.raHoaDon.soDon === raMii && k.raHoaDon.tien === raMii * 18000 && k.sanKhac === r.dem.taoHd.length - raMii && dbXem.config.extra === cauHinhCu && xem.bat === false,
                        { xem: k, dem: r.dem.taoHd })
                    ok(`… đơn thiếu chứng từ nêu đúng số đơn và mã`, k.raHoaDon.soDon + k.thieuChungTu.soDon === 2 && k.thieuChungTu.tien === k.thieuChungTu.soDon * 18000
                        && bang(k.thieuChungTu.ma, k.thieuChungTu.soDon ? [{ sku: 'TEST-M', soDon: k.thieuChungTu.soDon }] : []), k)
                }
            }
            {
                const tu7 = ngayVN(ngayTruoc(7)), tu3 = ngayVN(ngayTruoc(3))
                const xem: any = await xemTuXuatMii(taoPrisma(kichBanMiiDem(batSan)()).prisma, tu7)
                ok('xem trước: số đơn + tiền chỉ tính đơn đã có đơn giá; đơn chưa lên bảng và đơn trả hàng đếm riêng',
                    bang([xem.neuBat.soDon, xem.neuBat.tongTien, xem.neuBat.chuaCoGia, xem.neuBat.traHang], [3, 54000, 2, 1]), xem)
                ok('xem trước: đơn khách xin hoá đơn chưa ai duyệt đếm riêng, không nằm trong số sẽ xuất', xem.neuBat.choDuyet === 2, xem.neuBat)
                const dbCu = kichBanMiiDem(batSan)(); const ngayCuNhat = ngayVN(new Date(ngayDon(dbCu.phieu['tx-test-81'])))
                const dungNgay: any = await xemTuXuatMii(taoPrisma(dbCu).prisma, ngayCuNhat)
                ok('bật từ đúng ngày giao của đơn cũ nhất ⇒ đơn đó được tính và ra hoá đơn', dungNgay.neuBat.soDon === 3 && dungNgay.neuBat.luotKeTiep.raHoaDon.soDon === 3, dungNgay.neuBat)
                const thu = async (o: any, doi?: (db: Db) => void, hong: string[] = []) => {
                    const db = kichBanMiiDem(batSan)(); doi?.(db); const cu = db.config.extra
                    const p = taoPrisma(db, { choGhi: true, hong })
                    let kq: any = null
                    try { kq = await batTuXuatMii(p.prisma, o) } catch { kq = 'nem' }
                    return { kq, db, doiCauHinh: db.config.extra !== cu, extra: JSON.parse(db.config.extra) }
                }
                const dung = await thu({ tu: tu7, soDon: 3, tongTien: 54000 })
                ok('đúng số đã gật ⇒ bật, mốc = 0h giờ VN ngày đó, công tắc sàn khác giữ nguyên', dung.kq.ok === true && dung.extra.autoIssueMii === true
                    && dung.extra.autoIssueMiiSince === new Date(`${tu7}T00:00:00+07:00`).toISOString() && dung.extra.autoIssueOnDelivery === true && dung.extra.autoIssueSince === batSan.autoIssueSince, dung)
                const demSau = await chayDem(dung.db, [], { nghiMs: 0 })
                ok('… lượt đêm ngay sau đó ra đúng 3 đơn MII đã gật', bang(demSau.dem.taoHd.map(x => Number(x.slice(-2))).sort(), [81, 82, 83, 84, 87]), demSau.dem.taoHd)
                const lech = [await thu({ tu: tu7, soDon: 2, tongTien: 54000 }), await thu({ tu: tu7, soDon: 3, tongTien: 53999 }), await thu({ tu: tu3, soDon: 3, tongTien: 54000 }),
                    await thu({ tu: tu7, soDon: 3, tongTien: 54000 }, db => { db.phieu['tx-test-86'].don.doiSoat = 18000 })]
                ok('lệch số đơn / lệch một đồng / khác ngày / có thêm đơn vừa lên bảng ⇒ KHÔNG bật', lech.every(x => x.kq.ok === false && !x.doiCauHinh), lech.map(x => x.kq))
                ok('… và trả số hiện tại để hỏi lại', bang(lech.map(x => x.kq.lech), [{ soDon: 3, tongTien: 54000 }, { soDon: 3, tongTien: 54000 }, { soDon: 1, tongTien: 18000 }, { soDon: 4, tongTien: 72000 }]), lech.map(x => x.kq))
                const sai = [await thu({ tu: '', soDon: 3, tongTien: 54000 }), await thu({ tu: '19/12/2026', soDon: 3, tongTien: 54000 }), await thu({ tu: '2999-01-01', soDon: 0, tongTien: 0 })]
                ok('thiếu ngày / ngày sai khuôn / ngày chưa tới ⇒ không bật', sai.every(x => x.kq.ok === false && !x.doiCauHinh), sai.map(x => x.kq))
                const le = await thu({ tu: tu7, soDon: 3, tongTien: 54000 }, db => { db.phieu['tx-test-81'].don.doiSoat = 18000.3 })
                ok('giá có phần lẻ ⇒ so theo số đồng đã làm tròn, vẫn bật được', le.kq.ok === true && le.kq.tongTien === 54000, le.kq)
                const hong = await thu({ tu: tu7, soDon: 0, tongTien: 0 }, undefined, ['miiTheoNgay'])
                ok('đọc hàng đợi HỎNG ⇒ ném, không coi là 0 đơn rồi bật', hong.kq === 'nem' && !hong.doiCauHinh, hong.kq)
            }
            const { prisma } = taoPrisma(kichBanMiiDem({ ...batSan, ...batMii })(), { hong: ['bangMii'] })
            ok('không dò được bảng khiếu nại MII ⇒ NÉM, không coi là «không ai trả hàng»', await maChanHoaDon(prisma).then(() => false, () => true))
            const { prisma: p2 } = taoPrisma(kichBanMiiDem({ ...batSan, ...batMii })(), { hong: ['bangDoiSoat'] })
            ok('không dò được bảng đối soát ⇒ NÉM, không coi là «chưa đơn nào có giá»', await maChanHoaDon(p2).then(() => false, () => true))
            const { prisma: p3 } = taoPrisma(kichBanMiiDem({ ...batSan, ...batMii })(), { hong: ['bangKhachXin'] })
            ok('không dò được danh sách khách xin hoá đơn ⇒ NÉM, không coi là «không ai xin»', await maChanHoaDon(p3).then(() => false, () => true))
        }
        ok('nhóm G không chạm mạng (NCC giả, không MST, không email)', soLanGoiMang === 0, soLanGoiMang)
    }

    // ═══ H. TRẦN = SỐ LẦN GỌI NCC ═══
    nhom('H. Trần đêm = số lần gọi nhà cung cấp; phiếu bị chặn không chiếm chỗ (17/12/2026)')
    {
        // H1. «Phiếu chặn ở đầu hàng ≥ trần» — đúng bằng trần, và vượt trần
        for (const soChan of [TRAN_GOI_NCC_MOI_DEM, TRAN_GOI_NCC_MOI_DEM + 10]) {
            const ten = `${soChan} phiếu bị chặn ở đầu hàng + 9 có trả hàng`
            const { man, dem: r } = await doiChieuVoiDem(ten, kichBanChanDauHang(soChan), { nghiMs: 0 })
            const moi = Array.from({ length: 5 }, (_, i) => `tx-test-${2600 + i}`)
            ok(`${ten}: màn hình — 5 phiếu mới vẫn qua, ${soChan} bị chặn, không chạm trần nào`,
                bang([man.soPhieuHangDoi, man.soPhieuCoTraHang, man.soPhieuKiem, man.soPhieuBiChan, man.soPhieuDu, man.chamTran, man.soPhieuChuaToiLuot],
                    [soChan + 14, 9, soChan + 5, soChan, 5, false, 0]),
                [man.soPhieuHangDoi, man.soPhieuCoTraHang, man.soPhieuKiem, man.soPhieuBiChan, man.soPhieuDu, man.chamTran, man.soPhieuChuaToiLuot])
            ok(`${ten}: màn hình — một mã TEST-CHAN chặn ${soChan} phiếu`, bang(man.ma.map(m => [m.sku, m.soPhieu]), [['TEST-CHAN', soChan]]), man.ma)
            ok(`${ten}: đêm XUẤT ĐÚNG 5 phiếu mới, gọi NCC đúng 5 lần (trần cũ 300 phiếu đầu hàng: 0 hoá đơn)`,
                bang(r.dem.taoHd, moi) && r.goiNcc === 5, { taoHd: r.dem.taoHd, goiNcc: r.goiNcc })
            ok(`${ten}: tiêu đề «5 thành công, ${soChan} chờ chứng từ đầu vào» — phiếu chặn không còn là «lỗi»`,
                String(r.tin?.title).includes(`: 5 thành công, ${soChan} chờ chứng từ đầu vào`) && !/lỗi/.test(String(r.tin?.title)), r.tin?.title)
            const dong = r.log.find(l => l.includes('gọi NCC')) || ''
            ok(`${ten}: log đêm giữ mẫu «xuất N, lỗi M» (bộ lọc đo) + nói phiếu chặn không tính vào trần`,
                /xu.t [0-9]+, l.i [0-9]+/.test(dong) && dong.includes(`gọi NCC 5 lần: xuất 5, lỗi 0, chặn ${soChan} phiếu thiếu tồn kho thuế (không tính vào trần)`), dong)
        }
    }
    {
        // H2. Đủ trần GỌI NCC: dừng đúng 300 lần, phiếu bị chặn chen giữa không tính, BÁO số phiếu chưa tới lượt
        const soDu = TRAN_GOI_NCC_MOI_DEM + 5
        const { man, dem: r } = await doiChieuVoiDem(`${soDu} phiếu đủ tồn + 3 bị chặn chen giữa`, kichBanDuTranGoi(soDu), { nghiMs: 0 })
        ok(`màn hình: dừng ở ${TRAN_GOI_NCC_MOI_DEM} lần gọi — xét ${TRAN_GOI_NCC_MOI_DEM + 3} (gồm 3 chặn), 5 phiếu chưa tới lượt, chamTranGoiNcc`,
            bang([man.soPhieuHangDoi, man.soPhieuKiem, man.soPhieuDu, man.soPhieuBiChan, man.soPhieuChuaToiLuot, man.chamTran, man.chamTranGoiNcc, man.chamTranQuet],
                [soDu + 3, TRAN_GOI_NCC_MOI_DEM + 3, TRAN_GOI_NCC_MOI_DEM, 3, 5, true, true, false]),
            [man.soPhieuHangDoi, man.soPhieuKiem, man.soPhieuDu, man.soPhieuBiChan, man.soPhieuChuaToiLuot, man.chamTran, man.chamTranGoiNcc, man.chamTranQuet])
        const moiNhat = Array.from({ length: 5 }, (_, i) => `tx-test-${3000 + soDu - 5 + i}`)
        ok(`đêm: gọi NCC ĐÚNG ${TRAN_GOI_NCC_MOI_DEM} lần, 5 phiếu mới nhất chưa xuất`,
            r.goiNcc === TRAN_GOI_NCC_MOI_DEM && r.dem.taoHd.length === TRAN_GOI_NCC_MOI_DEM && !moiNhat.some(id => r.dem.taoHd.includes(id)),
            { goiNcc: r.goiNcc, taoHd: r.dem.taoHd.length })
        ok('đêm: tin tổng kết BÁO lượt dừng vì đủ trần gọi + 5 phiếu chưa tới lượt (không im như đã xét hết)',
            String(r.tin?.message).includes('5 phiếu giao sau chưa tới lượt'), r.tin?.message)
    }
    {
        // H3. Hàng đợi dài hơn trần QUÉT: đọc 2000, BÁO cắt — không lẫn với trần gọi
        const { man, dem: r } = await doiChieuVoiDem(`hàng đợi ${TRAN_QUET_MOI_DEM + 1} phiếu bị chặn`, kichBanHangDoiDai, { nghiMs: 0 })
        const tranQ = TRAN_QUET_MOI_DEM.toLocaleString('vi-VN')
        ok(`màn hình: đọc ${tranQ} phiếu cũ nhất, chamTranQuet (không phải trần gọi), phiếu mới nhất không xét`,
            man.chamTran && man.chamTranQuet && !man.chamTranGoiNcc && man.soPhieuHangDoi === TRAN_QUET_MOI_DEM && man.soPhieuBiChan === TRAN_QUET_MOI_DEM
            && !man.phieu.some(p => p.id === `tx-test-${10000 + TRAN_QUET_MOI_DEM}`),
            [man.chamTran, man.chamTranQuet, man.chamTranGoiNcc, man.soPhieuHangDoi, man.soPhieuBiChan])
        ok(`màn hình + đêm: câu trần nói «Hàng đợi dài hơn ${tranQ} phiếu»`,
            String(man.moTaTran).includes(`Hàng đợi dài hơn ${tranQ} phiếu`) && String(r.tin?.message).includes(`Hàng đợi dài hơn ${tranQ} phiếu`),
            { man: man.moTaTran, dem: r.tin?.message })
        ok('đêm: phiếu bị chặn không gọi NCC lần nào', r.goiNcc === 0, r.goiNcc)
    }
    {
        // H4. Mã có dấu cách cùng chữ cuối — màn hình và tin đêm tách riêng từng mã
        const { man, dem: r } = await doiChieuVoiDem('mã có dấu cách cùng chữ cuối', kichBanMaCoDauCach)
        ok('màn hình: ba mã riêng, đúng số phiếu bị chặn',
            bang(man.ma.map(m => [m.sku, m.soPhieu]).sort(), [['TEST-AB12 Pro', 1], ['TEST-CD34 Pro', 2], ['TEST-EF56 Pro Max', 1]]), man.ma)
        const theoDem = docTinDem(String(r.tin?.message || ''))
        ok('tin đêm: ba mã riêng, KHÔNG dồn thành «Pro» như bản tách chữ cũ',
            bang(Object.keys(theoDem).sort(), ['TEST-AB12 Pro', 'TEST-CD34 Pro', 'TEST-EF56 Pro Max']) && !('Pro' in theoDem), theoDem)
    }
    {
        // H5. Tồn đổi giữa lượt: chốt của CHÍNH đường xuất chặn ⇒ danh sách thiếu có cấu trúc, không gọi NCC, không tính trần
        const db = kichBanTonDoiGiuaLuot()
        const r = await chayDem(db, [], {
            nghiMs: 0,
            sauDocNhap: lan => { if (lan === 1) db.nhap = db.nhap.map(x => x.sku === 'TEST-DU' ? x : { ...x, q: 1 }) },
        })
        const theoDem = docTinDem(String(r.tin?.message || ''))
        ok('tồn đổi giữa lượt: 2 phiếu bị đường xuất chặn KHÔNG gọi NCC, phiếu đủ tồn vẫn xuất',
            r.goiNcc === 1 && bang(r.dem.taoHd, ['tx-test-53']) && bang(db.hoaDon.map(h => h.transactionId), ['tx-test-53']),
            { goiNcc: r.goiNcc, taoHd: r.dem.taoHd, hd: db.hoaDon })
        // Thứ tự trong tin: chặn nhiều phiếu trước, rồi thiếu nhiều trước ⇒ TEST-CD34 Pro (thiếu 2) đứng đầu
        ok('… tin đêm đúng từng mã từ danh sách CÓ CẤU TRÚC (mã có dấu cách không dồn, không «không đọc được»)',
            bang(theoDem, { 'TEST-CD34 Pro': { thieu: 2, soPhieu: 1 }, 'TEST-AB12 Pro': { thieu: 1, soPhieu: 1 } })
            && !String(r.tin?.message).includes('không đọc được') && !String(r.tin?.message).includes('lỗi khác'), r.tin?.message)
        ok('… tiêu đề «1 thành công, 2 chờ chứng từ đầu vào»',
            String(r.tin?.title).includes(': 1 thành công, 2 chờ chứng từ đầu vào') && !/lỗi/.test(String(r.tin?.title)), r.tin?.title)
    }
    {
        // H6. NCC từ chối: vẫn tính vào trần, KHÔNG trừ tồn ⇒ phiếu sau cùng mã xuất được; lỗi thật vẫn là «lỗi»
        const db = kichBanNccHong()
        const man = await maChanHoaDon(taoPrisma(kichBanNccHong()).prisma)
        ok('màn hình (giả định NCC phát hành được): phiếu 71 qua, 72 chặn — lệch đêm CÓ CHỦ Ý, nghiêng về báo dư',
            bang(man.phieu.map(p => p.ketQua), ['qua', 'chan']), man.phieu)
        nccHongLanToi = 1
        const r = await chayDem(db, [], { nghiMs: 0 })
        nccHongLanToi = 0
        ok('đêm: NCC từ chối phiếu 71 ⇒ 2 lần gọi, phiếu 72 cùng mã xuất được (tồn không bị trừ oan)',
            r.goiNcc === 2 && bang(r.dem.taoHd, ['tx-test-72']), { goiNcc: r.goiNcc, taoHd: r.dem.taoHd })
        ok('đêm: tiêu đề «1 thành công, 1 lỗi», không «chờ chứng từ»; tin nêu ví dụ lỗi',
            String(r.tin?.title).includes(': 1 thành công, 1 lỗi') && !String(r.tin?.title).includes('chờ chứng từ')
            && String(r.tin?.message).includes('NCC giả từ chối (ca thử)'), r.tin)
    }
    {
        // H7. Trình tự chayLuotDem — thuần, tham số nhỏ
        const auto = { autoFrom: new Date(0) }
        const a = nguonGia(7)
        const ka = await chayLuotDem(a.nguon, { ...auto, coTrangDoc: 3, tranQuet: 100 })
        ok('đọc theo trang (0,3)(3,3)(6,3): trang ngắn thì dừng, đủ 7 phiếu', bang(a.trang, [[0, 3], [3, 3], [6, 3]]) && ka.soQuet === 7 && !ka.chamTranQuet, { trang: a.trang, soQuet: ka.soQuet })
        const b = nguonGia(6)
        const kb = await chayLuotDem(b.nguon, { ...auto, coTrangDoc: 3, tranQuet: 100 })
        ok('số phiếu chia hết cỡ trang ⇒ đọc thêm một trang rỗng rồi dừng', bang(b.trang, [[0, 3], [3, 3], [6, 3]]) && kb.soQuet === 6, b.trang)
        const c = nguonGia(7)
        const kc = await chayLuotDem(c.nguon, { ...auto, coTrangDoc: 3, tranQuet: 5 })
        ok('trần quét 5, hàng đợi 7: đọc dư MỘT phiếu để biết bị cắt ⇒ chamTranQuet, giữ 5', bang(c.trang, [[0, 3], [3, 3]]) && kc.soQuet === 5 && kc.chamTranQuet, { trang: c.trang, kc })
        const d = nguonGia(5)
        const kd = await chayLuotDem(d.nguon, { ...auto, coTrangDoc: 3, tranQuet: 5 })
        ok('trần quét 5, hàng đợi ĐÚNG 5: không báo cắt', kd.soQuet === 5 && !kd.chamTranQuet, kd)
        const e = nguonGia(7, { trungTrang: true })
        const ke = await chayLuotDem(e.nguon, { ...auto, coTrangDoc: 3, tranQuet: 100 })
        ok('trang sau lặp phiếu của trang trước ⇒ bỏ trùng, mỗi phiếu xét đúng một lần',
            ke.soQuet === 7 && ke.ketQua.length === 7 && new Set(ke.ketQua.map(k => k.id)).size === 7, { soQuet: ke.soQuet, ids: ke.ketQua.map(k => k.id) })
        const f = nguonGia(7)
        const kf = await chayLuotDem(f.nguon, { ...auto, tranGoiNcc: 2, coDoanXet: 3 })
        ok('trần gọi 2 giữa đoạn: xét 2, 5 chưa tới lượt (1 cùng đoạn + 4 đoạn sau), đoạn sau KHÔNG hỏi trước khi lọc',
            kf.soLanGoiNcc === 2 && kf.ketQua.length === 2 && kf.soChuaToiLuot === 5 && kf.chamTranGoiNcc && bang(f.truocLoc, [3]), { kf, truocLoc: f.truocLoc })
        const g = nguonGia(7, { canY: [0, 1, 2, 3] })
        const kg = await chayLuotDem(g.nguon, { ...auto, tranGoiNcc: 2, coDoanXet: 3 })
        ok('4 phiếu bị chặn đầu hàng KHÔNG tính vào trần 2: vẫn qua 2 phiếu sau, 1 chưa tới lượt',
            bang(kg.ketQua.map(k => k.ketQua), ['chan', 'chan', 'chan', 'chan', 'qua', 'qua']) && kg.soLanGoiNcc === 2 && kg.soChuaToiLuot === 1 && kg.chamTranGoiNcc,
            kg.ketQua.map(k => k.ketQua))
        const g2 = nguonGia(2)
        const kg2 = await chayLuotDem(g2.nguon, { ...auto, tranGoiNcc: 2 })
        ok('đủ trần ĐÚNG ở phiếu cuối ⇒ không còn gì chưa tới lượt ⇒ KHÔNG báo chạm trần', kg2.soLanGoiNcc === 2 && !kg2.chamTranGoiNcc && kg2.soChuaToiLuot === 0, kg2)
        for (const [ten, k] of [['phân trang', ka], ['trần quét', kc], ['trùng trang', ke], ['trần gọi', kf], ['chặn đầu hàng', kg]] as const)
            ok(`đẳng thức đếm (${ten}): quét = trả hàng + chờ duyệt + ngoài điều kiện + đã xét + chưa tới lượt`,
                k.soQuet === k.soCoTraHang + k.soChoDuyet + k.soNgoaiDieuKien + k.ketQua.length + k.soChuaToiLuot, k)

        // Đêm thật (có xuat): NCC từ chối ⇒ tính trần, không trừ tồn
        const h = nguonGia(3, { canY: [0, 1, 2], tonY: 1 })
        const goi: string[] = []
        h.nguon.xuat = async (r): Promise<KetQuaXuatThat> => {
            goi.push(r.id)
            return r.id === 'g000' ? { goiNcc: true, daPhatHanh: false } : { goiNcc: true, daPhatHanh: true }
        }
        const kh = await chayLuotDem(h.nguon, auto)
        ok('đêm thật: NCC từ chối phiếu đầu ⇒ 1 lần gọi, KHÔNG trừ tồn ⇒ phiếu 2 qua + xuất, phiếu 3 mới bị chặn (không gọi)',
            bang(goi, ['g000', 'g001']) && kh.soLanGoiNcc === 2 && bang(kh.ketQua.map(k => k.ketQua), ['qua', 'qua', 'chan']), { goi, kq: kh.ketQua.map(k => k.ketQua) })
        const i2 = nguonGia(2)
        i2.nguon.xuat = async (r): Promise<KetQuaXuatThat> => r.id === 'g000'
            ? { goiNcc: false, daPhatHanh: false, chan: true, thieu: [{ sku: 'TEST-AB12 Pro', name: '', thieu: 2 }] }
            : { goiNcc: false, daPhatHanh: false, daCoSo: true }
        const ki = await chayLuotDem(i2.nguon, { ...auto, tranGoiNcc: 1 })
        ok('đêm thật: đường xuất tự chặn (tồn đổi) / thấy đã có số ⇒ ghi đúng kết quả + danh sách thiếu, KHÔNG tính vào trần',
            bang(ki.ketQua.map(k => [k.ketQua, k.thieu.map(s => s.sku)]), [['chan', ['TEST-AB12 Pro']], ['da-co-so', []]]) && ki.soLanGoiNcc === 0 && !ki.chamTranGoiNcc,
            ki.ketQua)

        // Đọc hỏng
        let nem = false
        try { await chayLuotDem(nguonGia(3, { coTt: [1], choDuyetHong: true }).nguon, auto) } catch { nem = true }
        ok('màn hình (khiChoDuyetHong nem): đọc cờ chờ duyệt hỏng ⇒ NÉM', nem)
        const j = nguonGia(3, { coTt: [1], choDuyetHong: true }); j.nguon.khiChoDuyetHong = 'de-lai'
        const kj = await chayLuotDem(j.nguon, auto)
        ok('đêm (de-lai): đọc cờ hỏng ⇒ để lại phiếu có thông tin người mua, đếm soDeLaiDocCoHong',
            kj.soDeLaiDocCoHong === 1 && kj.soChoDuyet === 1 && kj.ketQua.length === 2, kj)
        const k2 = nguonGia(2)
        const docGoc = k2.nguon.docChotTon
        k2.nguon.docChotTon = async ds => { const x = await docGoc(ds); x.phieu.delete('g001'); return x }
        let nem2 = false
        try { await chayLuotDem(k2.nguon, auto) } catch { nem2 = true }
        ok('thiếu dữ liệu chốt tồn của một phiếu ⇒ NÉM (không coi là qua)', nem2)

        ok('moTaChamTran: không chạm trần ⇒ chuỗi rỗng', moTaChamTran({ chamTranGoiNcc: false, chamTranQuet: false, soChuaToiLuot: 0 }) === '')
        const hai = moTaChamTran({ chamTranGoiNcc: true, chamTranQuet: true, soChuaToiLuot: 1234 })
        ok('moTaChamTran: chạm cả hai ⇒ nói cả hai, số viết kiểu VN',
            hai.includes(`${(1234).toLocaleString('vi-VN')} phiếu giao sau chưa tới lượt`) && hai.includes(`Hàng đợi dài hơn ${TRAN_QUET_MOI_DEM.toLocaleString('vi-VN')} phiếu`), hai)
    }
    ok('nhóm H không chạm mạng', soLanGoiMang === 0, soLanGoiMang)

    nhom('I. Đơn đã bị dọn mà phiếu chưa có hoá đơn (25/12/2026)')
    {
        const { man, dem: r } = await doiChieuVoiDem('đơn đã bị dọn', kichBanDonDaDon, { nghiMs: 0 })
        ok('sàn đã trả tiền ⇒ vào hàng và được xuất như đơn còn trong bảng', bang([...r.dem.taoHd].sort(), ['tx-test-3501', 'tx-test-3507']), r.dem.taoHd)
        ok('có vụ trả hàng ⇒ hiện trên hàng đợi, không tự xuất', man.soPhieuHangDoi === 3 && man.soPhieuCoTraHang === 1, [man.soPhieuHangDoi, man.soPhieuCoTraHang])
        const xemTu = async (coBang: boolean) => (await findInvoiceQueue(taoPrisma(kichBanDonDaDon(coBang)).prisma, { from: ngayTruoc(90), to: new Date() })).map((x: any) => x.id).sort()
        const co = await xemTu(true), khong = await xemTu(false)
        ok('không có số phí / bằng 0 / âm / bán trước mốc bật tự xuất / bị dọn sau bản sửa ⇒ không kéo vào, kể cả khi xem từ trước mốc', bang(co, ['tx-test-3501', 'tx-test-3506', 'tx-test-3507']), co)
        ok('cửa hàng chưa có bảng PhiSanDon ⇒ chỉ đơn còn trong bảng, không lỗi', bang(khong, ['tx-test-3507']), khong)
    }

    nhom('K. Vì sao một phiếu chưa có hoá đơn (viSaoChuaHoaDon)')
    {
        const donCua = (t: Phieu) => t.don.daDon ? null : { status: t.don.trangThai ?? 'COMPLETED', deliveredAt: t.don.deliveredAt }
        const hoi = (db: Db, id: string, now?: Date) => { const { prisma, dem } = taoPrisma(db); return viSaoChuaHoaDon(prisma, db.phieu[id], donCua(db.phieu[id]), now).then(r => ({ ...r, dem })) }
        const TEN: Record<string, string> = { qua: 'cho_luot', chan: 'thieu_dau_vao' }
        // Từng phiếu một phải nói đúng điều màn «Mã đang chặn hoá đơn» (đã đối chiếu với đêm thật ở nhóm C) nói về nó.
        // `rieng`: những phiếu biết trước là khác, kèm câu trả lời đúng của nó.
        const soiHet = async (ten: string, taoDb: () => Db, rieng: Record<string, string> = {}) => {
            const db = taoDb(), man = await maChanHoaDon(taoPrisma(db).prisma), theoMan = new Map(man.phieu.map(p => [p.id, p])), lech: unknown[] = []
            for (const id of Object.keys(db.phieu)) {
                if (daXuatHd(db, id)) continue
                const r = await hoi(db, id), m = theoMan.get(id)
                if (r.dem.ghi.length || r.dem.ddl) lech.push([id, 'GHI', r.dem.ghi])
                const mong = rieng[id] ?? (m ? TEN[m.ketQua] : null)
                if (mong ? r.ma !== mong : ['cho_luot', 'thieu_dau_vao', 'loi', 'ky_hieu'].includes(r.ma)) lech.push([id, r.ma, m?.ketQua ?? 'ngoài lượt'])
                if (mong === 'thieu_dau_vao' && !bang(r.thieu.map(x => x.sku), m!.thieu.map(x => x.sku))) lech.push([id, r.thieu, m!.thieu])
            }
            ok(`${ten}: MỌI phiếu nói khớp màn hình, không ghi gì`, !lech.length, lech)
        }
        const boSo = (taoDb: () => Db) => () => { const db = taoDb(); db.hoaDon = db.hoaDon.filter(h => h.status !== 'ISSUING'); return db }   // ISSUING: trạng thái cũ, không còn nơi nào ghi
        await soiHet('kịch bản chính', boSo(kichBanChinh), { 'tx-test-4': 'cho_luot' })    // phiếu 3 đứng trước lấy hết hàng; xét riêng phiếu 4 thì đủ
        await soiHet('tự xuất tắt', kichBanTatTuXuat)
        await soiHet('mốc bật gần', kichBanMocGan)
        await soiHet('đơn đã bị dọn', kichBanDonDaDon)
        await soiHet('đơn Shopee MII, chưa bật tự xuất MII', kichBanMii, { 'tx-test-46': 'lap_tay' })   // phiếu quầy: CSDL thật không nối được với đơn sàn nào, bản giả thì cho vào hàng
        await soiHet('đơn Shopee MII, tự xuất MII bật 4 ngày trước', kichBanMiiDem({ autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString(), autoIssueMii: true, autoIssueMiiSince: ngayTruoc(4).toISOString() }),
            { 'tx-test-88': 'cho_doi_soat' })   // khách đã gửi thông tin nên vào lượt, nhưng đường xuất chừa lại vì chưa có giá đối soát

        const chinh = kichBanChinh(), noi = async (db: Db, id: string) => { const r = await hoi(db, id); return `${r.ma}: ${r.cau}` }
        const thieu = await hoi(chinh, 'tx-test-1')
        ok('thiếu hoá đơn nhập ⇒ nói rõ mã nào thiếu bao nhiêu', thieu.ma === 'thieu_dau_vao' && bang(thieu.thieu.map(x => [x.sku, x.thieu]), [['TEST-A', 2]]), thieu)
        ok('có trả hàng, chờ duyệt thông tin người mua', bang([(await hoi(chinh, 'tx-test-8')).ma, (await hoi(chinh, 'tx-test-10')).ma], ['co_tra', 'cho_duyet']))
        const gan = await noi(kichBanMocGan(), 'tx-test-31'), tat = await noi(kichBanTatTuXuat(), 'tx-test-21'), ngoai = await noi(kichBanTatTuXuat(), 'tx-test-23')
        ok('giao trước ngày bật tự xuất ⇒ nói đúng ngày bật (giờ VN); tự xuất tắt ⇒ nói là tắt, kể cả phiếu khách xin hoá đơn đã quá 7 ngày', gan === `ngoai_tu_xuat: Đơn giao trước ngày bật tự xuất (${ngayVN(ngayTruoc(2)).split('-').reverse().join('/')}), máy không xuất bù`
            && tat === 'ngoai_tu_xuat: Tự xuất đang tắt' && ngoai === tat, [gan, tat, ngoai])
        const mii = kichBanMii(), miiTat = await noi(mii, 'tx-test-41')
        ok('đơn MII: chưa có giá đối soát ⇒ chờ bảng; có giá mà chưa bật tự xuất MII ⇒ nói đúng công tắc MII', miiTat === 'ngoai_tu_xuat: Tự xuất đơn Shopee MII đang tắt' && (await hoi(mii, 'tx-test-48')).ma === 'cho_doi_soat' && (await hoi(mii, 'tx-test-42')).ma === 'cho_doi_soat', miiTat)
        const don = kichBanDonDaDon()
        ok('đơn đã dọn, không dựng lại được ⇒ nói là đã dọn; có vụ trả hàng thì vẫn nói có trả hàng', bang([(await hoi(don, 'tx-test-3502')).ma, (await hoi(don, 'tx-test-3506')).ma], ['da_don', 'co_tra']))

        // Đơn chưa vào hàng đợi: trạng thái đơn quyết định câu nói
        const doi = (trangThai: string, giao: boolean) => { const db = kichBanChinh(); Object.assign(db.phieu['tx-test-2'].don, { trangThai, ...(giao ? {} : { deliveredAt: null }) }); return hoi(db, 'tx-test-2').then(r => r.ma) }
        const tt = [await doi('SHIPPED', false), await doi('IN_TRANSIT', false), await doi('SHIPPED', true), await doi('COMPLETED', false), await doi('CANCELLED', false), await doi('cancelled', true), await doi('TO_RETURN', false), await doi('TO_RETURN', true)]
        ok('đang giao ⇒ chưa giao xong; có giờ giao hoặc sàn báo hoàn tất ⇒ chờ lượt; huỷ ⇒ đơn huỷ; đang trả ⇒ có trả hàng', bang(tt, ['chua_giao', 'chua_giao', 'cho_luot', 'cho_luot', 'don_huy', 'don_huy', 'co_tra', 'co_tra']), tt)

        // Những thứ xét trước hàng đợi
        const khac = kichBanChinh(); khac.phieu['tx-test-2'].status = 'voided'; khac.phieu['tx-test-3'].receiptNumber = 'HD-TEST-0003'
        ok('phiếu đã huỷ; phiếu bán tại quầy (lượt đêm không lấy)', bang([(await hoi(khac, 'tx-test-2')).ma, (await hoi(khac, 'tx-test-3')).ma], ['phieu_huy', 'lap_tay']))
        const khongDung = kichBanChinh(); khongDung.config = null
        const kd = await hoi(khongDung, 'tx-test-2')
        ok('cửa hàng chưa cấu hình hoá đơn điện tử ⇒ nói vậy, không chạm hàng đợi', kd.ma === 'khong_dung' && !kd.dem.sql.length, kd)
        // Ký hiệu, lần xuất lỗi
        const cuNam = kichBanChinh(); cuNam.config.serialNo = doiNamKyHieu('C26TTT', namVN(new Date()) - 1)
        const kh = await hoi(cuNam, 'tx-test-2')
        ok('ký hiệu của năm trước ⇒ nói phải đổi ký hiệu; thiếu hoá đơn nhập hay có trả hàng thì nói cái đó trước', kh.ma === 'ky_hieu' && kh.cau.includes(cuNam.config.serialNo) && bang([(await hoi(cuNam, 'tx-test-1')).ma, (await hoi(cuNam, 'tx-test-8')).ma], ['thieu_dau_vao', 'co_tra']), kh)
        const coLoi = kichBanChinh()
        coLoi.hoaDon.push({ id: 'l1', transactionId: 'tx-test-2', status: 'ERROR', invoiceNumber: null, errorMessage: 'lỗi cũ', createdAt: ngayTruoc(2) }, { id: 'l2', transactionId: 'tx-test-2', status: 'ERROR', invoiceNumber: null, errorMessage: 'NCC giả từ chối ' + 'x'.repeat(400), createdAt: ngayTruoc(1) })
        const lx = await hoi(coLoi, 'tx-test-2')
        ok('đã thử xuất mà lỗi ⇒ nói lỗi GẦN NHẤT, cắt ngắn; phiếu khác không bị lây', lx.ma === 'loi' && lx.cau.startsWith('Lần xuất gần nhất bị lỗi: NCC giả từ chối') && lx.cau.length < 240 && (await hoi(coLoi, 'tx-test-3')).ma === 'cho_luot', lx)
        for (const buoc of ['config', 'hangDoi', 'bangDoiSoat', 'hdDaCoSo', 'dongHang', 'tonNhap', 'daBan', 'traLai']) {
            let nem = false
            await imLog(() => viSaoChuaHoaDon(taoPrisma(kichBanChinh(), { hong: [buoc] }).prisma, kichBanChinh().phieu['tx-test-2'], { status: 'COMPLETED', deliveredAt: ngayTruoc(5) })).catch(() => { nem = true })
            ok(`đọc hỏng ở «${buoc}» ⇒ NÉM, không bịa lý do`, nem)
        }
    }
    ok('nhóm K không chạm mạng', soLanGoiMang === 0, soLanGoiMang)

    console.log(`\n${dat}/${dat + hongCa} ca đạt`)
    /* process.exitCode, KHÔNG process.exit(): thoát cưỡng bức lúc socket fetch tới máy chủ thử còn
     * đóng dở làm Node trên Windows sập trong libuv (UV_HANDLE_CLOSING) và Git Bash báo 127 thay
     * cho mã thật — đo được ngay lần chạy đầu của bộ này (xem check-prod-routes.ts). */
    process.exitCode = hongCa ? 1 : 0
}

main().catch(e => { console.error('Bộ soát hỏng giữa chừng:', e); process.exitCode = 1 })
