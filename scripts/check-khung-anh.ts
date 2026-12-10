/* Kiểm chứng KHUNG ẢNH THEO MÙA + ẢNH KHÔNG NỀN (10/12/2026) — npx tsx scripts/check-khung-anh.ts
 *
 * Không DB, không mạng, không bucket: prisma giả hiểu đúng các câu SQL của lib/khungAnh, kho tệp trong bộ nhớ, fetch giả.
 * Canh:
 *  1. Ngày VN + chọn khung theo mùa: trong mùa / sắp tới / hết hạn / tắt; hai đầu khoảng ngày tính CẢ; khung mùa thắng
 *     khung quanh năm; ưu tiên cao thắng; khung riêng gian chỉ áp gian đó; xem thử không chọn gian ⇒ chỉ khung chung.
 *  2. Dò ảnh thuần: ô trong suốt LỚN NHẤT của khung (bỏ chấm lỗ nhỏ); khung bao hình sản phẩm; bố cục giữ tỷ lệ, nằm gọn
 *     trong vùng, ở giữa.
 *  3. Soát form khung: tên trống, ngày sai, đến < từ, gian lạ, ưu tiên ngoài khoảng ⇒ từ chối có lý do; vùng dạng chuỗi JSON.
 *  4. Ghép THẬT bằng @napi-rs/canvas: sản phẩm DƯỚI khung lọt đúng ô trong suốt (viền khung vẫn đè); khung kín ⇒ sản phẩm
 *     TRÊN khung ở giữa 80%; ảnh ra JPEG, cạnh ≤ 2000; khung JPEG / nhỏ / lớn, ảnh tách không trong suốt bị từ chối.
 *  5. Ảnh bìa cho đăng hàng: chưa có bảng ⇒ KHÔNG tạo bảng, đăng như cũ; đổi mùa ⇒ đổi khung; cùng đầu vào ⇒ dùng lại tệp,
 *     không tải / ghép lại; có bản tách ĐÚNG ảnh chính ⇒ dùng bản tách; ảnh chính đổi ⇒ bỏ bản tách cũ; gửi bản tách của
 *     ảnh cũ ⇒ 409; tắt / xoá khung ⇒ hết ảnh bìa.
 *  6. Danh sách ảnh đăng: ảnh bìa đứng đầu, bỏ trùng, trần 9; ghép hỏng ⇒ ảnh gốc + cảnh báo, KHÔNG ném.
 */
import {
    ngayVN, laNgay, trangThaiKhung, khungHieuLuc, doVungTrong, hopAlpha, tinhBoCuc, chuanVung, soatThongTinKhung,
    soatKhoangNgay, ghepDanhSachAnh, bamAnhBia, anhDangKemBia, napCanvas, docKhungMoi, docAnhKhongNenMoi, ghepAnhBia,
    khungMau, tuKiemGhep, datKhoTepThu, themKhung, suaKhung, xoaKhung, anhBiaChoDang, luuAnhKhongNen, danhDauAnhKhongNen,
    docAnhKhongNen, damBaoBangKhung, vungDatTrongO, LoiKhungAnh, VUNG_MAC_DINH, type KhungAnh, type KhoTep, type Hop, type Vung,
} from '../src/lib/khungAnh'

let loi = 0
const dung = (ten: string, ok: boolean, chiTiet = '') => { if (!ok) loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${chiTiet ? ' — ' + chiTiet : ''}`) }
const nem = async (f: () => any) => { try { await f(); return null } catch (e: any) { return e } }
const xap = (a: number, b: number, sai: number) => Math.abs(a - b) <= sai

const K = (id: string, o: Partial<KhungAnh> = {}): KhungAnh => ({
    id, ten: id, url: `https://storage.googleapis.com/thu/${id}.png`, rong: 1000, cao: 1000, cheDo: 'tu-dong', vung: null, vungTrong: null,
    mauNen: '#FFFFFF', tuNgay: null, denNgay: null, kenh: null, uuTien: 0, dangBat: true, nguoiTao: null,
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', ...o,
})

// ─── prisma giả: hiểu đúng các câu SQL của lib/khungAnh, câu lạ ⇒ ném (để biết lib đổi câu mà bộ kiểm chưa theo) ───
function prismaGia(schema: string, sp: Record<string, { anh: string[] }>) {
    const khung: any[] = []
    const tach: any[] = []
    let coBang = false
    const ddl: string[] = []
    let soGhi = 0
    let nhip = 0
    const p: any = {
        __schema: schema,
        product: { findFirst: async (q: any) => (sp[q?.where?.id] ? { id: q.where.id } : null) },
        productImage: {
            findFirst: async (q: any) => {
                const s = sp[q?.where?.productId]
                return s?.anh?.[0] ? { url: s.anh[0] } : null
            },
        },
        async $executeRawUnsafe(sql: string, ...v: any[]) {
            if (/^\s*CREATE TABLE/i.test(sql)) { ddl.push(sql); coBang = true; return 0 }
            if (!coBang) throw new Error('bảng chưa có: ' + sql.slice(0, 60))
            soGhi++
            if (sql.includes('INSERT INTO "KhungAnh"')) {
                const [id, ten, url, rong, cao, cheDo, vung, vungTrong, mauNen, tuNgay, denNgay, kenh, uuTien, dangBat, nguoiTao] = v
                const luc = new Date(Date.UTC(2026, 11, 1) + (++nhip) * 1000)
                khung.push({
                    id, ten, url, rong, cao, cheDo, vung: vung && JSON.parse(vung), vungTrong: vungTrong && JSON.parse(vungTrong), mauNen,
                    tuNgay, denNgay, kenh: kenh && JSON.parse(kenh), uuTien, dangBat, nguoiTao, createdAt: luc, updatedAt: luc,
                })
                return 1
            }
            if (sql.includes('UPDATE "KhungAnh"')) {
                const k = khung.find(x => x.id === v[v.length - 1])
                if (!k) return 0
                for (const m of sql.matchAll(/"(\w+)" = \$(\d+)(::jsonb)?/g)) {
                    const gt = v[Number(m[2]) - 1]
                    k[m[1]] = m[3] && gt != null ? JSON.parse(gt) : gt
                }
                k.updatedAt = new Date(Date.UTC(2026, 11, 1) + (++nhip) * 1000)
                return 1
            }
            if (sql.includes('DELETE FROM "KhungAnh"')) { const i = khung.findIndex(x => x.id === v[0]); if (i >= 0) khung.splice(i, 1); return 1 }
            if (sql.includes('INSERT INTO "AnhKhongNen"')) {
                const [productId, url, anhGoc, nguon, hop, rong, cao, loiTach, nguoiTao] = v
                const d = { productId, url, anhGoc, nguon, hop: hop && JSON.parse(hop), rong, cao, loi: loiTach, nguoiTao, updatedAt: new Date() }
                const i = tach.findIndex(x => x.productId === productId)
                if (i >= 0) tach[i] = d; else tach.push(d)
                return 1
            }
            if (sql.includes('DELETE FROM "AnhKhongNen"')) { const i = tach.findIndex(x => x.productId === v[0]); if (i >= 0) tach.splice(i, 1); return 1 }
            throw new Error('SQL ghi lạ: ' + sql.slice(0, 80))
        },
        async $queryRawUnsafe(sql: string, ...v: any[]) {
            if (sql.includes('to_regclass')) return [{ co: coBang, co2: coBang }]
            if (!coBang) throw new Error('bảng chưa có: ' + sql.slice(0, 60))
            if (sql.includes('FROM "KhungAnh" ORDER BY')) return [...khung].sort((a, b) => b.createdAt - a.createdAt)
            if (sql.includes('FROM "KhungAnh" WHERE id')) return khung.filter(x => x.id === v[0])
            if (sql.includes('FROM "AnhKhongNen" WHERE')) return tach.filter(x => x.productId === v[0])
            throw new Error('SQL đọc lạ: ' + sql.slice(0, 80))
        },
    }
    return { p, khung, tach, ddl, soGhi: () => soGhi }
}

function khoGia() {
    const GOC = 'https://storage.googleapis.com/thu-bucket/'
    const tep = new Map<string, Buffer>()
    let soLuu = 0
    const kho: KhoTep = {
        async luu(ten, buf) { soLuu++; tep.set(GOC + ten, buf); return GOC + ten },
        async co(ten) { return tep.has(GOC + ten) ? GOC + ten : null },
        async xoa(url) { tep.delete(url) },
    }
    return { kho, tep, soLuu: () => soLuu, GOC }
}

async function main() {
    // ─── 1. Ngày VN + chọn khung theo mùa ───────────────────────────────────────
    {
        dung('ngayVN: 17:00 UTC = 0 giờ hôm sau ở VN', ngayVN(new Date('2026-12-09T17:00:00Z')) === '2026-12-10')
        dung('ngayVN: 16:59:59 UTC vẫn là hôm trước', ngayVN(new Date('2026-12-09T16:59:59Z')) === '2026-12-09')
        dung('laNgay: ngày không có thật / sai khuôn ⇒ sai',
            !laNgay('2026-02-29') && laNgay('2028-02-29') && !laNgay('2026-1-5') && !laNgay('') && !laNgay(null) && laNgay('2026-12-31'))

        const quanhNam = K('quanh-nam')
        const tet = K('tet', { tuNgay: '2027-01-20', denNgay: '2027-02-20' })
        const noel = K('noel', { tuNgay: '2026-12-15', denNgay: '2026-12-25' })
        const ds = [quanhNam, tet, noel]
        const chon = (d: KhungAnh[], ngay: string, kenh: string | null = 'ch1') => khungHieuLuc(d, kenh, ngay)?.id || null
        dung('chưa tới mùa nào ⇒ khung quanh năm', chon(ds, '2026-12-10') === 'quanh-nam')
        dung('ngày BẮT ĐẦU mùa tính cả', chon(ds, '2026-12-15') === 'noel')
        dung('ngày KẾT THÚC mùa tính cả', chon(ds, '2026-12-25') === 'noel')
        dung('qua mùa ⇒ về khung quanh năm', chon(ds, '2026-12-26') === 'quanh-nam')
        dung('sang Tết ⇒ khung Tết', chon(ds, '2027-01-25') === 'tet')
        dung('khung mùa bị TẮT ⇒ không chọn', chon([quanhNam, { ...noel, dangBat: false }], '2026-12-20') === 'quanh-nam')
        dung('ưu tiên cao thắng khung mùa', chon([...ds, K('sale', { uuTien: 5 })], '2026-12-20') === 'sale')
        const rieng = K('rieng-ch1', { kenh: ['ch1'], tuNgay: '2026-12-15', denNgay: '2026-12-25' })
        dung('khung riêng gian thắng khung chung cùng mùa', chon([...ds, rieng], '2026-12-20', 'ch1') === 'rieng-ch1')
        dung('gian khác không dính khung riêng của ch1', chon([...ds, rieng], '2026-12-20', 'ch2') === 'noel')
        dung('xem thử không chọn gian ⇒ chỉ khung chung', chon([...ds, rieng], '2026-12-20', null) === 'noel')
        dung('chỉ có khung riêng gian khác ⇒ không có khung', chon([rieng], '2026-12-20', 'ch2') === null)
        const dai = K('thang-12', { tuNgay: '2026-12-01', denNgay: '2026-12-31' })
        const ngan = K('12-12', { tuNgay: '2026-12-10', denNgay: '2026-12-14' })
        dung('hai mùa chồng nhau ⇒ mùa bắt đầu gần nhất', chon([dai, ngan], '2026-12-12') === '12-12' && chon([dai, ngan], '2026-12-15') === 'thang-12')
        dung('trạng thái khung: sắp tới / hết hạn / tắt / trong mùa',
            trangThaiKhung(tet, '2026-12-10') === 'sap-toi' && trangThaiKhung(noel, '2027-01-01') === 'het-han'
            && trangThaiKhung({ ...quanhNam, dangBat: false }, '2026-12-10') === 'tat' && trangThaiKhung(noel, '2026-12-20') === 'trong-mua')
    }

    // ─── 2. Dò ảnh thuần ────────────────────────────────────────────────────────
    {
        const rgba = (w: number, h: number, lo: Hop[]) => {
            const a = new Uint8Array(w * h * 4).fill(255)
            for (const l of lo) for (let y = l.y; y < l.y + l.h; y++) for (let x = l.x; x < l.x + l.w; x++) a[(y * w + x) * 4 + 3] = 0
            return a
        }
        const v = doVungTrong(rgba(1000, 1000, [{ x: 200, y: 150, w: 600, h: 700 }]), 1000, 1000)
        dung('ô trong suốt của khung ≈ {0.2, 0.15, 0.6, 0.7}',
            !!v && xap(v.x, 0.2, 0.006) && xap(v.y, 0.15, 0.006) && xap(v.w, 0.6, 0.011) && xap(v.h, 0.7, 0.011), JSON.stringify(v))
        dung('chấm lỗ nhỏ (0,25%) ⇒ coi như khung kín', doVungTrong(rgba(1000, 1000, [{ x: 10, y: 10, w: 50, h: 50 }]), 1000, 1000) === null)
        dung('khung kín ⇒ null', doVungTrong(rgba(400, 400, []), 400, 400) === null)
        const hai = doVungTrong(rgba(1000, 1000, [{ x: 50, y: 50, w: 400, h: 400 }, { x: 700, y: 700, w: 250, h: 250 }]), 1000, 1000)
        dung('hai ô ⇒ lấy ô LỚN', !!hai && xap(hai.x, 0.05, 0.006) && xap(hai.w, 0.4, 0.011), JSON.stringify(hai))

        const a = new Uint8Array(100 * 100 * 4)
        for (let y = 40; y < 50; y++) for (let x = 10; x < 30; x++) a[(y * 100 + x) * 4 + 3] = 255
        const h = hopAlpha(a, 100, 100)
        dung('khung bao hình sản phẩm + tỷ lệ phủ', !!h && h.x === 10 && h.y === 40 && h.w === 20 && h.h === 10 && xap(h.phu, 0.02, 1e-9), JSON.stringify(h))
        dung('ảnh trong suốt hết ⇒ null', hopAlpha(new Uint8Array(16 * 4), 4, 4) === null)

        const bc = tinhBoCuc({
            rong: 1000, cao: 1000, khung: { cheDo: 'tu-dong', vung: null, vungTrong: { x: 0.12, y: 0.1, w: 0.76, h: 0.7 } },
            hopSp: { x: 200, y: 200, w: 400, h: 400 }, laKhongNen: true,
        })
        dung('tự động + có ô trong suốt ⇒ sản phẩm DƯỚI khung', bc.cheDo === 'duoi-khung')
        dung('sản phẩm vừa khít ô, chừa lề 6%, ở giữa, giữ tỷ lệ',
            xap(bc.dich.x, 192, 1) && xap(bc.dich.y, 142, 1) && xap(bc.dich.w, 616, 1) && bc.dich.w === bc.dich.h, JSON.stringify(bc.dich))
        const kin = tinhBoCuc({ rong: 1000, cao: 1000, khung: { cheDo: 'tu-dong', vung: null, vungTrong: null }, hopSp: { x: 0, y: 0, w: 600, h: 400 }, laKhongNen: false })
        dung('khung kín ⇒ sản phẩm TRÊN khung, giữa 80%, ảnh gốc lấp vừa (không lề)',
            kin.cheDo === 'tren-khung' && JSON.stringify(kin.vung) === JSON.stringify(VUNG_MAC_DINH)
            && kin.dich.x === 100 && kin.dich.w === 800 && xap(kin.dich.y, 233, 1) && xap(kin.dich.h, 533, 1), JSON.stringify(kin.dich))
        const tay = tinhBoCuc({
            rong: 1000, cao: 1000, khung: { cheDo: 'duoi-khung', vung: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 }, vungTrong: { x: 0.1, y: 0.1, w: 0.8, h: 0.8 } },
            hopSp: { x: 0, y: 0, w: 100, h: 100 }, laKhongNen: true,
        })
        dung('vùng chỉnh tay thắng vùng máy dò', tay.dich.x >= 500 && tay.dich.y >= 500 && tay.dich.x + tay.dich.w <= 1000, JSON.stringify(tay.dich))
        // ô TRÒN (khung Tết thử 10/12): ảnh không nền phải nằm TRỌN trong ô, không theo khung bao ô (góc bị viền che)
        const tron = (w: number, hh: number, cx: number, cy: number, r: number) => {
            const a = new Uint8Array(w * hh * 4).fill(255)
            for (let y = 0; y < hh; y++) for (let x = 0; x < w; x++) if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) a[(y * w + x) * 4 + 3] = 0
            return a
        }
        const aTron = tron(1000, 1000, 500, 470, 380)
        const goc = (v: Vung) => [[v.x, v.y], [v.x + v.w, v.y], [v.x, v.y + v.h], [v.x + v.w, v.y + v.h]].map(([x, y]) => Math.hypot(x! * 1000 - 500, y! * 1000 - 470))
        const vuong = vungDatTrongO(aTron, 1000, 1000, 1)
        dung('ô tròn + sản phẩm vuông ⇒ hình vuông nội tiếp: 4 góc trong ô, cạnh ≈ r√2',
            !!vuong && goc(vuong).every(d => d <= 386) && xap(vuong.w * 1000, 380 * Math.SQRT2, 25) && xap(vuong.h * 1000, 380 * Math.SQRT2, 25), JSON.stringify(vuong))
        const dung2 = vungDatTrongO(aTron, 1000, 1000, 0.5)
        dung('ô tròn + sản phẩm đứng (1:2) ⇒ hình đứng, vẫn trọn trong ô', !!dung2 && dung2.h > dung2.w * 1.5 && goc(dung2).every(d => d <= 386), JSON.stringify(dung2))
        const ngang = vungDatTrongO(rgba(1000, 1000, [{ x: 200, y: 150, w: 600, h: 700 }]), 1000, 1000, 1)
        dung('ô chữ nhật ⇒ đúng bằng ô', !!ngang && xap(ngang.x, 0.2, 0.006) && xap(ngang.y, 0.15, 0.006) && xap(ngang.w, 0.6, 0.011) && xap(ngang.h, 0.7, 0.011), JSON.stringify(ngang))
        dung('khung kín ⇒ không có chỗ nội tiếp', vungDatTrongO(rgba(400, 400, []), 400, 400, 1) === null)
        const kTron = { cheDo: 'tu-dong' as const, vung: null, vungTrong: doVungTrong(aTron, 1000, 1000) }
        const lot = tinhBoCuc({ rong: 1000, cao: 1000, khung: kTron, hopSp: { x: 0, y: 0, w: 300, h: 300 }, laKhongNen: true, vungLot: vuong })
        const d0 = lot.dich
        dung('ảnh không nền trong ô tròn: cả 4 góc sản phẩm lọt trong ô',
            [[d0.x, d0.y], [d0.x + d0.w, d0.y], [d0.x, d0.y + d0.h], [d0.x + d0.w, d0.y + d0.h]].every(([x, y]) => Math.hypot(x! - 500, y! - 470) <= 380), JSON.stringify(d0))
        const ag = tinhBoCuc({ rong: 1000, cao: 1000, khung: kTron, hopSp: { x: 0, y: 0, w: 300, h: 300 }, laKhongNen: false, vungLot: vuong })
        dung('ẢNH GỐC trong ô tròn vẫn lấp khung bao ô (góc khuất sau viền như ảnh cắt khung)', xap(ag.dich.w, 760, 12), JSON.stringify(ag.dich))
        const tay2 = tinhBoCuc({ rong: 1000, cao: 1000, khung: { ...kTron, vung: { x: 0, y: 0, w: 0.5, h: 0.5 } }, hopSp: { x: 0, y: 0, w: 100, h: 100 }, laKhongNen: true, vungLot: vuong })
        dung('vùng vẽ tay thắng cả hình nội tiếp', tay2.dich.x + tay2.dich.w <= 500 && tay2.dich.y + tay2.dich.h <= 500, JSON.stringify(tay2.dich))

        dung('chuanVung: tràn mép / âm / quá nhỏ ⇒ null; hợp lệ ⇒ giữ',
            chuanVung({ x: 0.5, y: 0, w: 0.6, h: 1 }) === null && chuanVung({ x: -0.1, y: 0, w: 0.5, h: 0.5 }) === null
            && chuanVung({ x: 0, y: 0, w: 0.01, h: 0.5 }) === null && JSON.stringify(chuanVung({ x: 0.1, y: 0.2, w: 0.3, h: 0.4 })) === '{"x":0.1,"y":0.2,"w":0.3,"h":0.4}')
    }

    // ─── 3. Soát form khung ─────────────────────────────────────────────────────
    {
        const kenh = new Set(['ch1', 'ch2'])
        const loiCua = async (b: any) => (await nem(() => soatThongTinKhung(b, kenh)))?.message || ''
        dung('tên trống ⇒ từ chối', /Đặt tên/.test(await loiCua({ ten: '   ' })))
        dung('ngày sai ⇒ từ chối', /Từ ngày/.test(await loiCua({ ten: 'a', tuNgay: '2026-13-01' })))
        dung('gian lạ ⇒ từ chối, nêu tên gian', /ch9/.test(await loiCua({ ten: 'a', kenh: ['ch1', 'ch9'] })))
        dung('ưu tiên ngoài -100..100 ⇒ từ chối', /Ưu tiên/.test(await loiCua({ ten: 'a', uuTien: 500 })))
        dung('màu sai khuôn ⇒ từ chối', /#RRGGBB/.test(await loiCua({ ten: 'a', mauNen: 'red' })))
        const f = soatThongTinKhung({ ten: '  Tết   2027 ', kenh: 'ch1,ch2', uuTien: '3', dangBat: 'false', tuNgay: '', vung: '{"x":0.1,"y":0.1,"w":0.5,"h":0.5}', mauNen: '#fff000' }, kenh)
        dung('form multipart: chuẩn hoá tên / gian / số / bật tắt / ngày trống / vùng chuỗi JSON / màu',
            f.ten === 'Tết 2027' && JSON.stringify(f.kenh) === '["ch1","ch2"]' && f.uuTien === 3 && f.dangBat === false && f.tuNgay === null
            && f.vung?.w === 0.5 && f.mauNen === '#FFF000', JSON.stringify(f))
        dung('trường không gửi ⇒ không đụng (sửa một phần)', JSON.stringify(soatThongTinKhung({ dangBat: true }, kenh)) === '{"dangBat":true}')
        dung('gian rỗng ⇒ áp mọi gian (null)', soatThongTinKhung({ kenh: '[]' }, kenh).kenh === null)
        dung('đến ngày trước từ ngày ⇒ từ chối', /Đến ngày/.test((await nem(() => soatKhoangNgay('2026-12-20', '2026-12-10')))?.message || ''))
    }

    // ─── 6 (thuần). Danh sách ảnh đăng ──────────────────────────────────────────
    {
        const goc = Array.from({ length: 10 }, (_, i) => `g${i}`)
        const ds = ghepDanhSachAnh('B', ['g0', 'B', ...goc.slice(1)], 9)
        dung('ảnh bìa đứng đầu, bỏ trùng, trần 9', ds[0] === 'B' && ds.length === 9 && new Set(ds).size === 9 && ds[1] === 'g0')
        dung('không có ảnh bìa ⇒ giữ nguyên', JSON.stringify(ghepDanhSachAnh(null, ['a', 'b'], 9)) === '["a","b"]')
        const k = K('k1')
        dung('băm ảnh bìa: cùng đầu vào cùng tên; sửa khung / đổi ảnh ⇒ tên khác',
            bamAnhBia(k, 'a', null) === bamAnhBia({ ...k }, 'a', null) && bamAnhBia(k, 'a', null) !== bamAnhBia({ ...k, updatedAt: 'x' }, 'a', null)
            && bamAnhBia(k, 'a', null) !== bamAnhBia(k, 'b', null))

        const goi = (anhBia: any) => anhDangKemBia({}, { channelId: 'ch1', productId: 'sp1', sku: 'SKU1', anhGoc: ['g0', 'g1'], tran: 9, anhBia })
        const coBia = await goi(async () => ({ url: 'BIA', khung: { id: 'k', ten: 'Tết' }, dungAnhKhongNen: true }))
        dung('có khung ⇒ ảnh bìa đầu danh sách + ghi chú khung', coBia.anh.join() === 'BIA,g0,g1' && coBia.ve.anhBia?.khung === 'Tết' && coBia.ve.anhBia?.dungAnhKhongNen === true)
        const hong = await goi(async () => { throw new LoiKhungAnh('thiếu thư viện ảnh', 503) })
        dung('ghép hỏng ⇒ ảnh gốc + cảnh báo, KHÔNG ném', hong.anh.join() === 'g0,g1' && /đăng bằng ảnh gốc/.test(hong.ve.canhBaoAnhBia || ''))
        const khong = await goi(async () => ({ url: null, lyDo: 'chưa có khung nào' }))
        dung('chưa có khung ⇒ ảnh gốc, không ghi chú gì', khong.anh.join() === 'g0,g1' && Object.keys(khong.ve).length === 0)
    }

    // ─── 4. Ghép thật ───────────────────────────────────────────────────────────
    let cv: any
    try { cv = await napCanvas() } catch (e: any) { dung('nạp @napi-rs/canvas', false, e?.message); cv = null }
    if (cv) {
        const { createCanvas, loadImage } = cv
        const dac = async (w: number, h: number, mau: string, kieu: 'png' | 'jpeg' = 'jpeg'): Promise<Buffer> => {
            const c = createCanvas(w, h); const ctx = c.getContext('2d'); ctx.fillStyle = mau; ctx.fillRect(0, 0, w, h)
            return kieu === 'png' ? c.encode('png') : c.encode('jpeg', 92)
        }
        const trong = async (w: number, h: number, ve?: (ctx: any) => void): Promise<Buffer> => {
            const c = createCanvas(w, h); const ctx = c.getContext('2d'); ctx.clearRect(0, 0, w, h); ve?.(ctx); return c.encode('png')
        }
        const tachMau = () => trong(800, 800, ctx => { ctx.fillStyle = '#10B981'; ctx.fillRect(200, 200, 400, 400) })
        const mauTai = async (buf: Buffer, x: number, y: number): Promise<number[]> => {
            const img = await loadImage(buf); const c = createCanvas(img.width, img.height); const ctx = c.getContext('2d'); ctx.drawImage(img, 0, 0)
            return Array.from(ctx.getImageData(x, y, 1, 1).data.slice(0, 3)) as number[]
        }
        const gan = (a: number[], hex: string, sai = 40) => { const n = parseInt(hex.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255].every((b, i) => Math.abs(a[i] - b) <= sai) }

        const khung = await khungMau(1000, 1000)
        const dk = await docKhungMoi(khung)
        dung('đọc khung: dò ra ô trong suốt ≈ {0.12, 0.1, 0.76, 0.7}',
            dk.coTrongSuot && !!dk.vungTrong && xap(dk.vungTrong.x, 0.12, 0.006) && xap(dk.vungTrong.y, 0.1, 0.006)
            && xap(dk.vungTrong.w, 0.76, 0.011) && xap(dk.vungTrong.h, 0.7, 0.011), JSON.stringify(dk.vungTrong))
        const kinBuf = await dac(1000, 1000, '#1E40AF', 'png')
        const dkKin = await docKhungMoi(kinBuf)
        dung('khung kín ⇒ không có ô trong suốt', !dkKin.coTrongSuot && dkKin.vungTrong === null)
        dung('khung JPEG ⇒ từ chối (mất trong suốt)', /PNG/.test((await nem(() => docKhungMoi(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5]))))?.message || ''))
        dung('khung 400×400 ⇒ từ chối, mờ', /nhỏ quá/.test((await nem(async () => docKhungMoi(await dac(400, 400, '#000000', 'png'))))?.message || ''))
        dung('khung 4100×600 ⇒ từ chối, lớn quá', /lớn quá/.test((await nem(async () => docKhungMoi(await dac(4100, 600, '#000000', 'png'))))?.message || ''))

        const tach = await tachMau()
        const dt = await docAnhKhongNenMoi(tach)
        dung('ảnh tách: khung bao đúng hình sản phẩm', xap(dt.hop.x, 200, 2) && xap(dt.hop.y, 200, 2) && xap(dt.hop.w, 400, 3) && xap(dt.hop.h, 400, 3), JSON.stringify(dt.hop))
        dung('PNG kín (chưa tách nền) ⇒ từ chối', /chưa phải ảnh đã tách nền/.test((await nem(async () => docAnhKhongNenMoi(await dac(500, 500, '#ffffff', 'png'))))?.message || ''))
        dung('PNG trong suốt hết ⇒ từ chối', /trong suốt hoàn toàn/.test((await nem(async () => docAnhKhongNenMoi(await trong(500, 500))))?.message || ''))
        dung('ảnh tách JPEG ⇒ từ chối', /PNG/.test((await nem(async () => docAnhKhongNenMoi(await dac(500, 500, '#ffffff'))))?.message || ''))

        const g1 = await ghepAnhBia({ khung, khungTt: { cheDo: 'tu-dong', vung: null, vungTrong: dk.vungTrong, mauNen: '#FFFFFF' }, anhSp: tach, laKhongNen: true, hopSp: dt.hop })
        dung('ghép DƯỚI khung: ra JPEG 1000×1000', g1.buf[0] === 0xff && g1.buf[1] === 0xd8 && g1.rong === 1000 && g1.cao === 1000 && g1.cheDo === 'duoi-khung')
        dung('… giữa ô là sản phẩm (xanh)', gan(await mauTai(g1.buf, 500, 450), '#10B981'))
        dung('… viền khung vẫn đè lên (đỏ)', gan(await mauTai(g1.buf, 20, 20), '#C81E1E') && gan(await mauTai(g1.buf, 500, 900), '#C81E1E'))
        dung('… trong ô nhưng ngoài sản phẩm = màu nền (trắng)', gan(await mauTai(g1.buf, 150, 450), '#FFFFFF'))

        const cam = await dac(600, 400, '#F59E0B')
        const g2 = await ghepAnhBia({ khung: kinBuf, khungTt: { cheDo: 'tu-dong', vung: null, vungTrong: null, mauNen: '#FFFFFF' }, anhSp: cam, laKhongNen: false })
        dung('khung kín: sản phẩm TRÊN khung, giữa 80%', g2.cheDo === 'tren-khung' && g2.dich.x === 100 && g2.dich.w === 800, JSON.stringify(g2.dich))
        dung('… giữa là ảnh sản phẩm (cam), mép là khung (xanh dương)',
            gan(await mauTai(g2.buf, 500, 500), '#F59E0B') && gan(await mauTai(g2.buf, 50, 50), '#1E40AF') && gan(await mauTai(g2.buf, 500, 115), '#1E40AF'))

        // khung ô tròn thật (PNG) + ảnh không nền: máy tự dò hình nội tiếp lúc ghép ⇒ sản phẩm không bị viền che
        const khungTron = await (async () => {
            const c = createCanvas(1000, 1000); const ctx = c.getContext('2d'); ctx.fillStyle = '#B71C1C'; ctx.fillRect(0, 0, 1000, 1000)
            ctx.save(); ctx.beginPath(); ctx.arc(500, 470, 380, 0, Math.PI * 2); ctx.clip(); ctx.clearRect(0, 0, 1000, 1000); ctx.restore()
            return c.encode('png') as Promise<Buffer>
        })()
        const dkTron = await docKhungMoi(khungTron)
        const g3 = await ghepAnhBia({ khung: khungTron, khungTt: { cheDo: 'tu-dong', vung: null, vungTrong: dkTron.vungTrong, mauNen: '#FFFFFF' }, anhSp: tach, laKhongNen: true, hopSp: dt.hop })
        const d3 = g3.dich
        dung('ghép ô tròn: 4 góc sản phẩm trong ô, sản phẩm vẫn to (≥ 45% bề ngang khung)',
            [[d3.x, d3.y], [d3.x + d3.w, d3.y], [d3.x, d3.y + d3.h], [d3.x + d3.w, d3.y + d3.h]].every(([x, y]) => Math.hypot(x! - 500, y! - 470) <= 381) && d3.w >= 450, JSON.stringify(d3))
        dung('… góc trên-trái của sản phẩm là sản phẩm (xanh), không phải viền đỏ', gan(await mauTai(g3.buf, d3.x + 4, d3.y + 4), '#10B981'))
        const g4 = await ghepAnhBia({ khung: khungTron, khungTt: { cheDo: 'tu-dong', vung: null, vungTrong: dkTron.vungTrong, mauNen: '#FFFFFF' }, anhSp: cam, laKhongNen: false })
        dung('ảnh gốc vào ô tròn: lấp khung bao ô như trước', xap(g4.dich.w, 760, 12), JSON.stringify(g4.dich))

        const to = await ghepAnhBia({ khung: await dac(3000, 3000, '#1E40AF', 'png'), khungTt: { cheDo: 'tren-khung', vung: null, vungTrong: null, mauNen: '#FFFFFF' }, anhSp: cam, laKhongNen: false })
        dung('khung 3000 ⇒ ảnh ra thu về 2000', to.rong === 2000 && to.cao === 2000)

        const tk = await tuKiemGhep()
        dung('tự kiểm trên máy (đường /api/khung-anh/tu-kiem)', tk.cheDo === 'duoi-khung' && tk.byte > 1000 && !!tk.vungTrong, JSON.stringify({ ms: tk.ms, byte: tk.byte }))

        // ─── 5. Ảnh bìa cho đăng hàng (prisma giả + kho giả + fetch giả) ─────────
        const U1 = 'https://cdn.example.com/sp1-a.jpg', U2 = 'https://cdn.example.com/sp1-b.jpg'
        const mang = new Map<string, Buffer>([[U1, cam], [U2, await dac(500, 500, '#7C3AED')]])
        const { kho, tep, soLuu, GOC } = khoGia()
        datKhoTepThu(kho)
        let soLanTai = 0
        const fetchCu = (globalThis as any).fetch
        ;(globalThis as any).fetch = async (url: string) => {
            soLanTai++
            const b = mang.get(String(url)) || tep.get(String(url))
            if (!b) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) }
            return { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) }
        }
        try {
            const rong = prismaGia('ch_trong', { sp1: { anh: [U1] } })
            const r0 = await anhBiaChoDang(rong.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U1, ngay: '2026-12-10' })
            dung('cửa hàng chưa dùng khung ⇒ đăng như cũ, KHÔNG tạo bảng, không ghi gì',
                r0.url === null && r0.lyDo === 'chưa có khung nào' && rong.ddl.length === 0 && rong.soGhi() === 0, JSON.stringify(r0))

            // trang mở gọi song song ba hàm đọc trên cửa hàng mới ⇒ một lượt tạo bảng (3 câu), không 9
            const song = prismaGia('ch_song', {})
            await Promise.all([damBaoBangKhung(song.p), damBaoBangKhung(song.p), damBaoBangKhung(song.p)])
            dung('gọi song song trên cửa hàng mới ⇒ tạo bảng MỘT lượt', song.ddl.length === 3, String(song.ddl.length))
            const dua = prismaGia('ch_dua', {})
            const ghiGoc = dua.p.$executeRawUnsafe
            let lanTao = 0
            dua.p.$executeRawUnsafe = async (sql: string, ...v: any[]) => {
                const r = await ghiGoc(sql, ...v)
                if (/^\s*CREATE TABLE/i.test(sql) && lanTao++ === 0) throw new Error('duplicate key value violates unique constraint "pg_type_typname_nsp_index"')
                return r
            }
            dung('máy chủ khác vừa tạo bảng cùng lúc (Postgres báo trùng) ⇒ coi như đã có', (await nem(() => damBaoBangKhung(dua.p))) === null && dua.ddl.length === 3)
            const hong = prismaGia('ch_hong', {})
            hong.p.$executeRawUnsafe = async () => { throw new Error('permission denied for schema ch_hong') }
            dung('lỗi tạo bảng khác (thiếu quyền) ⇒ vẫn báo lỗi, lần sau thử lại', /permission denied/.test(String((await nem(() => damBaoBangKhung(hong.p)))?.message)))

            const sp: Record<string, { anh: string[] }> = { sp1: { anh: [U1] } }
            const g = prismaGia('ch_thu', sp)
            const quanhNam = await themKhung(g.p, { buf: khung, tt: { ten: 'Quanh năm' }, nguoi: 'thu' })
            const tet = await themKhung(g.p, { buf: khung, tt: { ten: 'Tết 2027', tuNgay: '2027-01-20', denNgay: '2027-02-20' }, nguoi: 'thu' })
            dung('thêm khung: lưu tệp PNG vào kho + dò sẵn ô trong suốt',
                tep.has(quanhNam.url) && quanhNam.url.startsWith(GOC + 'khung-anh/ch_thu/') && !!quanhNam.vungTrong && tet.tuNgay === '2027-01-20')
            dung('thêm khung đến < từ ⇒ từ chối', /Đến ngày/.test((await nem(() => themKhung(g.p, { buf: khung, tt: { ten: 'x', tuNgay: '2027-02-01', denNgay: '2027-01-01' }, nguoi: null })))?.message || ''))

            const a1 = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U1, ngay: '2026-12-10' })
            dung('tháng 12 ⇒ khung quanh năm, ảnh bìa lưu theo băm', a1.khung?.ten === 'Quanh năm' && !!a1.url?.startsWith(GOC + 'anh-bia/ch_thu/sp1/') && a1.dungAnhKhongNen === false, JSON.stringify(a1))
            const taiTruoc = soLanTai, luuTruoc = soLuu()
            const a1b = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U1, ngay: '2026-12-11' })
            dung('cùng khung + cùng ảnh ⇒ dùng lại tệp, KHÔNG tải / ghép lại', a1b.url === a1.url && soLanTai === taiTruoc && soLuu() === luuTruoc)
            const a2 = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U1, ngay: '2027-01-25' })
            dung('sang Tết ⇒ tự đổi khung Tết, ảnh bìa mới', a2.khung?.ten === 'Tết 2027' && a2.url !== a1.url)

            const t1 = await luuAnhKhongNen(g.p, { productId: 'sp1', buf: tach, anhGoc: U1, nguon: 'may-tach', nguoi: 'may' })
            dung('lưu ảnh không nền: đúng ảnh chính, có khung bao', t1.nguon === 'may-tach' && t1.anhGoc === U1 && !!t1.url && tep.has(t1.url!) && xap(t1.hop!.x, 200, 2))
            const a3 = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U1, ngay: '2026-12-10' })
            dung('có ảnh không nền ⇒ ảnh bìa dùng bản tách', a3.dungAnhKhongNen === true && a3.url !== a1.url)
            const cu409 = await nem(() => luuAnhKhongNen(g.p, { productId: 'sp1', buf: tach, anhGoc: 'https://cdn.example.com/anh-cu.jpg', nguon: 'may-tach', nguoi: 'may' }))
            dung('gửi bản tách của ảnh CŨ ⇒ 409', cu409?.status === 409, cu409?.message)
            dung('mã không có ⇒ 404', (await nem(() => luuAnhKhongNen(g.p, { productId: 'khongco', buf: tach, anhGoc: null, nguon: 'tai-len', nguoi: null })))?.status === 404)

            sp.sp1.anh = [U2]
            const a4 = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U2, ngay: '2026-12-10' })
            dung('ảnh chính đổi ⇒ bỏ bản tách cũ, ghép ảnh chính mới', a4.dungAnhKhongNen === false && a4.url !== a3.url)
            const a4b = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: 'https://cdn.example.com/thu-tu-sai.jpg', ngay: '2026-12-10' })
            dung('người gọi đưa ảnh xếp sai thứ tự ⇒ vẫn theo ảnh chính thật', a4b.url === a4.url)

            const urlTachCu = t1.url!
            const bq = await danhDauAnhKhongNen(g.p, { productId: 'sp1', nguon: 'bo-qua', anhGoc: U2, nguoi: 'chu' })
            dung('«dùng ảnh gốc» ⇒ ghi bo-qua, xoá tệp tách cũ', bq.nguon === 'bo-qua' && bq.url === null && !tep.has(urlTachCu) && (await docAnhKhongNen(g.p, 'sp1'))?.anhGoc === U2)

            await suaKhung(g.p, tet.id, { dangBat: false })
            const a5 = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U2, ngay: '2027-01-25' })
            dung('tắt khung Tết ⇒ Tết dùng khung quanh năm', a5.khung?.ten === 'Quanh năm')
            dung('sửa khung đến < từ ⇒ từ chối', /Đến ngày/.test((await nem(() => suaKhung(g.p, tet.id, { denNgay: '2027-01-01' })))?.message || ''))
            await xoaKhung(g.p, quanhNam.id)
            const a6 = await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: U2, ngay: '2026-12-10' })
            dung('xoá khung quanh năm (Tết đang tắt) ⇒ hết ảnh bìa, xoá tệp khung', a6.url === null && /không có khung nào đang áp dụng/.test(a6.lyDo || '') && !tep.has(quanhNam.url))
            dung('không có ảnh chính ⇒ không ghép', (await anhBiaChoDang(g.p, { channelId: 'ch1', productId: 'sp1', anhChinh: null })).lyDo === 'chưa có ảnh chính')
            dung('xoá khung không có ⇒ 404', (await nem(() => xoaKhung(g.p, 'ka_khongco')))?.status === 404)
        } finally {
            ;(globalThis as any).fetch = fetchCu
            datKhoTepThu(null)
        }
    }

    console.log(loi ? `\n❌ ${loi} kiểm tra hỏng` : '\n✅ Khung ảnh theo mùa + ảnh không nền: mọi kiểm tra đạt')
    process.exit(loi ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
