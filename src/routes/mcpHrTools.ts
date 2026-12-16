// ═══════════════════════════════════════════════════════════════════════════════
//  MCP — NHÂN SỰ (16/12/2026). CHỈ ĐỌC, không tool nào ghi.
//
//  Chủ shop: «thêm nhân viên AI cho sửa chữa và nhân sự luôn đi». Bộ MCP trước đó chỉ có list_employees
//  (và nó còn hỏng — xem mcpOpsTools) ⇒ nhân viên AI không đọc được chấm công, lịch ca, xe, kỳ lương, giám sát sales.
//
//  Luật chung:
//   - Ngày là NGÀY LỊCH VN (lib/lichCa: lịch ca lưu 00:00Z của ngày, chấm công tra theo ngày VN) — so bằng chuỗi 'YYYY-MM-DD'.
//   - Đọc hỏng ⇒ ToolError, KHÔNG trả 0: "không đọc được" khác "không có ai vắng / không xe nào hết hạn".
//   - Cửa hàng CHƯA DÙNG một phần (không có dòng chấm công / lịch ca nào) ⇒ nói "chưa dùng", không suy ra "cả đội vắng"
//     hay "tuần sau thiếu người".
//   - KHÔNG trả lương từng người, toạ độ GPS, địa chỉ check-in, số tài khoản, mã số thuế — chỉ đếm / tổng.
//   - Quyền theo đúng trang web (lib/quyenToolAi QUYEN_TOOL_AI): chấm công attendance.view, lịch ca schedule.view,
//     xe vehicles.view, kỳ lương payroll.view|tax.view, giám sát sales employees_sales.view.
// ═══════════════════════════════════════════════════════════════════════════════
import { Tool, ToolError, canhBaoCat } from '../lib/mcpTypes'
import { ngayVN, congNgay, khoangNhieuNgayVN } from '../lib/lichCa'

const NGAY_MS = 86_400_000
const TRAN_DONG = 20_000
const TRAN_NGUOI = 2_000
const TRAN_XE = 2_000
/** Mốc thay dầu — CÙNG số với GET /api/vehicles/stats (oilChangeWarning) để trang Xe và AI nói một số. */
export const KM_THAY_DAU = 4_500
/** Phiên check-in quá 16 giờ không check-out = quên check-out — CÙNG luật routes/salesTracking.ts (PHIEN_TOI_DA_MS). */
export const PHIEN_TOI_DA_MS = 16 * 3_600_000
const VAI_TRO_KHONG_CHAM = new Set(['admin', 'owner', 'superadmin'])
const THU = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7']

const so = (v: unknown, mac: number, min: number, max: number) => {
    const n = Number(v)
    return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : mac
}
const moc = (v: unknown): Date | null => {
    if (!v) return null
    const d = v instanceof Date ? v : new Date(String(v))
    return isNaN(d.getTime()) ? null : d
}
/** Ngày VN 'YYYY-MM-DD' của một mốc; hỏng ⇒ null. */
export const ngayCua = (v: unknown): string | null => { const d = moc(v); return d ? ngayVN(d) : null }
/** Số ngày từ ngày `a` tới ngày `b` (đều 'YYYY-MM-DD'); b trước a ⇒ âm. */
export const khoangNgay = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / NGAY_MS)
export const thuCua = (ngay: string) => THU[new Date(ngay + 'T00:00:00Z').getUTCDay()]
const khongDau = (s: unknown) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase().replace(/\s+/g, ' ').trim()
const loiDoc = (gi: string, e: any) => new ToolError(`Không đọc được ${gi} (${String(e?.message || e).slice(0, 160)}) — KHÔNG kết luận là không có dữ liệu.`)

/** Khoảng N ngày VN kết thúc hôm nay (gồm hôm nay). */
function khoangLui(soNgay: number, bayGio: Date) {
    const den = ngayVN(bayGio)
    return { tu: congNgay(den, -(soNgay - 1)), den }
}

// ─── CHẤM CÔNG ───────────────────────────────────────────────────────────────
export type DongChamCong = {
    userId?: string | null; userName?: string | null; role?: string | null; date: Date | string
    checkIn?: Date | string | null; checkOut?: Date | string | null; status?: string | null
}
export type DongLichCa = {
    userId?: string | null; userName?: string | null; date: Date | string; shift?: string | null; status?: string | null; branchId?: string | null
}
export type NguoiDung = { id: string; name?: string | null; role?: string | null; employeeStatus?: string | null; isLocked?: boolean | null }

type TongNguoi = {
    ten: string; vaiTro: string | null; ngayCham: Set<string>
    coMat: number; diTre: number; vang: number; nghiPhep: number; khac: number
    quenChamRa: string[]; coLichKhongCham: string[]
}

/** Lõi attendance_summary — hàm thuần. `homNay` chưa hết ngày ⇒ không kết luận thiếu chấm công / quên chấm ra của hôm nay. */
export function tongHopChamCong(cc: DongChamCong[], lich: DongLichCa[], nguoi: NguoiDung[], tu: string, den: string, homNay: string) {
    const tenSangId = new Map<string, string>()
    for (const u of nguoi) if (u.name) tenSangId.set(khongDau(u.name), u.id)
    for (const r of cc) if (r.userId && r.userName && !tenSangId.has(khongDau(r.userName))) tenSangId.set(khongDau(r.userName), r.userId)
    const tenTheoId = new Map(nguoi.map(u => [u.id, u]))
    const khoa = (id?: string | null, ten?: string | null) => {
        if (id) return 'id:' + id
        const t = khongDau(ten)
        return tenSangId.has(t) ? 'id:' + tenSangId.get(t) : 'ten:' + t
    }
    const ds = new Map<string, TongNguoi>()
    const lay = (k: string, ten?: string | null, vaiTro?: string | null): TongNguoi => {
        let r = ds.get(k)
        if (!r) {
            const u = k.startsWith('id:') ? tenTheoId.get(k.slice(3)) : undefined
            r = { ten: (u?.name || ten || '(không tên)').trim(), vaiTro: u?.role || vaiTro || null, ngayCham: new Set(),
                coMat: 0, diTre: 0, vang: 0, nghiPhep: 0, khac: 0, quenChamRa: [], coLichKhongCham: [] }
            ds.set(k, r)
        }
        return r
    }
    const daCham = new Set<string>()
    const tong = { coMat: 0, diTre: 0, vang: 0, nghiPhep: 0, khac: 0 }
    let dongHong = 0
    for (const r of cc) {
        const n = ngayCua(r.date)
        if (!n) { dongHong++; continue }
        if (n < tu || n > den) continue
        const k = khoa(r.userId, r.userName)
        const t = lay(k, r.userName, r.role)
        t.ngayCham.add(n)
        daCham.add(k + '|' + n)
        const st = String(r.status || 'present')
        const o = st === 'present' ? 'coMat' : st === 'late' ? 'diTre' : st === 'absent' ? 'vang' : st === 'leave' ? 'nghiPhep' : 'khac'
        t[o]++; tong[o]++
        if (moc(r.checkIn) && !moc(r.checkOut) && n < homNay && st !== 'absent' && st !== 'leave') t.quenChamRa.push(n)
    }
    let soCaCoLich = 0
    for (const s of lich) {
        const n = ngayCua(s.date)
        if (!n || n < tu || n > den || n >= homNay) continue
        if (String(s.shift || '') === 'off' || String(s.status || '') === 'absent') continue
        soCaCoLich++
        const k = khoa(s.userId, s.userName)
        if (!daCham.has(k + '|' + n)) lay(k, s.userName).coLichKhongCham.push(n)
    }
    const coDungChamCong = cc.length > 0
    const khongCham = coDungChamCong
        ? nguoi.filter(u => (u.employeeStatus ?? 'active') === 'active' && !u.isLocked && !VAI_TRO_KHONG_CHAM.has(String(u.role || '').toLowerCase())
            && !ds.get('id:' + u.id)?.ngayCham.size).map(u => ({ ten: u.name || '(không tên)', vaiTro: u.role || null }))
        : []
    const diem = (t: TongNguoi) => t.quenChamRa.length + t.coLichKhongCham.length + t.vang + t.diTre
    const theoNguoi = [...ds.values()].sort((a, b) => diem(b) - diem(a)).map(t => ({
        ten: t.ten, vaiTro: t.vaiTro, soNgayCoCham: t.ngayCham.size,
        coMat: t.coMat, diTre: t.diTre, vang: t.vang, nghiPhep: t.nghiPhep, ...(t.khac ? { trangThaiKhac: t.khac } : {}),
        quenChamRa: t.quenChamRa.length, ngayQuenChamRa: t.quenChamRa.sort().slice(-5),
        coLichMaKhongChamCong: t.coLichKhongCham.length, ngayCoLichKhongCham: t.coLichKhongCham.sort().slice(-5),
    }))
    return {
        tuNgay: tu, denNgay: den,
        coDungChamCong,
        coDungLichCa: lich.length > 0,
        soDongChamCong: cc.length,
        ...(dongHong ? { soDongNgayHong: dongHong } : {}),
        tongTheoTrangThai: tong,
        soCaCoLichDaQua: soCaCoLich,
        soNguoi: theoNguoi.length,
        theoNguoi: theoNguoi.slice(0, 100),
        nguoiKhongChamCongTrongKy: khongCham.slice(0, 50),
        ghiChu: [
            coDungChamCong ? null : 'Kỳ này KHÔNG có dòng chấm công nào — cửa hàng có thể chưa dùng Chấm công. KHÔNG kết luận "cả đội vắng".',
            'Hôm nay chưa hết ngày nên KHÔNG tính vào "quên chấm giờ ra" / "có lịch mà không chấm công".',
            lich.length ? 'Đối chiếu lịch ca ↔ chấm công khớp theo tài khoản; lịch không gắn tài khoản thì khớp theo TÊN (không dấu).' : 'Kỳ này không có lịch ca ⇒ không đối chiếu lịch.',
            khongCham.length ? '"nguoiKhongChamCongTrongKy" là tài khoản đang làm (trừ chủ / quản trị) không có dòng chấm công nào — có thể là người không cần chấm (làm từ xa, bán thời gian…); hỏi lại trước khi kết luận.' : null,
            theoNguoi.length > 100 ? `Chỉ liệt kê 100/${theoNguoi.length} người nhiều việc cần xem nhất.` : null,
        ].filter(Boolean),
    }
}

// ─── LỊCH CA ─────────────────────────────────────────────────────────────────
/** Lõi schedule_coverage — hàm thuần. */
export function phuLichCa(lich: DongLichCa[], tu: string, den: string, coDungLichCa: boolean) {
    if (!coDungLichCa) {
        return {
            tuNgay: tu, denNgay: den, coDungLichCa: false, soDongLich: 0,
            ghiChu: ['60 ngày qua không có dòng lịch ca nào — cửa hàng CHƯA DÙNG Lịch ca. KHÔNG kết luận "thiếu người"; chỉ có thể đề xuất bắt đầu xếp lịch.'],
        }
    }
    const nhieuChiNhanh = new Set(lich.map(s => s.branchId || '')).size > 1
    const ngay: any[] = []
    for (let n = tu; n <= den; n = congNgay(n, 1)) {
        const hom = lich.filter(s => ngayCua(s.date) === n)
        const lam = hom.filter(s => String(s.shift || '') !== 'off')
        const nghi = hom.filter(s => String(s.shift || '') === 'off')
        const theoCa: Record<string, number> = {}
        for (const s of lam) theoCa[String(s.shift || '?')] = (theoCa[String(s.shift || '?')] || 0) + 1
        const theoChiNhanh: Record<string, number> = {}
        if (nhieuChiNhanh) for (const s of lam) theoChiNhanh[s.branchId || '(chưa gán)'] = (theoChiNhanh[s.branchId || '(chưa gán)'] || 0) + 1
        ngay.push({
            ngay: n, thu: thuCua(n), soNguoiLam: lam.length, theoCa,
            ...(nhieuChiNhanh ? { theoChiNhanh } : {}),
            nguoiLam: lam.slice(0, 20).map(s => s.userName || '(không tên)'),
            nguoiNghi: nghi.slice(0, 20).map(s => s.userName || '(không tên)'),
        })
    }
    return {
        tuNgay: tu, denNgay: den, coDungLichCa: true, soDongLich: lich.length,
        ngayChuaXepAi: ngay.filter(x => x.soNguoiLam === 0).map(x => `${x.ngay} (${x.thu})`),
        ngay,
        ghiChu: [
            'Ca: morning sáng · afternoon chiều · evening tối · night đêm · full cả ngày · custom tuỳ chỉnh · off nghỉ.',
            'Ngày "chưa xếp ai" có thể là ngày cửa hàng nghỉ — hỏi lại, đừng khẳng định thiếu người.',
        ],
    }
}

// ─── XE ──────────────────────────────────────────────────────────────────────
export type XeTho = {
    id: string; code?: string | null; name?: string | null; licensePlate?: string | null; status?: string | null
    currentKm?: number | null; lastOilChangeKm?: number | null; inspectionExpiry?: Date | string | null; insuranceExpiry?: Date | string | null
    assignedDriverName?: string | null; updatedAt?: Date | string | null
}
export type GiayToXe = { vehicleId: string; type?: string | null; name?: string | null; expiryDate?: Date | string | null }

/** Lõi vehicle_alerts — hàm thuần. */
export function canhBaoXe(xe: XeTho[], giayTo: GiayToXe[], homNay: string, soNgayToi: number) {
    const ds: any[] = []
    let ngungDung = 0
    const thieuDangKiem: string[] = [], thieuBaoHiem: string[] = []
    for (const v of xe) {
        if (v.status === 'inactive') { ngungDung++; continue }
        const tenXe = [v.name, v.licensePlate].filter(Boolean).join(' · ') || v.code || v.id
        const cb: any[] = []
        const han = (d: unknown, loai: string, thieu: string[]) => {
            const n = ngayCua(d)
            if (!n) { thieu.push(tenXe); return }
            const con = khoangNgay(homNay, n)
            if (con <= soNgayToi) cb.push({ loai, ngayHetHan: n, conNgay: con, quaHan: con < 0 })
        }
        han(v.inspectionExpiry, 'Đăng kiểm', thieuDangKiem)
        han(v.insuranceExpiry, 'Bảo hiểm', thieuBaoHiem)
        const km = (Number(v.currentKm) || 0) - (Number(v.lastOilChangeKm) || 0)
        if (km >= KM_THAY_DAU) cb.push({ loai: 'Thay dầu', kmTuLanThayCuoi: Math.round(km) })
        if (v.status === 'broken' || v.status === 'maintenance') {
            const n = ngayCua(v.updatedAt)
            cb.push({ loai: v.status === 'broken' ? 'Xe hỏng' : 'Đang bảo dưỡng', soNgayTuLanCapNhat: n ? khoangNgay(n, homNay) : null })
        }
        // Mỗi loại giấy chỉ xét bản HẾT HẠN MUỘN NHẤT: gia hạn xong người ta thường THÊM giấy mới, giấy cũ đã hết hạn vẫn nằm đó
        const moiNhat = new Map<string, { ten: string; n: string }>()
        for (const g of giayTo) {
            if (g.vehicleId !== v.id) continue
            const n = ngayCua(g.expiryDate)
            if (!n) continue
            const loaiGiay = !g.type || g.type === 'other' ? 'other:' + khongDau(g.name) : g.type
            const cu = moiNhat.get(loaiGiay)
            if (!cu || n > cu.n) moiNhat.set(loaiGiay, { ten: g.name || g.type || 'khác', n })
        }
        for (const { ten, n } of moiNhat.values()) {
            const con = khoangNgay(homNay, n)
            if (con <= soNgayToi) cb.push({ loai: 'Giấy tờ: ' + ten, ngayHetHan: n, conNgay: con, quaHan: con < 0 })
        }
        if (cb.length) ds.push({ ma: v.code || null, xe: tenXe, trangThai: v.status || null, taiXe: v.assignedDriverName || null, canhBao: cb })
    }
    const gap = (x: any) => Math.min(...x.canhBao.map((c: any) => (typeof c.conNgay === 'number' ? c.conNgay : 9_999)))
    ds.sort((a, b) => gap(a) - gap(b))
    return {
        homNay, soNgayToi,
        tongXe: xe.length, xeNgungDung: ngungDung, soXeCanhBao: ds.length,
        xe: ds,
        xeChuaGhiHanDangKiem: thieuDangKiem.slice(0, 20),
        xeChuaGhiHanBaoHiem: thieuBaoHiem.slice(0, 20),
        ghiChu: [
            `Thay dầu: đã chạy ≥ ${KM_THAY_DAU.toLocaleString('vi-VN')} km từ lần thay cuối — cùng mốc trang Xe; số km là số đã ghi trên phần mềm, có thể cũ.`,
            'Xe ngừng dùng (inactive) không cảnh báo. "conNgay" âm = đã quá hạn. Giấy tờ: mỗi loại chỉ xét bản hết hạn muộn nhất.',
            'Số ngày xe hỏng / bảo dưỡng tính từ lần cập nhật cuối của xe — xấp xỉ.',
        ],
    }
}

// ─── KỲ LƯƠNG ────────────────────────────────────────────────────────────────
export type NhanVienLuong = { name?: string | null; code?: string | null; status?: string | null; endDate?: string | null; bankAccount?: string | null; taxCode?: string | null }
export type KyLuongTho = {
    month: number; year: number; status?: string | null; totalGross?: number | null; totalNet?: number | null
    confirmedAt?: Date | string | null; paidAt?: Date | string | null; branchId?: string | null
}
const NHAN_KY: Record<string, string> = {
    draft: 'Nháp', calculated: 'Đã tính, chờ xác nhận', confirmed: 'Đã xác nhận (đã ghi sổ), chưa chi trả', paid: 'Đã chi trả',
}

/** Lõi payroll_status — hàm thuần. Chỉ ĐẾM / TỔNG, không trả lương từng người. */
export function tinhTrangLuong(nv: NhanVienLuong[], ky: KyLuongTho[], homNay: string) {
    const dangLam = nv.filter(e => (e.status || 'active') === 'active')
    const daNghi = dangLam.filter(e => { const n = String(e.endDate || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(n) && n < homNay })
    const y = Number(homNay.slice(0, 4)), m = Number(homNay.slice(5, 7))
    const tt = m === 1 ? { thang: 12, nam: y - 1 } : { thang: m - 1, nam: y }
    const nhanThang = (thang: number, nam: number) => `${String(thang).padStart(2, '0')}/${nam}`
    const kyTruoc = ky.filter(k => k.year === tt.nam && k.month === tt.thang)
    const canhBao: string[] = []
    if (!nv.length) {
        return {
            homNay, chuaCoNhanVienTrongBangLuong: true, soNhanVienDangLam: 0, kyLuong: [],
            canhBao: [],
            ghiChu: ['Bảng lương kế toán CHƯA CÓ nhân viên nào (Lương kế toán → Nhân viên) — chưa dùng phần lương; KHÔNG kết luận nợ lương hay trễ lương. Có thể đề xuất nhập danh sách nhân viên để tính lương / BHXH đúng luật.'],
        }
    }
    if (dangLam.length && !kyTruoc.length) canhBao.push(`Chưa có kỳ lương tháng ${nhanThang(tt.thang, tt.nam)} trong khi có ${dangLam.length} nhân viên đang làm.`)
    for (const k of kyTruoc) {
        const st = String(k.status || 'draft')
        const cn = k.branchId ? ` (chi nhánh ${k.branchId})` : ''
        if (st === 'draft' || st === 'calculated') canhBao.push(`Kỳ lương tháng ${nhanThang(k.month, k.year)}${cn} chưa xác nhận — đang «${NHAN_KY[st] || st}».`)
        else if (st === 'confirmed' && !moc(k.paidAt)) canhBao.push(`Kỳ lương tháng ${nhanThang(k.month, k.year)}${cn} đã xác nhận nhưng chưa ghi chi trả.`)
    }
    if (daNghi.length) canhBao.push(`${daNghi.length} nhân viên đã qua ngày nghỉ việc mà vẫn ở trạng thái đang làm (vẫn được tính lương).`)
    return {
        homNay,
        soNhanVienDangLam: dangLam.length,
        nhanVienDaNghiMaConDangLam: daNghi.slice(0, 20).map(e => e.name || e.code || '(không tên)'),
        soThieuTaiKhoanNganHang: dangLam.filter(e => !String(e.bankAccount || '').trim()).length,
        soThieuMaSoThue: dangLam.filter(e => !String(e.taxCode || '').trim()).length,
        kyLuong: [...ky].sort((a, b) => (b.year - a.year) || (b.month - a.month)).slice(0, 6).map(k => ({
            thang: nhanThang(k.month, k.year), trangThai: k.status || 'draft', nhanTrangThai: NHAN_KY[String(k.status || 'draft')] || String(k.status),
            tongThuNhap: Number(k.totalGross) || 0, thucLinh: Number(k.totalNet) || 0,
            xacNhanNgay: ngayCua(k.confirmedAt), chiTraNgay: ngayCua(k.paidAt), chiNhanh: k.branchId || null,
        })),
        canhBao,
        ghiChu: ['Chỉ có số đếm và tổng cả kỳ — không có lương từng người.', 'Số thiếu tài khoản ngân hàng / mã số thuế chỉ là đếm; trả lương tiền mặt thì thiếu tài khoản là bình thường.'],
    }
}

// ─── GIÁM SÁT SALES ──────────────────────────────────────────────────────────
export type CheckinTho = { userId: string; type?: string | null; createdAt: Date | string; customerId?: string | null; user?: { name?: string | null; role?: string | null } | null }

/** Lõi sales_checkin_summary — hàm thuần, ghép check-in ↔ check-out theo đúng luật trang Giám sát sales. */
export function tongHopCheckin(rows: CheckinTho[], tu: string, den: string, bayGio: Date) {
    const theoNguoi = new Map<string, CheckinTho[]>()
    for (const r of rows) if (moc(r.createdAt)) theoNguoi.set(r.userId, [...(theoNguoi.get(r.userId) || []), r])
    const kq: any[] = []
    for (const [, ds] of theoNguoi) {
        ds.sort((a, b) => moc(a.createdAt)!.getTime() - moc(b.createdAt)!.getTime())
        let gio = 0, quen = 0, dangTrongCa = false
        const ngayQuen: string[] = [], ngay = new Set<string>()
        ds.forEach((r, i) => {
            ngay.add(ngayCua(r.createdAt)!)
            if (r.type !== 'checkin') return
            const t = moc(r.createdAt)!.getTime()
            const sau = ds[i + 1]
            if (sau && sau.type === 'checkout' && moc(sau.createdAt)!.getTime() - t < PHIEN_TOI_DA_MS) { gio += moc(sau.createdAt)!.getTime() - t; return }
            if ((sau ? moc(sau.createdAt)!.getTime() : bayGio.getTime()) - t >= PHIEN_TOI_DA_MS) { quen++; ngayQuen.push(ngayCua(r.createdAt)!); return }
            if (!sau) dangTrongCa = true
        })
        kq.push({
            ten: ds[0]?.user?.name || '(không tên)', vaiTro: ds[0]?.user?.role || null,
            soCheckin: ds.filter(r => r.type === 'checkin').length, soCheckout: ds.filter(r => r.type === 'checkout').length,
            soNgayHoatDong: ngay.size, tongGioLam: Math.round(gio / 360_000) / 10,
            quenCheckout: quen, ngayQuenCheckout: ngayQuen.slice(-5), dangTrongCa,
            soLuotGheKhach: ds.filter(r => r.customerId).length,
        })
    }
    kq.sort((a, b) => b.quenCheckout - a.quenCheckout || b.soNgayHoatDong - a.soNgayHoatDong)
    return {
        tuNgay: tu, denNgay: den, coDungGiamSat: rows.length > 0, soLuot: rows.length, soNguoi: kq.length,
        theoNguoi: kq.slice(0, 100),
        ghiChu: [
            rows.length ? null : 'Kỳ này không có lượt check-in nào — cửa hàng có thể chưa dùng Giám sát sales; KHÔNG kết luận "sales không đi làm".',
            'Check-in quá 16 giờ không check-out = quên check-out, không cộng vào giờ làm — đúng luật trang Giám sát sales.',
            'Không có toạ độ / địa chỉ GPS trong kết quả.',
        ].filter(Boolean),
    }
}

export const HR_TOOLS: Tool[] = [
    {
        name: 'attendance_summary',
        description: 'Tổng hợp CHẤM CÔNG N ngày gần nhất theo từng người: số ngày có chấm, đi trễ, vắng, nghỉ phép, QUÊN CHẤM GIỜ RA, ' +
            'ngày CÓ LỊCH CA mà không chấm công, và tài khoản đang làm không chấm công ngày nào. Ngày theo giờ VN; hôm nay chưa hết ngày thì không tính thiếu.',
        inputSchema: { type: 'object', properties: { soNgay: { type: 'number', description: 'Số ngày gần nhất, gồm hôm nay (mặc định 7, tối đa 62)' } } },
        run: async (a, { prisma }) => {
            const bayGio = new Date()
            const { tu, den } = khoangLui(so(a?.soNgay, 7, 1, 62), bayGio)
            const khoang = khoangNhieuNgayVN(tu, den)
            let cc: DongChamCong[], lich: DongLichCa[], nguoi: NguoiDung[]
            try {
                cc = await prisma.attendance.findMany({
                    where: { date: khoang }, orderBy: { date: 'asc' }, take: TRAN_DONG,
                    select: { userId: true, userName: true, role: true, date: true, checkIn: true, checkOut: true, status: true },
                })
            } catch (e) { throw loiDoc('bảng chấm công', e) }
            try {
                lich = await prisma.schedule.findMany({
                    where: { date: khoang }, take: TRAN_DONG,
                    select: { userId: true, userName: true, date: true, shift: true, status: true },
                })
                nguoi = await prisma.user.findMany({
                    take: TRAN_NGUOI, select: { id: true, name: true, role: true, employeeStatus: true, isLocked: true },
                })
            } catch (e) { throw loiDoc('lịch ca / danh sách nhân viên', e) }
            return {
                ...canhBaoCat(cc.length, TRAN_DONG, 'dòng chấm công'),
                ...tongHopChamCong(cc, lich, nguoi, tu, den, ngayVN(bayGio)),
            }
        },
    },
    {
        name: 'schedule_coverage',
        description: 'Độ phủ LỊCH CA N ngày tới (gồm hôm nay): mỗi ngày bao nhiêu người làm, theo ca nào, ai nghỉ; ngày chưa xếp ai. ' +
            'Cho biết cửa hàng có đang dùng Lịch ca không (60 ngày qua có dòng lịch nào không).',
        inputSchema: { type: 'object', properties: { soNgayToi: { type: 'number', description: 'Số ngày tới, gồm hôm nay (mặc định 7, tối đa 31)' } } },
        run: async (a, { prisma }) => {
            const bayGio = new Date()
            const tu = ngayVN(bayGio)
            const den = congNgay(tu, so(a?.soNgayToi, 7, 1, 31) - 1)
            let lich: DongLichCa[], gan: number
            try {
                lich = await prisma.schedule.findMany({
                    where: { date: khoangNhieuNgayVN(tu, den) }, orderBy: { date: 'asc' }, take: TRAN_DONG,
                    select: { userId: true, userName: true, date: true, shift: true, status: true, branchId: true },
                })
                gan = lich.length ? lich.length : await prisma.schedule.count({ where: { date: khoangNhieuNgayVN(congNgay(tu, -60), den) } })
            } catch (e) { throw loiDoc('lịch ca', e) }
            return { ...canhBaoCat(lich.length, TRAN_DONG, 'dòng lịch ca'), ...phuLichCa(lich, tu, den, gan > 0) }
        },
    },
    {
        name: 'vehicle_alerts',
        description: 'Cảnh báo XE: đăng kiểm / bảo hiểm / giấy tờ xe sắp hết hạn hoặc đã quá hạn, xe tới kỳ thay dầu (mốc 4.500 km như trang Xe), ' +
            'xe đang hỏng / bảo dưỡng, xe chưa ghi hạn đăng kiểm / bảo hiểm.',
        inputSchema: { type: 'object', properties: { soNgayToi: { type: 'number', description: 'Cảnh báo hạn trong N ngày tới (mặc định 30, tối đa 120)' } } },
        run: async (a, { prisma }) => {
            const homNay = ngayVN(new Date())
            const soNgayToi = so(a?.soNgayToi, 30, 1, 120)
            let xe: XeTho[], giayTo: GiayToXe[]
            try {
                xe = await prisma.vehicle.findMany({
                    take: TRAN_XE, orderBy: { code: 'asc' },
                    select: { id: true, code: true, name: true, licensePlate: true, status: true, currentKm: true, lastOilChangeKm: true,
                        inspectionExpiry: true, insuranceExpiry: true, assignedDriverName: true, updatedAt: true },
                })
                // Đọc MỌI giấy có hạn (không chỉ giấy sắp hết) — cần bản mới nhất mỗi loại để không kêu giấy cũ đã được thay
                giayTo = await prisma.vehicleDocument.findMany({
                    where: { expiryDate: { not: null } },
                    take: TRAN_DONG, select: { vehicleId: true, type: true, name: true, expiryDate: true },
                })
            } catch (e) { throw loiDoc('danh sách xe / giấy tờ xe', e) }
            return { ...canhBaoCat(xe.length, TRAN_XE, 'xe'), ...canBaoGiayTo(giayTo.length), ...canhBaoXe(xe, giayTo, homNay, soNgayToi) }
        },
    },
    {
        name: 'payroll_status',
        description: 'Tình trạng LƯƠNG (Lương kế toán): số nhân viên đang làm trong bảng lương, kỳ lương tháng trước đã tạo / xác nhận / chi trả chưa, ' +
            '6 kỳ gần nhất (tổng thu nhập, thực lĩnh cả kỳ), nhân viên đã nghỉ mà còn tính lương, số người thiếu tài khoản ngân hàng / mã số thuế. ' +
            'KHÔNG có lương từng người.',
        inputSchema: { type: 'object', properties: {} },
        run: async (_a, { prisma }) => {
            let nv: NhanVienLuong[], ky: KyLuongTho[]
            try {
                nv = await prisma.employee.findMany({
                    take: TRAN_NGUOI, select: { name: true, code: true, status: true, endDate: true, bankAccount: true, taxCode: true },
                })
                ky = await prisma.payrollPeriod.findMany({
                    orderBy: [{ year: 'desc' }, { month: 'desc' }], take: 24,
                    select: { month: true, year: true, status: true, totalGross: true, totalNet: true, confirmedAt: true, paidAt: true, branchId: true },
                })
            } catch (e) { throw loiDoc('bảng lương kế toán', e) }
            return { ...canhBaoCat(nv.length, TRAN_NGUOI, 'nhân viên'), ...tinhTrangLuong(nv, ky, ngayVN(new Date())) }
        },
    },
    {
        name: 'sales_checkin_summary',
        description: 'Tổng hợp GIÁM SÁT SALES N ngày gần nhất theo từng người: số lượt check-in / check-out, số ngày hoạt động, tổng giờ làm, ' +
            'số lần QUÊN CHECK-OUT (phiên quá 16 giờ), đang trong ca, số lượt ghé khách. Không có toạ độ GPS.',
        inputSchema: { type: 'object', properties: { soNgay: { type: 'number', description: 'Số ngày gần nhất, gồm hôm nay (mặc định 7, tối đa 31)' } } },
        run: async (a, { prisma }) => {
            const bayGio = new Date()
            const { tu, den } = khoangLui(so(a?.soNgay, 7, 1, 31), bayGio)
            let rows: CheckinTho[]
            try {
                rows = await prisma.salesCheckin.findMany({
                    where: { createdAt: khoangNhieuNgayVN(tu, den) }, orderBy: { createdAt: 'asc' }, take: TRAN_DONG,
                    select: { userId: true, type: true, createdAt: true, customerId: true, user: { select: { name: true, role: true } } },
                })
            } catch (e) { throw loiDoc('lượt check-in giám sát sales', e) }
            return { ...canhBaoCat(rows.length, TRAN_DONG, 'lượt check-in'), ...tongHopCheckin(rows, tu, den, bayGio) }
        },
    },
]

/** Giấy tờ xe cắt trần — tách hàm để thông báo nói đúng "giấy tờ" chứ không phải "xe". */
function canBaoGiayTo(n: number) {
    return n >= TRAN_DONG ? { canhBaoGiayTo: `Danh sách giấy tờ xe đã chạm trần ${TRAN_DONG} dòng — có thể thiếu giấy tờ; đừng nói "đã soát hết giấy tờ".` } : {}
}
