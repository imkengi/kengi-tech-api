/**
 * KIỂM CÔNG CỤ MCP SỬA CHỮA + NHÂN SỰ (16/12/2026) — npm run check:mcp-sua-chua-nhan-su
 *
 * Không CSDL, không mạng, không AI: chạy lõi thuần (routes/mcpRepairTools.ts, routes/mcpHrTools.ts) và hàm run() với prisma
 * giả. Số liệu BỊA hết (repo công khai).
 *
 * Canh những thứ dễ hỏng âm thầm:
 *  - ngày theo giờ VN (phiếu nhận lúc 01:00 sáng VN không được rơi về hôm trước);
 *  - "không đọc được" ≠ "không có": prisma ném lỗi ⇒ ToolError, không trả 0 phiếu / 0 nhân viên;
 *  - cửa hàng CHƯA DÙNG chấm công / lịch ca / bảng lương ⇒ nói "chưa dùng", không kết luận vắng / thiếu người / nợ lương;
 *  - hôm nay chưa hết ngày ⇒ không tính quên chấm ra / có lịch mà không chấm;
 *  - trễ hẹn CHỈ khi có ngày hẹn; giấy tờ xe chỉ xét bản MỚI NHẤT mỗi loại;
 *  - list_employees từng lọc cột không tồn tại (isActive) rồi nuốt lỗi ⇒ luôn "0 nhân viên";
 *  - quyền công cụ khớp quyền trang, công cụ nhân viên AI đều CHỈ ĐỌC và có nhãn tiếng Việt.
 */
import {
    REPAIR_TOOLS, khauCuaTrangThai, dongPhieuSua, tongQuanSua, locPhieuSua, type PhieuSuaTho,
} from '../src/routes/mcpRepairTools'
import {
    HR_TOOLS, tongHopChamCong, phuLichCa, canhBaoXe, tinhTrangLuong, tongHopCheckin, KM_THAY_DAU, thuCua,
} from '../src/routes/mcpHrTools'
import { ToolError } from '../src/lib/mcpTypes'
import { TOOLS } from '../src/routes/mcp'
import { QUYEN_TOOL_AI, TOOL_SO_CA_CUA_HANG, toolAiBiChan } from '../src/lib/quyenToolAi'
import { NHAN_VIEN_AI, NHAN_CONG_CU, laCongCuDoc } from '../src/lib/nhanVienAi'
import { TOOL_NHAY_CAM } from '../src/services/aiAgentRunner'

let dat = 0
const hong: string[] = []
function dung(ten: string, dk: boolean, chiTiet?: unknown) {
    if (dk) dat++
    else hong.push(`✗ ${ten}${chiTiet !== undefined ? ` — ${typeof chiTiet === 'string' ? chiTiet : JSON.stringify(chiTiet)}` : ''}`)
}
async function nem(fn: () => Promise<unknown>): Promise<unknown> {
    try { await fn(); return null } catch (e) { return e }
}
const prismaGia = (bang: Record<string, any>): any => new Proxy({}, { get: (_t, ten) => bang[String(ten)] })
const tool = (ten: string) => TOOLS.find(t => t.name === ten)!

// 16/12/2026 10:00 giờ VN
const BAY_GIO = new Date('2026-12-16T03:00:00Z')
const HOM_NAY = '2026-12-16'

async function main() {
    // ─── [1] Khâu sửa chữa ───────────────────────────────────────────────────
    const khau: Record<string, string> = {
        received: 'moi-nhan', '': 'moi-nhan', repairing: 'dang-xu-ly', warranty: 'dang-xu-ly', sent_to_supplier: 'gui-ncc',
        done: 'cho-tra', replaced: 'cho-tra', returned: 'da-tra', pending: 'khac', diagnosing: 'khac',
    }
    for (const [st, k] of Object.entries(khau)) dung(`[1] trạng thái «${st}» ⇒ ${k}`, khauCuaTrangThai(st) === k, khauCuaTrangThai(st))
    dung('[1] null ⇒ mới nhận (mặc định CSDL)', khauCuaTrangThai(null) === 'moi-nhan')

    // ─── [2] Một phiếu: ngày VN, mốc khâu, trễ hẹn ──────────────────────────
    const goc: PhieuSuaTho = { code: 'SC-MAU-1', productName: 'Máy mẫu', customerName: 'Khách Mẫu A', issue: 'Không lên nguồn', status: 'repairing',
        cost: 350_000, createdAt: '2026-12-10T18:00:00Z', updatedAt: '2026-12-13T02:00:00Z' }
    const d1 = dongPhieuSua(goc, BAY_GIO)
    // nhận 01:00 sáng 11/12 giờ VN ⇒ tới 16/12 là 5 ngày (cắt ngày UTC sẽ ra 6)
    dung('[2] số ngày từ khi nhận theo NGÀY VN', d1.soNgayTuKhiNhan === 5, d1.soNgayTuKhiNhan)
    dung('[2] đang xử lý ⇒ mốc lần cập nhật cuối (xấp xỉ)', d1.mocKhau.startsWith('lần cập nhật cuối') && d1.soNgayOKhau === 3, d1)
    dung('[2] không có ngày hẹn ⇒ KHÔNG trễ hẹn', d1.treHenNgay === null)
    dung('[2] không lộ số điện thoại khách', !('sdt' in d1) && !JSON.stringify(d1).includes('customerPhone'))
    const d2 = dongPhieuSua({ ...goc, estimatedDate: '2026-12-12T00:00:00Z' }, BAY_GIO)
    dung('[2] quá ngày hẹn 4 ngày', d2.treHenNgay === 4, d2.treHenNgay)
    const d3 = dongPhieuSua({ ...goc, status: 'done', estimatedDate: '2026-12-12T00:00:00Z', completedDate: '2026-12-14T03:00:00Z' }, BAY_GIO)
    dung('[2] đã sửa xong ⇒ không trễ hẹn nữa, mốc = ngày hoàn thành', d3.treHenNgay === null && d3.mocKhau === 'ngày hoàn thành' && d3.soNgayOKhau === 2, d3)
    const d4 = dongPhieuSua({ ...goc, status: 'sent_to_supplier', sentToSupplierAt: '2026-11-01T03:00:00Z', supplierName: 'NCC Mẫu' }, BAY_GIO)
    dung('[2] gửi NCC ⇒ mốc ngày gửi NCC', d4.mocKhau === 'ngày gửi NCC' && d4.soNgayOKhau === 45, d4)
    const d5 = dongPhieuSua({ ...goc, status: 'received', queuedForSupplierAt: '2026-12-01T03:00:00Z' }, BAY_GIO)
    dung('[2] trong rổ chờ gửi NCC', d5.choGomLoNccNgay === 15, d5.choGomLoNccNgay)
    const d6 = dongPhieuSua({ ...goc, status: 'sent_to_supplier', queuedForSupplierAt: '2026-12-01T03:00:00Z' }, BAY_GIO)
    dung('[2] đã gửi NCC thì không còn trong rổ', d6.choGomLoNccNgay === null)

    // ─── [3] Tổng quan ───────────────────────────────────────────────────────
    const phieu: PhieuSuaTho[] = [
        { ...goc, code: 'SC-01', status: 'received', createdAt: '2026-12-01T03:00:00Z', updatedAt: '2026-12-01T03:00:00Z' },
        { ...goc, code: 'SC-02', status: 'received', createdAt: '2026-12-14T03:00:00Z', updatedAt: '2026-12-14T03:00:00Z' },
        { ...goc, code: 'SC-03', status: 'sent_to_supplier', supplierName: 'NCC Hoà Bình Mẫu', supplierBatchCode: 'LO-1', sentToSupplierAt: '2026-09-01T03:00:00Z' },
        { ...goc, code: 'SC-04', status: 'sent_to_supplier', supplierName: 'NCC Hoà Bình Mẫu', supplierBatchCode: 'LO-1', sentToSupplierAt: '2026-12-10T03:00:00Z' },
        { ...goc, code: 'SC-05', status: 'sent_to_supplier', supplierName: 'NCC Khác Mẫu', sentToSupplierAt: '2026-10-01T03:00:00Z' },
        { ...goc, code: 'SC-06', status: 'done', completedDate: '2026-12-01T03:00:00Z' },
        { ...goc, code: 'SC-07', status: 'returned', cost: 200_000, updatedAt: '2026-12-10T03:00:00Z' },
        { ...goc, code: 'SC-08', status: 'returned', cost: 150_000, transactionId: 'tx-mau', updatedAt: '2026-12-11T03:00:00Z' },
        { ...goc, code: 'SC-09', status: 'returned', cost: 0, updatedAt: '2026-12-12T03:00:00Z' },
        { ...goc, code: 'SC-10', status: 'returned', cost: 900_000, updatedAt: '2026-10-01T03:00:00Z' },
        { ...goc, code: 'SC-11', status: 'pending' },
        { ...goc, code: 'SC-12', status: 'repairing', estimatedDate: '2026-12-15T00:00:00Z', source: 'internal' },
    ]
    const tq = tongQuanSua(phieu, BAY_GIO, { xuLy: 7, ncc: 30, choTra: 7 })
    dung('[3] đếm theo khâu', tq.theoKhau['moi-nhan'] === 2 && tq.theoKhau['gui-ncc'] === 3 && tq.theoKhau['cho-tra'] === 1 && tq.theoKhau['da-tra'] === 4 && tq.theoKhau.khac === 1, tq.theoKhau)
    dung('[3] trạng thái lạ có tên', tq.trangThaiLa.length === 1 && tq.trangThaiLa[0]!.trangThai === 'pending')
    dung('[3] mới nhận lâu: chỉ phiếu ≥ 7 ngày', tq.namLauMoiNhan.soPhieu === 1 && tq.namLauMoiNhan.phieu[0]!.ma === 'SC-01', tq.namLauMoiNhan)
    const hb = tq.guiNcc.theoNcc.find(x => x.ncc === 'NCC Hoà Bình Mẫu')
    dung('[3] gửi NCC gom theo NCC', !!hb && hb.soPhieu === 2 && hb.soPhieuQuaNguong === 1 && hb.lauNhatNgay === 106 && hb.lo.join() === 'LO-1', hb)
    dung('[3] NCC lâu nhất xếp trước', tq.guiNcc.theoNcc[0]?.ncc === 'NCC Hoà Bình Mẫu')
    dung('[3] chờ trả khách lâu', tq.namLauChoTraKhach.soPhieu === 1 && tq.namLauChoTraKhach.phieu[0]!.ma === 'SC-06')
    dung('[3] trễ hẹn chỉ phiếu có ngày hẹn', tq.treHen.soPhieu === 1 && tq.treHen.phieu[0]!.ma === 'SC-12', tq.treHen)
    dung('[3] đã trả 30 ngày: bỏ phiếu cũ hơn 30 ngày', tq.daTra30Ngay.soPhieu === 3 && tq.daTra30Ngay.tongChiPhi === 350_000, tq.daTra30Ngay)
    dung('[3] có phí mà chưa gắn hoá đơn: chỉ phiếu phí > 0 và chưa nối', tq.daTra30Ngay.coPhiChuaGanHoaDon.soPhieu === 1 && tq.daTra30Ngay.coPhiChuaGanHoaDon.phieu[0]!.ma === 'SC-07')
    dung('[3] hàng của cửa hàng đang sửa', tq.hangCuaHangDangSua === 1)
    dung('[3] ghi chú nói rõ "chưa gắn hoá đơn" ≠ "chưa thu tiền"', tq.ghiChu.some(g => g.includes('KHÔNG nói "chưa thu tiền"')))

    // ─── [4] Lọc ─────────────────────────────────────────────────────────────
    const ds = phieu.map(p => dongPhieuSua(p, BAY_GIO))
    dung('[4] lọc NCC không dấu', locPhieuSua(ds, { ncc: 'hoa binh' }).map(d => d.ma).join() === 'SC-03,SC-04')
    dung('[4] lọc khâu + tối thiểu ngày', locPhieuSua(ds, { khau: 'gui-ncc', toiThieuNgay: 30 }).map(d => d.ma).join() === 'SC-03,SC-05')
    dung('[4] tìm theo mã', locPhieuSua(ds, { tim: 'sc-12' }).length === 1)
    dung('[4] chỉ trễ hẹn', locPhieuSua(ds, { treHen: true }).map(d => d.ma).join() === 'SC-12')

    // ─── [5] run() với prisma giả ───────────────────────────────────────────
    const ctxSua = { prisma: prismaGia({ repair: { findMany: async () => phieu } }), scopes: 'read', storeCode: 'THU' }
    const kq: any = await tool('repair_overview').run({}, ctxSua as any)
    dung('[5] repair_overview chạy', kq.tongPhieu === phieu.length && !kq.canhBaoCat, Object.keys(kq))
    const kq2: any = await tool('list_repairs').run({ khau: 'gui-ncc', limit: 2 }, ctxSua as any)
    dung('[5] list_repairs cắt có báo', kq2.tongKhop === 3 && kq2.hienThi === 2 && kq2.phieu.length === 2 && /2\/3/.test(kq2.ghiChuDanhSach), kq2)
    const hongDoc = { prisma: prismaGia({ repair: { findMany: async () => { throw new Error('mất kết nối') } } }), scopes: 'read', storeCode: 'THU' }
    const e1 = await nem(() => tool('repair_overview').run({}, hongDoc as any))
    dung('[5] đọc hỏng ⇒ ToolError, không trả 0 phiếu', e1 instanceof ToolError && /KHÔNG kết luận/.test((e1 as Error).message), String(e1))

    // ─── [6] Chấm công ───────────────────────────────────────────────────────
    const nguoi = [
        { id: 'u1', name: 'Nhân Viên Một', role: 'cashier', employeeStatus: 'active' },
        { id: 'u2', name: 'Nhân Viên Hai', role: 'staff', employeeStatus: 'active' },
        { id: 'u3', name: 'Chủ Mẫu', role: 'admin', employeeStatus: 'active' },
        { id: 'u4', name: 'Nhân Viên Bốn', role: 'staff', employeeStatus: 'active', isLocked: true },
        { id: 'u5', name: 'Nhân Viên Năm', role: 'driver', employeeStatus: 'active' },
        { id: 'u6', name: 'Nhân Viên Sáu', role: 'staff', employeeStatus: 'inactive' },
    ]
    const cc = [
        // 00:30 sáng 15/12 giờ VN ⇒ ngày 15/12
        { userId: 'u1', userName: 'Nhân Viên Một', date: '2026-12-14T17:30:00Z', checkIn: '2026-12-14T17:30:00Z', checkOut: null, status: 'present' },
        { userId: 'u1', userName: 'Nhân Viên Một', date: '2026-12-16T01:00:00Z', checkIn: '2026-12-16T01:00:00Z', checkOut: null, status: 'late' },
        { userId: 'u2', userName: 'Nhân Viên Hai', date: '2026-12-12T00:00:00Z', checkIn: '2026-12-12T01:00:00Z', checkOut: '2026-12-12T10:00:00Z', status: 'present' },
        { userId: 'u2', userName: 'Nhân Viên Hai', date: '2026-12-13T00:00:00Z', checkIn: null, checkOut: null, status: 'absent' },
    ]
    const lich = [
        { userId: null, userName: 'nhân viên hai', date: '2026-12-12T00:00:00Z', shift: 'morning' },   // có chấm (khớp theo tên)
        { userId: 'u2', userName: 'Nhân Viên Hai', date: '2026-12-14T00:00:00Z', shift: 'full' },     // KHÔNG chấm
        { userId: 'u2', userName: 'Nhân Viên Hai', date: '2026-12-11T00:00:00Z', shift: 'off' },      // nghỉ — bỏ
        { userId: 'u2', userName: 'Nhân Viên Hai', date: '2026-12-16T00:00:00Z', shift: 'morning' },  // hôm nay — bỏ
        { userId: 'u5', userName: 'Nhân Viên Năm', date: '2026-12-14T00:00:00Z', shift: 'afternoon', status: 'absent' }, // lịch đã ghi vắng — bỏ
    ]
    const ch = tongHopChamCong(cc, lich, nguoi, '2026-12-10', HOM_NAY, HOM_NAY)
    const n1 = ch.theoNguoi.find(x => x.ten === 'Nhân Viên Một')!
    const n2 = ch.theoNguoi.find(x => x.ten === 'Nhân Viên Hai')!
    dung('[6] ngày theo giờ VN (00:30 sáng VN là ngày đó)', !!n1 && n1.ngayQuenChamRa.join() === '2026-12-15', n1)
    dung('[6] hôm nay chưa ra ca ⇒ không tính quên chấm ra', n1.quenChamRa === 1)
    dung('[6] đếm trạng thái', n1.coMat === 1 && n1.diTre === 1 && n2.coMat === 1 && n2.vang === 1, { n1, n2 })
    dung('[6] có lịch mà không chấm: chỉ ngày đã qua, bỏ ca nghỉ / lịch ghi vắng, khớp tên không dấu', n2.coLichMaKhongChamCong === 1 && n2.ngayCoLichKhongCham.join() === '2026-12-14', n2)
    dung('[6] ngày vắng có dòng chấm ⇒ không tính quên chấm ra', n2.quenChamRa === 0)
    const ten = ch.nguoiKhongChamCongTrongKy.map(x => x.ten).join()
    dung('[6] tài khoản không chấm: có tài xế, bỏ chủ / bị khoá / đã nghỉ', ten === 'Nhân Viên Năm', ten)
    dung('[6] người không chấm công đứng đầu', ch.theoNguoi[0]?.ten === 'Nhân Viên Hai' || ch.theoNguoi[0]?.ten === 'Nhân Viên Một')
    const chuaDung = tongHopChamCong([], lich, nguoi, '2026-12-10', HOM_NAY, HOM_NAY)
    dung('[6] chưa dùng chấm công ⇒ nói rõ, không liệt kê ai "không chấm"', chuaDung.coDungChamCong === false && chuaDung.nguoiKhongChamCongTrongKy.length === 0
        && chuaDung.ghiChu.some(g => String(g).includes('chưa dùng Chấm công')), chuaDung.ghiChu)

    // ─── [7] Lịch ca ─────────────────────────────────────────────────────────
    dung('[7] 16/12/2026 là thứ Tư', thuCua('2026-12-16') === 'T4' && thuCua('2026-12-20') === 'CN')
    const lc = phuLichCa([
        { userName: 'A', date: '2026-12-16T00:00:00Z', shift: 'morning' },
        { userName: 'B', date: '2026-12-16T00:00:00Z', shift: 'off' },
        { userName: 'B', date: '2026-12-17T00:00:00Z', shift: 'off' },
        { userName: 'A', date: '2026-12-18T00:00:00Z', shift: 'full' },
    ], '2026-12-16', '2026-12-18', true)
    dung('[7] ngày chỉ có người nghỉ = chưa xếp ai', (lc as any).ngayChuaXepAi.join() === '2026-12-17 (T5)', (lc as any).ngayChuaXepAi)
    dung('[7] đếm người làm theo ca', (lc as any).ngay[0].soNguoiLam === 1 && (lc as any).ngay[0].theoCa.morning === 1 && (lc as any).ngay[0].nguoiNghi.join() === 'B')
    const lc0 = phuLichCa([], '2026-12-16', '2026-12-22', false)
    dung('[7] chưa dùng lịch ca ⇒ không liệt kê ngày trống', lc0.coDungLichCa === false && !('ngayChuaXepAi' in lc0))

    // ─── [8] Xe ──────────────────────────────────────────────────────────────
    const xe = [
        { id: 'x1', code: 'XE-1', name: 'Xe tải mẫu', licensePlate: '00A-000.01', status: 'available', currentKm: 12_000, lastOilChangeKm: 7_500,
            inspectionExpiry: '2026-12-10T00:00:00Z', insuranceExpiry: '2027-01-05T00:00:00Z' },
        { id: 'x2', code: 'XE-2', name: 'Xe máy mẫu', status: 'broken', currentKm: 3_000, lastOilChangeKm: 0, updatedAt: '2026-12-06T03:00:00Z',
            inspectionExpiry: '2027-06-01T00:00:00Z', insuranceExpiry: null },
        { id: 'x3', code: 'XE-3', name: 'Xe ngừng', status: 'inactive', inspectionExpiry: '2020-01-01T00:00:00Z' },
        { id: 'x4', code: 'XE-4', name: 'Xe ổn', status: 'available', currentKm: 5_000, lastOilChangeKm: 501,
            inspectionExpiry: '2027-12-01T00:00:00Z', insuranceExpiry: '2027-12-01T00:00:00Z' },
    ]
    const giay = [
        { vehicleId: 'x4', type: 'insurance', name: 'Bảo hiểm mới', expiryDate: '2027-11-01T00:00:00Z' },
        { vehicleId: 'x4', type: 'insurance', name: 'Bảo hiểm cũ', expiryDate: '2025-12-01T00:00:00Z' },   // đã thay bằng bản mới (đứng SAU để thứ tự không cứu)
        { vehicleId: 'x4', type: 'roadfee', name: 'Phí đường bộ', expiryDate: '2026-12-26T00:00:00Z' },
    ]
    const cx = canhBaoXe(xe, giay, HOM_NAY, 30)
    const x1 = cx.xe.find((x: any) => x.ma === 'XE-1')
    dung('[8] đăng kiểm quá hạn 6 ngày', !!x1 && x1.canhBao.some((c: any) => c.loai === 'Đăng kiểm' && c.quaHan && c.conNgay === -6), x1)
    dung('[8] bảo hiểm còn 20 ngày ⇒ cảnh báo', x1.canhBao.some((c: any) => c.loai === 'Bảo hiểm' && c.conNgay === 20 && !c.quaHan))
    dung(`[8] thay dầu ≥ ${KM_THAY_DAU} km`, x1.canhBao.some((c: any) => c.loai === 'Thay dầu' && c.kmTuLanThayCuoi === 4_500))
    const x4 = cx.xe.find((x: any) => x.ma === 'XE-4')
    dung('[8] giấy cũ đã có bản mới ⇒ không kêu; 4.499 km chưa tới kỳ', !!x4 && x4.canhBao.length === 1 && x4.canhBao[0].loai === 'Giấy tờ: Phí đường bộ' && x4.canhBao[0].conNgay === 10, x4)
    const x2 = cx.xe.find((x: any) => x.ma === 'XE-2')
    dung('[8] xe hỏng 10 ngày (xấp xỉ)', !!x2 && x2.canhBao.some((c: any) => c.loai === 'Xe hỏng' && c.soNgayTuLanCapNhat === 10), x2)
    dung('[8] xe ngừng dùng không cảnh báo', !cx.xe.some((x: any) => x.ma === 'XE-3') && cx.xeNgungDung === 1)
    dung('[8] xe chưa ghi hạn bảo hiểm được nêu', cx.xeChuaGhiHanBaoHiem.length === 1 && cx.xeChuaGhiHanBaoHiem[0]!.startsWith('Xe máy mẫu'))
    dung('[8] quá hạn xếp đầu', cx.xe[0]?.ma === 'XE-1')

    // ─── [9] Lương ───────────────────────────────────────────────────────────
    const l0 = tinhTrangLuong([], [], HOM_NAY)
    dung('[9] chưa có nhân viên trong bảng lương ⇒ chưa dùng, không cảnh báo nợ lương', l0.chuaCoNhanVienTrongBangLuong === true && l0.canhBao.length === 0)
    const nvl = [
        { name: 'A', status: 'active', bankAccount: '', taxCode: 'x' },
        { name: 'B', status: 'active', endDate: '2026-11-30', bankAccount: 'y', taxCode: '' },
        { name: 'C', status: 'inactive', endDate: '2026-01-01' },
    ]
    const l1 = tinhTrangLuong(nvl, [], HOM_NAY)
    dung('[9] chưa có kỳ tháng trước', l1.canhBao.some(c => c.includes('Chưa có kỳ lương tháng 11/2026')), l1.canhBao)
    dung('[9] đã nghỉ mà còn đang làm', (l1 as any).nhanVienDaNghiMaConDangLam.join() === 'B')
    dung('[9] đếm thiếu ngân hàng / mã số thuế, không có số tài khoản', (l1 as any).soThieuTaiKhoanNganHang === 1 && (l1 as any).soThieuMaSoThue === 1 && !JSON.stringify(l1).includes('"y"'))
    const l2 = tinhTrangLuong(nvl, [{ month: 11, year: 2026, status: 'calculated', totalGross: 30_000_000, totalNet: 27_000_000 }], HOM_NAY)
    dung('[9] kỳ đã tính chưa xác nhận', l2.canhBao.some(c => c.includes('chưa xác nhận')), l2.canhBao)
    const l3 = tinhTrangLuong(nvl, [{ month: 12, year: 2026, status: 'confirmed', confirmedAt: '2027-01-02T03:00:00Z' }], '2027-01-05')
    dung('[9] qua năm: tháng trước của 01/2027 là 12/2026; xác nhận mà chưa chi trả', l3.canhBao.some(c => c.includes('12/2026') && c.includes('chưa ghi chi trả')), l3.canhBao)

    // ─── [10] Giám sát sales ─────────────────────────────────────────────────
    const u = { name: 'Sales Mẫu', role: 'staff' }
    const ck = tongHopCheckin([
        { userId: 's1', type: 'checkin', createdAt: '2026-12-14T01:00:00Z', user: u },
        { userId: 's1', type: 'checkout', createdAt: '2026-12-14T09:00:00Z', user: u },      // 8 giờ
        { userId: 's1', type: 'checkin', createdAt: '2026-12-15T01:00:00Z', user: u, customerId: 'k1' },
        { userId: 's1', type: 'checkin', createdAt: '2026-12-15T20:00:00Z', user: u },      // lượt trước quên check-out (19 giờ)
        { userId: 's1', type: 'checkout', createdAt: '2026-12-15T22:00:00Z', user: u },      // 2 giờ
        { userId: 's1', type: 'checkin', createdAt: '2026-12-16T01:00:00Z', user: u },      // đang trong ca (2 giờ trước)
    ], '2026-12-10', HOM_NAY, BAY_GIO)
    const s1 = ck.theoNguoi[0]
    dung('[10] ghép phiên, quên check-out, đang trong ca', !!s1 && s1.tongGioLam === 10 && s1.quenCheckout === 1 && s1.ngayQuenCheckout.join() === '2026-12-15' && s1.dangTrongCa === true && s1.soLuotGheKhach === 1, s1)
    dung('[10] không có toạ độ', !JSON.stringify(ck).match(/latitude|longitude|address/))

    // ─── [11] run() HR với prisma giả + đọc hỏng ─────────────────────────────
    const p6: any = prismaGia({
        attendance: { findMany: async () => cc }, schedule: { findMany: async () => lich, count: async () => lich.length },
        user: { findMany: async (q: any) => {
            if (q?.where && 'isActive' in q.where) throw new Error('Unknown argument `isActive`')   // như Prisma thật: User không có cột này
            return q?.where?.employeeStatus ? nguoi.filter(u => u.employeeStatus === q.where.employeeStatus) : nguoi
        } },
        vehicle: { findMany: async () => xe }, vehicleDocument: { findMany: async () => giay },
        employee: { findMany: async () => nvl }, payrollPeriod: { findMany: async () => [] },
        salesCheckin: { findMany: async () => [] },
    })
    const ctx = { prisma: p6, scopes: 'read', storeCode: 'THU' } as any
    for (const t of ['attendance_summary', 'schedule_coverage', 'vehicle_alerts', 'payroll_status', 'sales_checkin_summary']) {
        const r = await nem(() => tool(t).run({}, ctx))
        dung(`[11] ${t} chạy với prisma giả`, r === null, String(r))
    }
    let nv: any = null
    const eNv = await nem(async () => { nv = await tool('list_employees').run({}, ctx) })
    dung('[11] list_employees KHÔNG còn lọc cột ma isActive — trả người đang làm (5/6)', eNv === null && nv?.soNhanVien === 5, String(eNv ?? JSON.stringify(nv)))
    const pHong: any = prismaGia(new Proxy({}, { get: () => ({ findMany: async () => { throw new Error('mất kết nối') }, count: async () => { throw new Error('x') } }) }))
    for (const t of ['attendance_summary', 'schedule_coverage', 'vehicle_alerts', 'payroll_status', 'sales_checkin_summary', 'list_employees']) {
        const e = await nem(() => tool(t).run({}, { prisma: pHong, scopes: 'read', storeCode: 'THU' } as any))
        dung(`[11] ${t} đọc hỏng ⇒ ToolError (không trả 0)`, e instanceof ToolError, String(e))
    }

    // ─── [12] Quyền, chỉ đọc, nhân viên AI ───────────────────────────────────
    const quyen: Record<string, string[]> = {
        repair_overview: ['repairs.view'], list_repairs: ['repairs.view'], attendance_summary: ['attendance.view'],
        schedule_coverage: ['schedule.view'], vehicle_alerts: ['vehicles.view'], payroll_status: ['payroll.view', 'tax.view'],
        sales_checkin_summary: ['employees_sales.view'],
    }
    for (const t of [...REPAIR_TOOLS, ...HR_TOOLS]) {
        dung(`[12] ${t.name} có trong bộ MCP`, TOOLS.some(x => x.name === t.name))
        dung(`[12] ${t.name} chỉ đọc`, !t.write && !TOOL_NHAY_CAM.has(t.name))
        dung(`[12] ${t.name} khoá đúng quyền trang`, JSON.stringify(QUYEN_TOOL_AI[t.name] || []) === JSON.stringify(quyen[t.name]), QUYEN_TOOL_AI[t.name])
    }
    dung('[12] kỳ lương cả cửa hàng nằm trong TOOL_SO_CA_CUA_HANG', TOOL_SO_CA_CUA_HANG.includes('payroll_status'))
    for (const ma of ['sua-chua', 'nhan-su']) dung(`[12] có nhân viên AI «${ma}»`, NHAN_VIEN_AI.some(n => n.ma === ma))
    for (const nvAi of NHAN_VIEN_AI) for (const c of nvAi.congCu) {
        dung(`[12] ${nvAi.ma}: ${c} là công cụ đọc có thật`, laCongCuDoc(TOOLS.find(x => x.name === c)), c)
        dung(`[12] ${nvAi.ma}: ${c} có nhãn tiếng Việt`, !!NHAN_CONG_CU[c], c)
    }

    // ─── [13] Ẩn công cụ theo người giao (toolAiBiChan — cùng cửa với trợ lý AI và /api/mcp) ──────────────
    const MOI = [...REPAIR_TOOLS, ...HR_TOOLS].map(t => t.name)
    const an = async (role: string, quyen: string[], cn: { branchId: string | null; isMainBranch: boolean } = { branchId: null, isMainBranch: true }) => {
        const b = await toolAiBiChan({ user: { userId: 'u', role, ...cn }, storePrisma: { user: { findUnique: async () => ({ permissions: JSON.stringify(quyen) }) } } } as any)
        return MOI.filter(n => b.has(n)).sort()
    }
    const sx = (a: string[]) => [...a].sort()
    const ds13: [string, Promise<string[]>, string[]][] = [
        ['nhân viên thường (quyền mặc định) ⇒ ẩn cả 7', an('staff', []), sx(MOI)],
        ['thu ngân ⇒ ẩn cả 7', an('cashier', []), sx(MOI)],
        ['vai trò bảo hành ⇒ thấy sửa chữa, ẩn nhân sự', an('warranty', []), sx(HR_TOOLS.map(t => t.name))],
        ['quản lý ⇒ thấy cả 7', an('manager', []), []],
        ['chủ ⇒ thấy cả 7', an('admin', []), []],
        ['chỉ attendance.view + schedule.view ⇒ thấy chấm công, lịch ca', an('staff', ['attendance.view', 'schedule.view']),
            sx(MOI.filter(n => n !== 'attendance_summary' && n !== 'schedule_coverage'))],
        ['chỉ tax.view ⇒ thấy kỳ lương', an('staff', ['tax.view']), sx(MOI.filter(n => n !== 'payroll_status'))],
        ['payroll.view ở chi nhánh chính ⇒ thấy kỳ lương', an('staff', ['payroll.view'], { branchId: 'A', isMainBranch: true }), sx(MOI.filter(n => n !== 'payroll_status'))],
        ['payroll.view ở chi nhánh PHỤ ⇒ vẫn ẩn kỳ lương (số cả cửa hàng)', an('staff', ['payroll.view'], { branchId: 'B', isMainBranch: false }), sx(MOI)],
        ['vehicles.view ở chi nhánh phụ ⇒ vẫn thấy xe (trang Xe không lọc chi nhánh)', an('staff', ['vehicles.view'], { branchId: 'B', isMainBranch: false }), sx(MOI.filter(n => n !== 'vehicle_alerts'))],
    ]
    for (const [ten, p, mong] of ds13) {
        const thuc = await p
        dung(`[13] ${ten}`, JSON.stringify(thuc) === JSON.stringify(mong), { an: thuc })
    }
}

main().then(() => {
    for (const h of hong) console.log(h)
    console.log(hong.length ? `\n✗ ${hong.length} ca hỏng / ${dat + hong.length}` : `✓ Công cụ MCP sửa chữa + nhân sự: ${dat}/${dat} ca đạt`)
    process.exit(hong.length ? 1 : 0)
}, e => { console.error('✗ bộ kiểm vỡ:', e); process.exit(1) })
