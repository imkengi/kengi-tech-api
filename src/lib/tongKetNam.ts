/**
 * TỔNG KẾT NĂM CỦA CỬA HÀNG — «Kengi Wrapped» (01/01/2027, chủ shop: «warp cho Kengi»).
 *
 * Mỗi cửa hàng xem lại một năm của mình theo con số: bao nhiêu phiếu, tháng nào cao nhất, ngày kỷ lục, hàng nào bán chạy…
 * Web dựng thành các trang xem như story (FE features/wrapped); tệp này chỉ TÍNH SỐ.
 *
 * LUẬT (để con số trùng với trang Tổng Quan):
 *   - Ngày bán = ngày chứng từ `COALESCE(transactionDate, createdAt)`, cắt năm theo GIỜ VIỆT NAM (lib/kyTongQuan).
 *   - Bỏ phiếu đã huỷ / đã trả cả phiếu (`voided`, `returned`); phiếu GHI NỢ (`partial`) vẫn là đơn bán thật.
 *   - Số lượng hàng theo ĐƠN VỊ GỐC (`baseQuantity`, bằng 0 thì `quantity`).
 *   - Thiếu dữ liệu thì BỎ trang đó (trả null / danh sách rỗng), không bịa và không vẽ số 0: cửa hàng chỉ bán sàn không có
 *     «khách mua nhiều», phiếu chỉ có ngày không có giờ thì không có «giờ đông nhất», năm trước thiếu tháng thì không so.
 *   - Đọc hỏng thì NÉM — route trả 500, web nói «chưa đọc được», không bao giờ thành «năm nay bán 0 phiếu».
 *   - KHÔNG có lãi lỗ, không xếp hạng nhân viên: đây là thứ người ta mở cho nhau xem.
 *
 * Truy vấn TUẦN TỰ, cố ý: mỗi cửa hàng chỉ có một kết nối CSDL trên máy chủ thật (PRISMA_POOL_SIZE = 1).
 * Bộ kiểm: scripts/check-tong-ket-nam.ts.
 */
import { NGAY_CHUNG_TU, sqlNgayChungTu, phanTramDoi } from './kyTongQuan'
import { sqlChiNhanh } from './sqlChiNhanh'
import { nguonCuaPhieu, TEN_NGUOI_TAO_KIOTVIET, TEN_NGUOI_TAO_MISA, type NguonPhieu } from './nguonPhieu'
import { coBangCuaHang, HD_DA_PHAT_HANH } from './demHoaDonDienTu'

const LECH_VN = 7 * 3600_000
const MOT_NGAY = 86_400_000

/** Ít hơn ngần này thì chưa đủ để kể lại một năm — web nói «chưa đủ phiếu» thay vì khoe «ngày kỷ lục: 2 phiếu». */
export const IT_NHAT_PHIEU = 50
export const IT_NHAT_NGAY_BAN = 10
/** Ít khách có tên hơn ngần này thì không có trang «khách mua nhiều» (cửa hàng bán sàn: sàn che tên khách). */
export const IT_NHAT_KHACH = 5
/** Kênh phụ dưới ngần này phần trăm số phiếu thì không đủ để gọi là «bán nhiều kênh». */
const KENH_PHU_TOI_THIEU = 0.01

/* ─── Kiểu trả về ─────────────────────────────────────────────────────────── */

export interface NgayBan { ngay: string; soPhieu: number; doanhThu: number }

export type KenhBan = 'cua-hang' | 'xe' | 'shopee' | 'tiktok' | 'lazada' | 'mii' | 'san'
export const NHAN_KENH: Record<KenhBan, string> = {
    'cua-hang': 'Tại cửa hàng',
    xe: 'Bán trên xe',
    shopee: 'Shopee',
    tiktok: 'TikTok Shop',
    lazada: 'Lazada',
    mii: 'Shopee MII',
    san: 'Sàn khác',
}

export type MaDanhHieu = 'vua-ngay-doi' | 'day-som' | 'khong-ngu' | 'tang-toc' | 'ban-si' | 'khach-ruot' | 'ben-bi' | 'cham-chi'
export interface DanhHieu { ma: MaDanhHieu; ten: string; moTa: string }

export interface TongKetNam {
    nam: number
    /** false = quá ít phiếu để kể lại một năm — web không dựng trang nào */
    duSo: boolean
    /** năm đã hết chưa (giờ VN) — chưa hết thì mọi số là «tính tới hôm nay» */
    daHetNam: boolean
    /** quãng được tính: đầu năm (hoặc ngày bán đầu tiên, nếu cửa hàng mở giữa năm) → cuối năm / hôm nay */
    tu: string
    den: string
    /** cửa hàng bắt đầu có phiếu giữa năm (không có phiếu năm trước, phiếu đầu sau 15/01) */
    moGiuaNam: boolean
    soPhieu: number
    doanhThu: number
    /** tiền trung bình một phiếu */
    trungBinhPhieu: number
    /** số của năm trước, chỉ khi năm trước bán đủ tháng và năm nay đã hết — không thì null, không so khập khiễng */
    namTruoc: { nam: number; soPhieu: number; doanhThu: number; phanTram: number | null } | null
    /** đủ 12 tháng, tháng không bán ghi 0 */
    thang: { thang: number; soPhieu: number; doanhThu: number }[]
    thangCao: number
    /** ngày doanh thu cao nhất + gấp mấy lần một ngày bán bình thường (trung vị) */
    ngayKyLuc: NgayBan & { gapMayLan: number | null }
    soNgayBan: number
    /** số ngày trong quãng được tính */
    tongNgay: number
    /** chuỗi ngày bán liền nhau dài nhất */
    chuoiDai: { soNgay: number; tu: string; den: string }
    /** doanh thu từng ngày của năm, phần tử 0 = 01/01 — để vẽ lịch cả năm */
    lich: number[]
    /** số phiếu theo giờ 0..23; null = phiếu không có giờ bán thật */
    gio: { theoGio: number[]; cao: number; phanTram: number } | null
    /** số phiếu theo thứ, 1 = thứ Hai … 7 = Chủ nhật */
    thu: { theoThu: number[]; cao: number }
    banChay: { ten: string; donVi: string; soLuong: number; soPhieu: number; doanhThu: number }[]
    soMatHang: number
    khach: { soKhach: number; khachMoi: number | null; top: { ten: string; soPhieu: number; doanhThu: number }[] } | null
    /** chỉ có khi bán từ 2 kênh trở lên */
    kenh: { kenh: KenhBan; nhan: string; soPhieu: number; doanhThu: number }[]
    /** số phiếu đã có hoá đơn điện tử xuất từ Kengi; null = cửa hàng không dùng hoặc chưa xuất tờ nào */
    hoaDon: number | null
    danhHieu: DanhHieu
    /** lúc máy chủ tính (ISO) */
    tinhLuc: string
}

/* ─── Lịch (giờ Việt Nam) ─────────────────────────────────────────────────── */

const hai = (n: number) => String(n).padStart(2, '0')
/** 00:00 ngày 01/01 của năm `y`, giờ VN. */
export const dauNamVN = (y: number): Date => new Date(Date.UTC(y, 0, 1) - LECH_VN)
/** Ngày VN của một mốc: 'YYYY-MM-DD'. */
export const ngayVN = (moc: Date): string => new Date(moc.getTime() + LECH_VN).toISOString().slice(0, 10)
/** Năm VN của một mốc. */
export const namVN = (moc: Date): number => new Date(moc.getTime() + LECH_VN).getUTCFullYear()
/** Số thứ tự ngày trên trục thời gian — để trừ hai ngày lịch, không dính múi giờ. */
const soNgayLich = (ngay: string): number => Math.round(Date.parse(`${ngay}T00:00:00Z`) / MOT_NGAY)
/** 1 = thứ Hai … 7 = Chủ nhật. */
const thuCua = (ngay: string): number => new Date(`${ngay}T00:00:00Z`).getUTCDay() || 7

/** Năm xem được: từ 2020 tới năm hiện tại (giờ VN). Không hợp lệ ⇒ null. */
export function namHopLe(x: unknown, now: Date = new Date()): number | null {
    const s = String(x ?? '').trim()
    if (!/^\d{4}$/.test(s)) return null
    const y = Number(s)
    return y >= 2020 && y <= namVN(now) ? y : null
}

/* ─── Phần thuần: từ các dòng CSDL ra bản tổng kết ────────────────────────── */

export interface DongTho {
    /** mỗi ngày có bán một dòng, GỒM CẢ năm trước (để so và để biết cửa hàng đã mở từ bao giờ) */
    ngay: NgayBan[]
    /** số phiếu theo giờ; `khongGio` = phiếu đứng đúng 00:00:00 giờ VN hoặc giờ UTC (chỉ có ngày, không có giờ) */
    gio: { gio: number; soPhieu: number; khongGio: number }[]
    nguon: { tienTo: string; kenh: string; nguoiTao: string | null; soPhieu: number; doanhThu: number }[]
    banChay: TongKetNam['banChay']
    soMatHang: number
    /** 10 khách mua nhiều tiền nhất */
    khach: { ten: string; soPhieu: number; doanhThu: number }[]
    soKhach: number
    khachMoi: number
    hoaDon: number | null
}

/** Chuỗi ngày liền nhau dài nhất trong danh sách ngày ĐÃ XẾP tăng dần; bằng nhau thì lấy chuỗi sớm hơn. */
export function chuoiNgayDai(ngay: string[]): { soNgay: number; tu: string; den: string } {
    let tot = { soNgay: 0, tu: '', den: '' }
    let dau = 0
    for (let i = 0; i < ngay.length; i++) {
        if (i > 0 && soNgayLich(ngay[i]) !== soNgayLich(ngay[i - 1]) + 1) dau = i
        const dai = i - dau + 1
        if (dai > tot.soNgay) tot = { soNgay: dai, tu: ngay[dau], den: ngay[i] }
    }
    return tot
}

const trungVi = (so: number[]): number => {
    if (!so.length) return 0
    const x = [...so].sort((a, b) => a - b)
    const g = Math.floor(x.length / 2)
    return x.length % 2 ? x[g] : (x[g - 1] + x[g]) / 2
}

/** Kênh BÁN của một phiếu: KiotViet / sổ MISA là nơi LẬP phiếu chứ không phải kênh bán ⇒ gom về «Tại cửa hàng». */
export function kenhCuaPhieu(nguon: NguonPhieu, channel: string): KenhBan {
    if (nguon === 'shopee' || nguon === 'tiktok' || nguon === 'lazada' || nguon === 'mii' || nguon === 'san') return nguon
    return nguon === 'xe' || channel === 'van' ? 'xe' : 'cua-hang'
}

const soVN = (n: number) => Math.round(n).toLocaleString('vi-VN')
const ngayGon = (ngay: string) => `${ngay.slice(8, 10)}/${ngay.slice(5, 7)}`
const tenGio = (h: number) => (h === 0 ? '0 giờ đêm' : h < 11 ? `${h} giờ sáng` : h < 13 ? `${h} giờ trưa` : h < 18 ? `${h - 12} giờ chiều` : h < 22 ? `${h - 12} giờ tối` : `${h - 12} giờ đêm`)

/**
 * Danh hiệu của năm: xét lần lượt từ nét RIÊNG nhất tới nét ai cũng có, dính cái nào lấy cái đó. Câu giải thích luôn kèm
 * con số thật đã làm nên danh hiệu.
 */
export function chonDanhHieu(x: {
    ngay: NgayBan[]
    gio: TongKetNam['gio']
    doanhThu: number
    trungBinhPhieu: number
    namTruoc: TongKetNam['namTruoc']
    topKhach: number
    coKhach: boolean
    soNgayBan: number
    tongNgay: number
}): DanhHieu {
    const nam5 = [...x.ngay].sort((a, b) => b.doanhThu - a.doanhThu).slice(0, 5)
    const doi = nam5.filter(d => d.ngay.slice(5, 7) === d.ngay.slice(8, 10))
    if (nam5.length === 5 && doi.length >= 3) {
        const ds = doi.map(d => ngayGon(d.ngay)).sort((a, b) => a.slice(3).localeCompare(b.slice(3)))
        return { ma: 'vua-ngay-doi', ten: 'Vua ngày đôi', moTa: `${doi.length} trong 5 ngày bán cao nhất năm là ngày đôi: ${ds.join(', ')}.` }
    }
    if (x.gio && x.gio.cao >= 4 && x.gio.cao <= 8 && x.gio.phanTram >= 45) {
        return { ma: 'day-som', ten: 'Dậy sớm mở hàng', moTa: `${Math.round(x.gio.phanTram)}% số phiếu cả năm được lập trong khung ${tenGio(x.gio.cao)}.` }
    }
    if (x.gio) {
        const tong = x.gio.theoGio.reduce((a, b) => a + b, 0)
        const dem = x.gio.theoGio.reduce((a, b, h) => a + (h >= 22 || h < 6 ? b : 0), 0)
        if (tong > 0 && dem / tong >= 0.2) {
            return { ma: 'khong-ngu', ten: 'Cửa hàng không ngủ', moTa: `${Math.round((dem / tong) * 100)}% số đơn về trong khoảng 10 giờ đêm tới 6 giờ sáng.` }
        }
    }
    if (x.namTruoc?.phanTram != null && x.namTruoc.phanTram >= 20) {
        return { ma: 'tang-toc', ten: 'Tăng tốc', moTa: `Doanh thu hơn năm ${x.namTruoc.nam} tới ${soVN(x.namTruoc.phanTram)}%.` }
    }
    if (x.trungBinhPhieu >= 3_000_000) {
        return { ma: 'ban-si', ten: 'Tay buôn lớn', moTa: `Trung bình mỗi phiếu ${(x.trungBinhPhieu / 1e6).toLocaleString('vi-VN', { maximumFractionDigits: 1 })} triệu đồng.` }
    }
    if (x.coKhach && x.doanhThu > 0 && x.topKhach / x.doanhThu >= 0.4) {
        return { ma: 'khach-ruot', ten: 'Nhiều khách ruột', moTa: `10 khách thân nhất góp ${Math.round((x.topKhach / x.doanhThu) * 100)}% doanh thu cả năm.` }
    }
    if (x.tongNgay >= 300 && x.soNgayBan / x.tongNgay >= 0.97) {
        return { ma: 'ben-bi', ten: 'Bền bỉ', moTa: `Bán hàng ${soVN(x.soNgayBan)} trên ${soVN(x.tongNgay)} ngày.` }
    }
    return { ma: 'cham-chi', ten: 'Chăm chỉ từng ngày', moTa: `${soVN(x.soNgayBan)} ngày có bán hàng trong năm.` }
}

/** Dựng bản tổng kết từ các dòng đã đọc — hàm THUẦN, bộ kiểm chạy thẳng vào đây. */
export function dungTongKetNam(nam: number, d: DongTho, now: Date = new Date()): TongKetNam {
    const homNay = ngayVN(now)
    const daHetNam = now.getTime() >= dauNamVN(nam + 1).getTime()
    const dauNam = `${nam}-01-01`
    const cuoi = daHetNam ? `${nam}-12-31` : homNay

    const xep = [...d.ngay].sort((a, b) => a.ngay.localeCompare(b.ngay))
    const trongNam = xep.filter(x => x.ngay.startsWith(`${nam}-`))
    const truoc = xep.filter(x => x.ngay.startsWith(`${nam - 1}-`))
    const tong = (ds: NgayBan[], k: 'soPhieu' | 'doanhThu') => ds.reduce((a, b) => a + b[k], 0)
    const soPhieu = tong(trongNam, 'soPhieu')
    const doanhThu = Math.round(tong(trongNam, 'doanhThu'))
    const soNgayBan = trongNam.length

    // Cửa hàng đã bán từ năm trước ⇒ tính từ 01/01. Chưa có phiếu năm trước ⇒ tính từ phiếu đầu tiên: mấy tháng chưa mở
    // không phải «ngày nghỉ». Phiếu đầu trong nửa đầu tháng 1 thì coi như mở từ đầu năm (nghỉ Tết dương, đầu năm ít khách).
    const ngayDau = trongNam[0]?.ngay ?? dauNam
    const moGiuaNam = truoc.length === 0 && ngayDau > `${nam}-01-15`
    const tu = moGiuaNam ? ngayDau : dauNam
    // phiếu có thể ghi ngày SAU hôm nay (lập trước cho ngày giao) ⇒ quãng tính phải trùm tới phiếu cuối
    const den = [cuoi, trongNam[trongNam.length - 1]?.ngay ?? cuoi].sort()[1]
    const tongNgay = Math.max(soNgayBan, soNgayLich(den) - soNgayLich(tu) + 1)

    const thang = Array.from({ length: 12 }, (_, i) => ({ thang: i + 1, soPhieu: 0, doanhThu: 0 }))
    const theoThu = [0, 0, 0, 0, 0, 0, 0]
    const lich = new Array(soNgayLich(`${nam}-12-31`) - soNgayLich(dauNam) + 1).fill(0)
    for (const x of trongNam) {
        const t = thang[Number(x.ngay.slice(5, 7)) - 1]
        t.soPhieu += x.soPhieu
        t.doanhThu += x.doanhThu
        theoThu[thuCua(x.ngay) - 1] += x.soPhieu
        lich[soNgayLich(x.ngay) - soNgayLich(dauNam)] = Math.round(x.doanhThu)
    }
    for (const t of thang) t.doanhThu = Math.round(t.doanhThu)
    const viTriCao = (so: number[]) => so.reduce((tot, v, i) => (v > so[tot] ? i : tot), 0)
    const thangCao = viTriCao(thang.map(t => t.doanhThu)) + 1

    const caoNhat = trongNam.reduce<NgayBan | null>((a, b) => (!a || b.doanhThu > a.doanhThu ? b : a), null) ?? { ngay: dauNam, soPhieu: 0, doanhThu: 0 }
    const binhThuong = trungVi(trongNam.map(x => x.doanhThu))
    const ngayKyLuc = {
        ngay: caoNhat.ngay, soPhieu: caoNhat.soPhieu, doanhThu: Math.round(caoNhat.doanhThu),
        gapMayLan: binhThuong > 0 ? Math.round((caoNhat.doanhThu / binhThuong) * 10) / 10 : null,
    }

    // So năm trước chỉ khi CẢ HAI năm đều trọn: năm nay đã hết, năm trước có bán ở ít nhất 11 tháng
    const soThangTruoc = new Set(truoc.map(x => x.ngay.slice(5, 7))).size
    const dtTruoc = Math.round(tong(truoc, 'doanhThu'))
    const namTruoc = daHetNam && soThangTruoc >= 11 && dtTruoc > 0
        ? { nam: nam - 1, soPhieu: tong(truoc, 'soPhieu'), doanhThu: dtTruoc, phanTram: phanTramDoi(doanhThu, dtTruoc) }
        : null

    // Giờ bán: phiếu nhập từ phần mềm cũ có khi chỉ có NGÀY (giờ đứng 00:00 giờ VN hoặc 07:00 = 00:00 UTC). Quá 30% phiếu như
    // vậy, hoặc gần hết phiếu dồn đúng một giờ ⇒ giờ không nói lên điều gì, bỏ hẳn.
    const theoGio = new Array(24).fill(0)
    let khongGio = 0
    for (const g of d.gio) {
        if (g.gio >= 0 && g.gio < 24) theoGio[g.gio] += g.soPhieu
        khongGio += g.khongGio
    }
    const tongGio = theoGio.reduce((a, b) => a + b, 0)
    const gioCao = viTriCao(theoGio)
    const gio = tongGio > 0 && khongGio / tongGio <= 0.3 && theoGio[gioCao] / tongGio < 0.9
        ? { theoGio, cao: gioCao, phanTram: Math.round((theoGio[gioCao] / tongGio) * 1000) / 10 }
        : null

    const gomKenh = new Map<KenhBan, { soPhieu: number; doanhThu: number }>()
    for (const n of d.nguon) {
        const k = kenhCuaPhieu(nguonCuaPhieu({ receiptNumber: n.tienTo, channel: n.kenh, createdByName: n.nguoiTao }), n.kenh)
        const co = gomKenh.get(k) ?? { soPhieu: 0, doanhThu: 0 }
        gomKenh.set(k, { soPhieu: co.soPhieu + n.soPhieu, doanhThu: co.doanhThu + n.doanhThu })
    }
    const dsKenh = [...gomKenh].map(([kenh, v]) => ({ kenh, nhan: NHAN_KENH[kenh], soPhieu: v.soPhieu, doanhThu: Math.round(v.doanhThu) }))
        .sort((a, b) => b.soPhieu - a.soPhieu)
    const nhieuKenh = dsKenh.length >= 2 && dsKenh[1].soPhieu / Math.max(1, soPhieu) >= KENH_PHU_TOI_THIEU

    const coKhach = d.soKhach >= IT_NHAT_KHACH && d.khach.length > 0
    const trungBinhPhieu = soPhieu > 0 ? Math.round(doanhThu / soPhieu) : 0
    return {
        nam,
        duSo: soPhieu >= IT_NHAT_PHIEU && soNgayBan >= IT_NHAT_NGAY_BAN && doanhThu > 0,
        daHetNam, tu, den, moGiuaNam,
        soPhieu, doanhThu, trungBinhPhieu, namTruoc,
        thang, thangCao, ngayKyLuc,
        soNgayBan, tongNgay, chuoiDai: chuoiNgayDai(trongNam.map(x => x.ngay)),
        lich, gio,
        thu: { theoThu, cao: viTriCao(theoThu) + 1 },
        banChay: d.banChay, soMatHang: d.soMatHang,
        khach: coKhach
            ? { soKhach: d.soKhach, khachMoi: soThangTruoc >= 11 ? d.khachMoi : null, top: d.khach.slice(0, 3) }
            : null,
        kenh: nhieuKenh ? dsKenh : [],
        hoaDon: d.hoaDon && d.hoaDon > 0 ? d.hoaDon : null,
        danhHieu: chonDanhHieu({
            ngay: trongNam, gio, doanhThu, trungBinhPhieu, namTruoc,
            topKhach: tong(d.khach.map(k => ({ ngay: '', soPhieu: k.soPhieu, doanhThu: k.doanhThu })), 'doanhThu'),
            coKhach, soNgayBan, tongNgay,
        }),
        tinhLuc: now.toISOString(),
    }
}

/** Bản cho người KHÔNG xem được danh sách khách: giữ số đếm, bỏ tên. */
export function anTenKhach(x: TongKetNam): TongKetNam {
    return x.khach ? { ...x, khach: { ...x.khach, top: [] } } : x
}

/* ─── Phần đọc CSDL ───────────────────────────────────────────────────────── */

/** Tính tổng kết năm `nam` của một cửa hàng (`branchId` null = cả cửa hàng). Chỉ ĐỌC, từng câu một. */
export async function tinhTongKetNam(prisma: any, opts: { nam: number; branchId?: string | null; now?: Date }): Promise<TongKetNam> {
    const { nam } = opts
    const now = opts.now ?? new Date()
    const branchId = opts.branchId ?? null
    const dau = dauNamVN(nam)
    const cuoi = new Date(dauNamVN(nam + 1).getTime() - 1)
    const NB = NGAY_CHUNG_TU('t')
    const VN = `(${NB} + interval '7 hours')`
    /** phiếu bán thật trong quãng [a, b] của phạm vi chi nhánh đang xem */
    const loc = (a: string, b: string, cn: string) =>
        `t.status NOT IN ('voided', 'returned') AND ${sqlNgayChungTu('t', a, b)} AND ${sqlChiNhanh('t."branchId"', cn)}`
    const so = (v: unknown) => Number(v ?? 0) || 0

    const ngay: any[] = await prisma.$queryRawUnsafe(
        `SELECT to_char(${VN}, 'YYYY-MM-DD') AS ngay, COUNT(*)::int AS so_phieu, COALESCE(SUM(t.total), 0)::float8 AS doanh_thu
         FROM "Transaction" t WHERE ${loc('$1', '$2', '$3')} GROUP BY 1`,
        dauNamVN(nam - 1), cuoi, branchId,
    )
    const gio: any[] = await prisma.$queryRawUnsafe(
        `SELECT EXTRACT(HOUR FROM ${VN})::int AS gio, COUNT(*)::int AS so_phieu,
                COUNT(*) FILTER (WHERE to_char(${VN}, 'HH24:MI:SS') IN ('00:00:00', '07:00:00'))::int AS khong_gio
         FROM "Transaction" t WHERE ${loc('$1', '$2', '$3')} GROUP BY 1`,
        dau, cuoi, branchId,
    )
    // gom theo đúng các dấu mà lib/nguonPhieu nhìn vào (tiền tố số phiếu, kênh, tên người tạo của cổng đồng bộ)
    const nguon: any[] = await prisma.$queryRawUnsafe(
        `SELECT COALESCE(substring(t."receiptNumber" from '^ONLINE-[A-Z]+-'), substring(t."receiptNumber" from '^ONLINE-'), '') AS tien_to,
                COALESCE(t.channel, '') AS kenh,
                CASE WHEN t."createdByName" IN ($4, $5) THEN t."createdByName" END AS nguoi_tao,
                COUNT(*)::int AS so_phieu, COALESCE(SUM(t.total), 0)::float8 AS doanh_thu
         FROM "Transaction" t WHERE ${loc('$1', '$2', '$3')} GROUP BY 1, 2, 3`,
        dau, cuoi, branchId, TEN_NGUOI_TAO_KIOTVIET, TEN_NGUOI_TAO_MISA,
    )
    const hang: any[] = await prisma.$queryRawUnsafe(
        `SELECT COALESCE(MAX(p.name), MAX(ti."productName"), '') AS ten, COALESCE(MAX(p."baseUnit"), '') AS don_vi,
                COALESCE(SUM(ti."lineTotal"), 0)::float8 AS doanh_thu,
                COALESCE(SUM(COALESCE(NULLIF(ti."baseQuantity", 0), ti.quantity)), 0)::float8 AS so_luong,
                COUNT(DISTINCT t.id)::int AS so_phieu, (COUNT(*) OVER ())::int AS so_mat_hang
         FROM "TransactionItem" ti
         JOIN "Transaction" t ON t.id = ti."transactionId"
         LEFT JOIN "Product" p ON p.id = ti."productId"
         WHERE ${loc('$1', '$2', '$3')}
         GROUP BY ti."productId" ORDER BY doanh_thu DESC LIMIT 5`,
        dau, cuoi, branchId,
    )
    // khách: bỏ đơn sàn (sàn che tên, đơn MII gắn một khách chung) và «Khách lẻ». Khách mới = lần mua ĐẦU TIÊN nằm trong năm.
    const khach: any[] = await prisma.$queryRawUnsafe(
        `SELECT x.ten, x.so_phieu, x.doanh_thu, (COUNT(*) OVER ())::int AS so_khach, (COUNT(*) FILTER (WHERE x.lan_dau >= $1) OVER ())::int AS khach_moi
         FROM (
            SELECT MAX(c.name) AS ten, MIN(${NB}) AS lan_dau,
                   COUNT(*) FILTER (WHERE ${sqlNgayChungTu('t', '$1', '$2')})::int AS so_phieu,
                   COALESCE(SUM(t.total) FILTER (WHERE ${sqlNgayChungTu('t', '$1', '$2')}), 0)::float8 AS doanh_thu
            FROM "Transaction" t JOIN "Customer" c ON c.id = t."customerId"
            WHERE t.status NOT IN ('voided', 'returned') AND t.channel <> 'online' AND ${sqlChiNhanh('t."branchId"', '$3')}
            GROUP BY t."customerId"
         ) x
         WHERE x.so_phieu > 0 AND lower(COALESCE(x.ten, '')) NOT LIKE 'khách lẻ%'
         ORDER BY x.doanh_thu DESC LIMIT 10`,
        dau, cuoi, branchId,
    )
    // hoá đơn điện tử không gắn chi nhánh ⇒ chỉ đếm khi xem cả cửa hàng; bảng tạo lười ⇒ dò trước khi đọc
    let hoaDon: number | null = null
    if (!branchId && await coBangCuaHang(prisma, 'EInvoice')) {
        const r: any[] = await prisma.$queryRawUnsafe(
            `SELECT COUNT(DISTINCT e."transactionId")::int AS n FROM "EInvoice" e
             WHERE e.status = ANY($3::text[]) AND e."createdAt" >= $1 AND e."createdAt" <= $2`,
            dau, cuoi, HD_DA_PHAT_HANH,
        )
        hoaDon = so(r[0]?.n)
    }

    return dungTongKetNam(nam, {
        ngay: ngay.map(r => ({ ngay: String(r.ngay), soPhieu: so(r.so_phieu), doanhThu: so(r.doanh_thu) })),
        gio: gio.map(r => ({ gio: so(r.gio), soPhieu: so(r.so_phieu), khongGio: so(r.khong_gio) })),
        nguon: nguon.map(r => ({
            tienTo: String(r.tien_to ?? ''), kenh: String(r.kenh ?? ''), nguoiTao: r.nguoi_tao ?? null,
            soPhieu: so(r.so_phieu), doanhThu: so(r.doanh_thu),
        })),
        banChay: hang.map(r => ({
            ten: String(r.ten), donVi: String(r.don_vi ?? ''), soPhieu: so(r.so_phieu),
            soLuong: Math.round(so(r.so_luong) * 100) / 100, doanhThu: Math.round(so(r.doanh_thu)),
        })),
        soMatHang: so(hang[0]?.so_mat_hang),
        khach: khach.map(r => ({ ten: String(r.ten ?? ''), soPhieu: so(r.so_phieu), doanhThu: Math.round(so(r.doanh_thu)) })),
        soKhach: so(khach[0]?.so_khach),
        khachMoi: so(khach[0]?.khach_moi),
        hoaDon,
    }, now)
}
