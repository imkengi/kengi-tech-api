/**
 * Bộ soát KÍCH THƯỚC + CÂN NẶNG GÓI HÀNG TikTok (08/12/2026) — npx tsx scripts/check-kich-thuoc-goi-tiktok.ts
 *
 * Lõi: src/lib/kichThuocGoiTikTok.ts + TikTokService.suaKichThuocGoi. Canh:
 *   A. Cân quy đổi / cân tính phí đúng luật TikTok VN đọc 08/12/2026 (D×R×C/6000, số lớn hơn, làm tròn LÊN 0,5 kg, tối thiểu
 *      0,5 kg) — gồm ví dụ trên trang Seller University và các ca ĐÚNG bậc (1,5 kg không được nhảy lên 2 kg).
 *   B. Chuỗi kg gửi TikTok (≤ 3 số lẻ, không số 0 thừa).
 *   C. Kiểm số nhập: cm nguyên dương, gam nguyên dương, chặn gõ nhầm đơn vị; KHÔNG tự làm tròn.
 *   D. Thân partial_edit ĐÚNG hai khoá — không bao giờ skus[] (TikTok xoá phân loại vắng mặt).
 *   E. Đọc số đang khai từ product detail (đơn vị, phân loại có số riêng, lý do từ chối duyệt).
 *   F. Lõi ghi: chạy thử KHÔNG gọi TikTok; gửi thật đúng thân, lỗi TikTok nguyên văn + gợi ý; số sai ⇒ từ chối cả lượt;
 *      token làm mới hỏng ⇒ không ghi; mỗi gian mở dịch vụ MỘT lần; AuditLog chỉ cho dòng thành công.
 *   G. TikTokService.suaKichThuocGoi chặn thân lạ trước khi gọi mạng; gọi đúng đường partial_edit.
 *   H. Lõi đọc: số đang khai + lần Kengi gửi gần nhất; sản phẩm không phải TikTok bị từ chối; đọc sàn hỏng ⇒ 502 nguyên văn.
 *   I. Nối dây: hai route + quyền.
 * Không DB, không mạng.
 */
import fs from 'fs'
import path from 'path'
import {
    tinhCan, chuoiKg, kiemKichThuoc, thanPartialEdit, docKichThuocTuChiTiet, suaKichThuocGoi, docKichThuocGoi,
    LOAI_NHAT_KY, TOI_DA_MOT_LUOT, loiDeHieu,
} from '../src/lib/kichThuocGoiTikTok'
import { TikTokService } from '../src/services/platforms/tiktok'

let soCa = 0
let loi = 0
function ca(ten: string, dung: boolean, chiTiet?: any) {
    soCa++
    if (dung) return
    loi++
    console.log(`✗ ${ten}${chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const bang = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b)

// ─── A. cân quy đổi / cân tính phí ─────────────────────────────────────────────
function soatCan() {
    // ví dụ trên trang "Cách tính trọng lượng tính phí": 4,5 kg, 30×20×10 ⇒ thể tích 1 kg, tính phí 4,5 kg
    let c = tinhCan({ dai: 30, rong: 20, cao: 10, canNangGram: 4500 })
    ca('A1 ví dụ TikTok 4,5 kg / 30×20×10', c.canQuyDoiKg === 1 && c.canTinhPhiKg === 4.5 && !c.theoQuyDoi, c)
    // hàng nhẹ cồng kềnh: 1,5 kg, 50×50×75 ⇒ 31,25 kg ⇒ tính phí 31,5 kg theo thể tích
    c = tinhCan({ dai: 50, rong: 50, cao: 75, canNangGram: 1500 })
    ca('A2 cồng kềnh 50×50×75', c.canQuyDoiKg === 31.25 && c.canTinhPhiKg === 31.5 && c.theoQuyDoi, c)
    // tối thiểu 0,5 kg
    c = tinhCan({ dai: 10, rong: 20, cao: 10, canNangGram: 200 })
    ca('A3 tối thiểu 0,5 kg', c.canTinhPhiKg === 0.5 && Math.abs(c.canQuyDoiKg - 0.333) < 1e-9 && !c.theoQuyDoi, c)
    c = tinhCan({ dai: 1, rong: 1, cao: 1, canNangGram: 1 })
    ca('A4 1 g ⇒ 0,5 kg', c.canTinhPhiKg === 0.5 && !c.theoQuyDoi, c)
    // làm tròn LÊN
    c = tinhCan({ dai: 10, rong: 10, cao: 10, canNangGram: 501 })
    ca('A5 501 g ⇒ 1 kg', c.canTinhPhiKg === 1 && !c.theoQuyDoi, c)
    // đúng bậc: 30×30×10 = 9.000 cm³ = 1,5 kg; 1.500 g ⇒ 1,5 kg (không nhảy 2 kg)
    c = tinhCan({ dai: 30, rong: 30, cao: 10, canNangGram: 1500 })
    ca('A6 đúng bậc 1,5 kg không nhảy bậc', c.canQuyDoiKg === 1.5 && c.canTinhPhiKg === 1.5 && !c.theoQuyDoi, c)
    // thể tích vừa quá bậc 1 cm³: 9.001 cm³ ⇒ 2 kg theo thể tích
    c = tinhCan({ dai: 9001, rong: 1, cao: 1, canNangGram: 100 })
    ca('A7 9.001 cm³ ⇒ 2 kg', c.canTinhPhiKg === 2 && c.theoQuyDoi, c)
    // hai bên cùng bậc ⇒ không nói "theo quy đổi"
    c = tinhCan({ dai: 30, rong: 30, cao: 20, canNangGram: 2999 })
    ca('A8 cùng bậc 3 kg', c.canQuyDoiKg === 3 && c.canTinhPhiKg === 3 && !c.theoQuyDoi, c)
    c = tinhCan({ dai: 40, rong: 30, cao: 20, canNangGram: 800 })
    ca('A9 40×30×20 / 800 g ⇒ 4 kg theo thể tích', c.canQuyDoiKg === 4 && c.canTinhPhiKg === 4 && c.theoQuyDoi, c)
    // quét: mọi D×R×C ≤ 60 bước 7, mọi cân 1..6000 bước 37 — tính phí là bội 0,5, ≥ cả hai số, cách số lớn hơn < 0,5 kg
    let sai: any = null
    for (let d = 1; d <= 60 && !sai; d += 7) for (let r = 1; r <= 60 && !sai; r += 7) for (let h = 1; h <= 60 && !sai; h += 7)
        for (let g = 1; g <= 6000 && !sai; g += 37) {
            const k = tinhCan({ dai: d, rong: r, cao: h, canNangGram: g })
            const lon = Math.max((d * r * h) / 6000, g / 1000, 0.5)
            const boi = Math.abs(k.canTinhPhiKg * 2 - Math.round(k.canTinhPhiKg * 2)) < 1e-12
            if (!boi || k.canTinhPhiKg < lon - 1e-9 || k.canTinhPhiKg - lon >= 0.5 - 1e-12) sai = { d, r, h, g, k }
        }
    ca('A10 quét: bội 0,5, không thấp hơn số lớn, không dư một bậc', !sai, sai)
}

// ─── B. chuỗi kg ────────────────────────────────────────────────────────────────
function soatChuoiKg() {
    const ds: Array<[number, string]> = [[250, '0.25'], [1000, '1'], [1234, '1.234'], [5, '0.005'], [10000, '10'], [1050, '1.05'], [999, '0.999']]
    for (const [g, s] of ds) ca(`B ${g} g ⇒ "${s}"`, chuoiKg(g) === s, chuoiKg(g))
}

// ─── C. kiểm số nhập ─────────────────────────────────────────────────────────────
function soatKiem() {
    const ok = kiemKichThuoc({ dai: 30, rong: '20', cao: 10, canNangGram: '250' })
    ca('C1 hợp lệ (chuỗi số nhận được)', ok.ok && bang(ok.gt, { dai: 30, rong: 20, cao: 10, canNangGram: 250 }), ok)
    const sai: Array<[any, RegExp]> = [
        [{ dai: 0, rong: 20, cao: 10, canNangGram: 250 }, /Dài/],
        [{ dai: -3, rong: 20, cao: 10, canNangGram: 250 }, /Dài/],
        [{ dai: 10.5, rong: 20, cao: 10, canNangGram: 250 }, /Dài.*NGUYÊN/],
        [{ dai: 'abc', rong: 20, cao: 10, canNangGram: 250 }, /Dài/],
        [{ dai: 30, cao: 10, canNangGram: 250 }, /Rộng/],
        [{ dai: 30, rong: 20, cao: 1001, canNangGram: 250 }, /Cao.*quá lớn/],
        [{ dai: 30, rong: 20, cao: 10, canNangGram: 0 }, /Cân nặng/],
        [{ dai: 30, rong: 20, cao: 10, canNangGram: 0.5 }, /Cân nặng/],
        [{ dai: 30, rong: 20, cao: 10, canNangGram: 100001 }, /quá lớn/],
        [{ dai: true, rong: 20, cao: 10, canNangGram: 250 }, /Dài/],
        [{ dai: 30, rong: 20, cao: 10 }, /Cân nặng/],
    ]
    sai.forEach(([x, re], i) => {
        const k = kiemKichThuoc(x)
        ca(`C${i + 2} từ chối ${JSON.stringify(x)}`, !k.ok && re.test((k as any).loi), k)
    })
}

// ─── D. thân partial_edit ────────────────────────────────────────────────────────
function soatThan() {
    const t = thanPartialEdit({ dai: 30, rong: 20, cao: 10, canNangGram: 250 })
    ca('D1 đúng hai khoá', bang(Object.keys(t).sort(), ['package_dimensions', 'package_weight']), Object.keys(t))
    ca('D2 kích thước chuỗi + CENTIMETER', bang(t.package_dimensions, { length: '30', width: '20', height: '10', unit: 'CENTIMETER' }), t.package_dimensions)
    ca('D3 cân KILOGRAM', bang(t.package_weight, { value: '0.25', unit: 'KILOGRAM' }), t.package_weight)
    ca('D4 không có skus', !('skus' in (t as any)) && !JSON.stringify(t).includes('sku'), t)
}

// ─── E. đọc product detail ───────────────────────────────────────────────────────
function soatDocChiTiet() {
    const d = docKichThuocTuChiTiet({
        status: 'ACTIVATE', audit: { status: 'AUDITING' },
        package_dimensions: { length: '30', width: '20', height: '10', unit: 'CENTIMETER' },
        package_weight: { value: '0.25', unit: 'KILOGRAM' },
        audit_failed_reasons: [{ reasons: ['Ảnh mờ'], suggestions: ['Đổi ảnh', 'Ảnh mờ'] }],
        skus: [{ id: '1' }, { id: '2', sku_weight: { value: '0.3', unit: 'KILOGRAM' } }, { id: '3', sku_weight: { value: '', unit: 'KILOGRAM' }, sku_dimensions: { unit: 'CENTIMETER' } }],
    })
    ca('E1 kích thước + cân', d.dai === 30 && d.rong === 20 && d.cao === 10 && d.canNangGram === 250, d)
    ca('E2 trạng thái + duyệt', d.trangThai === 'ACTIVATE' && d.duyet === 'AUDITING', d)
    ca('E3 lý do từ chối không lặp', bang(d.lyDoTuChoi, ['Ảnh mờ', 'Đổi ảnh']), d.lyDoTuChoi)
    ca('E4 phân loại có số RIÊNG thật (bỏ object chỉ có unit / value rỗng)', d.soPhanLoai === 3 && d.soPhanLoaiCoSoRieng === 1, d)
    const g = docKichThuocTuChiTiet({ package_weight: { value: '250', unit: 'GRAM' } })
    ca('E5 GRAM', g.canNangGram === 250 && g.dai === null, g)
    const r = docKichThuocTuChiTiet({})
    ca('E6 chưa khai ⇒ null, không 0', r.dai === null && r.canNangGram === null && r.soPhanLoai === 0 && r.trangThai === null, r)
    const inch = docKichThuocTuChiTiet({ package_dimensions: { length: '10', width: '5', height: '2', unit: 'INCH' }, package_weight: { value: '1', unit: 'POUND' } })
    ca('E7 INCH/POUND đổi về cm/g', inch.dai === 25.4 && inch.canNangGram === 454, inch)
}

// ─── prisma giả theo select + TikTok giả ─────────────────────────────────────────
function chon(o: any, select?: any) {
    if (!o || !select) return o
    const r: any = {}
    for (const k of Object.keys(select)) if (select[k]) r[k] = o[k]
    return r
}
function prismaGia(o: { sps: any[]; kenh: any[]; nhatKy?: any[]; nhatKyHong?: boolean }) {
    const nhatKy: any[] = o.nhatKy ? [...o.nhatKy] : []
    return {
        _nhatKy: nhatKy,
        onlineProduct: {
            findUnique: async ({ where, select }: any) => chon(o.sps.find(s => s.id === where.id) || null, select),
            findMany: async ({ where, select }: any) => o.sps.filter(s => where.id.in.includes(s.id)).map(s => chon(s, select)),
        },
        onlineChannel: { findUnique: async ({ where }: any) => o.kenh.find(k => k.id === where.id) || null },
        auditLog: {
            create: async ({ data }: any) => { if (o.nhatKyHong) throw new Error('db hỏng'); nhatKy.push({ ...data, createdAt: new Date('2026-12-08T03:00:00Z') }); return data },
            findFirst: async ({ where, select }: any) => {
                if (o.nhatKyHong) throw new Error('db hỏng')
                const ds = nhatKy.filter(n => n.action === where.action && n.entityId === where.entityId)
                return chon(ds[ds.length - 1] || null, select)
            },
        },
    }
}
function tiktokGia(o: { loiTheoMa?: Record<string, string>; loiLamMoiToken?: string | null; chiTiet?: any; docHong?: string } = {}) {
    const goi: Array<{ productId: string; than: any }> = []
    let soLanMo = 0
    const svc: any = {
        loiLamMoiToken: o.loiLamMoiToken ?? null,
        suaKichThuocGoi: async (productId: string, than: any) => {
            goi.push({ productId, than })
            const l = o.loiTheoMa?.[productId]
            if (l) throw new Error(l)
            return {}
        },
        getProductDetail: async () => { if (o.docHong) throw new Error(o.docHong); return o.chiTiet || {} },
    }
    return { goi, svc, mo: async () => { soLanMo++; return svc }, soLanMo: () => soLanMo }
}
const SP = [
    { id: 'op1', name: 'Áo A', sku: 'A1', platform: 'tiktok', platformProductId: 'tt1', channelId: 'k1' },
    { id: 'op2', name: 'Áo B', sku: 'B1', platform: 'tiktok', platformProductId: 'tt2', channelId: 'k1' },
    { id: 'op3', name: 'Shopee C', sku: 'C1', platform: 'shopee', platformProductId: 'sp3', channelId: 'k2' },
    { id: 'op4', name: 'Áo D', sku: 'D1', platform: 'tiktok', platformProductId: 'tt4', channelId: 'k3' },
]
const KENH = [{ id: 'k1', name: 'TikTok 1', accessToken: 'tok' }, { id: 'k2', name: 'Shopee', accessToken: 'tok' }, { id: 'k3', name: 'TikTok 2', accessToken: 'tok2' }]
const dongNhap = (id: string, x: any = {}) => ({ onlineProductId: id, dai: 30, rong: 20, cao: 10, canNangGram: 250, ...x })

// ─── F. lõi ghi ──────────────────────────────────────────────────────────────────
async function soatGhi() {
    // F1 chạy thử: không mở dịch vụ, không gọi
    {
        const p = prismaGia({ sps: SP, kenh: KENH }); const t = tiktokGia()
        const kq: any = await suaKichThuocGoi(p, { items: [dongNhap('op1'), dongNhap('op2', { dai: 50, rong: 50, cao: 75, canNangGram: 1500 })] }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F1 chạy thử: không gọi TikTok', kq.ok && kq.data.chayThu && t.goi.length === 0 && t.soLanMo() === 0, kq)
        // 30×20×10 = 6.000 cm³ = 1 kg > 250 g ⇒ 1 kg theo thể tích
        ca('F1b chạy thử: tính cân từng dòng', kq.ok && kq.data.ketQua[0].canTinhPhiKg === 1 && kq.data.ketQua[0].theoQuyDoi === true && kq.data.ketQua[1].canTinhPhiKg === 31.5 && kq.data.ketQua[1].theoQuyDoi === true, kq.data?.ketQua)
        ca('F1c chạy thử: không ghi nhật ký', p._nhatKy.length === 0, p._nhatKy)
    }
    // F2 gui phải là đúng true (chuỗi "true" vẫn là chạy thử)
    {
        const p = prismaGia({ sps: SP, kenh: KENH }); const t = tiktokGia()
        const kq: any = await suaKichThuocGoi(p, { items: [dongNhap('op1')], gui: 'true' }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F2 gui:"true" ⇒ chạy thử', kq.ok && kq.data.chayThu && t.goi.length === 0, kq)
    }
    // F3 gửi thật: đúng thân, đúng mã, nhật ký dòng thành công, lỗi nguyên văn + gợi ý, Shopee bị từ chối, mở dịch vụ mỗi gian MỘT lần
    {
        const p = prismaGia({ sps: SP, kenh: KENH })
        const t = tiktokGia({ loiTheoMa: { tt2: 'TikTok partial_edit: [12052901] The product in its current status is not available for this operation.' } })
        const kq: any = await suaKichThuocGoi(p, {
            gui: true,
            items: [dongNhap('op1'), dongNhap('op2'), dongNhap('op3'), dongNhap('op4', { canNangGram: 1234 }), dongNhap('khong-co'), dongNhap('op1')],
        }, { userId: 'u1', userName: 'chu@shop', ip: '1.2.3.4' }, { moDichVu: t.mo, nghiMs: 0 })
        ca('F3 gọi đúng 3 sản phẩm TikTok (trùng op1 gộp)', bang(t.goi.map(g => g.productId), ['tt1', 'tt2', 'tt4']), t.goi.map(g => g.productId))
        ca('F3b thân đúng thanPartialEdit', bang(t.goi[2]?.than, thanPartialEdit({ dai: 30, rong: 20, cao: 10, canNangGram: 1234 })), t.goi[2]?.than)
        ca('F3c không gói nào có skus', t.goi.every(g => !JSON.stringify(g.than).includes('sku')), t.goi)
        const theo = (id: string) => kq.data.ketQua.find((k: any) => k.onlineProductId === id)
        ca('F3d op1 ok, op4 ok', theo('op1')?.ok === true && theo('op4')?.ok === true, kq.data.ketQua)
        ca('F3e lỗi TikTok nguyên văn + gợi ý', theo('op2')?.ok === false && /12052901/.test(theo('op2').loi) && /trạng thái hiện tại/.test(theo('op2').loi), theo('op2'))
        ca('F3f Shopee bị từ chối, không gọi', theo('op3')?.ok === false && /TikTok/.test(theo('op3').loi), theo('op3'))
        ca('F3g mã không tồn tại báo rõ', theo('khong-co')?.ok === false && /Không tìm thấy/.test(theo('khong-co').loi), theo('khong-co'))
        ca('F3h đếm', kq.data.daGui === 2 && kq.data.hong === 3 && kq.data.chayThu === false, kq.data)
        ca('F3i mỗi gian mở dịch vụ MỘT lần (k1, k3)', t.soLanMo() === 2, t.soLanMo())
        const nk = p._nhatKy
        ca('F3j nhật ký CHỈ dòng thành công', nk.length === 2 && nk.every(n => n.action === LOAI_NHAT_KY && n.entity === 'OnlineProduct') && bang(nk.map(n => n.entityId), ['op1', 'op4']), nk)
        const ct = JSON.parse(nk[1]?.details || '{}')
        ca('F3k nhật ký mang số đã gửi + người + IP', ct.canNangGram === 1234 && ct.dai === 30 && nk[1]?.userId === 'u1' && nk[1]?.userName === 'chu@shop' && nk[1]?.ipAddress === '1.2.3.4', nk[1])
    }
    // F4 một dòng số sai ⇒ từ chối CẢ lượt, không gọi
    {
        const p = prismaGia({ sps: SP, kenh: KENH }); const t = tiktokGia()
        const kq: any = await suaKichThuocGoi(p, { gui: true, items: [dongNhap('op1'), dongNhap('op2', { cao: 10.5 })] }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F4 số sai ⇒ 400 cả lượt, không gọi', !kq.ok && kq.http === 400 && /Dòng 2/.test(kq.loi) && t.goi.length === 0, kq)
    }
    // F5 quá trần / rỗng
    {
        const p = prismaGia({ sps: SP, kenh: KENH }); const t = tiktokGia()
        const nhieu = Array.from({ length: TOI_DA_MOT_LUOT + 1 }, (_, i) => dongNhap('op' + i))
        const kq: any = await suaKichThuocGoi(p, { gui: true, items: nhieu }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F5 quá 50 ⇒ 400', !kq.ok && kq.http === 400 && t.goi.length === 0, kq)
        const rong: any = await suaKichThuocGoi(p, { gui: true, items: [] }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F5b rỗng ⇒ 400', !rong.ok && rong.http === 400, rong)
    }
    // F6 làm mới token hỏng ⇒ không ghi
    {
        const p = prismaGia({ sps: SP, kenh: KENH }); const t = tiktokGia({ loiLamMoiToken: 'invalid refresh token' })
        const kq: any = await suaKichThuocGoi(p, { gui: true, items: [dongNhap('op1')] }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F6 token hỏng ⇒ không gọi, báo kết nối lại', kq.ok && t.goi.length === 0 && kq.data.ketQua[0].ok === false && /kết nối lại/.test(kq.data.ketQua[0].loi), kq.data?.ketQua)
    }
    // F7 nhật ký hỏng sau khi TikTok đã nhận ⇒ dòng vẫn ok
    {
        const p = prismaGia({ sps: SP, kenh: KENH, nhatKyHong: true }); const t = tiktokGia()
        const goc = console.error; console.error = () => { }
        const kq: any = await suaKichThuocGoi(p, { gui: true, items: [dongNhap('op1')] }, {}, { moDichVu: t.mo, nghiMs: 0 })
        console.error = goc
        ca('F7 nhật ký hỏng không lật dòng đã gửi', kq.ok && kq.data.ketQua[0].ok === true && kq.data.daGui === 1, kq.data)
    }
    // F8 kênh thiếu token ⇒ không mở dịch vụ
    {
        const p = prismaGia({ sps: SP, kenh: [{ id: 'k1', name: 'TikTok 1', accessToken: null }] }); const t = tiktokGia()
        const kq: any = await suaKichThuocGoi(p, { gui: true, items: [dongNhap('op1')] }, {}, { moDichVu: t.mo, nghiMs: 0 })
        ca('F8 thiếu token ⇒ báo, không mở dịch vụ', kq.ok && t.soLanMo() === 0 && /access token/.test(kq.data.ketQua[0].loi), kq.data?.ketQua)
    }
    ca('F9 gợi ý chỉ thêm khi biết mã; mã lạ giữ nguyên', loiDeHieu('TikTok partial_edit: [99999999] lạ') === 'TikTok partial_edit: [99999999] lạ' && /bắt buộc/i.test(loiDeHieu('x [12052104] property is required')))
}

// ─── G. TikTokService.suaKichThuocGoi ───────────────────────────────────────────
async function soatDichVu() {
    const svc: any = new TikTokService({ apiKey: 'k', apiSecret: 's', accessToken: 'a', refreshToken: 'r', shopId: 'cipher' } as any)
    const goi: any[] = []
    svc.httpPost = async (url: string, body: any) => { goi.push({ url, body }); return goi.length === 3 ? { code: 12052116, message: 'product package size is invalid' } : { code: 0, data: { product_id: 'tt1' } } }
    let nem = ''
    try { await svc.suaKichThuocGoi('tt1', { ...thanPartialEdit({ dai: 1, rong: 1, cao: 1, canNangGram: 1 }), skus: [] }) } catch (e: any) { nem = e.message }
    ca('G1 thân có skus ⇒ chặn trước khi gọi mạng', /Chặn gửi/.test(nem) && goi.length === 0, { nem, goi })
    nem = ''
    try { await svc.suaKichThuocGoi('tt1', { package_weight: { value: '1', unit: 'KILOGRAM' } }) } catch (e: any) { nem = e.message }
    ca('G2 thiếu package_dimensions ⇒ chặn', /Chặn gửi/.test(nem) && goi.length === 0, nem)
    await svc.suaKichThuocGoi('tt1', thanPartialEdit({ dai: 30, rong: 20, cao: 10, canNangGram: 250 }))
    ca('G3 đúng đường partial_edit + shop_cipher', /\/product\/202309\/products\/tt1\/partial_edit\?/.test(goi[0]?.url) && /shop_cipher=cipher/.test(goi[0]?.url), goi[0]?.url)
    ca('G4 thân gửi đi đúng hai khoá', bang(Object.keys(goi[0]?.body || {}), ['package_dimensions', 'package_weight']), goi[0]?.body)
    await svc.suaKichThuocGoi('tt 2', thanPartialEdit({ dai: 30, rong: 20, cao: 10, canNangGram: 250 }))
    ca('G5 mã sản phẩm được mã hoá trong đường', /\/products\/tt%202\/partial_edit/.test(goi[1]?.url), goi[1]?.url)
    nem = ''
    try { await svc.suaKichThuocGoi('tt1', thanPartialEdit({ dai: 30, rong: 20, cao: 10, canNangGram: 250 })) } catch (e: any) { nem = e.message }
    ca('G6 code ≠ 0 ⇒ ném "[mã] câu gốc"', nem === 'TikTok partial_edit: [12052116] product package size is invalid', nem)
}

// ─── H. lõi đọc ─────────────────────────────────────────────────────────────────
async function soatDoc() {
    const chiTiet = {
        status: 'ACTIVATE', audit: { status: 'AUDITING' },
        package_dimensions: { length: '20', width: '15', height: '10', unit: 'CENTIMETER' },
        package_weight: { value: '0.4', unit: 'KILOGRAM' }, skus: [{ id: '1' }],
    }
    const p = prismaGia({ sps: SP, kenh: KENH, nhatKy: [{ action: LOAI_NHAT_KY, entityId: 'op1', userName: 'chu@shop', details: JSON.stringify({ dai: 30, rong: 20, cao: 10, canNangGram: 250 }) }] })
    const t = tiktokGia({ chiTiet })
    const kq: any = await docKichThuocGoi(p, 'op1', { moDichVu: t.mo })
    ca('H1 đọc số đang khai', kq.ok && kq.data.dangKhai.dai === 20 && kq.data.dangKhai.canNangGram === 400 && kq.data.dangKhai.duyet === 'AUDITING', kq)
    ca('H2 cân quy đổi / tính phí số đang khai', kq.ok && kq.data.dangKhai.canQuyDoiKg === 0.5 && kq.data.dangKhai.canTinhPhiKg === 0.5, kq.data?.dangKhai)
    ca('H3 lần Kengi gửi gần nhất', kq.ok && kq.data.lanGuiGanNhat?.dai === 30 && kq.data.lanGuiGanNhat?.canNangGram === 250 && kq.data.lanGuiGanNhat?.nguoi === 'chu@shop', kq.data?.lanGuiGanNhat)
    ca('H4 hệ số 6000 trả kèm', kq.ok && kq.data.heSoQuyDoi === 6000, kq.data)
    const s: any = await docKichThuocGoi(p, 'op3', { moDichVu: t.mo })
    ca('H5 Shopee ⇒ 400', !s.ok && s.http === 400, s)
    const k: any = await docKichThuocGoi(p, 'khong-co', { moDichVu: t.mo })
    ca('H6 không có ⇒ 404', !k.ok && k.http === 404, k)
    const h: any = await docKichThuocGoi(p, 'op1', { moDichVu: tiktokGia({ docHong: 'TikTok getProduct: [105005] Access denied' }).mo })
    ca('H7 đọc sàn hỏng ⇒ 502 nguyên văn', !h.ok && h.http === 502 && /105005/.test(h.loi), h)
    const chuaKhai: any = await docKichThuocGoi(p, 'op2', { moDichVu: tiktokGia({ chiTiet: { status: 'ACTIVATE', skus: [] } }).mo })
    ca('H8 chưa khai ⇒ null, không bịa 0', chuaKhai.ok && chuaKhai.data.dangKhai.dai === null && chuaKhai.data.dangKhai.canNangGram === null && chuaKhai.data.dangKhai.canTinhPhiKg === undefined && chuaKhai.data.lanGuiGanNhat === null, chuaKhai.data)
    const pHong = prismaGia({ sps: SP, kenh: KENH, nhatKyHong: true })
    const goc = console.warn; console.warn = () => { }
    const nh: any = await docKichThuocGoi(pHong, 'op1', { moDichVu: tiktokGia({ chiTiet }).mo })
    console.warn = goc
    ca('H9 đọc nhật ký hỏng ⇒ vẫn trả số sàn + cờ docNhatKyHong', nh.ok && nh.data.docNhatKyHong === true && nh.data.lanGuiGanNhat === null && nh.data.dangKhai.dai === 20, nh.data)
}

// ─── I. nối dây ─────────────────────────────────────────────────────────────────
function soatNoiDay() {
    const r = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'onlineOrders.ts'), 'utf8')
    ca('I1 GET /products/:id/kich-thuoc-goi có quyền xem', /router\.get\('\/products\/:id\/kich-thuoc-goi', authMiddleware, requirePermission\('online_products\.view'/.test(r))
    ca('I2 POST /products/kich-thuoc-goi có quyền lẻ edit_info + cặp hàng xóm', /router\.post\('\/products\/kich-thuoc-goi', authMiddleware, requirePermission\('online_products\.edit_info', 'online_orders\.manage', 'orders\.edit'\)/.test(r))
    ca('I3 route gọi đúng lõi', /docKichThuocGoi\(req\.storePrisma!/.test(r) && /suaKichThuocGoi\(req\.storePrisma!/.test(r))
    const lib = fs.readFileSync(path.join(__dirname, '..', 'src', 'lib', 'kichThuocGoiTikTok.ts'), 'utf8')
    ca('I4 lõi chỉ ghi qua suaKichThuocGoi (không updatePrice / updateStock / goiTho)', !/updatePrice|updateStock|goiTho/.test(lib) && /svc\.suaKichThuocGoi\(/.test(lib))
}

async function main() {
    soatCan()
    soatChuoiKg()
    soatKiem()
    soatThan()
    soatDocChiTiet()
    await soatGhi()
    await soatDichVu()
    await soatDoc()
    soatNoiDay()
    console.log(`\n${soCa - loi}/${soCa} ca đạt`)
    process.exitCode = loi ? 1 : 0
}

main().catch(e => { console.error('✗ bộ soát hỏng:', e); process.exitCode = 1 })
