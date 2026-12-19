/**
 * BẢNG ĐỐI SOÁT THANH TOÁN CỦA S-RETAIL (19/12/2026) — phần THUẦN: không CSDL, không mạng.
 *
 * Chủ shop 19/12/2026: «trong cái link đối soát mới có đơn giá xuất nha» ⇒ đơn giá trên hoá đơn điện tử của đơn Shopee MII là cột
 * «Giá bán» của bảng này, không phải số suy ra từ nơi khác. Mỗi kỳ thanh toán S-Retail thêm một trang tính vào CÙNG tệp:
 *   · trang bán hàng: Giá bán (người mua trả cho MỘT cái), Phí dịch vụ, Khấu trừ thuế, Giá trị còn lại (tiền về cửa hàng);
 *   · trang «… Đền bù»: Đơn giá, Giá trị đền bù — S-Retail đền hàng hỏng / mất, KHÔNG phải bán cho người mua.
 * Một trang chung «Xuất hóa đơn» liệt kê đơn mà người mua XIN HOÁ ĐƠN mang tên mình (services/khachXinHoaDonMii).
 * Dòng số lượng ÂM = S-Retail lấy lại tiền của đơn đã trả ở kỳ trước (khách trả hàng) ⇒ cộng ròng qua MỌI kỳ.
 *
 * Nhận trang theo TÊN CỘT và lấy kỳ từ cột «Kỳ thanh toán»: tệp tải về dạng xlsx bị Google bỏ dấu «/» trong tên trang tính.
 * Hoá đơn đã lên cơ quan thuế thì không rút lại được ⇒ dòng nào đọc không chắc thì mang LÝ DO và đơn đó không xuất, không đoán.
 *
 * Bộ soát: check:doi-soat-mii.
 */
import { docMaSo, khoaChu, sach, timBang, type BangDaTim, type BangTho } from './miiShopee'
import type { GiaKhachMon } from './hoaDonMii'
import type { LoaiHoaDon } from './yeuCauHoaDon'

const COT = {
    ky: 'Kỳ thanh toán', sn: 'Mã đơn hàng', ma: 'Mã sản phẩm', ten: 'Tên hàng hóa', soLuong: 'Số lượng',
    giaBan: 'Giá bán', phi: 'Phí dịch vụ', thue: 'Khấu trừ thuế', conLai: 'Giá trị còn lại',
    donGia: 'Đơn giá', denBu: 'Giá trị đền bù',
} as const
const BAT_BUOC_BAN = [COT.ky, COT.sn, COT.ma, COT.soLuong, COT.giaBan, COT.phi, COT.thue, COT.conLai] as const
const BAT_BUOC_DEN_BU = [COT.ky, COT.sn, COT.ma, COT.soLuong, COT.donGia, COT.denBu] as const
/** Trang khách xin hoá đơn. Không có cột tên công ty: «Họ & Tên» là tên người mua. */
const COT_XIN = { mst: 'Mã số thuế', yeuCau: 'Yêu cầu hóa đơn', loai: 'Loại hóa đơn', ten: 'Họ & Tên', diaChi: 'Địa chỉ', email: 'Email' } as const
const BAT_BUOC_XIN = [COT.sn, COT_XIN.mst] as const

export type LoaiDoiSoat = 'ban' | 'den-bu'

export interface DongDoiSoat {
    /** Kỳ thanh toán đúng chữ trong bảng: «07/12/2026-13/12/2026» */
    ky: string
    loai: LoaiDoiSoat
    /** Thứ tự trong (kỳ, loại), đếm từ 1 — khoá lưu. */
    stt: number
    trang: string
    soDong: number
    sn: string
    /** Mã phân loại của S-Retail = phần sau dấu «_» của «Mã sản phẩm»; trùng OnlineOrderItem.externalItemId. */
    modelId: string
    ten: string
    /** Âm = S-Retail lấy lại. */
    soLuong: number
    /** Giá bán MỘT cái (trang đền bù: đơn giá đền). */
    giaBan: number
    phi: number
    thue: number
    conLai: number
    /** Vì sao dòng này không tin được; null = đọc đủ và khớp phép tính. */
    loi: string | null
}

export interface KyDoiSoat {
    ky: string
    loai: LoaiDoiSoat
    trang: string[]
    soDong: number
    soDon: number
    /** Σ Giá bán × Số lượng (đã trừ dòng lấy lại). */
    tienBan: number
    tienVe: number
    /** Tổng in sẵn trên bảng. Là công thức SUBTOTAL — người bên kia đang lọc dòng thì số này nhỏ đi ⇒ chỉ để nhắc, không chặn. */
    tongIn: number | null
    dongLoi: number
}

/** Một đơn mà người mua xin hoá đơn mang tên mình. THÔNG TIN CÁ NHÂN: chỉ ghi lên phiếu của đơn — không đưa vào cảnh báo, tin báo, log. */
export interface KhachXinHoaDon {
    sn: string
    loai: LoaiHoaDon
    /** Tên NGƯỜI mua. */
    ten: string
    mst: string
    diaChi: string
    email: string
}

export interface KetQuaDocDoiSoat {
    dong: DongDoiSoat[]
    ky: KyDoiSoat[]
    canhBao: string[]
    /** Trang mang tên một kỳ thanh toán, hoặc trang «Xuất hóa đơn», có chữ mà không đủ cột ⇒ KHÔNG đọc được (có thể có dòng lấy lại
     *  tiền, có khách xin hoá đơn) — người gọi coi là lỗi cả tệp. Trang trắng (bên kia mới tạo, chưa điền) thì bỏ qua. */
    trangLa: string[]
    /** Đơn khách xin hoá đơn, mỗi đơn một mục. null = tệp không có trang này ⇒ KHÔNG biết khách nào xin, khác với [] = không ai xin. */
    khachXin: KhachXinHoaDon[] | null
}

/** Số CÓ DẤU, có lẻ: «1234,56», «123.450», «1.234,56», «-12.345», «(12.345)». Dạng khác ⇒ null. */
export function docSoCoDau(v: unknown): number | null {
    if (typeof v === 'number') return Number.isFinite(v) ? v : null
    let s = sach(v).replace(/\s/g, '').replace(/(vnđ|vnd|đ|₫)$/i, '')
    let dau = 1
    const ngoac = /^\((.+)\)$/.exec(s)
    if (ngoac) { dau = -1; s = ngoac[1] } else if (/^[-−–]/.test(s)) { dau = -1; s = s.slice(1) }
    // dấu ngăn nghìn và dấu thập phân phải KHÁC nhau; một dấu đứng trước đúng ba chữ số cuối là ngăn nghìn
    const m = /^(\d{1,3}(?:\.\d{3})+)(?:,(\d{1,2}))?$/.exec(s) || /^(\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(s) || /^(\d+)(?:[.,](\d{1,2}))?$/.exec(s)
    return m ? dau * Number(`${m[1].replace(/[.,]/g, '')}.${m[2] || 0}`) : null
}

/** «07/12/2026 - 13/12/2026» ⇒ «07/12/2026-13/12/2026»; không phải hai ngày ⇒ null. */
export function docKy(v: unknown): string | null {
    const m = /^(\d{2}\/\d{2}\/\d{4})\s*[-–]\s*(\d{2}\/\d{2}\/\d{4})$/.exec(sach(v))
    return m ? `${m[1]}-${m[2]}` : null
}
/** Khoá sắp xếp: ngày cuối kỳ dạng năm-tháng-ngày. */
export const khoaKy = (ky: string) => ky.slice(-10).split('/').reverse().join('-')

/** Tên trang tính mang một kỳ thanh toán — xlsx tải về mất dấu «/»: «07122026-13122026», «07122026-13122026 Đền bù». */
const TEN_TRANG_KY = /\d{2}\/?\d{2}\/?\d{4}\s*[-–]\s*\d{2}\/?\d{2}\/?\d{4}/
const MA_DON = /^[0-9A-Z]{8,32}$/

const o = (t: BangDaTim, hang: unknown[], ten: string) => hang[t.cot.get(khoaChu(ten))!]

/** «hoá đơn» và «hóa đơn» là hai cách bỏ dấu của cùng một chữ — bên kia gõ tay tên cột, tên trang. */
const motCachBoDau = (s: string) => s.replace(/hoá/g, 'hóa')

/** Mã số thuế: ô dạng SỐ mất số 0 đứng đầu (10 số còn 9, 12 số còn 11). */
function docMst(v: unknown): string {
    if (typeof v !== 'number') return sach(v).replace(/\s/g, '').slice(0, 20)
    const s = Number.isSafeInteger(v) && v > 0 ? String(v) : ''
    return s.length === 9 || s.length === 11 ? `0${s}` : s
}

/** Các đơn khách xin hoá đơn trên trang `t`, gộp vào `ra` (đơn nhiều món nằm ở nhiều dòng ⇒ lấy ô có chữ đầu tiên). */
function docKhachXin(t: BangDaTim, ra: Map<string, KhachXinHoaDon>, canhBao: string[]): void {
    const cot = new Map([...t.cot].map(([k, i]) => [motCachBoDau(k), i]))
    for (let r = t.tieuDe + 1; r < t.dong.length; r++) {
        const hang = t.dong[r] || []
        const lay = (ten: string) => hang[cot.get(khoaChu(ten)) ?? -1]
        // Ô bị Shopee che («N***n») thì coi như không có
        const chu = (ten: string, dai: number) => { const s = sach(lay(ten)); return s.includes('*') ? '' : s.slice(0, dai) }
        const sn = sach(lay(COT.sn)).toUpperCase()
        if (!sn || /^(n|no|không|khong|0|false)$/.test(khoaChu(lay(COT_XIN.yeuCau)))) continue
        if (!MA_DON.test(sn)) { canhBao.push(`Trang «${t.ten}» dòng ${t.dongDau + r}: không đọc được mã đơn của khách xin hoá đơn — bỏ qua dòng này`); continue }
        const oMst = docMst(lay(COT_XIN.mst)), mst = oMst.includes('*') ? '' : oMst
        const chuLoai = khoaChu(lay(COT_XIN.loai))
        const loai: LoaiHoaDon = /hộ/.test(chuLoai) ? 'ho_kd' : /công ty|doanh nghiệp/.test(chuLoai) ? 'cong_ty' : /cá nhân/.test(chuLoai) ? 'ca_nhan' : mst ? 'cong_ty' : 'ca_nhan'
        const x: KhachXinHoaDon = { sn, loai, ten: chu(COT_XIN.ten, 200), mst, diaChi: chu(COT_XIN.diaChi, 300), email: chu(COT_XIN.email, 120).toLowerCase() }
        // Cá nhân mà tên bị che hết: hoá đơn bán lẻ cũng chính là thứ họ nhận được. Công ty thì dù không đọc được gì vẫn phải có người xem.
        if (loai === 'ca_nhan' && !x.ten && !mst) continue
        const cu = ra.get(sn)
        ra.set(sn, cu ? { ...cu, ten: cu.ten || x.ten, mst: cu.mst || x.mst, diaChi: cu.diaChi || x.diaChi, email: cu.email || x.email } : x)
    }
}

/** Ô tổng in ở các dòng TRÊN tiêu đề, cùng cột với cột tiền. */
function tongInSan(t: BangDaTim, cotTien: string): number | null {
    for (let r = t.tieuDe - 1; r >= 0; r--) {
        const hang = t.dong[r] || []
        if (hang.some(x => khoaChu(x).startsWith('tổng cộng'))) return docSoCoDau(o(t, hang, cotTien))
    }
    return null
}

/** Đọc cả tệp. Trang không phải bảng đối soát thì bỏ qua; không có trang nào ⇒ `dong` rỗng, người gọi báo lỗi. */
export function docBangDoiSoat(bang: BangTho[]): KetQuaDocDoiSoat {
    const dong: DongDoiSoat[] = []
    const canhBao: string[] = []
    const trangLa: string[] = []
    const khachXin = new Map<string, KhachXinHoaDon>()
    let coTrangXin = false
    const tongIn = new Map<string, number | null>()
    for (const b of bang) {
        const ban = timBang([b], BAT_BUOC_BAN)
        const t = ban ?? timBang([b], BAT_BUOC_DEN_BU)
        if (!t) {
            const laTrangKy = TEN_TRANG_KY.test(b.ten)
            const xin = laTrangKy ? null : timBang([b], BAT_BUOC_XIN)
            if (xin) { coTrangXin = true; docKhachXin(xin, khachXin, canhBao) }
            else if ((laTrangKy || motCachBoDau(khoaChu(b.ten)) === 'xuất hóa đơn') && b.dong.some(h => (h || []).some(x => sach(x)))) trangLa.push(b.ten)
            continue
        }
        const loai: LoaiDoiSoat = ban ? 'ban' : 'den-bu'
        const kyTrongTrang = new Set<string>()
        for (let r = t.tieuDe + 1; r < t.dong.length; r++) {
            const hang = t.dong[r] || []
            const sn = sach(o(t, hang, COT.sn)).toUpperCase()
            if (!sn) continue
            const soDong = t.dongDau + r
            const ky = docKy(o(t, hang, COT.ky))
            if (!ky || !MA_DON.test(sn)) {
                canhBao.push(`Trang «${b.ten}» dòng ${soDong}: không đọc được ${ky ? `mã đơn «${sn.slice(0, 30)}»` : `kỳ thanh toán của đơn ${sn.slice(0, 30)}`} — bỏ qua dòng này`)
                continue
            }
            kyTrongTrang.add(ky)
            const modelId = docMaSo(sach(o(t, hang, COT.ma)).split('_').pop())
            const soLuong = docSoCoDau(o(t, hang, COT.soLuong))
            const giaBan = docSoCoDau(o(t, hang, ban ? COT.giaBan : COT.donGia))
            const phi = ban ? docSoCoDau(o(t, hang, COT.phi)) : 0
            const thue = ban ? docSoCoDau(o(t, hang, COT.thue)) : 0
            const conLai = docSoCoDau(o(t, hang, ban ? COT.conLai : COT.denBu))
            const loi: string[] = []
            if (!modelId) loi.push('mã sản phẩm không đọc được')
            if (soLuong === null || !Number.isInteger(soLuong) || !soLuong) loi.push('số lượng không đọc được')
            if (giaBan === null || giaBan <= 0 || !Number.isInteger(giaBan)) loi.push(`${ban ? 'giá bán' : 'đơn giá'} không phải số đồng nguyên dương`)
            if (phi === null || thue === null || conLai === null) loi.push('ô tiền không đọc được')
            if (!loi.length && Math.abs(giaBan! * soLuong! - phi! - thue! - conLai!) > 1) {
                loi.push(ban ? 'giá bán trừ phí trừ thuế không ra giá trị còn lại' : 'đơn giá nhân số lượng không ra giá trị đền bù')
            }
            dong.push({
                ky, loai, stt: 0, trang: b.ten, soDong, sn, modelId: modelId ?? '', ten: sach(o(t, hang, COT.ten)).slice(0, 300),
                soLuong: soLuong ?? 0, giaBan: giaBan ?? 0, phi: phi ?? 0, thue: thue ?? 0, conLai: conLai ?? 0, loi: loi.join(', ') || null,
            })
        }
        // Tổng in là của cả trang: chỉ so được khi trang mang đúng một kỳ
        if (kyTrongTrang.size === 1) {
            const k = `${loai}|${[...kyTrongTrang][0]}`
            tongIn.set(k, tongIn.has(k) ? null : tongInSan(t, ban ? COT.conLai : COT.denBu))
        }
    }

    const nhom = new Map<string, DongDoiSoat[]>()
    for (const d of dong) {
        const k = `${d.loai}|${d.ky}`
        const g = nhom.get(k) ?? []
        g.push(d); nhom.set(k, g)
        d.stt = g.length
    }
    const ky: KyDoiSoat[] = [...nhom].map(([k, g]) => {
        const trang = [...new Set(g.map(d => d.trang))]
        const tienVe = Math.round(g.reduce((s, d) => s + d.conLai, 0))
        const x: KyDoiSoat = {
            ky: g[0].ky, loai: g[0].loai, trang, soDong: g.length, soDon: new Set(g.map(d => d.sn)).size,
            tienBan: g.reduce((s, d) => s + d.giaBan * d.soLuong, 0), tienVe, tongIn: tongIn.get(k) ?? null, dongLoi: g.filter(d => d.loi).length,
        }
        const ten = `Kỳ ${x.ky}${x.loai === 'den-bu' ? ' (đền bù)' : ''}`
        // Hai trang cùng kỳ (ai đó nhân bản trang) ⇒ số lượng cộng đôi, khác đơn ⇒ các đơn đó tự bị chặn lúc xuất; ở đây nói vì sao
        if (trang.length > 1) canhBao.push(`${ten} nằm ở ${trang.length} trang tính: ${trang.map(s => `«${s}»`).join(', ')}`)
        if (x.dongLoi) canhBao.push(`${ten}: ${x.dongLoi} dòng đọc không chắc, vd dòng ${g.find(d => d.loi)!.soDong} — ${g.find(d => d.loi)!.loi}`)
        if (x.tongIn !== null && Math.abs(x.tongIn - tienVe) > 1) {
            canhBao.push(`${ten}: tổng in trên bảng ${Math.round(x.tongIn).toLocaleString('vi-VN')}đ, cộng từng dòng ${tienVe.toLocaleString('vi-VN')}đ`)
        }
        return x
    })
    ky.sort((a, b) => khoaKy(b.ky).localeCompare(khoaKy(a.ky)) || a.loai.localeCompare(b.loai))
    return { dong, ky, canhBao, trangLa, khachXin: coTrangXin ? [...khachXin.values()] : null }
}

export interface DonDoiSoat {
    /** co-gia: xuất được theo `mon` · lay-lai: S-Retail đã lấy lại tiền · den-bu: chỉ được đền bù · khong-chac: có dòng không tin được */
    trangThai: 'co-gia' | 'lay-lai' | 'den-bu' | 'khong-chac'
    /** Khác co-gia: câu lý do. */
    lyDo: string | null
    ky: string[]
    mon: GiaKhachMon[]
    tong: number
}

/** Gộp MỌI dòng của MỘT đơn (mọi kỳ). Không có dòng nào ⇒ null = đơn chưa lên bảng đối soát. */
export function gopDonDoiSoat(dong: Pick<DongDoiSoat, 'ky' | 'loai' | 'modelId' | 'soLuong' | 'giaBan' | 'loi'>[]): DonDoiSoat | null {
    if (!dong.length) return null
    const ky = [...new Set(dong.map(d => d.ky))].sort((a, b) => khoaKy(a).localeCompare(khoaKy(b)))
    const ra = (trangThai: DonDoiSoat['trangThai'], lyDo: string | null, mon: GiaKhachMon[] = []): DonDoiSoat =>
        ({ trangThai, lyDo, ky, mon, tong: mon.reduce((s, m) => s + m.khachTra, 0) })
    const hong = dong.find(d => d.loi)
    if (hong) return ra('khong-chac', `bảng đối soát kỳ ${hong.ky}: ${hong.loi}`)
    const ban = dong.filter(d => d.loai === 'ban')
    if (!ban.length) return ra('den-bu', 'bảng đối soát ghi đơn này là đền bù, không phải hàng bán cho người mua')
    const theoMa = new Map<string, { rong: number; gia: Set<number> }>()
    for (const d of ban) {
        const m = theoMa.get(d.modelId) ?? { rong: 0, gia: new Set<number>() }
        m.rong += d.soLuong
        if (d.soLuong > 0) m.gia.add(d.giaBan)
        theoMa.set(d.modelId, m)
    }
    const ds = [...theoMa]
    if (ds.every(([, m]) => m.rong <= 0)) return ra('lay-lai', `S-Retail đã lấy lại tiền của đơn này ở kỳ đối soát ${ky[ky.length - 1]}`)
    if (ban.some(d => d.soLuong < 0)) return ra('khong-chac', 'bảng đối soát có dòng S-Retail lấy lại tiền của đơn này — cần người xem rồi mới xuất')
    if (ban.length !== dong.length) return ra('khong-chac', 'bảng đối soát vừa ghi bán vừa ghi đền bù cho đơn này — cần người xem rồi mới xuất')
    if (ds.some(([, m]) => m.gia.size > 1)) return ra('khong-chac', 'bảng đối soát ghi hai giá bán khác nhau cho cùng một mã hàng của đơn này')
    return ra('co-gia', null, ds.map(([modelId, m]) => ({ modelId, soLuong: m.rong, khachTra: m.rong * [...m.gia][0] })))
}

/**
 * Cùng luật «co-gia» của gopDonDoiSoat, dạng SQL — CHỈ để lọc hàng đợi và cộng tiền hiện trên màn. Số tiền trên hoá đơn luôn đi qua
 * gopDonDoiSoat. `sn` = biểu thức mã đơn. Trả NULL khi đơn chưa có giá chắc chắn.
 */
export const sqlTienDoiSoat = (sn: string) =>
    `(SELECT CASE WHEN BOOL_AND(d."loi" IS NULL AND d."loai" = 'ban' AND d."soLuong" > 0)
                    AND COUNT(DISTINCT d."modelId") = COUNT(DISTINCT (d."modelId", d."giaBan")) THEN SUM(d."soLuong" * d."giaBan") END
       FROM "MiiDoiSoat" d WHERE d."sn" = ${sn})`
