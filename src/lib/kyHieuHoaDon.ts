/**
 * NĂM TRONG KÝ HIỆU HOÁ ĐƠN ĐIỆN TỬ (29/12/2026).
 *
 * Thông tư 91/2026/TT-BTC, Phụ lục I mục 2: ký hiệu có 6 ký tự, hai chữ số đứng sau chữ C / K là NĂM LẬP hoá đơn («1C26TAA» lập năm 2026).
 * Kengi gửi nhà cung cấp nguyên chữ ở ô «Ký hiệu (Serial)». Dải của năm mới do nhà cung cấp mở nên Kengi không tự đổi được; quên đổi thì từ 01/01
 * hoá đơn năm mới vẫn mang ký hiệu năm cũ. Ở đây chỉ đọc năm, dựng câu chặn (trước khi gửi) và câu nhắc (màn Cấu hình).
 *
 * Ký hiệu không đúng khuôn thì không đọc ra năm: không chặn, không nhắc.
 */

/** Tuỳ chọn 1 chữ số mẫu số, C / K, 2 chữ số năm, 3 ký tự còn lại */
const KHUON = /^(\d?[CK])(\d{2})([A-Z][A-Z0-9]{2})$/
const boTrang = (kyHieu: unknown): string => String(kyHieu ?? '').replace(/\s+/g, '').toUpperCase()

/** «C26MNH», «1C26TAA» ⇒ 2026. Đọc không ra ⇒ null. */
export function namTrongKyHieu(kyHieu: unknown): number | null {
    const m = KHUON.exec(boTrang(kyHieu))
    return m ? 2000 + Number(m[2]) : null
}

/** Cùng ký hiệu đó ở năm khác: «C26MNH», 2027 ⇒ «C27MNH». Đọc không ra năm ⇒ trả nguyên chữ. */
export function doiNamKyHieu(kyHieu: string, nam: number): string {
    const m = KHUON.exec(boTrang(kyHieu))
    return m ? `${m[1]}${String(nam % 100).padStart(2, '0')}${m[3]}` : kyHieu
}

const gioVN = (luc: Date): Date => new Date(luc.getTime() + 7 * 3600_000)
/** Năm theo giờ Việt Nam. Máy chủ chạy giờ nào cũng ra một kết quả. */
export const namVN = (luc: Date): number => gioVN(luc).getUTCFullYear()

const tenNcc = (nhaCungCap: unknown): string => {
    const ma = String(nhaCungCap ?? '').trim().toUpperCase()
    return ma === 'VNPT' || ma === 'MISA' ? ma : 'nhà cung cấp hoá đơn'
}
const O_KY_HIEU = 'ô «Ký hiệu (Serial)»'

/**
 * Câu báo khi năm trong ký hiệu khác năm của ngày lập (`luc`, giờ Việt Nam, cùng cách tính NLap ở services/einvoice/vnpt).
 * null = khớp, hoặc ký hiệu đọc không ra năm.
 */
export function loiKyHieuSaiNam(kyHieu: unknown, luc: Date, nhaCungCap?: unknown): string | null {
    const nam = namTrongKyHieu(kyHieu), namLap = namVN(luc)
    if (nam === null || nam === namLap) return null
    const cu = String(kyHieu).trim(), moi = doiNamKyHieu(cu, namLap), ncc = tenNcc(nhaCungCap)
    const ngay = gioVN(luc).toISOString().slice(0, 10).split('-').reverse().join('/')
    return `Ký hiệu ${cu} là của năm ${nam}, còn hoá đơn lập hôm nay (${ngay}) phải mang ký hiệu năm ${namLap}, nên Kengi chưa gửi đi. `
        + `Vào Hoá đơn điện tử › Cấu hình, đổi ${O_KY_HIEU} ${nam < namLap ? `sang dải năm ${namLap} ${ncc} đã mở` : `về ký hiệu năm ${namLap}`} (dạng ${moi}) rồi bấm «Lưu cấu hình». `
        + (nam < namLap ? `Chưa có dải ${namLap} thì nhờ ${ncc} mở trước.` : `Sang 01/01/${nam} mới đổi thành ${cu}.`)
}

/** Nhắc từ ngày này của tháng 12: nhà cung cấp cần thời gian mở dải năm sau. */
const NHAC_TU_NGAY = 15
/** Đang trong khoảng cần chuẩn bị ký hiệu năm sau (15/12 tới hết năm, giờ Việt Nam). */
export const sapSangNam = (luc: Date): boolean => gioVN(luc).getUTCMonth() === 11 && gioVN(luc).getUTCDate() >= NHAC_TU_NGAY

export interface NhacKyHieu {
    /** sai = hoá đơn đang bị giữ lại vì ký hiệu lệch năm; sap-doi = còn đúng, sắp phải đổi */
    muc: 'sai' | 'sap-doi'
    tieuDe: string
    noiDung: string
}

/** Lời nhắc ở màn Cấu hình. null = không có gì phải làm lúc này. */
export function nhacKyHieu(kyHieu: unknown, luc: Date, nhaCungCap?: unknown): NhacKyHieu | null {
    const nam = namTrongKyHieu(kyHieu), nay = namVN(luc)
    if (nam === null) return null
    const cu = String(kyHieu).trim(), ncc = tenNcc(nhaCungCap)
    if (nam < nay) {
        return {
            muc: 'sai',
            tieuDe: `Ký hiệu ${cu} là của năm ${nam}, Kengi đang giữ hoá đơn lại`,
            noiDung: `Hoá đơn lập năm ${nay} phải mang ký hiệu năm ${nay} (dạng ${doiNamKyHieu(cu, nay)}). Đổi ${O_KY_HIEU} sang ký hiệu ${ncc} đã mở rồi bấm «Lưu cấu hình». `
                + `Chưa có dải ${nay} thì nhờ ${ncc} mở, bấm «Test kết nối» để xem đã có chưa.`,
        }
    }
    if (nam > nay) {
        return {
            muc: 'sai',
            tieuDe: `Đổi ký hiệu sớm quá, Kengi đang giữ hoá đơn lại`,
            noiDung: `${cu} là ký hiệu năm ${nam}, hôm nay vẫn là năm ${nay}. Đổi ${O_KY_HIEU} về ký hiệu năm ${nay} (dạng ${doiNamKyHieu(cu, nay)}) rồi bấm «Lưu cấu hình». Sang 01/01/${nam} mới đổi thành ${cu}.`,
        }
    }
    if (!sapSangNam(luc)) return null
    const sau = nay + 1
    return {
        muc: 'sap-doi',
        tieuDe: `Từ 01/01/${sau} hoá đơn phải mang ký hiệu năm ${sau} (dạng ${doiNamKyHieu(cu, sau)})`,
        noiDung: `Nhờ ${ncc} mở dải ký hiệu ${sau} ngay từ bây giờ, bấm «Test kết nối» để xem đã có chưa. Trong ngày 01/01/${sau}, trước lượt tự xuất 20:30, đổi ${O_KY_HIEU} rồi bấm «Lưu cấu hình». `
            + `Đừng đổi sớm: còn trong năm ${nay} thì ${cu} vẫn là ký hiệu đúng.`,
    }
}

/** Một dải ký hiệu nhà cung cấp đã mở cho đơn vị. */
export interface DaiKyHieu {
    mauSo: string
    kyHieu: string
    /** null = nhà cung cấp không nói rõ dải còn dùng hay đã khoá */
    dangDung: boolean | null
}

/**
 * Đối chiếu các dải nhà cung cấp đã mở với việc sắp tới: năm nay có dải chưa, sắp sang năm thì năm sau có chưa, và ký hiệu đang cấu hình có nằm trong đó không.
 * `dai` null = hỏi được mà không đọc ra danh sách; `chuaHet` = danh sách chưa đầy đủ ⇒ không thấy cũng chỉ nói là chưa thấy.
 */
export function xetDaiKyHieu(dai: DaiKyHieu[] | null, kyHieu: unknown, luc: Date, nhaCungCap?: unknown, chuaHet = false): { dat: boolean; chu: string }[] {
    const ncc = tenNcc(nhaCungCap), nay = namVN(luc), canNam = sapSangNam(luc) ? [nay, nay + 1] : [nay]
    if (!dai) return [{ dat: false, chu: `Kengi không đọc được danh sách dải ký hiệu ${ncc} trả về. Hỏi ${ncc} xem đã mở dải năm ${canNam[canNam.length - 1]} chưa.` }]
    const con = dai.filter(d => d.dangDung !== false), kq: { dat: boolean; chu: string }[] = []
    for (const nam of canNam) {
        const co = [...new Set(con.filter(d => namTrongKyHieu(d.kyHieu) === nam).map(d => d.kyHieu))]
        if (co.length) kq.push({ dat: true, chu: `Đã có dải năm ${nam}: ${co.join(', ')}.` })
        else if (chuaHet) kq.push({ dat: false, chu: `Chưa thấy dải năm ${nam} trong ${dai.length} dải đầu tiên ${ncc} trả về, hỏi lại ${ncc}.` })
        else kq.push({ dat: false, chu: `Chưa có dải năm ${nam}. Nhờ ${ncc} mở${nam > nay ? ` trước 01/01/${nam}` : ' ngay'}.` })
    }
    const dung = boTrang(kyHieu)
    if (dung && !chuaHet && !con.some(d => [boTrang(d.kyHieu), boTrang(d.mauSo + d.kyHieu)].includes(dung))) {
        kq.push({ dat: false, chu: `Ký hiệu đang cấu hình (${String(kyHieu).trim()}) không nằm trong các dải đang dùng ${ncc} trả về.` })
    }
    return kq
}
