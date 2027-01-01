/**
 * PHIẾU BỊ HUỶ HOẶC RA LẠI SAU KHI ĐÃ GỬI MISA — danh sách nhắc kế toán (01/01/2027). CHỈ ĐỌC.
 *
 * Sửa một phiếu KiotViet là huỷ số cũ rồi ra số mới cùng số gốc, thêm đuôi (HD1 → HD1.01 → HD1.02), vẫn giữ NGÀY BÁN CŨ. Cập nhật phiếu ở quầy Kengi cũng
 * vậy (HD1.1). Lượt tự đẩy chỉ lấy phiếu của đúng ngày đó, nên phiếu sửa sau giờ chạy để lại hai chỗ hở:
 *   • bản đã gửi bị huỷ: chứng từ cũ vẫn nằm bên MISA, MISA không biết;
 *   • bản ra lại: không lượt nào nhặt nữa.
 * Tự gửi bản ra lại hay tự xoá bên MISA thì chủ shop phải gật, nên ở đây chỉ nêu tên phiếu.
 */
import { duoiHoaDon } from './chuyenPhieuSuaDonMoi'
import { laChungTuMisa } from './cuaHangGuong'
import { ngayChungTuVN, ngayVN } from './vnTime'

/** Trạng thái sổ MisaPushItem của phiếu ĐANG NẰM bên MISA. Bị từ chối, báo lỗi hoặc đã xoá thì không còn ở đó. */
const DANG_BEN_MISA = ['da_gui', 'misa_ok']
const DA_XOA = 'da_xoa'
const DA_BAN = ['completed', 'partial']
const CHON_PHIEU = {
    id: true, receiptNumber: true, total: true, customerName: true, transactionDate: true, createdAt: true, layHoaDon: true,
    customer: { select: { name: true, luonLayHoaDon: true } },
}

/** HD1, HD1.02, HD1.3, HD1.01.01 → HD1. KiotViet có số mang hai đuôi nên bỏ HẾT đuôi (`soGocHoaDon` chỉ bỏ một). */
export const soGoc = (so: unknown): string => String(so ?? '').trim().replace(/(\.\d+)+$/, '')
const laBanRaLai = (so: unknown): boolean => soGoc(so) !== String(so ?? '').trim()

interface DongSo { localId: string; refNo: string | null; ngay: Date | null; soTien: number; guiLuc: Date; trangThai: string }

const docSoDay = (sp: any, trangThai: string[]): Promise<DongSo[]> => sp.misaPushItem.findMany({
    where: { loai: 'banhang', trangThai: { in: trangThai } },
    select: { localId: true, refNo: true, ngay: true, soTien: true, guiLuc: true, trangThai: true },
})

function gomTheoSoGoc<T>(ds: T[], so: (x: T) => unknown): Map<string, T[]> {
    const m = new Map<string, T[]>()
    for (const x of ds) {
        const g = soGoc(so(x))
        if (!g) continue
        const nhom = m.get(g)
        if (nhom) nhom.push(x); else m.set(g, [x])
    }
    return m
}

/** Số của (các) bản khác cùng số gốc với phiếu này có trong `so`; không có ⇒ null */
const banKhacTrongSo = (so: Map<string, DongSo[]>, p: { id: string; receiptNumber: string }): string | null =>
    (so.get(soGoc(p.receiptNumber)) || []).filter(g => g.localId !== p.id).map(g => g.refNo).join(', ') || null

/**
 * Trong danh sách phiếu sắp đẩy, bản ra lại nào còn bản cũ nằm bên MISA: id phiếu → số bản cũ. Đẩy thêm phiếu đó là MISA ghi bán hai lần.
 * Không có bản ra lại nào thì khỏi đọc sổ.
 */
export async function banCuConBenMisa(sp: any, phieu: Array<{ id: string; receiptNumber: string }>): Promise<Map<string, string>> {
    const raLai = phieu.filter(p => laBanRaLai(p.receiptNumber))
    if (!raLai.length) return new Map()
    const daGui = gomTheoSoGoc(await docSoDay(sp, DANG_BEN_MISA), g => g.refNo)
    const kq = new Map<string, string>()
    for (const p of raLai) { const cu = banKhacTrongSo(daGui, p); if (cu) kq.set(p.id, cu) }
    return kq
}

/** Phiếu đã gửi MISA mà nay đã huỷ bên Kengi */
export interface PhieuDaGuiBiHuy {
    id: string
    so: string
    /** Ngày bán, giờ VN 'YYYY-MM-DD' */
    ngay: string
    khach: string | null
    /** Tiền trên chứng từ đã gửi. Dòng hàng chưa nối mã MISA không được gửi nên số này có thể nhỏ hơn tổng phiếu */
    tienDaGui: number
    tongPhieu: number
    /** Bản còn hiệu lực cùng số gốc; null = huỷ hẳn, không ra lại */
    banThay: { so: string; tongPhieu: number; daGui: boolean } | null
}

/** Bản ra lại còn hiệu lực mà chưa nằm bên MISA */
export interface BanRaLaiChuaGui {
    id: string
    so: string
    ngay: string
    khach: string | null
    tongPhieu: number
    /** Số bản cũ còn nằm bên MISA: phải xoá bên đó trước khi đẩy bản này */
    banCuDaGui: string | null
    /** Số bản cũ từng gửi, nay đã xoá bên MISA: bản này đang chờ đẩy thay */
    banCuDaXoa: string | null
}

/** Đọc theo lô: danh sách id / số phiếu dài tới đâu cũng không dồn vào một câu lệnh */
async function docTheoLo(ds: string[], co: number, doc: (lo: string[]) => Promise<any[]>): Promise<any[]> {
    const kq: any[] = []
    for (let i = 0; i < ds.length; i += co) kq.push(...await doc(ds.slice(i, i + co)))
    return kq
}

const tenKhach = (t: any): string | null => t.customer?.name || t.customerName || null
const moiNhatTruoc = (a: { ngay: string; so: string }, b: { ngay: string; so: string }) => b.ngay.localeCompare(a.ngay) || b.so.localeCompare(a.so)

/**
 * Hai nhóm phiếu kế toán phải xử lý bên MISA. Đọc hỏng thì NÉM: danh sách rỗng nghĩa là «không có phiếu nào», không được lẫn với «chưa đọc được».
 *
 * Bản ra lại mà bản cũ CHƯA gửi bao giờ thì chỉ kể khi ngày bán đó đã đẩy rồi (đã có phiếu cùng ngày nằm bên MISA). Ngày chưa đẩy thì lượt tới sẽ nhặt, không phải
 * sót. Trước ngày cửa hàng bắt đầu đẩy cũng bỏ: hồi đó có phiếu lẻ được đẩy tay, không có nghĩa là cả ngày ấy đã đẩy.
 * `chiLayHoaDon`: cửa hàng chỉ tự đẩy phiếu Lấy HĐ, nên phiếu không lấy HĐ nằm ngoài MISA là đúng ý.
 */
export async function phieuCanXuLyMisa(sp: any, o: { chiLayHoaDon?: boolean } = {}): Promise<{ daHuy: PhieuDaGuiBiHuy[]; raLai: BanRaLaiChuaGui[] }> {
    const so = await docSoDay(sp, [...DANG_BEN_MISA, DA_XOA])
    if (!so.length) return { daHuy: [], raLai: [] }
    const benMisa = so.filter(g => g.trangThai !== DA_XOA)
    const soTheoId = new Map(benMisa.map(g => [g.localId, g]))
    const daGui = gomTheoSoGoc(benMisa, g => g.refNo), daXoa = gomTheoSoGoc(so.filter(g => g.trangThai === DA_XOA), g => g.refNo)

    const biHuy = await docTheoLo([...soTheoId.keys()], 1000, ids => sp.transaction.findMany({ where: { id: { in: ids }, status: 'voided' }, select: CHON_PHIEU }))
    // Bản thay tìm theo SỐ, không theo ngày: sửa phiếu có thể đổi cả ngày bán
    const cungSoGoc = await docTheoLo([...new Set(biHuy.map(t => soGoc(t.receiptNumber)))], 100, goc => sp.transaction.findMany({
        where: { status: { in: DA_BAN }, OR: goc.flatMap(g => [{ receiptNumber: g }, { receiptNumber: { startsWith: `${g}.` } }]) }, select: CHON_PHIEU,
    }))

    const ngayBatDau = ngayVN(new Date(so.reduce((som, g) => Math.min(som, +new Date(g.guiLuc)), Infinity)))
    const ngayDaDay = new Set(so.filter(g => g.ngay).map(g => ngayVN(new Date(g.ngay!))).filter(n => n >= ngayBatDau))
    const tu = new Date(`${ngayBatDau}T00:00:00+07:00`)
    const coDuoi: any[] = await sp.transaction.findMany({
        where: { status: { in: DA_BAN }, receiptNumber: { contains: '.' }, OR: [{ transactionDate: { gte: tu } }, { transactionDate: null, createdAt: { gte: tu } }] },
        select: CHON_PHIEU,
    })

    const conHieuLuc = new Map<string, any>([...cungSoGoc, ...coDuoi].filter(t => !laChungTuMisa(t.receiptNumber)).map(t => [t.id, t]))
    const banConHieuLuc = gomTheoSoGoc([...conHieuLuc.values()], t => t.receiptNumber)
    // Không nên có hai bản còn hiệu lực cùng số gốc; lỡ có thì lấy đuôi lớn nhất, như lib/chuyenPhieuSuaDonMoi
    const banThayCua = (t: any) => [...(banConHieuLuc.get(soGoc(t.receiptNumber)) || [])].sort((a, b) => duoiHoaDon(b.receiptNumber) - duoiHoaDon(a.receiptNumber))[0]

    const daHuy = biHuy.map((t): PhieuDaGuiBiHuy => {
        const g = soTheoId.get(t.id)!, moi = banThayCua(t)
        return {
            id: t.id, so: t.receiptNumber, ngay: ngayChungTuVN(t), khach: tenKhach(t), tienDaGui: Number(g.soTien) || 0, tongPhieu: Number(t.total) || 0,
            banThay: moi ? { so: moi.receiptNumber, tongPhieu: Number(moi.total) || 0, daGui: soTheoId.has(moi.id) } : null,
        }
    })
    const raLai: BanRaLaiChuaGui[] = []
    for (const t of conHieuLuc.values()) {
        if (!laBanRaLai(t.receiptNumber) || soTheoId.has(t.id)) continue
        const banCuDaGui = banKhacTrongSo(daGui, t), banCuDaXoa = banKhacTrongSo(daXoa, t), ngay = ngayChungTuVN(t)
        const laSot = ngayDaDay.has(ngay) && (!o.chiLayHoaDon || t.layHoaDon || t.customer?.luonLayHoaDon)
        if (!banCuDaGui && !banCuDaXoa && !laSot) continue
        raLai.push({ id: t.id, so: t.receiptNumber, ngay, khach: tenKhach(t), tongPhieu: Number(t.total) || 0, banCuDaGui, banCuDaXoa })
    }
    return { daHuy: daHuy.sort(moiNhatTruoc), raLai: raLai.sort(moiNhatTruoc) }
}
