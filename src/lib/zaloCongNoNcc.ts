/**
 * CÔNG NỢ PHẢI TRẢ NHÀ CUNG CẤP THEO NHÓM — GỬI ĐỊNH KỲ QUA ZALO (02/12/2026)
 *
 * Chủ shop: "Thêm gửi công nợ tổng phải trả hằng ngày theo nhóm ncc vào zalo nha".
 *
 * Gắn vào «Gửi định kỳ» sẵn có (lib/zaloLichGui.ts) bằng bốn biến DÙNG CHUNG cho mọi nhóm nhận của một lượt —
 * khác {congNo} (nợ của TỪNG khách), số NCC là số của cửa hàng nên chốt MỘT lần mỗi lượt:
 *   {congNoNcc}      Σ công nợ phải trả trong phạm vi
 *   {bangCongNoNcc}  bảng nhiều dòng: mỗi nhóm NCC một dòng (+ từng NCC trong nhóm), rồi NCC chưa vào nhóm nào
 *   {soNccConNo}     số NCC còn nợ trong phạm vi
 *   {ngayChotNcc}    giờ chốt số (giờ VN). Cố ý KHÔNG dùng lại {ngayChot}: biến đó là của nhắc nợ KHÁCH, tin có nó bị
 *                    coi là tin cần nối khách ⇒ nhóm nội bộ / nhóm NCC (không nối khách) bị bỏ hết.
 * Phạm vi = cột "congNoNcc" của lịch: tất cả NCC, hoặc chỉ các nhóm NCC đã chọn (vd chỉ nhóm của một hãng để gửi
 * vào nhóm Zalo chung với hãng đó). Nhóm NCC = bảng SupplierGroup (các NCC dùng chung một tài khoản nhận tiền).
 *
 * SỐ = MỘT CÔNG THỨC (lib/congNoNcc.ts) như cột "Công nợ" của trang Nhà cung cấp (GET /suppliers):
 *   từng NCC = congNoHienThi(payable, Σ phiếu nhập chưa trả, Σ PO chưa nhận) — kẹp ≥ 0 TỪNG NCC rồi mới cộng theo
 *   nhóm: NCC A trả dư không được trừ vào nợ NCC B cùng nhóm (hai pháp nhân, hai sổ). Đo 02/12/2026: HUTI và
 *   KENGISTORE đều 0 PO ⇒ trang Hạn thanh toán (không cộng PO) cũng ra đúng số này.
 *
 * AN TOÀN — đây là số nội bộ, gửi nhầm nhóm thì không rút lại được:
 *  - Tin có biến NCC CHỈ gửi các nhóm chọn tay (tối đa TOI_DA_NHOM_NHAN), không bao giờ "tất cả nhóm đã nối khách"
 *    (zaloLichGui docDuLieuLich chặn), và xem trước nêu rõ nhóm nào đang nối với một khách hàng.
 *  - Tạo / sửa / xem trước lịch có biến NCC cần quyền xem Nhà cung cấp; lịch sử đợt gửi giấu biến NCC với người
 *    không có quyền đó (routes/zalo.ts).
 *  - Đọc hỏng / chạm trần ⇒ NÉM LỖI (lượt bị bỏ + báo chuông). KHÔNG bao giờ gửi "0đ" vì đọc không được.
 *  - Cửa hàng nối KiotViet: dùng chung cổng "số nợ còn mới" với nhắc nợ khách (zaloLichGui kiemSoNoTuoi) — lượt đối
 *    chiếu nợ hằng ngày (cron/doiChieuNoKiotViet.ts) chỉ ghi 'success' khi đối chiếu XONG CẢ khách lẫn NCC.
 *
 * THEO ĐỢT THANH TOÁN (cùng ngày, chiều): thêm {bangDotNcc} {tongDotNcc} {soDotNcc} {quaHanNcc} — xem khối cuối tệp.
 */

import { congNoHienThi, tongPhieuChuaTraTheoNcc, ganNoThat } from './congNoNcc'
import { dinhTien } from './zaloDoanhSo'
import { dungLichNhom, SO_NGAY_LICH, CHON_PHIEU_NO, PHIEU_CON_NO, type NccTrongNhom, type PhieuNoNcc } from './lichThanhToanNcc'

/** Tin có biến công nợ NCC thì chỉ được gửi tối đa chừng này nhóm chọn tay */
export const TOI_DA_NHOM_NHAN = 10
/** Bảng dài quá thì cắt (nói rõ còn bao nhiêu dòng) — cả tin còn phần chữ của mẫu, Zalo không công bố trần độ dài */
export const TRAN_KY_TU_BANG = 1500
const TRAN_NCC = 5000
const TRAN_NHOM = 2000

const BIEN_NCC = /\{\s*(congNoNcc|bangCongNoNcc|soNccConNo|ngayChotNcc|bangDotNcc|tongDotNcc|soDotNcc|quaHanNcc)\s*\}/i
/** Mẫu tin có dùng biến công nợ NCC? */
export const dungBienCongNoNcc = (noiDung: string) => BIEN_NCC.test(String(noiDung || ''))
/** Tên các biến NCC trong `bien` của một dòng gửi — để giấu với người không có quyền xem NCC */
export const KHOA_BIEN_NCC = ['congNoNcc', 'bangCongNoNcc', 'soNccConNo', 'ngayChotNcc', 'bangDotNcc', 'tongDotNcc', 'soDotNcc', 'quaHanNcc'] as const

export interface CauHinhCongNoNcc {
    /** 'tat_ca' = mọi NCC (cả NCC chưa vào nhóm nào); 'nhom' = chỉ NCC thuộc các nhóm trong nhomIds */
    phamVi: 'tat_ca' | 'nhom'
    nhomIds: string[]
    /** Liệt kê từng NCC còn nợ dưới dòng của nhóm */
    chiTiet: boolean
}

/** Kiểm cấu hình từ request. null = lịch không dùng công nợ NCC; CHUỖI = lỗi để báo người dùng. */
export function docCauHinhCongNoNcc(raw: any): CauHinhCongNoNcc | null | string {
    if (!raw || typeof raw !== 'object') return null
    const phamVi = raw.phamVi === 'nhom' ? 'nhom' : raw.phamVi === 'tat_ca' ? 'tat_ca' : null
    if (!phamVi) return 'Chọn phạm vi công nợ NCC: tất cả nhà cung cấp, hoặc chọn nhóm NCC'
    const nhomIds = [...new Set<string>((Array.isArray(raw.nhomIds) ? raw.nhomIds : []).map((x: any) => String(x ?? '').trim()).filter(Boolean))]
    if (phamVi === 'nhom' && !nhomIds.length) return 'Chưa chọn nhóm NCC nào để tính công nợ'
    if (nhomIds.length > 100) return 'Chọn tối đa 100 nhóm NCC'
    return { phamVi, nhomIds: phamVi === 'nhom' ? nhomIds : [], chiTiet: raw.chiTiet !== false }
}

export interface NccNo { id: string; code: string | null; name: string; no: number }
export interface NhomNo { id: string; name: string; no: number; soNcc: number; soNccConNo: number; ncc: NccNo[] }
export interface BangCongNoNcc {
    /** Nhóm trong phạm vi, nợ giảm dần. Phạm vi 'tat_ca' chỉ giữ nhóm còn nợ; 'nhom' giữ đủ nhóm đã chọn (kể cả 0đ). */
    nhom: NhomNo[]
    /** NCC chưa vào nhóm nào (chỉ phạm vi 'tat_ca'), chỉ NCC còn nợ, giảm dần */
    le: NccNo[]
    tong: number
    soNccConNo: number
    /** id nhóm đã chọn mà nay không còn (bị xoá) — xem trước nói ra, không lặng lẽ tính thiếu */
    thieuNhom: string[]
}

/** Gộp số theo nhóm — THUẦN (không đọc DB) để bộ soát kiểm từng luật. */
export function gopCongNoNcc(
    nccDs: Array<{ id: string; code?: string | null; name?: string | null; payable?: number | null; groupId?: string | null }>,
    nhomDs: Array<{ id: string; name?: string | null }>,
    phieu: Map<string, { tong: number }>,
    poChuaNhan: Map<string, number>,
    cfg: CauHinhCongNoNcc,
): BangCongNoNcc {
    // Tên gõ tay hay thừa / lặp khoảng trắng ("Hãng -  Kho 2") — gộp lại cho dòng tin gọn; không đổi gì khác trong tên
    const ten = (x: any, mac: string) => String(x || '').replace(/\s+/g, ' ').trim() || mac
    const nhomTheoId = new Map(nhomDs.map(g => [g.id, g]))
    const thieuNhom = cfg.phamVi === 'nhom' ? cfg.nhomIds.filter(id => !nhomTheoId.has(id)) : []
    const chon = cfg.phamVi === 'nhom' ? new Set(cfg.nhomIds) : null
    const theoNhom = new Map<string, NhomNo>()
    const le: NccNo[] = []
    for (const s of nccDs) {
        const no = congNoHienThi(Number(s.payable) || 0, phieu.get(s.id)?.tong || 0, poChuaNhan.get(s.id) || 0)
        const n: NccNo = { id: s.id, code: s.code || null, name: ten(s.name, ten(s.code, 'NCC chưa đặt tên')), no }
        // NCC trỏ tới nhóm đã xoá: coi như chưa vào nhóm (vẫn là nợ thật — không được rơi khỏi tổng)
        const g = s.groupId && nhomTheoId.has(s.groupId) ? nhomTheoId.get(s.groupId)! : null
        if (!g) { if (!chon && no > 0) le.push(n); continue }
        if (chon && !chon.has(g.id)) continue
        const cur = theoNhom.get(g.id) || { id: g.id, name: ten(g.name, 'Nhóm chưa đặt tên'), no: 0, soNcc: 0, soNccConNo: 0, ncc: [] }
        cur.soNcc++
        if (no > 0) { cur.no += no; cur.soNccConNo++; cur.ncc.push(n) }
        theoNhom.set(g.id, cur)
    }
    // Phạm vi 'nhom': nhóm đã chọn mà không còn NCC nào vẫn hiện (0đ) — người nhận cần thấy "không nợ", không phải mất dòng
    if (chon) for (const id of cfg.nhomIds) {
        const g = nhomTheoId.get(id)
        if (g && !theoNhom.has(id)) theoNhom.set(id, { id, name: ten(g.name, 'Nhóm chưa đặt tên'), no: 0, soNcc: 0, soNccConNo: 0, ncc: [] })
    }
    const giam = <T extends { no: number; name: string }>(a: T, b: T) => b.no - a.no || a.name.localeCompare(b.name, 'vi')
    const nhom = [...theoNhom.values()].filter(g => chon || g.no > 0).sort(giam)
    for (const g of nhom) g.ncc.sort(giam)
    le.sort(giam)
    const tong = nhom.reduce((s, g) => s + g.no, 0) + le.reduce((s, x) => s + x.no, 0)
    const soNccConNo = nhom.reduce((s, g) => s + g.soNccConNo, 0) + le.length
    return { nhom, le, tong, soNccConNo, thieuNhom }
}

/** Bảng chữ cho {bangCongNoNcc}. Dài quá trần: bỏ dòng chi tiết trước, còn dài thì cắt và NÓI RÕ phần bị cắt. */
export function soanBangCongNoNcc(b: BangCongNoNcc, cfg: Pick<CauHinhCongNoNcc, 'chiTiet'>, tran = TRAN_KY_TU_BANG): string {
    type Khoi = { dau: string; con: string[]; no: number; soNcc: number }
    const khoi: Khoi[] = [
        ...b.nhom.map(g => ({
            dau: `▪ Nhóm ${g.name} (${g.soNcc} NCC${g.soNccConNo && g.soNccConNo < g.soNcc ? `, ${g.soNccConNo} còn nợ` : ''}): ${dinhTien(g.no)}`,
            con: g.ncc.map(x => `   - ${x.name}: ${dinhTien(x.no)}`), no: g.no, soNcc: g.soNccConNo,
        })),
        ...b.le.map(x => ({ dau: `▪ ${x.name}: ${dinhTien(x.no)}`, con: [] as string[], no: x.no, soNcc: 1 })),
    ]
    if (!khoi.length) return '(không còn nợ nhà cung cấp nào)'
    const ghep = (ds: Khoi[], chiTiet: boolean) => ds.map(k => [k.dau, ...(chiTiet ? k.con : [])].join('\n')).join('\n')
    const day = ghep(khoi, cfg.chiTiet)
    if (day.length <= tran) return day
    const gon = ghep(khoi, false)
    if (gon.length <= tran) return gon
    // Vẫn dài: giữ các dòng nợ lớn nhất (đã xếp giảm dần), dòng cuối nói còn bao nhiêu và bao nhiêu tiền
    const giu: string[] = []
    let dai = 0, i = 0
    for (; i < khoi.length; i++) {
        if (dai + khoi[i].dau.length + 1 > tran - 90) break
        giu.push(khoi[i].dau); dai += khoi[i].dau.length + 1
    }
    const con = khoi.slice(i)
    giu.push(`… và ${con.length} dòng nữa (${con.reduce((s, k) => s + k.soNcc, 0)} NCC): ${dinhTien(con.reduce((s, k) => s + k.no, 0))} — xem đủ trên Kengi › Nhà cung cấp`)
    return giu.join('\n')
}

/** Bốn biến dùng chung của một lượt gửi. `ngayChot` = giờ chốt đã định dạng (zaloLichGui gioVN). */
export function bienCongNoNcc(b: BangCongNoNcc, cfg: CauHinhCongNoNcc, ngayChot: string): Record<string, string> {
    return { congNoNcc: dinhTien(b.tong), bangCongNoNcc: soanBangCongNoNcc(b, cfg), soNccConNo: String(b.soNccConNo), ngayChotNcc: ngayChot }
}

/**
 * Đọc DB một lượt (tuần tự — pool prod = 1) rồi gộp. KHÔNG `.catch` — đọc hỏng thì lượt gửi phải hỏng theo
 * (chayLich bắt lỗi ⇒ ghi kết quả + báo chuông), còn hơn gửi vào Zalo một con số thiếu.
 */
export async function docBangCongNoNcc(sp: any, cfg: CauHinhCongNoNcc): Promise<BangCongNoNcc> {
    const nhomDs: any[] = await sp.supplierGroup.findMany({ select: { id: true, name: true }, take: TRAN_NHOM })
    if (nhomDs.length >= TRAN_NHOM) throw new Error(`Có từ ${TRAN_NHOM} nhóm NCC trở lên — chưa đọc hết được, không gửi số thiếu`)
    const where = cfg.phamVi === 'nhom' ? { groupId: { in: cfg.nhomIds } } : {}
    const nccDs: any[] = await sp.supplier.findMany({ where, select: { id: true, code: true, name: true, payable: true, groupId: true }, take: TRAN_NCC })
    if (nccDs.length >= TRAN_NCC) throw new Error(`Có từ ${TRAN_NCC} nhà cung cấp trở lên — chưa đọc hết được, không gửi số thiếu`)
    if (!nccDs.length) return gopCongNoNcc([], nhomDs, new Map(), new Map(), cfg)
    const ids = nccDs.map(x => x.id)
    const phieu = await tongPhieuChuaTraTheoNcc(sp, ids)
    // PO chưa nhận (chưa huỷ) — cùng luật cột "Công nợ" của GET /suppliers
    const po: any[] = await sp.purchaseOrder.findMany({
        where: { supplierId: { in: ids }, status: { notIn: ['received', 'cancelled'] } },
        select: { supplierId: true, totalAmount: true }, take: 50000,
    })
    if (po.length >= 50000) throw new Error('Chạm trần 50.000 đơn đặt hàng NCC — chưa đọc hết được, không gửi số thiếu')
    const poTheoNcc = new Map<string, number>()
    for (const x of po) if (x.supplierId) poTheoNcc.set(x.supplierId, (poTheoNcc.get(x.supplierId) || 0) + (Number(x.totalAmount) || 0))
    return gopCongNoNcc(nccDs, nhomDs, phieu, poTheoNcc, cfg)
}

/* ─── THEO ĐỢT THANH TOÁN (02/12/2026 chiều) ──────────────────────────────────────────────────────────────────
 * Chủ shop gửi ảnh một tin «THÔNG BÁO CÔNG NỢ / Tổng nợ: … (n đợt thanh toán) / • Đợt 1: dd/mm/yyyy (Thứ …) - … đ
 * (n phiếu) …» kèm lời "theo đợt như này nè". ĐỢT = một NGÀY HẠN trong SO_NGAY_LICH ngày tới (tính cả hôm nay) — CÙNG
 * lịch với trang công khai kengi.vn/lich-thanh-toan (dungLichNhom): phiếu đã hoàn thành còn nợ, hạn = dueDate phiếu tự
 * ghi, không có thì SUY theo điều khoản TỪNG NCC, so NGÀY VN. Đo 02/12 trên dữ liệu thật: tin trong ảnh = đúng các ngày
 * hạn "trong kỳ" của một nhóm NCC — khớp từng ngày, từng đồng, từng số phiếu.
 *   {bangDotNcc}  • Đợt k: dd/mm/yyyy (Thứ …) - X đ (N phiếu) — mỗi ngày hạn một dòng, ngày gần lên trước
 *   {tongDotNcc}  Σ các đợt, kiểu tiền như ảnh ("1.234.567 đ")
 *   {soDotNcc}    số đợt
 *   {quaHanNcc}   phần ĐÃ QUÁ HẠN — không thuộc đợt nào (ảnh cũng không có). Biến riêng để chủ shop tự quyết có cho NCC
 *                 thấy không; xem trước LUÔN nói ra con số này để "Tổng" của tin không bị tưởng là toàn bộ nợ.
 * Phiếu chưa hẹn ngày / hạn sau kỳ: không vào đợt, xem trước nói ra. Nợ đầu kỳ (payable) không có hạn nên không vào đợt.
 * Phạm vi + an toàn y như bốn biến trên (cùng regex BIEN_NCC ⇒ cùng mọi lớp chặn).
 */
const BIEN_BANG = /\{\s*(congNoNcc|bangCongNoNcc|soNccConNo)\s*\}/i
const BIEN_DOT = /\{\s*(bangDotNcc|tongDotNcc|soDotNcc|quaHanNcc)\s*\}/i
/** Tin cần BẢNG công nợ (công thức trang Nhà cung cấp)? */
export const dungBienBangNcc = (noiDung: string) => BIEN_BANG.test(String(noiDung || ''))
/** Tin cần các ĐỢT thanh toán (lịch hạn trả)? */
export const dungBienDotNcc = (noiDung: string) => BIEN_DOT.test(String(noiDung || ''))
/** Trần phiếu còn nợ đọc cho tin theo đợt — chạm trần ⇒ NÉM (không gửi đợt thiếu) */
const TRAN_PHIEU_DOT = 20_000

export interface DotNcc { ngay: string; tien: number; soPhieu: number }
export interface DotThanhToanNcc {
    homNay: string
    denNgay: string
    soNgay: number
    /** Các ngày hạn từ hôm nay tới denNgay (giờ VN), ngày gần trước */
    dot: DotNcc[]
    tong: number
    soPhieu: number
    /** Ba phần KHÔNG thuộc đợt nào — xem trước nói ra */
    quaHan: { tien: number; so: number }
    sauKy: { tien: number; so: number; ganNhat: string | null }
    chuaHen: { tien: number; so: number }
    /** id nhóm đã chọn mà nay không còn */
    thieuNhom: string[]
}

/** Gom đợt — THUẦN, dựng trên lịch của trang NCC (dungLichNhom) để hai nơi không bao giờ ra hai số. */
export function gopDotThanhToanNcc(cacNcc: NccTrongNhom[], phieu: PhieuNoNcc[], homNay: Date, thieuNhom: string[] = [], soNgay = SO_NGAY_LICH): DotThanhToanNcc {
    const l = dungLichNhom(cacNcc, phieu, homNay, soNgay)
    // l.ngay = quá hạn + trong kỳ; đợt chỉ là phần trong kỳ (soNgay ≥ 0)
    const dot = l.ngay.filter(x => x.soNgay >= 0).map(x => ({ ngay: x.ngay, tien: x.tien, soPhieu: x.phieu.length }))
    return {
        homNay: l.homNay, denNgay: l.denNgay, soNgay,
        dot,
        tong: dot.reduce((t, x) => t + x.tien, 0),
        soPhieu: dot.reduce((t, x) => t + x.soPhieu, 0),
        quaHan: { tien: l.tomTat.quaHan.tien, so: l.tomTat.quaHan.so },
        sauKy: { tien: l.tomTat.sauKy.tien, so: l.tomTat.sauKy.so, ganNhat: l.tomTat.sauKy.ganNhat },
        chuaHen: { tien: l.tomTat.chuaHen.tien, so: l.tomTat.chuaHen.so },
        thieuNhom,
    }
}

const THU = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy']
/** 'YYYY-MM-DD' ⇒ "Thứ Bảy" / "Chủ Nhật" */
export const thuCuaNgay = (ngay: string) => THU[new Date(`${ngay}T00:00:00Z`).getUTCDay()]
const ngayVietNam = (ngay: string) => `${ngay.slice(8, 10)}/${ngay.slice(5, 7)}/${ngay.slice(0, 4)}`
/** Tiền đúng kiểu tin mẫu của chủ shop: "1.234.567 đ" (có dấu cách) */
export const tienDot = (n: number) => `${Math.round(n || 0).toLocaleString('vi-VN')} đ`

/** Bảng chữ cho {bangDotNcc}. Quá trần (nhiều ngày hạn): giữ các đợt GẦN nhất, dòng cuối NÓI RÕ phần còn lại. */
export function soanBangDotNcc(d: DotThanhToanNcc, tran = TRAN_KY_TU_BANG): string {
    if (!d.dot.length) return `(không có đợt thanh toán nào trong ${d.soNgay} ngày tới)`
    const dong = d.dot.map((x, i) => `• Đợt ${i + 1}: ${ngayVietNam(x.ngay)} (${thuCuaNgay(x.ngay)}) - ${tienDot(x.tien)} (${x.soPhieu} phiếu)`)
    const day = dong.join('\n')
    if (day.length <= tran) return day
    const giu: string[] = []
    let dai = 0, i = 0
    for (; i < dong.length; i++) {
        if (dai + dong[i].length + 1 > tran - 110) break
        giu.push(dong[i]); dai += dong[i].length + 1
    }
    const con = d.dot.slice(i)
    giu.push(`… và ${con.length} đợt nữa đến ${ngayVietNam(con[con.length - 1].ngay)}: ${tienDot(con.reduce((t, x) => t + x.tien, 0))} (${con.reduce((t, x) => t + x.soPhieu, 0)} phiếu)`)
    return giu.join('\n')
}

/** Bốn biến theo đợt của một lượt gửi (chung mọi nhóm nhận). */
export function bienDotNcc(d: DotThanhToanNcc): Record<string, string> {
    return {
        bangDotNcc: soanBangDotNcc(d),
        tongDotNcc: tienDot(d.tong),
        soDotNcc: String(d.dot.length),
        quaHanNcc: d.quaHan.so ? `${tienDot(d.quaHan.tien)} (${d.quaHan.so} phiếu)` : tienDot(0),
    }
}

/**
 * Đọc DB (tuần tự — pool prod = 1) rồi gom đợt. KHÔNG `.catch` — đọc hỏng / chạm trần ⇒ NÉM, như docBangCongNoNcc.
 * `luc` = mốc của lượt gửi ("hôm nay" theo giờ VN).
 */
export async function docDotThanhToanNcc(sp: any, cfg: CauHinhCongNoNcc, luc: Date): Promise<DotThanhToanNcc> {
    let thieuNhom: string[] = []
    if (cfg.phamVi === 'nhom') {
        const nhomCon: any[] = await sp.supplierGroup.findMany({ where: { id: { in: cfg.nhomIds } }, select: { id: true } })
        const conId = new Set(nhomCon.map(g => g.id))
        thieuNhom = cfg.nhomIds.filter(id => !conId.has(id))
    }
    const where = cfg.phamVi === 'nhom' ? { groupId: { in: cfg.nhomIds } } : {}
    const nccDs: any[] = await sp.supplier.findMany({
        where,
        select: { id: true, code: true, name: true, paymentTerms: true, paymentTermType: true, paymentTermDays: true, paymentTermDom: true, paymentTermMonthOffset: true },
        take: TRAN_NCC,
    })
    if (nccDs.length >= TRAN_NCC) throw new Error(`Có từ ${TRAN_NCC} nhà cung cấp trở lên — chưa đọc hết được, không gửi đợt thiếu`)
    const cacNcc: NccTrongNhom[] = nccDs.map(n => ({ ...n, ten: String(n.name || ''), ma: n.code || null }))
    if (!cacNcc.length) return gopDotThanhToanNcc([], [], luc, thieuNhom)
    const phieuNo: PhieuNoNcc[] = await sp.importReceipt.findMany({
        where: { ...PHIEU_CON_NO, supplierId: cfg.phamVi === 'nhom' ? { in: cacNcc.map(n => n.id) } : { not: null } },
        select: CHON_PHIEU_NO,
        take: TRAN_PHIEU_DOT + 1,
    })
    if (phieuNo.length > TRAN_PHIEU_DOT) throw new Error(`Có hơn ${TRAN_PHIEU_DOT} phiếu nhập còn nợ — chưa đọc hết được, không gửi đợt thiếu`)
    /* Nợ THẬT (12/12/2026): khoản trả chung không gắn phiếu phủ phiếu cũ trước — gửi NCC số trên phiếu là đòi lại
     * khoản họ đã nhận. Đọc hỏng ⇒ ném, không gửi đợt sai (lib/congNoNcc ganNoThat). */
    await ganNoThat(sp, phieuNo)
    return gopDotThanhToanNcc(cacNcc, phieuNo, luc, thieuNhom)
}
