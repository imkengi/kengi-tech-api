// ═══════════════════════════════════════════════════════════════════════════════
//  MCP — SỬA CHỮA (16/12/2026). CHỈ ĐỌC, không tool nào ghi.
//
//  Chủ shop: «thêm nhân viên AI cho sửa chữa và nhân sự luôn đi». Trước bản này bộ MCP không có công cụ
//  đọc phiếu sửa chữa nên nhân viên AI (lib/nhanVienAi.ts) và trợ lý AI không thấy gì của mảng này.
//
//  Phiếu đọc theo ĐÚNG 5 khâu của trang /dashboard-repairs (FE features/repairs/trangThai.ts KHAU_SUA):
//    moi-nhan [received] · dang-xu-ly [repairing, warranty] · gui-ncc [sent_to_supplier] ·
//    cho-tra [done, replaced] · da-tra [returned]
//  Trạng thái ngoài bộ này ⇒ khâu 'khac' kèm NGUYÊN mã (không đoán là khâu nào).
//
//  SỐ NGÀY Ở KHÂU — mỗi khâu một mốc, trả kèm tên mốc để AI nói đúng:
//    moi-nhan: ngày nhận (createdAt) · gui-ncc: ngày gửi NCC (sentToSupplierAt) · cho-tra: ngày hoàn thành
//    (completedDate) · còn lại / thiếu mốc riêng: lần cập nhật cuối (updatedAt — XẤP XỈ, sửa ghi chú cũng đổi).
//  TRỄ HẸN chỉ khi phiếu CÓ ngày hẹn (estimatedDate) — không có ngày hẹn thì không gọi là trễ.
//  Đọc hỏng ⇒ ToolError, KHÔNG trả 0 phiếu: "không đọc được" khác "không có" (đã từng tố oan cửa hàng).
//  Quyền: lib/quyenToolAi QUYEN_TOOL_AI — repairs.view như trang Sửa chữa.
// ═══════════════════════════════════════════════════════════════════════════════
import { Tool, ToolError, canhBaoCat } from '../lib/mcpTypes'
import { ngayVN } from '../lib/lichCa'

export const KHAU_SUA = {
    'moi-nhan': { nhan: 'Mới nhận', trangThai: ['received'] },
    'dang-xu-ly': { nhan: 'Đang xử lý', trangThai: ['repairing', 'warranty'] },
    'gui-ncc': { nhan: 'Gửi NCC', trangThai: ['sent_to_supplier'] },
    'cho-tra': { nhan: 'Chờ trả khách', trangThai: ['done', 'replaced'] },
    'da-tra': { nhan: 'Đã trả khách', trangThai: ['returned'] },
} as const
export type MaKhauSua = keyof typeof KHAU_SUA | 'khac'
const MA_KHAU = Object.keys(KHAU_SUA) as (keyof typeof KHAU_SUA)[]

/** Trần đọc phiếu một lượt — cửa hàng sửa chữa nhiều nhất hiện vài trăm phiếu; chạm trần thì báo cắt. */
export const TRAN_PHIEU_SUA = 10_000
const NGAY_MS = 86_400_000
const NHOM_LAU = 10

export const CHON_PHIEU_SUA = {
    code: true, productName: true, customerName: true, issue: true, status: true, cost: true, quantity: true, source: true,
    estimatedDate: true, completedDate: true, branchId: true, supplierName: true, supplierBatchCode: true,
    sentToSupplierAt: true, queuedForSupplierAt: true, supplierReturnedAt: true, transactionId: true, soldReceiptNumber: true,
    createdAt: true, updatedAt: true,
} as const

export type PhieuSuaTho = {
    code: string; productName?: string | null; customerName?: string | null; issue?: string | null; status?: string | null
    cost?: number | null; quantity?: number | null; source?: string | null
    estimatedDate?: Date | string | null; completedDate?: Date | string | null; branchId?: string | null
    supplierName?: string | null; supplierBatchCode?: string | null
    sentToSupplierAt?: Date | string | null; queuedForSupplierAt?: Date | string | null; supplierReturnedAt?: Date | string | null
    transactionId?: string | null; soldReceiptNumber?: string | null
    createdAt: Date | string; updatedAt: Date | string
}

export function khauCuaTrangThai(st: unknown): MaKhauSua {
    // CSDL mặc định 'received'; /api/repairs/stats cũng coi trạng thái rỗng là received
    const s = String(st ?? '').trim() || 'received'
    for (const k of MA_KHAU) if ((KHAU_SUA[k].trangThai as readonly string[]).includes(s)) return k
    return 'khac'
}

const moc = (v: unknown): Date | null => {
    if (!v) return null
    const d = v instanceof Date ? v : new Date(String(v))
    return isNaN(d.getTime()) ? null : d
}
/** Số NGÀY LỊCH VN từ mốc tới hôm nay (cùng ngày = 0). */
function soNgayTu(v: unknown, bayGio: Date): number | null {
    const d = moc(v)
    if (!d) return null
    return Math.max(0, Math.round((Date.parse(ngayVN(bayGio)) - Date.parse(ngayVN(d))) / NGAY_MS))
}
const cat = (s: unknown, n: number) => {
    const t = String(s ?? '').replace(/\s+/g, ' ').trim()
    return t.length > n ? t.slice(0, n - 1) + '…' : t
}
const khongDau = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase()

export function mocCuaKhau(p: PhieuSuaTho, khau: MaKhauSua): { moc: unknown; ten: string } {
    if (khau === 'moi-nhan') return { moc: p.createdAt, ten: 'ngày nhận' }
    if (khau === 'gui-ncc' && moc(p.sentToSupplierAt)) return { moc: p.sentToSupplierAt, ten: 'ngày gửi NCC' }
    if (khau === 'cho-tra' && moc(p.completedDate)) return { moc: p.completedDate, ten: 'ngày hoàn thành' }
    return { moc: p.updatedAt, ten: 'lần cập nhật cuối (xấp xỉ)' }
}

export type DongPhieuSua = ReturnType<typeof dongPhieuSua>

/** Một phiếu gọn cho AI đọc — không số điện thoại khách (không cần để nêu việc). */
export function dongPhieuSua(p: PhieuSuaTho, bayGio: Date) {
    const khau = khauCuaTrangThai(p.status)
    const m = mocCuaKhau(p, khau)
    const dangMo = khau === 'moi-nhan' || khau === 'dang-xu-ly' || khau === 'gui-ncc'
    const hen = moc(p.estimatedDate)
    const treHenNgay = hen && dangMo && ngayVN(hen) < ngayVN(bayGio) ? soNgayTu(hen, bayGio) : null
    const trongRo = !!moc(p.queuedForSupplierAt) && (khau === 'moi-nhan' || khau === 'dang-xu-ly')
    return {
        ma: p.code,
        hang: cat(p.productName, 80) || null,
        khach: cat(p.customerName, 60) || null,
        loi: cat(p.issue, 120) || null,
        trangThai: p.status || 'received',
        khau,
        nhanKhau: khau === 'khac' ? `trạng thái lạ «${p.status}»` : KHAU_SUA[khau].nhan,
        soNgayTuKhiNhan: soNgayTu(p.createdAt, bayGio),
        soNgayOKhau: soNgayTu(m.moc, bayGio),
        mocKhau: m.ten,
        ngayHen: hen ? ngayVN(hen) : null,
        treHenNgay,
        chiPhi: Number(p.cost) || 0,
        soLuong: Number(p.quantity) || 1,
        nguon: p.source === 'internal' ? 'hàng của cửa hàng' : 'máy của khách',
        ncc: p.supplierName || null,
        loNcc: p.supplierBatchCode || null,
        nccDaTraVe: !!moc(p.supplierReturnedAt),
        choGomLoNccNgay: trongRo ? soNgayTu(p.queuedForSupplierAt, bayGio) : null,
        daGanHoaDon: !!(p.transactionId || p.soldReceiptNumber),
        chiNhanh: p.branchId || null,
    }
}

async function docPhieu(prisma: any): Promise<PhieuSuaTho[]> {
    try {
        return await prisma.repair.findMany({ select: CHON_PHIEU_SUA, orderBy: { createdAt: 'asc' }, take: TRAN_PHIEU_SUA })
    } catch (e: any) {
        throw new ToolError(`Không đọc được phiếu sửa chữa (${cat(e?.message, 160)}) — KHÔNG kết luận là cửa hàng không có phiếu.`)
    }
}

const lauTruoc = (a: DongPhieuSua, b: DongPhieuSua) => (b.soNgayOKhau ?? -1) - (a.soNgayOKhau ?? -1)

export type NguongSua = { xuLy: number; ncc: number; choTra: number }

/** Lõi repair_overview — hàm thuần để bộ kiểm chạy không cần CSDL. */
export function tongQuanSua(tho: PhieuSuaTho[], bayGio: Date, ng: NguongSua) {
    const ds = tho.map(p => dongPhieuSua(p, bayGio))
    const theoKhau: Record<string, number> = { 'moi-nhan': 0, 'dang-xu-ly': 0, 'gui-ncc': 0, 'cho-tra': 0, 'da-tra': 0, khac: 0 }
    const trangThaiLa = new Map<string, number>()
    for (const d of ds) {
        theoKhau[d.khau] = (theoKhau[d.khau] || 0) + 1
        if (d.khau === 'khac') trangThaiLa.set(d.trangThai, (trangThaiLa.get(d.trangThai) || 0) + 1)
    }
    const nhomLau = (khau: MaKhauSua, nguong: number) => {
        const ca = ds.filter(d => d.khau === khau && (d.soNgayOKhau ?? 0) >= nguong).sort(lauTruoc)
        return { nguongNgay: nguong, soPhieu: ca.length, phieu: ca.slice(0, NHOM_LAU) }
    }
    // Gửi NCC — gom theo NCC: AI nêu "gọi NCC X hỏi N máy" thay vì từng phiếu
    const theoNcc = new Map<string, DongPhieuSua[]>()
    for (const d of ds) if (d.khau === 'gui-ncc') {
        const k = d.ncc || '(chưa ghi NCC)'
        theoNcc.set(k, [...(theoNcc.get(k) || []), d])
    }
    const guiNcc = [...theoNcc.entries()].map(([ncc, ca]) => {
        const sx = [...ca].sort(lauTruoc)
        return {
            ncc, soPhieu: ca.length, lauNhatNgay: sx[0]?.soNgayOKhau ?? null,
            soPhieuQuaNguong: ca.filter(d => (d.soNgayOKhau ?? 0) >= ng.ncc).length,
            lo: [...new Set(ca.map(d => d.loNcc).filter(Boolean))].slice(0, 10),
            phieu: sx.slice(0, NHOM_LAU).map(d => ({ ma: d.ma, hang: d.hang, khach: d.khach, soNgayOKhau: d.soNgayOKhau, mocKhau: d.mocKhau })),
        }
    }).sort((a, b) => (b.lauNhatNgay ?? -1) - (a.lauNhatNgay ?? -1))
    const trongRo = ds.filter(d => d.choGomLoNccNgay !== null).sort((a, b) => (b.choGomLoNccNgay ?? 0) - (a.choGomLoNccNgay ?? 0))
    const treHen = ds.filter(d => d.treHenNgay !== null).sort((a, b) => (b.treHenNgay ?? 0) - (a.treHenNgay ?? 0))
    // Đã trả 30 ngày qua — mốc = lần cập nhật cuối (phiếu returned khoá sửa với nhân viên ⇒ ≈ lúc trả)
    const traGan = ds.filter(d => d.khau === 'da-tra' && (d.soNgayOKhau ?? 999) <= 30)
    const coPhiChuaGan = traGan.filter(d => d.chiPhi > 0 && !d.daGanHoaDon)
    const noiBoMo = ds.filter(d => d.nguon === 'hàng của cửa hàng' && d.khau !== 'da-tra')
    return {
        tongPhieu: ds.length,
        theoKhau,
        trangThaiLa: [...trangThaiLa.entries()].map(([trangThai, soPhieu]) => ({ trangThai, soPhieu })),
        namLauMoiNhan: nhomLau('moi-nhan', ng.xuLy),
        namLauDangXuLy: nhomLau('dang-xu-ly', ng.xuLy),
        namLauChoTraKhach: nhomLau('cho-tra', ng.choTra),
        guiNcc: { nguongNgay: ng.ncc, soPhieu: theoKhau['gui-ncc'], theoNcc: guiNcc },
        choGomLoNcc: { soPhieu: trongRo.length, phieu: trongRo.slice(0, NHOM_LAU) },
        treHen: { soPhieu: treHen.length, phieu: treHen.slice(0, NHOM_LAU) },
        daTra30Ngay: {
            soPhieu: traGan.length,
            tongChiPhi: traGan.reduce((s, d) => s + d.chiPhi, 0),
            coPhiChuaGanHoaDon: {
                soPhieu: coPhiChuaGan.length,
                tongTien: coPhiChuaGan.reduce((s, d) => s + d.chiPhi, 0),
                phieu: coPhiChuaGan.slice(0, NHOM_LAU).map(d => ({ ma: d.ma, hang: d.hang, khach: d.khach, chiPhi: d.chiPhi })),
            },
        },
        hangCuaHangDangSua: noiBoMo.length,
        ghiChu: [
            'Mỗi nhóm "phieu" chỉ liệt kê tối đa 10 phiếu nằm lâu nhất; "soPhieu" là số ĐỦ — đừng tự đếm danh sách.',
            'Số ngày ở khâu "Đang xử lý" tính từ lần cập nhật cuối của phiếu — chỉ là XẤP XỈ (sửa ghi chú cũng làm mốc đổi).',
            'Trễ hẹn chỉ tính phiếu có ngày hẹn; phiếu không có ngày hẹn thì không gọi là trễ.',
            '"coPhiChuaGanHoaDon" = phiếu đã trả khách có phí sửa nhưng chưa gắn hoá đơn bán — có thể đã thu tiền ngoài hoá đơn; chỉ nói "chưa gắn hoá đơn", KHÔNG nói "chưa thu tiền".',
        ],
    }
}

export type LocPhieuSua = { khau?: string; trangThai?: string; ncc?: string; tim?: string; toiThieuNgay?: number; treHen?: boolean }

export function locPhieuSua(ds: DongPhieuSua[], l: LocPhieuSua): DongPhieuSua[] {
    const ncc = l.ncc ? khongDau(l.ncc) : ''
    const tim = l.tim ? khongDau(l.tim) : ''
    return ds.filter(d =>
        (!l.khau || d.khau === l.khau) &&
        (!l.trangThai || d.trangThai === l.trangThai) &&
        (!ncc || khongDau(d.ncc).includes(ncc)) &&
        (!tim || [d.ma, d.hang, d.khach, d.loi].some(x => khongDau(x).includes(tim))) &&
        (!(l.toiThieuNgay! > 0) || (d.soNgayOKhau ?? 0) >= l.toiThieuNgay!) &&
        (!l.treHen || d.treHenNgay !== null),
    ).sort(lauTruoc)
}

const so = (v: unknown, mac: number, min: number, max: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : mac
}

export const REPAIR_TOOLS: Tool[] = [
    {
        name: 'repair_overview',
        description: 'Tổng quan phiếu SỬA CHỮA / BẢO HÀNH theo 5 khâu (mới nhận → đang xử lý → gửi NCC → chờ trả khách → đã trả): ' +
            'số phiếu mỗi khâu, phiếu nằm lâu ở từng khâu, phiếu trễ ngày hẹn, máy đang ở NCC gom theo từng NCC, rổ chờ gửi NCC, ' +
            'phiếu đã trả 30 ngày qua (tổng phí sửa, phiếu có phí mà chưa gắn hoá đơn). Đọc toàn bộ phiếu. Không có số điện thoại khách.',
        inputSchema: {
            type: 'object',
            properties: {
                nguongNgayXuLy: { type: 'number', description: 'Số ngày ở khâu Mới nhận / Đang xử lý thì coi là lâu (mặc định 7)' },
                nguongNgayNcc: { type: 'number', description: 'Số ngày ở NCC thì coi là lâu (mặc định 30)' },
                nguongNgayChoTra: { type: 'number', description: 'Số ngày sửa xong mà khách chưa lấy thì coi là lâu (mặc định 7)' },
            },
        },
        run: async (a, { prisma }) => {
            const tho = await docPhieu(prisma)
            const ng: NguongSua = {
                xuLy: so(a?.nguongNgayXuLy, 7, 1, 365),
                ncc: so(a?.nguongNgayNcc, 30, 1, 365),
                choTra: so(a?.nguongNgayChoTra, 7, 1, 365),
            }
            return { ...canhBaoCat(tho.length, TRAN_PHIEU_SUA, 'phiếu sửa chữa'), homNay: ngayVN(new Date()), ...tongQuanSua(tho, new Date(), ng) }
        },
    },
    {
        name: 'list_repairs',
        description: 'Danh sách phiếu sửa chữa lọc theo khâu (moi-nhan, dang-xu-ly, gui-ncc, cho-tra, da-tra, khac), trạng thái, NCC, ' +
            'từ khoá (mã phiếu / tên hàng / khách / lỗi), số ngày tối thiểu nằm ở khâu, chỉ phiếu trễ hẹn. Xếp phiếu nằm lâu nhất trước. ' +
            'Dùng sau repair_overview để nêu đích danh phiếu.',
        inputSchema: {
            type: 'object',
            properties: {
                khau: { type: 'string', enum: [...MA_KHAU, 'khac'], description: 'Khâu của phiếu' },
                trangThai: { type: 'string', description: 'Mã trạng thái gốc (received, repairing, warranty, sent_to_supplier, done, replaced, returned)' },
                ncc: { type: 'string', description: 'Tên nhà cung cấp (khớp một phần, không dấu)' },
                timKiem: { type: 'string', description: 'Mã phiếu / tên hàng / tên khách / mô tả lỗi' },
                toiThieuNgay: { type: 'number', description: 'Chỉ phiếu đã nằm ở khâu hiện tại ít nhất N ngày' },
                chiTreHen: { type: 'boolean', description: 'Chỉ phiếu đã quá ngày hẹn' },
                limit: { type: 'number', description: 'Số phiếu tối đa trả về (mặc định 30, tối đa 200)' },
            },
        },
        run: async (a, { prisma }) => {
            const tho = await docPhieu(prisma)
            const bayGio = new Date()
            const loc = locPhieuSua(tho.map(p => dongPhieuSua(p, bayGio)), {
                khau: a?.khau, trangThai: a?.trangThai, ncc: a?.ncc, tim: a?.timKiem,
                toiThieuNgay: Number(a?.toiThieuNgay) || 0, treHen: a?.chiTreHen === true,
            })
            const n = so(a?.limit, 30, 1, 200)
            return {
                ...canhBaoCat(tho.length, TRAN_PHIEU_SUA, 'phiếu sửa chữa'),
                tongKhop: loc.length,
                hienThi: Math.min(n, loc.length),
                ...(loc.length > n ? { ghiChuDanhSach: `Chỉ hiện ${n}/${loc.length} phiếu khớp (nằm lâu nhất trước) — "tongKhop" là số đủ, đừng tự đếm danh sách.` } : {}),
                phieu: loc.slice(0, n),
            }
        },
    },
]
