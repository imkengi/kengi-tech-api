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
 *     hàng đợi rỗng, chạm trần 300 phiếu.
 *  E. "THÀ IM CÒN HƠN BÁO SAI": đọc hỏng ở BẤT KỲ bước nào ⇒ lỗi (HTTP 500), không bao giờ "0 mã".
 *  F. HTTP + QUYỀN: y như GET /queue (einvoiceAuth + einvoice.view — từ 10/12/2026; trước chỉ cần
 *     đăng nhập), khai trước /:id, không trả chi tiết từng phiếu, chưa đăng nhập ⇒ 401, thiếu quyền ⇒ 403.
 *  G. SHOPEE MII CHƯA ĐƯỢC XUẤT HĐĐT (chủ shop 11/12/2026; chốt 16/12/2026 — phieuThuocDonMii): đường xuất TỪNG PHIẾU
 *     (issueInvoiceForTransaction, POST /issue, /queue/run theo tick, nháp /from-sale) PHẢI CHẶN phiếu ONLINE-MII- và phiếu
 *     có đơn platform 'mii' — không bản ghi EInvoice (kể cả ERROR), không gọi NCC, lô chừa lại rồi chạy tiếp; PHẢI CHO QUA
 *     phiếu ONLINE-SPE- thường và phiếu quầy; đọc đơn online hỏng ⇒ không xuất.
 *
 * Dữ liệu toàn bộ là mã giả TEST-… (repo công khai). Không DB, không mạng: máy chủ thử nghe
 * 127.0.0.1 cổng ngẫu nhiên, mọi fetch ra ngoài bị chặn và đếm.
 */
import express from 'express'
import type { AddressInfo } from 'net'
import einvoiceRouter, { maChanHoaDon, issueInvoiceForTransaction, phieuThuocDonMii, LOI_CHAN_HD_MII } from '../src/routes/einvoice'
import { runQueueForStore } from '../src/cron/einvoiceQueue'
import { getProvider } from '../src/services/einvoice'
import {
    thieuTonThue, luongTruKhiXuat, moPhongXuatDem, gomMaChan, demKetQua, mocQuetDem, locPhieuXuatDem,
    boPhieuCoTraHang, TRAN_PHIEU_MOI_DEM,
} from '../src/lib/maChanHoaDon'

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
    don: { deliveredAt: Date | null; createdAt: Date; traHang: boolean; nenTang: string }
}
type Db = {
    config: any | null
    sanPham: Record<string, any>
    combo: Record<string, any>
    phieu: Record<string, Phieu>
    nhap: { sku: string; q: number }[]
    traLai: { sku: string; q: number }[]
    hoaDon: { id: string; transactionId: string; status: string; invoiceNumber: string | null }[]
    thongBao: any[]
}

const ngayTruoc = (ngay: number, gio = 0) => new Date(Date.now() - ngay * 86400_000 + gio * 3600_000)
const khoa = (s: unknown) => String(s ?? '').trim().toLowerCase()

function dbMoi(cauHinh: { provider?: string; extra?: any } | null): Db {
    return {
        config: cauHinh ? {
            id: 'cfg-test', active: true, provider: cauHinh.provider ?? 'vnpt',
            extra: JSON.stringify(cauHinh.extra || {}), companyName: 'Cửa hàng thử', taxCode: '',
            companyAddress: '', serialNo: 'C26TTT', templateId: '1',
        } : null,
        sanPham: {}, combo: {}, phieu: {}, nhap: [], traLai: [], hoaDon: [], thongBao: [],
    }
}
function sp(db: Db, id: string, sku: string, them: Record<string, any> = {}) {
    db.sanPham[id] = { id, sku, name: `Hàng thử ${sku || '(không mã)'}`, bundleId: null, sellingPrice: 10000, baseUnit: 'Cái', invoiceUnit: null, ...them }
}
/** dòng: [mã sản phẩm, số lượng, baseQuantity?]. soPhieu/nenTang: số phiếu + platform đơn online (mặc định ONLINE-TEST-…/'test') */
function phieu(db: Db, so: number, dong: [string, number, number?][], o: { ngay: number; gio?: number; traHang?: boolean; vatBuyerInfo?: string | null; soPhieu?: string; nenTang?: string }) {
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
        items, don: { deliveredAt: ngayTruoc(o.ngay, o.gio || 0), createdAt: ngayTruoc(o.ngay + 1, o.gio || 0), traHang: !!o.traHang, nenTang: o.nenTang ?? 'test' },
    }
    return id
}

/** Áp `select` như Prisma — kể cả quan hệ lồng `{ select }`. Trả thừa trường từng che lỗi thật. */
function chon(row: any, select: any): any {
    if (!select) return row
    const out: any = {}
    for (const [k, v] of Object.entries(select)) {
        if (!v) continue
        if (v === true) out[k] = row[k]
        else if (typeof v === 'object' && (v as any).select) out[k] = row[k] == null ? null : chon(row[k], (v as any).select)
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
const daXuatHd = (db: Db, txId: string) => db.hoaDon.some(h => h.transactionId === txId && ['issued', 'SENT'].includes(h.status))
const ngayDon = (t: Phieu) => (t.don.deliveredAt || t.don.createdAt).getTime()

type Dem = { ghi: string[]; ddl: number; sql: string[]; thuPhieu: string[]; taoHd: string[]; docDon: string[] }

/**
 * prisma giả. choGhi=false (màn hình): MỌI lệnh ghi / DDL bị đếm và NÉM. choGhi=true (đêm thật):
 * ghi được ghi lại vào db. hong: các bước đọc giả vờ hỏng.
 */
function taoPrisma(db: Db, o: { choGhi?: boolean; hong?: string[] } = {}) {
    const dem: Dem = { ghi: [], ddl: 0, sql: [], thuPhieu: [], taoHd: [], docDon: [] }
    const hong = new Set(o.hong || [])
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
        return Object.values(db.phieu)
            .filter(t => TRANG_THAI_BAN.includes(t.status))
            .filter(t => ngayDon(t) >= from.getTime() && ngayDon(t) <= to.getTime())
            .filter(t => !daXuatHd(db, t.id))
            .sort((a, b) => ngayDon(a) - ngayDon(b))
            .slice(off, off + lim)
            .map(t => ({
                id: t.id, receiptNumber: t.receiptNumber, customerName: t.customerName, customerPhone: null, total: t.total,
                buyerTaxCode: null, buyerAddress: null, orderDate: t.don.createdAt,
                deliveredAt: t.don.deliveredAt || t.don.createdAt, orderStatus: 'COMPLETED', platform: 'test',
                hasReturn: t.don.traHang, hasBuyerInfo: t.vatBuyerInfo !== null,
            }))
    }
    // "Đã bán" = dòng GỐC của phiếu đã có HĐ issued/SENT, COALESCE(NULLIF(baseQuantity,0), quantity)
    const daBan = (keys: string[]) => {
        const tong: Record<string, number> = {}
        for (const t of Object.values(db.phieu)) {
            if (!TRANG_THAI_BAN.includes(t.status) || !daXuatHd(db, t.id)) continue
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
            if (sql.includes('"ImportReceiptItem"')) { vo('tonNhap'); return theoKhoa(db.nhap, params[0]) }
            if (sql.includes('FROM "TransactionItem" i JOIN "Transaction" t')) { vo('daBan'); return daBan(params[0]) }
            if (sql.includes(`adj."invoiceType" = 'ADJUSTMENT'`)) { vo('traLai'); return theoKhoa(db.traLai, params[0]) }
            if (sql.includes(`LIKE 'ONLINE-SPE-%'`)) return []
            if (sql.includes('"DeviceToken"')) return []
            // POST /queue/run theo tick chọn: bỏ phiếu đang trả hàng (t.status 'returned' / phiếu trả đang mở)
            if (sql.includes('t.id = ANY($1::text[])') && sql.includes('"ReturnOrder"')) {
                vo('traHangChon')
                const ids: string[] = params[0] || []
                return Object.values(db.phieu).filter(t => ids.includes(t.id) && (t.status === 'returned' || t.don.traHang))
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
        }),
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
                return db.hoaDon.find(h => khop(h, a.where, ['transactionId', 'status', 'invoiceNumber'])) || null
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
                const t = Object.values(db.phieu).find(x => x.receiptNumber === `ONLINE-${a.where.orderNumber}`)
                return t ? chon({ orderNumber: a.where.orderNumber, platform: t.don.nenTang }, a.select) : null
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

/** Shopee MII (chủ shop chưa cho xuất HĐĐT): hai dấu nhận phiếu MII, cạnh phiếu Shopee thường + phiếu quầy phải xuất như cũ.
 *  TEST-M đủ tồn kho thuế ⇒ phiếu bị chặn chỉ có thể vì MII. Số phiếu / mã đều giả (repo công khai). */
function kichBanMii(): Db {
    const db = dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString() } })
    sp(db, 'p-m', 'TEST-M'); sp(db, 'p-thieu', 'TEST-THIEU')
    db.nhap.push({ sku: 'TEST-M', q: 50 })
    phieu(db, 41, [['p-m', 1]], { ngay: 2, soPhieu: 'ONLINE-MII-TEST0041', nenTang: 'mii' })              // dấu 1: số phiếu ONLINE-MII-
    phieu(db, 42, [['p-m', 1]], { ngay: 2, gio: 1, soPhieu: 'ONLINE-TEST-0042', nenTang: 'mii' })         // dấu 2: đơn nối được, platform mii
    phieu(db, 43, [['p-m', 1]], { ngay: 2, gio: 2, soPhieu: 'ONLINE-SPE-TEST0043', nenTang: 'shopee' })   // Shopee thường ⇒ cho qua
    phieu(db, 44, [['p-m', 1]], { ngay: 2, gio: 3, soPhieu: 'ONLINE-SPE-TEST0044', nenTang: 'shopee' })   // Shopee thường ⇒ cho qua
    phieu(db, 45, [['p-thieu', 1]], { ngay: 2, gio: 4, soPhieu: 'ONLINE-MII-TEST0045', nenTang: 'mii' })  // MII + thiếu tồn thuế ⇒ báo MII, không «thiếu tồn»
    phieu(db, 46, [['p-m', 1]], { ngay: 2, gio: 5, soPhieu: 'HD-TEST-0046' })                              // phiếu quầy ⇒ cho qua
    phieu(db, 47, [['p-m', 1]], { ngay: 2, gio: 6, soPhieu: 'ONLINE-TEST-0047', nenTang: ' MII ' })        // platform khác hoa/thường + cách
    return db
}

/** Tắt console.* trong lúc chạy fn — route in lỗi ra console.error ở ca CỐ Ý làm hỏng, không cần in ra bộ soát. */
async function imLog<T>(fn: () => Promise<T>): Promise<T> {
    const [l, w, e] = [console.log, console.warn, console.error]
    console.log = console.warn = console.error = () => { }
    try { return await fn() } finally { console.log = l; console.warn = w; console.error = e }
}

// NCC hoá đơn giả — đêm thật gọi provider.issueInvoice; ở đây luôn thành công, không chạm mạng
let soHd = 0
const vnpt: any = getProvider('vnpt')
vnpt.issueInvoice = async () => ({ success: true, invoiceNumber: String(++soHd).padStart(8, '0'), lookupCode: 'TEST' })
vnpt.sendInvoiceEmail = async () => { throw new Error('bộ soát: không được gửi email') }

/** Chạy CHÍNH lượt đêm (cron/einvoiceQueue.ts) trên CSDL giả cho phép ghi; log cron gom lại, không in. */
async function chayDem(db: Db, hong: string[] = []) {
    const { prisma, dem } = taoPrisma(db, { choGhi: true, hong })
    const log: string[] = []
    const [l, w, e] = [console.log, console.warn, console.error]
    console.log = (...a: any[]) => { log.push(a.join(' ')) }
    console.warn = console.log
    console.error = console.log
    try { await runQueueForStore(`test_dem_${Math.random().toString(36).slice(2, 8)}`, 'TEST', prisma) }
    finally { console.log = l; console.warn = w; console.error = e }
    return { dem, log, thongBao: db.thongBao }
}

/** Đọc "MÃ (thiếu X, chặn Y phiếu)" trong tin tổng kết đêm (moTaThieuTonThue). */
function docTinDem(tin: string): Record<string, { thieu: number; soPhieu: number }> {
    const out: Record<string, { thieu: number; soPhieu: number }> = {}
    for (const m of tin.matchAll(/([^\s,:]+) \(thiếu ([\d.]+), chặn (\d+) phiếu\)/g)) out[m[1]] = { thieu: Number(m[2]), soPhieu: Number(m[3]) }
    return out
}

async function doiChieuVoiDem(ten: string, taoDb: () => Db) {
    const man = await maChanHoaDon(taoPrisma(taoDb()).prisma)
    const { dem, thongBao } = await chayDem(taoDb())
    const dauTien = new Map<string, any>()
    for (const p of man.phieu) if (!dauTien.has(p.id)) dauTien.set(p.id, p)
    const thu = [...dauTien.values()].filter(p => p.ketQua !== 'da-co-so').map(p => p.id)
    const qua = [...dauTien.values()].filter(p => p.ketQua === 'qua').map(p => p.id)
    ok(`${ten}: đêm thử ĐÚNG các phiếu màn hình xét, đúng thứ tự`, bang(dem.thuPhieu, thu), { dem: dem.thuPhieu, man: thu })
    ok(`${ten}: đêm xuất được ĐÚNG các phiếu màn hình báo qua`, bang(dem.taoHd, qua), { dem: dem.taoHd, man: qua })
    const tin = thongBao.find((t: any) => String(t.title || '').includes('Tự động xuất hoá đơn'))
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
    const coLoi = dem.thuPhieu.length - dem.taoHd.length
    ok(`${ten}: tiêu đề tin đêm khớp số qua/chặn của màn hình`,
        !tin ? man.soPhieuDu + man.soPhieuBiChan === 0
            : String(tin.title).includes(`${man.soPhieuDu} thành công`) && (coLoi === 0 || String(tin.title).includes(`${man.soPhieuBiChan} lỗi`)),
        tin?.title)
    return man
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
        const db = dbMoi({ provider: 'vnpt', extra: { autoIssueOnDelivery: true, autoIssueSince: ngayTruoc(30).toISOString() } })
        sp(db, 'p-a', 'TEST-A')
        for (let i = 0; i <= TRAN_PHIEU_MOI_DEM; i++) phieu(db, 1000 + i, [], { ngay: 20, gio: i / 100 })
        const k = await maChanHoaDon(taoPrisma(db).prisma)
        const moiNhat = `tx-test-${1000 + TRAN_PHIEU_MOI_DEM}`
        ok(`chạm trần ${TRAN_PHIEU_MOI_DEM}: báo chamTran, chỉ xét ${TRAN_PHIEU_MOI_DEM} phiếu cũ nhất như đêm`,
            k.chamTran && k.soPhieuHangDoi === TRAN_PHIEU_MOI_DEM && k.soPhieuKiem === TRAN_PHIEU_MOI_DEM && !k.phieu.some(p => p.id === moiNhat),
            [k.chamTran, k.soPhieuHangDoi, k.soPhieuKiem])
        ok('chưa chạm trần thì không báo chamTran', kq.chamTran === false)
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
        const KHOA = ['trangThai', 'nhaCungCap', 'tuXuatBat', 'tuXuatTu', 'quetTu', 'luc', 'tran', 'chamTran', 'soPhieuHangDoi',
            'soPhieuCoTraHang', 'soPhieuChoDuyet', 'soPhieuNgoaiDieuKien', 'soPhieuKiem', 'soPhieuBiChan', 'soPhieuDu', 'soPhieuDaCoHoaDon', 'ma']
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

    // ═══ G. SHOPEE MII — CHỦ SHOP CHƯA CHO XUẤT HĐĐT ═══
    nhom('G. Shopee MII — chưa được xuất HĐĐT (đường xuất từng phiếu)')
    {
        const { prisma, dem } = taoPrisma(kichBanMii())
        const nhan = async (so: unknown) => {
            const truoc = dem.docDon.length
            const la = await phieuThuocDonMii(prisma, so)
            return { la, docDon: dem.docDon.slice(truoc) }
        }
        const a = await nhan('ONLINE-MII-TEST0041')
        ok('PHẢI CHẶN: số phiếu ONLINE-MII- (nhận ngay, không tốn câu đọc đơn)', a.la === true && a.docDon.length === 0, a)
        const b = await nhan('ONLINE-TEST-0042')
        ok('PHẢI CHẶN: số phiếu không mang dấu nhưng đơn nối được có platform mii', b.la === true && bang(b.docDon, ['TEST-0042']), b)
        const b2 = await nhan('ONLINE-TEST-0047')
        ok('PHẢI CHẶN: platform « MII » (khác hoa/thường + dấu cách)', b2.la === true, b2)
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
        // issueInvoiceForTransaction trên CSDL giả CẤM GHI (ghi gì cũng ném) — chặn phải xảy ra TRƯỚC mọi bước ghi / gọi NCC
        for (const [id, ten] of [['tx-test-41', 'ONLINE-MII-'], ['tx-test-42', 'đơn platform mii'], ['tx-test-45', 'MII + thiếu tồn kho thuế']]) {
            const db = kichBanMii(); const { prisma, dem } = taoPrisma(db)
            const nccTruoc = soHd, mangTruoc = soLanGoiMang
            // Chốt hỏng ⇒ hàm đi tiếp tới bước ghi ⇒ CSDL giả ném "BỊ CẤM GHI": giữ lại thành ca đỏ, đừng để bộ soát sập
            let r: any
            try { r = await issueInvoiceForTransaction(prisma, id, {}, undefined, { thongBaoLe: true }) } catch (e: any) { r = { nem: String(e?.message || e) } }
            ok(`PHẢI CHẶN (${ten}): success:false, chanMii, lỗi «${LOI_CHAN_HD_MII}», không phải «thiếu tồn»`,
                r.success === false && r.chanMii === true && r.error === LOI_CHAN_HD_MII && !r.stockShort && !r.record, r)
            ok(`PHẢI CHẶN (${ten}): KHÔNG bản ghi EInvoice (kể cả ERROR), không ghi gì, không gọi NCC, không chạm mạng`,
                db.hoaDon.length === 0 && dem.ghi.length === 0 && soHd === nccTruoc && soLanGoiMang === mangTruoc,
                { ghi: dem.ghi, hd: db.hoaDon, ncc: soHd - nccTruoc, mang: soLanGoiMang - mangTruoc })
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
        let pHt: any = null
        const appG = express()
        appG.use(express.json())
        appG.use((req: any, _res, next) => {
            req.storePrisma = pHt
            req.user = { role: 'admin', userId: 'nv-thu', storeSchema: 'test_mii', branchSchema: 'test_mii' }
            req.__viaAdminKey = true
            next()
        })
        appG.use('/api/einvoice', einvoiceRouter)
        const svG = appG.listen(0, '127.0.0.1')
        await new Promise(r => svG.once('listening', r))
        const congG = (svG.address() as AddressInfo).port
        const gui = async (duong: string, than: any = {}) => {
            const r = await fetchGoc(`http://127.0.0.1:${congG}/api/einvoice${duong}`, {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(than),
            })
            return { status: r.status, body: await r.json().catch(() => null) as any }
        }
        // Lệnh ghi DỮ LIỆU (bỏ DDL tạo bảng lười của ensureTables lần đầu)
        const ghiDuLieu = (d: Dem) => d.ghi.filter(g => !g.startsWith('$executeRaw'))
        try {
            {
                const db = kichBanMii(); const p = taoPrisma(db, { choGhi: true }); pHt = p.prisma
                const nccTruoc = soHd
                const r = await gui('/issue/tx-test-41')
                ok('POST /issue phiếu ONLINE-MII- ⇒ 400 {success:false, chanMii:true, lỗi tiếng Việt}',
                    r.status === 400 && r.body?.success === false && r.body?.chanMii === true && r.body?.error === LOI_CHAN_HD_MII, r)
                ok('POST /issue phiếu MII: không ghi hoá đơn / phiếu / thông báo, không gọi NCC',
                    ghiDuLieu(p.dem).length === 0 && db.hoaDon.length === 0 && soHd === nccTruoc, { ghi: ghiDuLieu(p.dem), ncc: soHd - nccTruoc })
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
                const r = await gui('/queue/run', { transactionIds: ['tx-test-41', 'tx-test-42', 'tx-test-44'] })
                const d = r.body?.data || {}
                ok('POST /queue/run: CHỪA 2 phiếu MII (miiSkipped/miiBoQua), không đếm lỗi, không đếm thiếu tồn',
                    r.status === 200 && d.miiSkipped === 2 && bang(d.miiBoQua, ['ONLINE-MII-TEST0041', 'ONLINE-TEST-0042'])
                    && d.failed === 0 && d.stockSkipped === 0, d)
                ok('POST /queue/run: CHẠY TIẾP — phiếu Shopee thường sau hai phiếu MII vẫn xuất, không bản ghi nào cho phiếu MII',
                    d.issued === 1 && bang(p.dem.taoHd, ['tx-test-44']) && bang(db.hoaDon.map(h => h.transactionId), ['tx-test-44']),
                    { issued: d.issued, hd: db.hoaDon })
                ok('POST /queue/run: web bản cũ (đọc stockDetails[0] || errors[0]) vẫn nói lý do MII',
                    String(d.stockDetails?.[0] || d.errors?.[0] || '').includes('Shopee MII'), d.errors)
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
        } finally { svG.close() }
        ok('nhóm G không chạm mạng (NCC giả, không MST, không email)', soLanGoiMang === 0, soLanGoiMang)
    }

    console.log(`\n${dat}/${dat + hongCa} ca đạt`)
    /* process.exitCode, KHÔNG process.exit(): thoát cưỡng bức lúc socket fetch tới máy chủ thử còn
     * đóng dở làm Node trên Windows sập trong libuv (UV_HANDLE_CLOSING) và Git Bash báo 127 thay
     * cho mã thật — đo được ngay lần chạy đầu của bộ này (xem check-prod-routes.ts). */
    process.exitCode = hongCa ? 1 : 0
}

main().catch(e => { console.error('Bộ soát hỏng giữa chừng:', e); process.exitCode = 1 })
