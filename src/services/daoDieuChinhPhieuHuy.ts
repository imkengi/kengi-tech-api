/**
 * ĐẢO DOANH THU ĐIỀU CHỈNH CÒN SÓT TRÊN PHIẾU ĐƠN SÀN ĐÃ HUỶ (20/12/2026) — POST /admin/dao-dieu-chinh-phieu-huy.
 *
 * ADJ-SALE-<phiếu> (Nợ 131-<SÀN> / Có 511) do lib/suaGiaSanTikTok ghi. Tới 20/12/2026 các danh sách đảo của đơn sàn không có tiền tố này
 * nên phiếu huỷ rồi mà phần điều chỉnh vẫn nằm trên 511. Từ nay huỷ phiếu tự đảo (lib/donHoanTienSan TIEN_TO_DOANH_THU); công cụ này
 * lo phần đã nằm trên sổ cũ, chỉ ghi khi chủ shop gật đúng con số của bản chạy thử.
 *
 * Chỉ GHI THÊM bút toán REV-ADJ-SALE-<phiếu>, ngày hôm nay như mọi đường đảo đơn sàn — không sửa, không xoá bút toán nào, không đụng phiếu.
 * Ghi trọn hoặc không ghi gì: lập danh sách, so con số đã duyệt và ghi nằm chung một giao dịch CSDL.
 */
import { TIEN_TO_DOANH_THU_THEM, butToanDaoHoan } from '../lib/donHoanTienSan'
import { ngayVN } from '../lib/vnTime'
import { docNgayKhoaSo } from './daoPhieuDonHoanTien'

type SP = any

export interface DongDieuChinh {
    soPhieu: string
    /** Ngày của bút toán điều chỉnh. */
    ngay: string
    soTien: number
    /** false: phiếu chưa từng lên sổ doanh thu, trên sổ chỉ có mỗi bút toán điều chỉnh. */
    coDoanhThuGoc: boolean
}
export interface KetQuaDaoDieuChinh {
    /** Ngày của bút toán đảo. */
    ngayGhi: string
    /** Con số để duyệt — gửi lại đúng hai số này khi ghi. */
    soPhieu: number
    tongTien: number
    daDaoDoanhThuGoc: { soPhieu: number; soTien: number }
    khongCoDoanhThuGoc: { soPhieu: number; soTien: number }
    phieu: DongDieuChinh[]
    /** Phiếu đã huỷ còn bút toán điều chỉnh nhưng để nguyên, kèm lý do. */
    boQua: { soPhieu: string; soTien: number; lyDo: string }[]
}
interface Viec extends DongDieuChinh { goc: any }

const vnd = (n: number) => `${n.toLocaleString('vi-VN')}đ`
/** Phiếu trả của đơn lưu số phiếu, mã đơn, hoặc mã đơn trần không tiền tố sàn. */
const maTrenPhieuTra = (soPhieu: string): string[] => {
    const ma = soPhieu.replace(/^ONLINE-/, '')
    return [soPhieu, ma, ma.replace(/^(SPE|TIK|LZD)-/, '')]
}

async function lapKeHoach(sp: SP): Promise<{ viec: Viec[]; boQua: KetQuaDaoDieuChinh['boQua'] }> {
    const ngayKhoa = await docNgayKhoaSo(sp, true)   // đọc hỏng ⇒ ném
    const dieuChinh: any[] = await sp.journalEntry.findMany({
        where: { reference: { startsWith: `${TIEN_TO_DOANH_THU_THEM}ONLINE-` } }, orderBy: { reference: 'asc' },
    })
    const daHuy = new Set((await sp.transaction.findMany({
        where: { receiptNumber: { in: dieuChinh.map(b => b.reference.slice(TIEN_TO_DOANH_THU_THEM.length)) }, status: { in: ['voided', 'returned'] } },
        select: { receiptNumber: true },
    })).map((t: any) => t.receiptNumber))

    const khoaDangCo = async (khoa: string[]): Promise<Set<string>> =>
        new Set((await sp.journalEntry.findMany({ where: { reference: { in: khoa } }, select: { reference: true } })).map((b: any) => b.reference))
    const so = await khoaDangCo([...daHuy].flatMap(p => [`SALE-${p}`, ...['REV-', 'VOID-'].flatMap(d => [`${d}SALE-${p}`, `${d}${TIEN_TO_DOANH_THU_THEM}${p}`])]))
    const daDao = (khoa: string) => so.has(`REV-${khoa}`) || so.has(`VOID-${khoa}`)

    const tra: any[] = await sp.returnOrder.findMany({
        where: { originalInvoice: { in: [...daHuy].flatMap(p => maTrenPhieuTra(String(p))) } }, select: { code: true, originalInvoice: true },
    })
    const soTra = await khoaDangCo(tra.map(r => `RET-${r.code}`))
    const daGiamQuaPhieuTra = new Set(tra.filter(r => soTra.has(`RET-${r.code}`)).map(r => r.originalInvoice))

    const viec: Viec[] = [], boQua: KetQuaDaoDieuChinh['boQua'] = []
    for (const goc of dieuChinh) {
        const soPhieu = goc.reference.slice(TIEN_TO_DOANH_THU_THEM.length)
        if (!daHuy.has(soPhieu) || daDao(goc.reference)) continue
        const coDoanhThuGoc = so.has(`SALE-${soPhieu}`)
        const lyDo = goc.creditAccount !== '511' ? `bút toán điều chỉnh ghi Có ${goc.creditAccount}, không phải 511`
            : coDoanhThuGoc && !daDao(`SALE-${soPhieu}`) ? 'doanh thu gốc của phiếu cũng chưa đảo — phải xem cả phiếu'
            : maTrenPhieuTra(soPhieu).some(m => daGiamQuaPhieuTra.has(m)) ? 'doanh thu của đơn đã giảm bằng bút toán trả hàng RET-'
            // Ngày không đúng dạng thì không biết thuộc kỳ nào ⇒ coi như trong kỳ khoá
            : ngayKhoa && !(/^\d{4}-\d{2}-\d{2}$/.test(goc.date) && goc.date > ngayKhoa) ? `bút toán ngày ${goc.date} nằm trong kỳ đã khoá sổ (tới ${ngayKhoa})`
            : null
        if (lyDo) boQua.push({ soPhieu, soTien: goc.amount, lyDo })
        else viec.push({ soPhieu, ngay: goc.date, soTien: goc.amount, coDoanhThuGoc, goc })
    }
    return { viec, boQua }
}

function tomTat({ viec, boQua }: Awaited<ReturnType<typeof lapKeHoach>>): KetQuaDaoDieuChinh {
    const cong = (ds: Viec[]) => ({ soPhieu: ds.length, soTien: Math.round(ds.reduce((s, v) => s + v.soTien, 0)) })
    const tong = cong(viec)
    return {
        ngayGhi: ngayVN(), soPhieu: tong.soPhieu, tongTien: tong.soTien,
        daDaoDoanhThuGoc: cong(viec.filter(v => v.coDoanhThuGoc)), khongCoDoanhThuGoc: cong(viec.filter(v => !v.coDoanhThuGoc)),
        phieu: viec.map(({ goc: _goc, ...v }) => v), boQua,
    }
}

/** Chạy thử, CHỈ ĐỌC. */
export async function xemDieuChinhPhieuHuy(sp: SP): Promise<KetQuaDaoDieuChinh> {
    return tomTat(await lapKeHoach(sp))
}

/** GHI. `duyet` là con số chủ shop đã gật; khác thực tế lúc này ⇒ trả `loi`, không ghi gì. */
export async function daoDieuChinhPhieuHuy(sp: SP, duyet: { soPhieu: number; tongTien: number }): Promise<KetQuaDaoDieuChinh | { loi: string }> {
    try {
        return await sp.$transaction(async (tx: SP) => {
            const keHoach = await lapKeHoach(tx)
            const kq = tomTat(keHoach)
            if (kq.soPhieu !== duyet.soPhieu || kq.tongTien !== duyet.tongTien) {
                return { loi: `lúc này là ${kq.soPhieu} phiếu, ${vnd(kq.tongTien)}, khác con số đã duyệt (${duyet.soPhieu} phiếu, ${vnd(duyet.tongTien)}) — chưa ghi gì` }
            }
            await tx.journalEntry.createMany({
                data: keHoach.viec.map(v => ({
                    ...butToanDaoHoan(v.goc, v.soPhieu.replace(/^ONLINE-/, ''), kq.ngayGhi, 'đã huỷ — phần doanh thu điều chỉnh còn sót trên sổ'), createdBy: null,
                })),
            })
            return kq
        }, { timeout: 30_000 })
    } catch (e: any) {
        if (e?.code === 'P2002') return { loi: 'một phiếu trong danh sách vừa được đường khác đảo — chưa ghi gì, chạy thử lại để lấy con số mới' }
        throw e
    }
}
