/**
 * check-so-hkd — sổ kế toán hộ kinh doanh S2c / S2d đọc phiếu bán THEO LÔ với cột HẸP (lib/soHoKinhDoanh.ts).
 *
 * 12/11/2026: chọn "Cả năm" ở sổ S2c ⇒ máy chủ sập vì tràn heap ("JavaScript heap out of memory"),
 * do `include: { items: { include: { product: true } } }` kéo nguyên hàng Product cho ~25 nghìn phiếu.
 * Bộ soát này canh:
 *   1. docTheoLo đọc ĐỦ và ĐÚNG MỘT LẦN mọi bản ghi, giữ nguyên `where`, chỉ xin cột hẹp + id, không lặp vô tận.
 *   2. xepTheoNgayChungTu xếp y như ORDER BY transactionDate ASC (NULL cuối), createdAt ASC của Postgres.
 *   3. tinhSoS2c cho ra ĐÚNG TỪNG BYTE như thuật toán cũ trong route (bản vá chỉ đổi cách ĐỌC, không đổi con số).
 *   4. Mọi cột trong CHON_* có thật trong prisma/schema-store.prisma (sai một tên là Prisma ném lỗi ⇒ sổ 500),
 *      và không quan hệ nào bị xin nguyên hàng (`product: true`).
 *   5. Ba route /hkd/s2, /hkd/s2-summary, /hkd/s3 không còn `product: true` hay `p.transaction.findMany(`.
 *
 * Chạy: npm run check:so-hkd
 */
import fs from 'fs'
import path from 'path'
import {
    docTheoLo, xepTheoNgayChungTu, tinhSoS2c, nhomChiPhiS2c, soLuongGoc,
    docPhiSanTheoMaDon, maDonCuaPhieu, phiSanRong, tachTienSanGiu, phiSanKy, TY_LE_THUE_SAN_TRONG_PHI, type QuyetToanDon,
    CHON_PHIEU_S2C, CHON_PHIEU_S2D, CHON_PHIEU_TON, CHON_HANG_DONG_NHAP, LO_PHIEU_SO,
    theoNgayChungTu, sqlNgayChungTuTrongKy,
} from '../src/lib/soHoKinhDoanh'

import { congHangTra, dongGiamSoS2c, hangTraDonSan } from '../src/lib/doanhThuThue'
import type { HangTraTrongKy } from '../src/lib/hangTraTrongKy'

const GOC = path.resolve(__dirname, '..')
let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them = '') { if (dung) dat++; else { hong++; console.log(`  ✗ ${ten}${them ? ` — ${them}` : ''}`) } }

/* ── PRNG có hạt giống để lần nào chạy cũng y hệt ── */
function taoNgauNhien(hat: number) {
    let s = hat >>> 0
    const so = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 2 ** 32 }
    return { so, nguyen: (a: number, b: number) => a + Math.floor(so() * (b - a + 1)), chon: <T>(ds: T[]): T => ds[Math.floor(so() * ds.length)] }
}

/* ── 1. docTheoLo ─────────────────────────────────────────────────────────────────────── */
type Ban = { id: string; nhom?: string; [k: string]: any }
function moHinhGia(ds: Ban[], loiGia?: 'bo-qua-khoa') {
    const goi: any[] = []
    return {
        goi,
        findMany: async (a: any) => {
            goi.push(a)
            let w = a.where, gt: string | null = null
            if (w && Array.isArray(w.AND)) { gt = w.AND[1]?.id?.gt ?? null; w = w.AND[0] }
            if (loiGia === 'bo-qua-khoa') gt = null
            const loc = ds.filter(x => (w?.nhom === undefined || x.nhom === w.nhom) && (gt === null || x.id > gt))
                .sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0))
            return loc.slice(0, a.take).map(x => {
                const r: any = {}
                for (const k of Object.keys(a.select || {})) if (a.select[k]) r[k] = x[k]
                return r
            })
        },
    }
}

async function soatDocTheoLo() {
    const ds = (n: number, nhom = 'A'): Ban[] => Array.from({ length: n }, (_, i) => ({ id: `c${String(1000 + i * 7).padStart(6, '0')}`, nhom, tien: i * 10, rac: 'x'.repeat(50) }))

    // Rỗng
    {
        const m = moHinhGia([])
        const ra = await docTheoLo(m as any, { nhom: 'A' }, { tien: true }, 3)
        ca('rỗng: trả mảng rỗng', ra.length === 0)
        ca('rỗng: chỉ một câu', m.goi.length === 1)
    }
    // Chia lô lệch, chia lô tròn, lô 1, lô lớn hơn cả tập
    for (const [n, lo, soCau] of [[5, 2, 3], [4, 2, 3], [3, 1, 4], [7, 50, 1], [6, 3, 3]] as const) {
        const nguon = [...ds(n), ...ds(4, 'B').map(x => ({ ...x, id: 'z' + x.id }))]
        const m = moHinhGia(nguon)
        const where = { nhom: 'A' }
        const ra = await docTheoLo(m as any, where, { tien: true }, lo)
        const ids = ra.map(r => r.id)
        ca(`n=${n} lô=${lo}: đọc đủ ${n}`, ra.length === n, `được ${ra.length}`)
        ca(`n=${n} lô=${lo}: không trùng`, new Set(ids).size === ids.length)
        ca(`n=${n} lô=${lo}: không lẫn nhóm khác`, ra.every(r => !String(r.id).startsWith('z')))
        ca(`n=${n} lô=${lo}: theo id tăng dần`, ids.every((x, i) => i === 0 || ids[i - 1] < x))
        ca(`n=${n} lô=${lo}: ${soCau} câu`, m.goi.length === soCau, `được ${m.goi.length}`)
        ca(`n=${n} lô=${lo}: câu đầu giữ nguyên where`, m.goi[0].where === where)
        ca(`n=${n} lô=${lo}: câu sau AND [where, id > khoá cuối]`, m.goi.slice(1).every((g: any, i: number) => g.where?.AND?.[0] === where && g.where.AND[1]?.id?.gt === (m.goi[i] && ra[Math.min((i + 1) * lo, ra.length) - 1]?.id)))
        ca(`n=${n} lô=${lo}: xin id + cột hẹp, KHÔNG include`, m.goi.every((g: any) => g.select?.id === true && g.select?.tien === true && g.select?.rac === undefined && g.include === undefined))
        ca(`n=${n} lô=${lo}: orderBy id asc + take = lô`, m.goi.every((g: any) => g.orderBy?.id === 'asc' && g.take === lo))
        ca(`n=${n} lô=${lo}: không kéo cột ngoài select`, ra.every(r => (r as any).rac === undefined))
    }
    // Bên kia bỏ qua khoá (trả lại trang cũ mãi) ⇒ phải DỪNG bằng lỗi, không lặp vô tận
    {
        const m = moHinhGia(ds(5), 'bo-qua-khoa')
        let loi = ''
        try { await docTheoLo(m as any, { nhom: 'A' }, { tien: true }, 2) } catch (e: any) { loi = e.message }
        ca('khoá không tiến ⇒ ném lỗi', /lặp vô tận/.test(loi), loi || 'không ném')
        ca('khoá không tiến ⇒ dừng sau 2 câu', m.goi.length === 2, `được ${m.goi.length}`)
    }
    // Lô không hợp lệ
    for (const lo of [0, -1, 1.5, NaN]) {
        let loi = ''
        try { await docTheoLo(moHinhGia(ds(2)) as any, {}, {}, lo) } catch (e: any) { loi = e.message }
        ca(`lô=${lo} ⇒ ném lỗi`, /lô phải là số nguyên/.test(loi))
    }
    ca('lô mặc định hợp lý (500–5000)', LO_PHIEU_SO >= 500 && LO_PHIEU_SO <= 5000)
}

/* ── 2. xepTheoNgayChungTu ─────────────────────────────────────────────────────────────── */
function soatXep() {
    const d = (s: string) => new Date(s)
    const ds = [
        { id: 'g', transactionDate: null, createdAt: d('2026-03-01T01:00:00Z') },
        { id: 'f', transactionDate: d('2026-02-01T00:00:00Z'), createdAt: d('2026-05-01T00:00:00Z') },
        { id: 'e', transactionDate: d('2026-01-15T00:00:00Z'), createdAt: d('2026-02-01T00:00:00Z') },
        { id: 'd', transactionDate: d('2026-01-15T00:00:00Z'), createdAt: d('2026-01-20T00:00:00Z') },
        { id: 'c', transactionDate: null, createdAt: d('2026-01-01T00:00:00Z') },
        { id: 'b', transactionDate: d('2026-01-15T00:00:00Z'), createdAt: d('2026-01-20T00:00:00Z') },
        { id: 'a', transactionDate: d('2026-01-01T00:00:00Z'), createdAt: d('2026-12-01T00:00:00Z') },
    ]
    const ra = xepTheoNgayChungTu([...ds]).map(x => x.id).join('')
    // a(01/01) · b,d (15/01, cùng createdAt ⇒ theo id) · e (15/01, tạo sau) · f · rồi NULL cuối: c (tạo 01/01), g
    ca('xếp: NULL cuối, hoà theo createdAt rồi id', ra === 'abdefcg', ra)

    // Ngẫu nhiên: so với khoá bộ (cờ null, ngày, cờ null, tạo, id)
    const R = taoNgauNhien(7)
    for (let lan = 0; lan < 200; lan++) {
        const n = R.nguyen(0, 30)
        const mau = Array.from({ length: n }, (_, i) => ({
            id: 'x' + R.nguyen(0, 9999).toString().padStart(4, '0') + '_' + i,
            transactionDate: R.so() < 0.3 ? null : new Date(Date.UTC(2026, R.nguyen(0, 2), R.nguyen(1, 3))),
            createdAt: new Date(Date.UTC(2026, R.nguyen(0, 2), R.nguyen(1, 3))),
        }))
        const so = (a: any, b: any) => (a < b ? -1 : a > b ? 1 : 0)
        const mong = [...mau].sort((a, b) =>
            so(a.transactionDate ? 0 : 1, b.transactionDate ? 0 : 1)
            || so(a.transactionDate ? a.transactionDate.getTime() : 0, b.transactionDate ? b.transactionDate.getTime() : 0)
            || so(a.createdAt.getTime(), b.createdAt.getTime())
            || so(a.id, b.id)).map(x => x.id).join(',')
        const that = xepTheoNgayChungTu([...mau]).map(x => x.id).join(',')
        if (mong !== that) { ca(`xếp ngẫu nhiên lần ${lan}`, false, `${that} ≠ ${mong}`); break }
        if (lan === 199) ca('xếp ngẫu nhiên 200 lần khớp khoá Postgres', true)
    }
    // Ngày dạng chuỗi (raw query) cũng xếp được
    const chuoi = xepTheoNgayChungTu([
        { id: 'b', transactionDate: '2026-01-02T00:00:00Z', createdAt: '2026-01-02T00:00:00Z' },
        { id: 'a', transactionDate: '2026-01-01T00:00:00Z', createdAt: '2026-01-05T00:00:00Z' },
    ]).map(x => x.id).join('')
    ca('xếp: ngày dạng chuỗi', chuoi === 'ab', chuoi)
}

/* ── 3. tinhSoS2c ≡ thuật toán CŨ (chép nguyên văn từ route trước 12/11/2026) ───────────── */
const fmtDate = (d: any) => { try { return new Date(d).toLocaleDateString('en-CA') } catch { return '' } }

function s2cBanCu(txs: any[], expenses: any[]) {
    const catToNhom = (cat: string): { nhom: string; label: string } => {
        const c = (cat || '').toLowerCase()
        if (c === 'a' || c.includes('purchase') || c.includes('hang') || c.includes('nvl') || c.includes('material') || c.includes('hàng hóa') || c.includes('nguyên liệu')) return { nhom: 'a', label: '(a) Nguyên liệu, vật liệu, hàng hóa' }
        if (c === 'b' || c.includes('salary') || c.includes('luong') || c.includes('lương') || c.includes('bh') || c.includes('payroll') || c.includes('labor') || c.includes('nhân công')) return { nhom: 'b', label: '(b) Tiền lương, BHXH, phụ cấp' }
        if (c === 'c' || c.includes('depreciation') || c.includes('khau_hao') || c.includes('khấu hao') || c.includes('tsđ') || c.includes('asset')) return { nhom: 'c', label: '(c) Khấu hao tài sản cố định' }
        if (c === 'd' || c.includes('util') || c.includes('electric') || c.includes('dien') || c.includes('điện') || c.includes('nước') || c.includes('phone') || c.includes('internet') || c.includes('rent') || c.includes('thuê') || c.includes('ship') || c.includes('transport') || c.includes('vận chuyển') || c.includes('service') || c.includes('dịch vụ')) return { nhom: 'd', label: '(d) Dịch vụ mua ngoài' }
        if (c === 'đ' || c.includes('interest') || c.includes('loan') || c.includes('lai') || c.includes('lãi') || c.includes('vay')) return { nhom: 'đ', label: '(đ) Lãi tiền vay' }
        return { nhom: 'e', label: '(e) Chi phí khác' }
    }
    const rows: any[] = []
    for (const t of txs) {
        const ngay = fmtDate(t.transactionDate || t.createdAt)
        const soChungTu = t.receiptNumber || ''
        const tenKH = t.customerName ? ' - ' + t.customerName : ''
        const dtBan = (t.subtotal || 0) - (t.discount || 0)
        rows.push({ ngay, soChungTu, dienGiai: `Bán hàng${tenKH}`, doanhThu: dtBan, chiPhi: 0, loiNhuan: dtBan, nhom: '', loaiChiPhi: 'Doanh thu' })
        const cogs = (t.items || []).reduce((sum: number, item: any) => {
            const gv = item.costPrice || item.product?.costPrice || 0
            return sum + (item.quantity || 0) * gv
        }, 0)
        if (cogs > 0) {
            rows.push({ ngay, soChungTu, dienGiai: `Giá vốn hàng bán${tenKH}`, doanhThu: 0, chiPhi: cogs, loiNhuan: -cogs, nhom: 'a', loaiChiPhi: '(a) Nguyên liệu, vật liệu, hàng hóa (COGS)' })
        }
    }
    for (const e of expenses) {
        const { nhom, label } = catToNhom(e.category || '')
        const hdMatch = (e.description || '').match(/^\[([^\]]+)\]\s*(.+)$/)
        const soChungTu = hdMatch ? hdMatch[1] : `CP-${e.id.slice(-6)}`
        const dienGiai = hdMatch ? hdMatch[2] : (e.description || e.category || 'Chi phí')
        rows.push({ ngay: fmtDate(e.date), soChungTu, dienGiai, doanhThu: 0, chiPhi: e.amount || 0, loiNhuan: -(e.amount || 0), nhom, loaiChiPhi: label, expenseId: e.id })
    }
    rows.sort((a, b) => a.ngay.localeCompare(b.ngay))
    rows.forEach((r, i) => r.stt = i + 1)
    const tongDoanhThu = rows.reduce((s, r) => s + r.doanhThu, 0)
    const tongChiPhi = rows.reduce((s, r) => s + r.chiPhi, 0)
    const nhomLabels: Record<string, string> = { a: '(a) Nguyên liệu, vật liệu, hàng hóa', b: '(b) Tiền lương, BHXH, phụ cấp', c: '(c) Khấu hao tài sản cố định', d: '(d) Dịch vụ mua ngoài', 'đ': '(đ) Lãi tiền vay', e: '(e) Chi phí khác' }
    const chiPhiTheoNhom: Record<string, { label: string; soTien: number }> = {}
    for (const [k, v] of Object.entries(nhomLabels)) chiPhiTheoNhom[k] = { label: v, soTien: 0 }
    for (const r of rows) { if (r.nhom && chiPhiTheoNhom[r.nhom]) chiPhiTheoNhom[r.nhom].soTien += r.chiPhi }
    const chenhLech = tongDoanhThu - tongChiPhi
    return { rows, summary: { tongDoanhThu, tongChiPhi, tongLoiNhuan: chenhLech, chenhLech, chiPhiTheoNhom } }
}

function soatS2c() {
    const R = taoNgauNhien(20261112)
    const loaiCP = ['', 'a', 'b', 'c', 'd', 'đ', 'e', 'luong', 'Tiền điện', 'vay ngân hàng', 'ship', 'xyz', 'purchase', 'BHXH', 'thuê mặt bằng']
    let khop = 0
    for (let lan = 0; lan < 300; lan++) {
        const txs = Array.from({ length: R.nguyen(0, 40) }, (_, i) => ({
            id: 't' + i,
            receiptNumber: R.so() < 0.05 ? null : `HD${R.nguyen(1, 99999)}`,
            customerName: R.so() < 0.4 ? null : R.chon(['Khách lẻ', 'Nguyễn Văn A', '']),
            transactionDate: R.so() < 0.2 ? null : new Date(Date.UTC(2026, R.nguyen(0, 11), R.nguyen(1, 28), R.nguyen(0, 23))),
            createdAt: new Date(Date.UTC(2026, R.nguyen(0, 11), R.nguyen(1, 28), R.nguyen(0, 23))),
            subtotal: R.so() < 0.05 ? null : R.nguyen(0, 5_000_000) + R.chon([0, 0.5, 0.25]),
            discount: R.so() < 0.5 ? 0 : R.nguyen(0, 200_000),
            items: Array.from({ length: R.nguyen(0, 4) }, () => ({
                quantity: R.so() < 0.05 ? null : R.nguyen(0, 12),
                product: R.so() < 0.1 ? null : { costPrice: R.so() < 0.1 ? 0 : R.nguyen(1, 900_000) + R.chon([0, 0.1, 0.33]) },
            })),
        }))
        const exps = Array.from({ length: R.nguyen(0, 12) }, (_, i) => ({
            id: 'exp_' + R.nguyen(100000, 999999) + i,
            category: R.chon(loaiCP),
            description: R.chon(['', '[HD-001] Tiền điện tháng 1', 'Mua văn phòng phẩm', '[UNC 22] ', '[X]  nội dung', null as any]),
            amount: R.so() < 0.05 ? null : R.nguyen(1, 3_000_000),
            date: new Date(Date.UTC(2026, R.nguyen(0, 11), R.nguyen(1, 28), R.nguyen(0, 23))),
        }))
        xepTheoNgayChungTu(txs as any)
        const cu = JSON.stringify(s2cBanCu(txs.map(t => ({ ...t })), exps))
        const moi = JSON.stringify(tinhSoS2c(txs.map(t => ({ ...t })), exps, fmtDate))
        if (cu !== moi) { ca(`S2c ngẫu nhiên lần ${lan} khớp bản cũ`, false, `${moi.slice(0, 160)} ≠ ${cu.slice(0, 160)}`); return }
        khop++
    }
    ca('S2c: 300 bộ dữ liệu ngẫu nhiên khớp bản cũ từng byte', khop === 300)

    // Ca tay: giá vốn chỉ lấy theo product.costPrice (TransactionItem không có cột giá vốn)
    const mot = tinhSoS2c([{ id: 't', receiptNumber: 'HD1', customerName: 'A', transactionDate: new Date('2026-05-02T03:00:00Z'), createdAt: null, subtotal: 1000, discount: 100, items: [{ quantity: 2, product: { costPrice: 300 } }, { quantity: 1, product: null }] }], [{ id: 'abcdef123456', category: 'luong', description: '', amount: 50, date: new Date('2026-05-03T03:00:00Z') }], fmtDate)
    ca('S2c ca tay: doanh thu 900', mot.summary.tongDoanhThu === 900)
    ca('S2c ca tay: chi phí 600 + 50', mot.summary.tongChiPhi === 650)
    ca('S2c ca tay: 3 dòng, stt 1..3', mot.rows.length === 3 && mot.rows.map((r: any) => r.stt).join() === '1,2,3')
    ca('S2c ca tay: phiếu chi không số HĐ ⇒ CP-<6 ký tự cuối id>', mot.rows[2].soChungTu === 'CP-123456')
    ca('S2c ca tay: lương vào nhóm (b)', mot.summary.chiPhiTheoNhom.b.soTien === 50 && nhomChiPhiS2c('luong').nhom === 'b')

    /* 03/12/2026 — bán theo ĐƠN VỊ ĐÓNG GÓI: giá vốn theo đơn vị gốc ⇒ nhân số lượng GỐC. Phải kêu: 1 thùng
     * 24 lon giá vốn 10đ/lon = 240đ (bản cũ ghi 10đ). Phải im: dòng cũ baseQuantity = 0 vẫn nhân quantity. */
    const thung = tinhSoS2c([{ id: 't2', receiptNumber: 'HD2', transactionDate: new Date('2026-05-02T03:00:00Z'), subtotal: 500, discount: 0, items: [{ quantity: 1, baseQuantity: 24, product: { costPrice: 10 } }, { quantity: 3, baseQuantity: 0, product: { costPrice: 5 } }] }], [], fmtDate)
    ca('S2c đơn vị đóng gói: giá vốn 24×10 + 3×5 = 255', thung.summary.tongChiPhi === 255, thung.summary.tongChiPhi)
    ca('soLuongGoc: baseQuantity > 0 thì lấy nó, = 0 thì lấy quantity', soLuongGoc({ quantity: 1, baseQuantity: 24 }) === 24 && soLuongGoc({ quantity: 3, baseQuantity: 0 }) === 3 && soLuongGoc(null) === 0)

    /* Giảm giá PHẦN TRĂM: phiếu 1.000đ giảm 10% (tổng 900) ⇒ doanh thu 900, không phải 990.
     * Phải im: giảm theo tiền (không có discountType) giữ nguyên số như cũ. */
    const pt = tinhSoS2c([{ id: 't3', receiptNumber: 'HD3', transactionDate: new Date('2026-05-02T03:00:00Z'), subtotal: 1000, discount: 10, discountType: 'percent', tax: 0, total: 900, items: [] }], [], fmtDate)
    ca('S2c giảm 10%: doanh thu 900', pt.summary.tongDoanhThu === 900, pt.summary.tongDoanhThu)
    const tien = tinhSoS2c([{ id: 't4', receiptNumber: 'HD4', transactionDate: new Date('2026-05-02T03:00:00Z'), subtotal: 1000, discount: 10.5, items: [] }], [], fmtDate)
    ca('S2c giảm theo tiền: giữ nguyên 1000 − 10,5', tien.summary.tongDoanhThu === 989.5, tien.summary.tongDoanhThu)
}

/* ── 3b. Phí sàn TMĐT là chi phí (nhóm d) — 03/12/2026 ─────────────────────────────────────
 * Phiếu ONLINE- ghi doanh thu theo giá khách trả; phí sàn bị trừ lúc sàn trả tiền nên không có phiếu chi ⇒ sổ cũ
 * bỏ quên, thu nhập phình đúng bằng phí. Phải kêu: dòng phí sàn ròng (trừ 1,5% thuế sàn). Phải im: đơn chưa quyết
 * toán (KHÔNG ước tính — chốt 06/09/2026), đơn MII, phiếu quầy. */
async function soatPhiSan() {
    const ngay = new Date('2026-05-02T03:00:00Z')
    const p = (so: string, total: number, them: any = {}) => ({ id: so, receiptNumber: so, transactionDate: ngay, subtotal: total, discount: 0, total, items: [], ...them })
    const txs = [
        p('ONLINE-SPE-A1', 200_000),                    // phí 30.000 ⇒ ròng 30.000 − 3.000 = 27.000
        p('ONLINE-TIK-B2', 100_000),                    // phí 20.000 ⇒ ròng 18.500
        p('ONLINE-SPE-C3', 150_000),                    // chưa quyết toán ⇒ không có trong Map
        p('ONLINE-MII-D4', 500_000),                    // Shopee MII: không có phí sàn, không phải "thiếu phí"
        p('HD0001', 300_000),                           // bán quầy
        p('ONLINE-SPE-E5', 200_000),                    // đơn trả, thực nhận âm: phí 350.000 > tiền phiếu ⇒ kẹp 200.000
        p('ONLINE-SPE-F6', 80_000),                     // đã quyết toán, phí thật = 0 ⇒ không dòng, KHÔNG phải thiếu
    ]
    const phi = new Map<string, QuyetToanDon>([
        ['SPE-A1', { phi: 30_000, nhan: 170_000 }], ['TIK-B2', { phi: 20_000, nhan: 80_000 }], ['SPE-E5', { phi: 350_000, nhan: -150_000 }],
        ['SPE-F6', { phi: 0, nhan: 80_000 }], ['MII-D4', { phi: 99_999, nhan: 1 }],
    ])
    const kq = tinhSoS2c(txs, [{ id: 'x1', category: 'd', description: 'Nạp ví quảng cáo Shopee', amount: 1000, date: ngay }], fmtDate, phi)
    const dongPhi = kq.rows.filter((r: any) => r.soChungTu === 'PHI-SAN')
    ca('phí sàn: MỘT dòng cho cả ngày, nhóm (d)', dongPhi.length === 1 && dongPhi[0].nhom === 'd', JSON.stringify(dongPhi))
    ca('… tiền = 27.000 + 18.500 + 200.000 (kẹp)', dongPhi[0]?.chiPhi === 245_500, String(dongPhi[0]?.chiPhi))
    ca('… diễn giải nói số đơn và đã trừ thuế sàn', /3 đơn/.test(dongPhi[0]?.dienGiai || '') && /thuế sàn/.test(dongPhi[0]?.dienGiai || ''))
    const s = kq.summary.phiSan
    ca('summary.phiSan: 5 đơn sàn (MII, phiếu quầy không tính), 1 chưa có phí', s?.soDonSan === 5 && s?.soDonChuaCoPhi === 1, JSON.stringify(s))
    ca('summary.phiSan: chi phí = dòng phí, nằm trong nhóm (d)', s?.chiPhi === 245_500 && kq.summary.chiPhiTheoNhom.d.soTien === 245_500 + 1000)
    ca('summary.phiSan: thuế trong phí = 3.000 + 1.500 + 3.000', Math.abs((s?.thueTrongPhi ?? 0) - 7_500) < 1e-6, String(s?.thueTrongPhi))
    ca('summary.phiSan: đếm phiếu chi mang tên sàn để nhắc soát trùng', s?.phieuChiMangTenSan === 1)
    ca('tổng chi phí cộng đủ phí sàn', kq.summary.tongChiPhi === 245_500 + 1000)
    ca('phải im: phí + thực nhận khớp tiền phiếu, đơn trả thực nhận âm ⇒ không dòng giảm giá', !kq.rows.some((r: any) => r.soChungTu === 'GIAM-GIA') && s?.giamGia === 0 && s?.sanBu === 0)
    const khongSan = tinhSoS2c([p('HD9', 100_000)], [], fmtDate, new Map())
    ca('phải im: không bán sàn ⇒ không dòng phí, phiSan báo 0 đơn', !khongSan.rows.some((r: any) => r.soChungTu === 'PHI-SAN') && khongSan.summary.phiSan?.soDonSan === 0)
    const hong = tinhSoS2c(txs, [], fmtDate, null)
    ca('đọc hỏng phí (null): không dòng phí, summary.phiSan = null để giao diện cảnh báo', !hong.rows.some((r: any) => r.soChungTu === 'PHI-SAN') && hong.summary.phiSan === null)
    ca('không truyền phí: không có khoá phiSan (khớp bản cũ)', !('phiSan' in tinhSoS2c(txs, [], fmtDate).summary))
    ca('maDonCuaPhieu: ONLINE-SPE-1 ⇒ SPE-1; MII, phiếu quầy, rỗng ⇒ null',
        maDonCuaPhieu('ONLINE-SPE-1') === 'SPE-1' && maDonCuaPhieu('ONLINE-MII-9') === null && maDonCuaPhieu('HD1') === null && maDonCuaPhieu('ONLINE-') === null && maDonCuaPhieu(null) === null)
    ca('phiSanRong: âm/0 ⇒ 0; trừ 1,5%; kẹp ≤ tiền phiếu', phiSanRong(-5, 100) === 0 && phiSanRong(30_000, 200_000) === 27_000 && phiSanRong(500, 100) === 100 && TY_LE_THUE_SAN_TRONG_PHI === 0.015)

    /* docPhiSanTheoMaDon: CHỈ đơn đã quyết toán, theo lô 1000, PhiSanDon chỉ cho mã còn thiếu. */
    const cau: string[] = []
    const gia = (coBang: boolean) => ({
        $queryRawUnsafe: async (sql: string, ds?: string[]) => {
            cau.push(sql)
            if (sql.includes('to_regclass')) return [{ co: coBang }]
            if (sql.includes('FROM "OnlineOrder"')) {
                if (!sql.includes('"netRevenue" <> 0') || !sql.includes('"platformFeeRate"')) throw new Error('đọc phí KHÔNG lọc đơn đã quyết toán')
                return (ds || []).filter(m => m.endsWith('1')).map(m => ({ ma: m, phi: 1000, nhan: 9000 }))
            }
            if (sql.includes('FROM "PhiSanDon"')) {
                if (!sql.includes('"netRevenue" <> 0')) throw new Error('PhiSanDon phải bỏ dòng netRevenue = 0 (chưa lấy được)')
                if ((ds || []).some(m => m.endsWith('1'))) throw new Error('hỏi PhiSanDon cả mã đã có phí')
                return (ds || []).filter(m => m.endsWith('2')).map(m => ({ ma: m, phi: 2000, nhan: 8000 }))
            }
            throw new Error('câu SQL lạ: ' + sql.slice(0, 60))
        },
    })
    const ma = Array.from({ length: 2500 }, (_, i) => `SPE-${i}`)
    const m1 = await docPhiSanTheoMaDon(gia(true), [...ma, 'SPE-1', ''])
    ca('docPhiSanTheoMaDon: OnlineOrder đọc 3 lô (2500 mã, bỏ trùng/rỗng)', cau.filter(c => c.includes('FROM "OnlineOrder"')).length === 3, String(cau.length))
    ca('… mã đuôi 1 lấy từ OnlineOrder, đuôi 2 từ PhiSanDon, còn lại KHÔNG có', m1.get('SPE-1')?.phi === 1000 && m1.get('SPE-2')?.phi === 2000 && !m1.has('SPE-3'))
    ca('… kèm tiền thực nhận (thiếu nó thì không biết shop giảm bao nhiêu)', m1.get('SPE-1')?.nhan === 9000 && m1.get('SPE-2')?.nhan === 8000)
    cau.length = 0
    const m2 = await docPhiSanTheoMaDon(gia(false), ['SPE-2', 'SPE-11'])
    ca('… cửa hàng chưa có bảng PhiSanDon: không hỏi bảng đó', !cau.some(c => c.includes('FROM "PhiSanDon"')) && m2.get('SPE-11')?.phi === 1000 && !m2.has('SPE-2'))
    cau.length = 0
    ca('… danh sách rỗng: không chạy câu nào', (await docPhiSanTheoMaDon(gia(true), [])).size === 0 && cau.length === 0)
}

/* ── 3c. Shop giảm giá trên đơn sàn là chi phí (nhóm e) — 23/12/2026 ─────────────────────────
 * Phiếu Shopee ghi giá trước giảm giá combo, phí Shopee tính trên giá sau giảm ⇒ phần giảm nằm ngoài cả hai và sổ cũ coi
 * là lãi. Phải kêu: phiếu hụt so với phí + thực nhận. Phải im: khớp, chưa quyết toán, đơn trả. Doanh thu KHÔNG đổi. */
async function soatGiamGia() {
    const n1 = new Date('2026-05-02T03:00:00Z'), n2 = new Date('2026-05-03T03:00:00Z')
    const p = (so: string, total: number, ngay: Date, giaVon = 0) => ({ id: so, receiptNumber: so, transactionDate: ngay, subtotal: total, discount: 0, total, items: giaVon ? [{ quantity: 1, product: { costPrice: giaVon } }] : [] })
    const bang = (a: { phi: number; giam: number; thue: number; bu: number }, phi: number, giam: number, thue: number, bu: number) =>
        [a.phi - phi, a.giam - giam, a.thue - thue, a.bu - bu].every(x => Math.abs(x) < 1e-6)

    ca('combo: phiếu 400.000, giá sau giảm 300.000 (phí 60.000, nhận 240.000) ⇒ giảm 100.000, phí 54.000, thuế 6.000', bang(tachTienSanGiu(400_000, { phi: 60_000, nhan: 240_000 }), 54_000, 100_000, 6_000, 0))
    ca('khớp đủ: giảm = 0', bang(tachTienSanGiu(200_000, { phi: 30_000, nhan: 170_000 }), 27_000, 0, 3_000, 0))
    ca('sàn bù giá 20.000 (phiếu ghi giá khách trả) ⇒ bớt vào phí, không thành giảm giá', bang(tachTienSanGiu(100_000, { phi: 30_000, nhan: 90_000 }), 8_500, 0, 1_500, 20_000))
    ca('sàn bù nhiều hơn phí ⇒ phí âm (ghi giảm chi phí), không kẹp về 0', bang(tachTienSanGiu(50_000, { phi: 5_000, nhan: 60_000 }), -10_750, 0, 750, 15_000))
    ca('sàn báo phí 0 mà trả thiếu 25.000 ⇒ tính vào phí sàn, KHÔNG gọi là giảm giá', bang(tachTienSanGiu(100_000, { phi: 0, nhan: 75_000 }), 23_500, 0, 1_500, 0))
    ca('đơn trả (thực nhận âm) ⇒ không giảm giá, phí kẹp ≤ tiền phiếu', bang(tachTienSanGiu(200_000, { phi: 350_000, nhan: -150_000 }), 200_000, 0, 3_000, 0) && bang(tachTienSanGiu(200_000, { phi: 20_000, nhan: -5_000 }), 17_000, 0, 3_000, 0))
    let lech = 0
    for (let tien = 0; tien <= 300_000; tien += 37_000) for (let phi = 0; phi <= 90_000; phi += 11_000) for (let nhan = 1_000; nhan <= 330_000; nhan += 41_000) {
        const x = tachTienSanGiu(tien, { phi, nhan })
        if (Math.abs(tien - x.phi - x.giam - x.thue - nhan) > 1e-6 || x.giam < 0 || x.thue < 0 || x.thue > tien * TY_LE_THUE_SAN_TRONG_PHI + 1e-6) lech++
    }
    ca('thực nhận dương: tiền phiếu = phí + giảm + thuế sàn + thực nhận, mọi tổ hợp', lech === 0, String(lech))

    const txs = [p('ONLINE-SPE-1', 400_000, n1, 150_000), p('ONLINE-SPE-2', 250_000, n1), p('ONLINE-TIK-3', 100_000, n1), p('ONLINE-SPE-4', 90_000, n1), p('ONLINE-SPE-5', 500_000, n2), p('HD1', 70_000, n2)]
    const qt = new Map<string, QuyetToanDon>([
        ['SPE-1', { phi: 60_000, nhan: 240_000 }],      // giảm 100.000
        ['SPE-2', { phi: 40_000, nhan: 180_000 }],      // giảm 30.000
        ['TIK-3', { phi: 30_000, nhan: 90_000 }],       // sàn bù 20.000
        ['SPE-5', { phi: 100_000, nhan: 350_000 }],     // giảm 50.000 — SPE-4 chưa quyết toán
    ])
    const kq = tinhSoS2c(txs, [], fmtDate, qt), khong = tinhSoS2c(txs, [], fmtDate)
    const giam = kq.rows.filter((r: any) => r.soChungTu === 'GIAM-GIA')
    ca('giảm giá: MỘT dòng mỗi ngày, nhóm (e), 130.000 và 50.000', giam.length === 2 && giam.every((r: any) => r.nhom === 'e' && r.doanhThu === 0) && giam[0].chiPhi === 130_000 && giam[1].chiPhi === 50_000, JSON.stringify(giam))
    ca('… nói rõ số đơn', /2 đơn sàn/.test(giam[0]?.dienGiai || '') && /1 đơn sàn/.test(giam[1]?.dienGiai || ''))
    ca('… summary: 180.000 của 3 đơn, nằm trong nhóm (e) và tổng chi phí', kq.summary.phiSan?.giamGia === 180_000 && kq.summary.phiSan?.soDonGiamGia === 3 && kq.summary.chiPhiTheoNhom.e.soTien === 180_000)
    ca('… dòng phí sàn nói phần sàn bù giá đã bớt', /đã bớt 20\.000đ sàn bù giá/.test(kq.rows.find((r: any) => r.soChungTu === 'PHI-SAN')?.dienGiai || '') && kq.summary.phiSan?.sanBu === 20_000)
    ca('doanh thu và số phiếu GIỮ NGUYÊN', kq.summary.tongDoanhThu === khong.summary.tongDoanhThu && kq.rows.filter((r: any) => r.doanhThu > 0).length === txs.length)
    const nhan = 240_000 + 180_000 + 90_000 + 350_000, thue = (400_000 + 250_000 + 100_000 + 500_000) * TY_LE_THUE_SAN_TRONG_PHI
    ca('lãi sổ = tiền sàn trả + thuế sàn giữ hộ + phiếu chưa quyết toán + bán quầy − giá vốn', Math.abs(kq.summary.chenhLech - (nhan + thue + 90_000 + 70_000 - 150_000)) < 1e-6, String(kq.summary.chenhLech))
    const buLon = tinhSoS2c([p('ONLINE-TIK-9', 50_000, n1)], [], fmtDate, new Map([['TIK-9', { phi: 5_000, nhan: 60_000 }]]))
    ca('ngày sàn bù nhiều hơn phí: dòng phí âm vẫn vào sổ, tổng đúng', buLon.rows.some((r: any) => r.soChungTu === 'PHI-SAN' && r.chiPhi === -10_750) && buLon.summary.tongChiPhi === -10_750)
    ca('đọc hỏng (null): không dòng giảm giá nào', !tinhSoS2c(txs, [], fmtDate, null).rows.some((r: any) => r.soChungTu === 'GIAM-GIA'))

    /* phiSanKy (SQL) — cùng luật; phí và thực nhận phải lấy từ CÙNG một nguồn cho mỗi đơn. */
    let sql = ''
    const ky = await phiSanKy({ $queryRawUnsafe: async (s: string) => { if (s.includes('to_regclass')) return [{ co: true }]; sql = s; return [{ so: 9, thieu: 2, gop: 100, giam: 40, rong: 60 }] } }, n1, n2)
    ca('phiSanKy trả riêng phần giảm giá', ky.giamGia === 40 && ky.phiRong === 60 && ky.phiGop === 100 && ky.soDon === 9 && ky.soDonChuaCoPhi === 2, JSON.stringify(ky))
    const chon = [...sql.matchAll(/CASE WHEN ([\s\S]*?) THEN o\."(\w+)" ELSE f\."(\w+)" END/g)].map(m => [m[1], m[2], m[3]])
    ca('… phí và thực nhận chọn OnlineOrder/PhiSanDon theo CÙNG điều kiện', chon.length === 2 && chon[0][0] === chon[1][0] && chon[0][1] === 'platformFee' && chon[0][2] === 'platformFee' && chon[1][1] === 'netRevenue' && chon[1][2] === 'netRevenue', JSON.stringify(chon.map(c => c.slice(1))))
    ca('… giảm giá chỉ khi thực nhận dương VÀ sàn có báo phí', /WHEN nhan > 0 AND phi > 0 THEN GREATEST\(tien - nhan - phi, 0\) ELSE 0 END AS giam/.test(sql))
}

/* ── 3d. Khách trả hàng trên sổ S2c và phí sàn — 31/12/2026 ─────────────────────────────────
 * Ghi giảm ở ngày trả, giá vốn giảm ở ngày hàng vào lại kho; đơn sàn hoàn một phần thì phần hoàn KHÔNG được thành «shop giảm giá». */
async function soatHangTra() {
    const luc = (ngay: string) => new Date(`2026-${ngay}T03:00:00Z`), [tu, den] = [new Date('2026-05-01T00:00:00+07:00'), new Date('2026-05-31T23:59:59.999+07:00')]
    const ct = (ma: string, soBan: string) => ({ ma, idBan: `id-${soBan}`, soBan, khach: soBan === 'HD1' ? 'Cô B' : null })
    const mon = (ma: string, soBan: string, ngay: string, giaVon: number) => ({ ...ct(ma, soBan), luc: luc(ngay), productId: 'sp', tien: 0, soLuong: 0, nhapLai: giaVon ? 1 : 0, giaVon })
    const tra: HangTraTrongKy = {
        phieu: [
            { ...ct('RT-1', 'HD1'), luc: luc('05-10'), tien: 110_000, vat: 10_000 },
            { ...ct('RTN-SH-1', 'ONLINE-SPE-1'), luc: luc('06-05'), tien: 80_000, vat: 0 },    // bán tháng 5, hoàn tháng 6
        ],
        mon: [mon('RT-1', 'HD1', '05-12', 40_000), mon('RT-1', 'HD1', '05-12', 5_000), mon('RT-0', 'HD0', '05-02', 7_000), mon('RT-2', 'HD2', '05-20', 0), mon('RTN-SH-1', 'ONLINE-SPE-1', '06-05', 30_000)],
    }
    const dong = dongGiamSoS2c(tra, tu, den, fmtDate)
    ca('hàng trả tháng 5: 1 dòng doanh thu chưa thuế, giá vốn gộp theo phiếu trả, kể cả hàng của phiếu trả lập tháng trước; hàng hỏng không giảm giá vốn', JSON.stringify(dong.map(d => [d.ma, d.doanhThu, d.giaVon])) === JSON.stringify([['RT-1', 100_000, 0], ['RT-1', 0, 45_000], ['RT-0', 0, 7_000]]), JSON.stringify(dong))
    const san = congHangTra(tra, tu, new Date('2026-06-30T23:59:59+07:00'))
    ca('cộng hàng trả: tiền, thuế, phần đơn sàn, giá vốn', san.tien === 190_000 && san.vat === 10_000 && san.san === 80_000 && san.giaVon === 82_000 && congHangTra(tra, tu, den).tien === 110_000, JSON.stringify(san))

    const p = (so: string, total: number, ngay: string, giaVon: number) => ({ id: so, receiptNumber: so, transactionDate: luc(ngay), subtotal: total, discount: 0, total, items: [{ quantity: 1, product: { costPrice: giaVon } }] })
    const txs = [p('HD1', 500_000, '05-03', 200_000), p('ONLINE-SPE-1', 200_000, '05-04', 60_000)]
    const phi = new Map<string, QuyetToanDon>([['SPE-1', { phi: 20_000, nhan: 100_000 }]])       // 200.000 − hoàn 80.000 − phí 20.000 = thực nhận 100.000
    const co = tinhSoS2c(txs, [], fmtDate, phi, { dong, daTra: hangTraDonSan(tra) }), khong = tinhSoS2c(txs, [], fmtDate, phi)
    ca('sổ S2c: doanh thu giảm đúng phần khách trả trong kỳ, số phiếu bán giữ nguyên', khong.summary.tongDoanhThu - co.summary.tongDoanhThu === 100_000 && co.rows.filter((r: any) => r.doanhThu > 0).length === 2, String(co.summary.tongDoanhThu))
    ca('… mỗi dòng ghi giảm mang mã phiếu trả và tên khách, giá vốn ở nhóm (a)', co.rows.some((r: any) => r.soChungTu === 'RT-1' && r.doanhThu === -100_000 && /Cô B/.test(r.dienGiai)) && co.rows.some((r: any) => r.soChungTu === 'RT-1' && r.chiPhi === -45_000 && r.nhom === 'a'))
    ca('… đơn sàn hoàn 80.000 ở tháng sau: không thành shop giảm giá', khong.summary.phiSan?.giamGia === 80_000 && co.summary.phiSan?.giamGia === 0, JSON.stringify(co.summary.phiSan))
    const chiPhi = 200_000 + 60_000 - 45_000 - 7_000 + co.summary.phiSan!.chiPhi
    ca('… tổng chi phí và chênh lệch theo đúng các dòng', Math.abs(co.summary.tongChiPhi - chiPhi) < 1e-6 && Math.abs(co.summary.chenhLech - (600_000 - chiPhi)) < 1e-6, JSON.stringify(co.summary))

    let sql = '', thamSo: any[] = []
    const kho = { $queryRawUnsafe: async (s: string, ...ts: any[]) => { if (s.includes('to_regclass')) return [{ co: true }]; sql = s; thamSo = ts; return [{}] } }
    await phiSanKy(kho, tu, den, hangTraDonSan(tra))
    ca('phiSanKy: trừ tiền đã hoàn của từng phiếu trước khi chia phí và giảm giá, tính cả phiếu khách trả hết', JSON.stringify(thamSo.slice(2)) === JSON.stringify([['ONLINE-SPE-1'], [80_000]])
        && /COALESCE\(t\.total, 0\) - COALESCE\(tr\.tien, 0\)/.test(sql) && /unnest\(\$3::text\[\], \$4::float8\[\]\) AS tr\(so, tien\) ON tr\.so = t\."receiptNumber"/.test(sql) && /IN \('completed','partial','returned'\)/.test(sql), JSON.stringify(thamSo))
    await phiSanKy(kho, tu, den)
    ca('… không có hàng trả ⇒ hai mảng rỗng', JSON.stringify(thamSo.slice(2)) === '[[],[]]', JSON.stringify(thamSo))
}

/* ── 4. Cột trong CHON_* có thật trong schema-store.prisma, không quan hệ nào xin nguyên hàng ── */
function docSchema(): Record<string, Record<string, string>> {
    const src = fs.readFileSync(path.join(GOC, 'prisma/schema-store.prisma'), 'utf8')
    const mo: Record<string, Record<string, string>> = {}
    const re = /^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm
    let m: RegExpExecArray | null
    while ((m = re.exec(src))) {
        const truong: Record<string, string> = {}
        for (const dong of m[2].split('\n')) {
            const t = dong.replace(/\/\/.*$/, '').trim()
            const k = /^(\w+)\s+([\w\[\]?]+)/.exec(t)
            if (k && !t.startsWith('@@')) truong[k[1]] = k[2].replace(/[\[\]?]/g, '')
        }
        mo[m[1]] = truong
    }
    return mo
}

function soatCot() {
    const mo = docSchema()
    ca('đọc được schema Transaction/TransactionItem/Product/ImportReceiptItem', !!(mo.Transaction && mo.TransactionItem && mo.Product && mo.ImportReceiptItem))
    const di = (ten: string, model: string, chon: Record<string, any>) => {
        for (const [k, v] of Object.entries(chon)) {
            const kieu = mo[model]?.[k]
            if (!kieu) { ca(`${ten}: cột ${model}.${k} có thật`, false, 'không có trong schema-store.prisma'); continue }
            ca(`${ten}: cột ${model}.${k} có thật`, true)
            const laQuanHe = !!mo[kieu]
            if (laQuanHe) {
                const dungHep = v && typeof v === 'object' && v.select && typeof v.select === 'object'
                ca(`${ten}: quan hệ ${model}.${k} chỉ xin cột hẹp (select)`, !!dungHep, `đang là ${JSON.stringify(v)}`)
                if (dungHep) di(ten, kieu, v.select)
            } else {
                ca(`${ten}: ${model}.${k} = true`, v === true, JSON.stringify(v))
            }
        }
    }
    di('CHON_PHIEU_S2C', 'Transaction', CHON_PHIEU_S2C)
    di('CHON_PHIEU_S2D', 'Transaction', CHON_PHIEU_S2D)
    di('CHON_PHIEU_TON', 'Transaction', CHON_PHIEU_TON)
    di('CHON_HANG_DONG_NHAP', 'ImportReceiptItem', { product: CHON_HANG_DONG_NHAP })
    // S2c cần đúng các cột route dùng
    for (const k of ['receiptNumber', 'customerName', 'transactionDate', 'createdAt', 'subtotal', 'discount', 'items']) ca(`CHON_PHIEU_S2C có ${k}`, k in CHON_PHIEU_S2C)
    for (const k of ['receiptNumber', 'customerName', 'transactionDate', 'createdAt', 'vatInvoiceNumber', 'items']) ca(`CHON_PHIEU_S2D có ${k}`, k in CHON_PHIEU_S2D)
}

/* ── 5. Ba route sổ không còn kéo nguyên hàng / đọc phiếu bán một lượt ─────────────────── */
function soatRoute() {
    const src = fs.readFileSync(path.join(GOC, 'src/routes/tax.ts'), 'utf8')
    /** Thân route, BỎ chú thích (chú thích được phép nhắc `product: true` để giải thích vì sao bỏ). */
    const than = (duong: string) => {
        const i = src.indexOf(`router.get('${duong}'`)
        if (i < 0) return ''
        const j = src.indexOf('\nrouter.', i + 10)
        return src.slice(i, j < 0 ? undefined : j).replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    }
    for (const duong of ['/hkd/s2', '/hkd/s2-summary', '/hkd/s3']) {
        const t = than(duong)
        ca(`${duong}: tìm thấy route`, t.length > 100)
        ca(`${duong}: không còn \`product: true\``, !/product\s*:\s*true/.test(t))
        ca(`${duong}: phiếu bán đọc qua docTheoLo`, /docTheoLo\(\s*p\.transaction/.test(t))
        ca(`${duong}: không còn p.transaction.findMany( một lượt`, !/p\.transaction\.findMany\(/.test(t))
        ca(`${duong}: không Promise.all (pool 1 kết nối)`, !/Promise\.all\(/.test(t))
    }
    ca('tờ khai 01/CNKD: chi phí cộng CẢ phí sàn lẫn phần shop giảm giá, và nói ra trong lời giải thích',
        /chiPhiKy: cp \? cp\.giaVon \+ cp\.chiPhi \+ cp\.phiSan\.phiRong \+ cp\.phiSan\.giamGia : 0/.test(src) && /shop giảm giá trên đơn sàn \$\{vnd\(cp\.phiSan\.giamGia/.test(src))
    ca('/hkd/s3: dùng tinhSoS2c', /tinhSoS2c\(/.test(than('/hkd/s3')))
    ca('/hkd/s3: đọc phí sàn và truyền vào tinhSoS2c, kèm hàng khách trả', /docPhiSanTheoMaDon\(/.test(than('/hkd/s3')) && /tinhSoS2c\([^)]*phiSan, \{ dong: dongGiamSoS2c\([^)]*\), daTra: hangTraDonSan\(/.test(than('/hkd/s3')))

    /* Tờ khai, xét ngưỡng, danh sách hoá đơn chọn để khai, sổ quỹ, sổ kho: KHÔNG cắt kỳ chứng từ theo NGÀY TẠO
     * (lịch sử nhập một lần có createdAt = lúc nhập ⇒ quý nhập dữ liệu phình, quý bán thật teo). */
    const boChuThich = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    const thanHam = (ten: string) => {
        const i = src.indexOf(`async function ${ten}(`)
        if (i < 0) return ''
        const het = ['\nasync function ', '\nfunction ', '\nrouter.'].map(m => src.indexOf(m, i + 10)).filter(x => x > 0)
        return boChuThich(src.slice(i, het.length ? Math.min(...het) : undefined))
    }
    /** Lọc thẳng theo ngày tạo — trừ nhánh «không có ngày bán ⇒ ngày tạo» của chính mẫu ngày chứng từ. */
    const locTheoNgayTao = (t: string) => /(?<!transactionDate\s*:\s*null\s*,\s*)createdAt\s*:\s*\{\s*(gte|lte|lt)\b/.test(t) || /t\."createdAt" >= \$1/.test(t)
    // tongPhieuBan (lib/doanhThuThue) là câu tổng phiếu bán chung của mọi phần thuế: ngày bán, gồm phiếu khách trả hết
    const dt = boChuThich(fs.readFileSync(path.join(GOC, 'src/lib/doanhThuThue.ts'), 'utf8'))
    ca('tongPhieuBan: cắt kỳ theo ngày chứng từ, gồm phiếu khách trả hết', /WHERE t\.status IN \$\{SQL_PHIEU_CO_DOANH_THU\} AND \$\{sqlNgayChungTuTrongKy\('t'\)\}/.test(dt) && /SQL_PHIEU_CO_DOANH_THU = `\('completed','partial','returned'\)`/.test(dt))
    for (const ten of ['doanhThuLuyKeNam', 'chiPhiHkdKy', 'thueCnkdCuaKy', 'calculate01GTGT']) {
        const t = thanHam(ten)
        ca(`${ten}: tìm thấy`, t.length > 50)
        ca(`${ten}: cắt kỳ theo ngày chứng từ, không theo ngày tạo`, !locTheoNgayTao(t) && /theoNgayChungTu\(|sqlNgayChungTuTrongKy\(|tongPhieuBan\(/.test(t))
        ca(`${ten}: trừ hàng khách trả`, /congHangTra\(|xepTheoHoaDon\(/.test(t))
    }
    ca('chiPhiHkdKy: giá vốn theo đơn vị gốc + phí sàn', /baseQuantity/.test(thanHam('chiPhiHkdKy')) && /phiSanKy\(/.test(thanHam('chiPhiHkdKy')))
    for (const duong of ['/revenue-check', '/invoices', '/summary', '/hkd/s2', '/hkd/s2-summary', '/hkd/s6']) {
        const t = than(duong)
        ca(`${duong}: tìm thấy route`, t.length > 100)
        ca(`${duong}: không cắt kỳ theo ngày tạo`, !locTheoNgayTao(t))
    }
    ca('/invoices: nhận kỳ quý (bản cũ trả cả năm cho tờ khai quý)', /req\.query\.quarter/.test(than('/invoices')))
    ca('/hkd/s2-summary: phiếu nhập CHỈ lấy phiếu đã nhập xong (bỏ nháp, huỷ)',
        (than('/hkd/s2-summary').match(/importReceipt\.findMany\(\{ where: \{ status: 'completed'/g) || []).length === 2)
    const khai = (() => {
        const i = src.indexOf("router.post('/declarations'")
        if (i < 0) return ''
        const j = src.indexOf('\nrouter.', i + 10)
        return boChuThich(src.slice(i, j < 0 ? undefined : j))
    })()
    ca('POST /declarations: tìm thấy route', khai.length > 100)
    ca('POST /declarations: không cắt kỳ phiếu bán theo ngày tạo', !locTheoNgayTao(khai))
    ca('POST /declarations: hoá đơn chọn ngoài kỳ ⇒ dừng 400, không lặng lẽ khai', /ngoaiKy/.test(khai) && /status\(400\)/.test(khai))
}

/* ── 6. Kỳ theo NGÀY CHỨNG TỪ (theoNgayChungTu / sqlNgayChungTuTrongKy) ──────────────── */
function soatNgayChungTu() {
    /** Áp `where` kiểu Prisma lên một bản ghi — đủ cho { OR: [{ truong: { gte, lte, lt } | null }, …] }. */
    const khop = (r: any, dk: any): boolean => {
        if (dk.OR) return dk.OR.some((x: any) => khop(r, x))
        return Object.entries(dk).every(([k, v]: [string, any]) => {
            const x = r[k]
            if (v === null) return x === null || x === undefined
            if (x === null || x === undefined) return false
            const t = new Date(x).getTime()
            return (v.gte === undefined || t >= v.gte.getTime()) && (v.lte === undefined || t <= v.lte.getTime())
                && (v.lt === undefined || t < v.lt.getTime())
        })
    }
    const Q1 = theoNgayChungTu({ gte: new Date('2026-01-01T00:00:00+07:00'), lte: new Date('2026-03-31T23:59:59.999+07:00') })
    const Q2 = theoNgayChungTu({ gte: new Date('2026-04-01T00:00:00+07:00'), lte: new Date('2026-06-30T23:59:59.999+07:00') })
    const Q3 = theoNgayChungTu({ gte: new Date('2026-07-01T00:00:00+07:00'), lte: new Date('2026-09-30T23:59:59.999+07:00') })
    /* Phiếu bán 15/03 nhưng nhập vào máy 10/07 (lịch sử từ phần mềm cũ) */
    const nhapLichSu = { transactionDate: new Date('2026-03-15T10:00:00+07:00'), createdAt: new Date('2026-07-10T09:00:00+07:00') }
    const khongNgayBan = { transactionDate: null, createdAt: new Date('2026-07-10T09:00:00+07:00') }
    const sat = { transactionDate: new Date('2026-06-30T23:30:00+07:00'), createdAt: new Date('2026-07-01T08:00:00+07:00') }
    ca('phiếu bán 15/03 nhập máy 10/07 ⇒ thuộc quý 1', khop(nhapLichSu, Q1))
    ca('… và KHÔNG thuộc quý 3 (cắt theo ngày tạo đếm nó vào quý 3)', !khop(nhapLichSu, Q3))
    ca('phiếu không có ngày bán ⇒ theo ngày tạo (quý 3, không quý 1)', khop(khongNgayBan, Q3) && !khop(khongNgayBan, Q1))
    ca('bán 23:30 ngày 30/06 (giờ VN) ⇒ quý 2, không quý 3', khop(sat, Q2) && !khop(sat, Q3))
    const dauKy = theoNgayChungTu({ lt: new Date('2026-07-01T00:00:00+07:00') })
    ca('tồn đầu kỳ tháng 7 (lt): có phiếu bán tháng 3 nhập tháng 7, không có phiếu chỉ có ngày tạo tháng 7',
        khop(nhapLichSu, dauKy) && !khop(khongNgayBan, dauKy))
    const sql = sqlNgayChungTuTrongKy('t')
    ca('bản SQL: ngày bán trong kỳ, HOẶC không có ngày bán và ngày tạo trong kỳ',
        sql.includes('t."transactionDate" >= $1') && sql.includes('t."transactionDate" <= $2')
        && sql.includes('t."transactionDate" IS NULL') && sql.includes('t."createdAt" >= $1') && sql.includes('t."createdAt" <= $2'))
    ca('bản SQL đổi được bí danh bảng', sqlNgayChungTuTrongKy('x').includes('x."transactionDate"') && !sqlNgayChungTuTrongKy('x').includes('t."'))
}

async function main() {
    await soatDocTheoLo()
    soatXep()
    soatS2c()
    await soatPhiSan()
    await soatGiamGia()
    await soatHangTra()
    soatCot()
    soatRoute()
    soatNgayChungTu()
    console.log(`check-so-hkd: ${dat} đạt, ${hong} hỏng`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error('check-so-hkd LỖI:', e); process.exit(1) })
