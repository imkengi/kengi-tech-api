/* ═══════════════════════════════════════════════════════════════════════════════
 *  DOANH THU TÍNH THUẾ SAU HÀNG KHÁCH TRẢ — 31/12/2026
 *
 *  Trước đó mọi con số thuế (ngưỡng năm, tờ khai, các sổ hộ kinh doanh, phụ lục 03-1A, đối chiếu ba chiều) cộng phiếu bán 'completed' + 'partial':
 *  khách trả một phần thì vẫn khai đủ tiền bán, trả hết thì phiếu thành 'returned' và biến mất khỏi THÁNG ĐÃ BÁN, tức sửa lại kỳ đã khai.
 *
 *  Nay một luật với sổ kế toán và Báo Cáo Tài Chính (lib/hangTraTrongKy, chủ shop chọn 29/12/2026): ngày bán giữ nguyên doanh thu và giá vốn, kể cả
 *  phiếu đã trả hết; NGÀY KHÁCH TRẢ mới trừ. Kỳ chỉ có hàng trả thì âm. Đọc hỏng thì NÉM: coi như không ai trả hàng là khai sai mà không ai biết.
 * ═══════════════════════════════════════════════════════════════════════════════ */
import { hangTraTrongKy, type HangTraTrongKy, type MonHangTra, type PhieuHangTra } from './hangTraTrongKy'
import { sqlNgayChungTuTrongKy } from './soHoKinhDoanh'

/** Phiếu bán có doanh thu ở ngày bán. 'returned' = khách trả hết: phần trả trừ ở ngày trả. */
export const PHIEU_CO_DOANH_THU = ['completed', 'partial', 'returned']
export const SQL_PHIEU_CO_DOANH_THU = `('completed','partial','returned')`

const TIEN_TO_DON_SAN = ['ONLINE-', 'SPE-', 'TIK-', 'LZD-']
/** Phiếu bán của đơn sàn, cùng tiền tố với Dòng Tiền (lib/dongTien.TIEN_TO_DON_SAN). */
export const laSoDonSan = (so: string | null | undefined) => TIEN_TO_DON_SAN.some(p => String(so || '').startsWith(p))
export const SQL_LA_DON_SAN = `(${TIEN_TO_DON_SAN.map(p => `t."receiptNumber" LIKE '${p}%'`).join(' OR ')})`

/** Tổng tiền phiếu bán (gồm VAT) có ngày chứng từ trong [tu, den], CHƯA trừ hàng trả; `san` = phần của đơn sàn. */
export async function tongPhieuBan(prisma: any, tu: Date, den: Date): Promise<{ tien: number; san: number }> {
    const r: any[] = await prisma.$queryRawUnsafe(
        `SELECT COALESCE(SUM(t.total), 0)::float8 AS tien, COALESCE(SUM(t.total) FILTER (WHERE ${SQL_LA_DON_SAN}), 0)::float8 AS san
         FROM "Transaction" t WHERE t.status IN ${SQL_PHIEU_CO_DOANH_THU} AND ${sqlNgayChungTuTrongKy('t')}`,
        tu, den,
    )
    return { tien: Number(r?.[0]?.tien) || 0, san: Number(r?.[0]?.san) || 0 }
}

/** Cộng phần hàng trả rơi vào [tu, den] từ một lượt đọc rộng hơn — khỏi đọc lại cho từng kỳ. */
export function congHangTra(tra: HangTraTrongKy, tu: Date, den: Date, chi: (p: PhieuHangTra) => boolean = () => true) {
    const nam = (x: { luc: Date }) => x.luc >= tu && x.luc <= den
    const phieu = tra.phieu.filter(p => nam(p) && chi(p))
    const tong = (ds: PhieuHangTra[]) => ds.reduce((s, p) => s + p.tien, 0)
    return {
        phieu, tien: tong(phieu), vat: phieu.reduce((s, p) => s + p.vat, 0), san: tong(phieu.filter(p => laSoDonSan(p.soBan))),
        giaVon: tra.mon.filter(nam).reduce((s, m) => s + m.giaVon, 0),
    }
}

/** Số đơn sàn (số phiếu bán) → tiền khách đã trả lại: phần đó không phải phí sàn, cũng không phải shop giảm giá (lib/soHoKinhDoanh.phiSanKy). */
export function hangTraDonSan(tra: HangTraTrongKy): Map<string, number> {
    const kq = new Map<string, number>()
    for (const p of tra.phieu) if (laSoDonSan(p.soBan)) kq.set(p.soBan, (kq.get(p.soBan) || 0) + p.tien)
    return kq
}

/** Doanh thu theo phiếu (gồm VAT) của [tu, den] sau khi trừ hàng khách trả trong đúng khoảng đó. */
export async function doanhThuSauTra(prisma: any, tu: Date, den: Date): Promise<{ ban: number; tra: number; thuan: number; hangTra: HangTraTrongKy }> {
    const ban = (await tongPhieuBan(prisma, tu, den)).tien
    const hangTra = await hangTraTrongKy(prisma, tu, den)
    const tra = congHangTra(hangTra, tu, den).tien
    return { ban, tra, thuan: ban - tra, hangTra }
}

export interface HangNhapLai extends MonHangTra { sku: string; ten: string; dvt: string }
/** Gắn mã và tên của DÒNG BÁN vào từng món trả (các bảng kê gộp theo mã hàng nên phải cùng mã mới trừ được vào nhau). */
async function ganMaHang(prisma: any, ds: MonHangTra[]): Promise<HangNhapLai[]> {
    if (!ds.length) return []
    const productId = { in: [...new Set(ds.map(m => m.productId))] }
    const hang: any[] = await prisma.product.findMany({ where: { id: productId }, select: { id: true, sku: true, name: true, baseUnit: true } })
    const hangTheoId = new Map<string, any>(hang.map(h => [h.id, h]))
    const dongBan: any[] = await prisma.transactionItem.findMany({
        where: { transactionId: { in: [...new Set(ds.map(m => m.idBan).filter(Boolean))] }, productId }, select: { transactionId: true, productId: true, sku: true, productName: true },
    })
    const dongCua = new Map<string, any>(dongBan.map(d => [`${d.transactionId}|${d.productId}`, d]))
    return ds.map(m => {
        const h = hangTheoId.get(m.productId), d = dongCua.get(`${m.idBan}|${m.productId}`)
        return { ...m, sku: d?.sku || h?.sku || m.productId.slice(-8).toUpperCase(), ten: d?.productName || h?.name || '', dvt: h?.baseUnit || 'cái' }
    })
}

/** Hàng khách trả đã vào lại kho, đơn vị gốc. */
export const hangTraNhapKho = (prisma: any, mon: MonHangTra[]) => ganMaHang(prisma, mon.filter(m => m.nhapLai))

/** Khách trả theo từng mặt hàng: số lượng (đơn vị gốc, cả hàng hỏng) và tiền cùng thước với thành tiền dòng bán. */
export async function traTheoMatHang(prisma: any, mon: MonHangTra[]): Promise<Map<string, { sku: string; ten: string; soLuong: number; tien: number }>> {
    const kq = new Map<string, { sku: string; ten: string; soLuong: number; tien: number }>()
    for (const m of await ganMaHang(prisma, mon.filter(x => x.soLuong || x.tien))) {
        const o = kq.get(m.productId) ?? { sku: m.sku, ten: m.ten, soLuong: 0, tien: 0 }
        o.soLuong += m.soLuong; o.tien += m.tien
        kq.set(m.productId, o)
    }
    return kq
}

/** Dòng ghi giảm của sổ S2c (lib/soHoKinhDoanh.tinhSoS2c): doanh thu theo ngày trả, giá vốn theo ngày hàng vào lại kho, gộp mỗi phiếu trả một dòng. */
export function dongGiamSoS2c(tra: HangTraTrongKy, tu: Date, den: Date, ngay: (d: Date) => string) {
    const nam = (x: { luc: Date }) => x.luc >= tu && x.luc <= den
    const von = new Map<string, { luc: Date; ma: string; khach: string | null; doanhThu: number; giaVon: number }>()
    for (const m of tra.mon) {
        if (!nam(m) || !m.giaVon) continue
        const khoa = `${m.ma}|${ngay(m.luc)}`, cu = von.get(khoa)
        if (cu) cu.giaVon += m.giaVon
        else von.set(khoa, { luc: m.luc, ma: m.ma, khach: m.khach, doanhThu: 0, giaVon: m.giaVon })
    }
    return [...tra.phieu.filter(nam).map(p => ({ luc: p.luc, ma: p.ma, khach: p.khach, doanhThu: p.tien - p.vat, giaVon: 0 })), ...von.values()]
}
