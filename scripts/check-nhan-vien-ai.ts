/* Kiểm chứng NHÂN VIÊN AI (16/12/2026) — npx tsx scripts/check-nhan-vien-ai.ts
 *
 * Không DB, không mạng, không gọi AI: vòng agent giả (gọi công cụ giả rồi trả JSON), kho bộ nhớ, prisma giả ghi lại câu SQL.
 * Số liệu trong ca kiểm là số BỊA — không chép số đo từ cửa hàng thật (repo công khai).
 * Canh:
 *  1. Danh sách nhân viên: mọi công cụ có thật trong MCP, CHỈ ĐỌC, không nhạy cảm, có nhãn; trang dẫn tới hợp lệ, không trùng.
 *  2. Bộ công cụ một lượt: loại công cụ ghi / nhạy cảm dù trùng tên, công cụ người giao thiếu quyền, công cụ tiện ích chưa bật.
 *  3. Đọc JSON: rào ```json, chữ thừa, phẩy thừa; không phải đối tượng ⇒ null.
 *  4. Dò số: đúng giá trị + sai số theo cách viết; bỏ ngày, giờ, năm, %, mã, số điện thoại, số nhỏ.
 *  5. Soát mục: không căn cứ / căn cứ từ công cụ hỏng / công cụ không gọi ⇒ loại có lý do; trùng khoá ⇒ loại; trần 10;
 *     số không thấy trong dữ liệu ⇒ CỜ, không loại; liên kết ngoài danh sách ⇒ null; chuẩn hoá mức độ / loại / chủ đề.
 *  6. Chống trùng qua các lượt: mục mở ⇒ cập nhật; bỏ qua ⇒ im 30 ngày trừ khi nặng hơn (mở lại kèm lý do cũ); xong ⇒ im 3 ngày.
 *  7. Lượt: một lượt chạy / nhân viên (409), lượt treo > 15 phút nhường chỗ; chạm trần ⇒ lỗi; sai định dạng ⇒ giữ trả lời gốc;
 *     chưa có key / hết công cụ ⇒ từ chối TRƯỚC khi mở lượt; AI hỏng ⇒ lượt 'loi' kèm nguyên văn; giữ 30 lượt / nhân viên.
 *  8. Lịch giờ VN: mốc kế đúng dưới TZ máy chủ bất kỳ; giành lịch nguyên tử; chạy xong hẹn hôm sau; tắt lịch ⇒ thôi.
 *  9. Quyền xem: mục dẫn công cụ người xem thiếu quyền ⇒ ẩn + đếm; nhật ký ẩn trích dữ liệu công cụ đó.
 * 10. SQL thật (prisma giả): số tham số khớp chỗ $n, cột thời gian ép ::timestamptz, tạo bảng một lần / schema, cron không tạo bảng.
 */
import { TOOLS } from '../src/routes/mcp'
import { ToolError, type Tool, type ToolCtx } from '../src/lib/mcpTypes'
import { TOOL_NHAY_CAM, type KetQuaChay, type ThamSoChay } from '../src/services/aiAgentRunner'
import {
    NHAN_VIEN_AI, NHAN_CONG_CU, timNhanVien, laCongCuDoc, boCongCuNhanVien, docJsonTraLoi, soTrongCau, soTrongDuLieu, coSoGan,
    soatDeXuat, quyetDinhGhi, lanChayKeVN, locTheoQuyen, anTrichTheoQuyen, khoBoNho, khoSql, chayNhanVienAi,
    chayNhanVienAiTheoLich, doiTrangThai, datLich, loiNhacHeThong, loiGiaoViec, chuanLienKet, chuanChuDe, coBangNhanVienAi,
    LoiNhanVienAi, GIU_LUOT_MOI_NHAN_VIEN, type DeXuatAi,
} from '../src/lib/nhanVienAi'

let loi = 0
const dung = (ten: string, ok: boolean, chiTiet = '') => { if (!ok) loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${chiTiet ? ' — ' + chiTiet : ''}`) }
const nem = async (f: () => any) => { try { await f(); return null } catch (e: any) { return e } }
const NGAY = 86_400_000

// ─── Công cụ giả + vòng agent giả ──────────────────────────────────────────────

const congCuGia = (name: string, kq: unknown, o: Partial<Tool> = {}): Tool => ({
    name, description: name, inputSchema: { type: 'object', properties: {} },
    run: async () => { if (kq instanceof Error) throw kq; return kq },
    ...o,
})

const KHACH_NO = { items: [{ code: 'KH-MAU-01', name: 'Khách Mẫu', debt: 12_500_000, phone: '0900000000', daysOverdue: 45 }], tong: 1 }
const BO_KE_TOAN: Tool[] = [
    congCuGia('data_health_check', { mucDo: 'ok', canhBao: [] }),
    congCuGia('list_customer_debts', KHACH_NO),
    congCuGia('cash_forecast', new ToolError('Chưa đủ dữ liệu dòng tiền 90 ngày.')),
    congCuGia('list_payment_due', { items: [{ supplier: 'NCC Mẫu', amount: 30_000_000, dueDate: '2026-12-20' }] }),
    congCuGia('list_bank_transactions', { items: [] }),
    // trùng tên công cụ đọc nhưng là công cụ GHI ⇒ phải bị loại
    congCuGia('supplier_debt', { ok: true }, { write: true }),
    // công cụ ghi không thuộc danh sách
    congCuGia('create_expense', { ok: true }, { write: true }),
]

type LenhGoi = { ten: string; args?: any }
let thamSoCuoi: ThamSoChay | null = null
function chayGia(o: { goi: LenhGoi[]; reply: string | ((p: ThamSoChay) => string); chamTran?: boolean; nem?: Error; giua?: () => Promise<void>; doiSang?: string }) {
    return async (p: ThamSoChay): Promise<KetQuaChay> => {
        thamSoCuoi = p
        if (o.giua) await o.giua()
        if (o.nem) throw o.nem
        const toolCalls: KetQuaChay['toolCalls'] = []
        for (const g of o.goi) {
            const t = (p.tools || []).find(x => x.name === g.ten)
            if (!t) { toolCalls.push({ name: g.ten, args: g.args || {}, ok: false, error: 'Không có công cụ này' }); continue }
            try { await t.run(g.args || {}, p.ctx); toolCalls.push({ name: g.ten, args: g.args || {}, ok: true }) } catch (e: any) {
                toolCalls.push({ name: g.ten, args: g.args || {}, ok: false, error: e?.message })
            }
        }
        return { reply: typeof o.reply === 'function' ? o.reply(p) : o.reply, toolCalls, steps: o.goi.length + 1, chamTran: !!o.chamTran, ...(o.doiSang ? { doiSangDeepSeek: o.doiSang } : {}) }
    }
}

const mucMau = (o: Record<string, any> = {}) => ({
    loai: 'yeu_cau', mucDo: 'cao', chuDe: 'thu_no_khach', doiTuong: 'KH:KH-MAU-01',
    tieuDe: 'Gọi thu nợ Khách Mẫu', noiDung: 'Khách Mẫu nợ 12.500.000đ, quá hạn 45 ngày.',
    hanhDong: 'Thu ngân gọi khách hôm nay, ghi phiếu thu ở trang Công nợ.', lienKet: '/dashboard-debt',
    bangChung: [{ congCu: 'list_customer_debts', trich: 'KH-MAU-01 debt 12500000' }], ...o,
})

const keyGia = async () => ({ gemini: 'khoa-gia', deepseek: '' })

async function main() {
    // ═══ 1. Danh sách nhân viên ═══
    const maDaCo = new Set<string>()
    for (const nv of NHAN_VIEN_AI) {
        dung(`[1] ${nv.ma}: mã không trùng`, !maDaCo.has(nv.ma)); maDaCo.add(nv.ma)
        const hong: string[] = []
        for (const ten of nv.congCu) {
            const t = TOOLS.find(x => x.name === ten)
            if (!t) hong.push(`${ten}: không có trong MCP`)
            else if (t.write) hong.push(`${ten}: là công cụ GHI`)
            else if (TOOL_NHAY_CAM.has(ten)) hong.push(`${ten}: nhạy cảm`)
            if (!NHAN_CONG_CU[ten]) hong.push(`${ten}: thiếu nhãn tiếng Việt`)
        }
        dung(`[1] ${nv.ma}: ${nv.congCu.length} công cụ đều có thật, CHỈ ĐỌC, không nhạy cảm, có nhãn`, !hong.length, hong.join('; '))
        dung(`[1] ${nv.ma}: không khai trùng công cụ`, new Set(nv.congCu).size === nv.congCu.length)
        const lk = nv.lienKet.map(l => l.href)
        dung(`[1] ${nv.ma}: trang dẫn tới dạng /đường-dẫn, không trùng`, lk.every(h => /^\/[a-z0-9\-/]+(\?[a-z0-9=&\-]+)?$/i.test(h)) && new Set(lk).size === lk.length, lk.join(' '))
        const boThat = boCongCuNhanVien(nv, { tienIch: ['shopee_pilot', 'facebook_pilot', 'tiktok_pilot', 'lazada_pilot'] })
        dung(`[1] ${nv.ma}: bộ thật (đủ tiện ích, không chặn) = nguyên danh sách`, boThat.length === nv.congCu.length, `${boThat.length}/${nv.congCu.length}`)
        const nhac = loiNhacHeThong(nv, boThat.map(t => t.name))
        dung(`[1] ${nv.ma}: lời nhắc có luật căn cứ + mẫu JSON + trang dẫn tới`, nhac.includes('bangChung') && nhac.includes('"deXuat"') && nhac.includes(nv.lienKet[0].href) && nhac.includes('KHÔNG có công cụ ghi'))
    }
    dung('[1] đủ năm vai', ['ke-toan', 'thu-kho', 'ban-hang', 'cham-soc', 'thue'].every(m => !!timNhanVien(m)))
    dung('[1] nhãn không thừa (mọi nhãn đều có công cụ dùng)', Object.keys(NHAN_CONG_CU).every(k => NHAN_VIEN_AI.some(n => n.congCu.includes(k))),
        Object.keys(NHAN_CONG_CU).filter(k => !NHAN_VIEN_AI.some(n => n.congCu.includes(k))).join(', '))

    // ═══ 2. Bộ công cụ một lượt ═══
    const keToan = timNhanVien('ke-toan')!
    const bo1 = boCongCuNhanVien(keToan, { tools: BO_KE_TOAN })
    dung('[2] công cụ GHI trùng tên công cụ đọc bị loại', !bo1.some(t => t.name === 'supplier_debt'))
    dung('[2] công cụ ngoài danh sách không lọt', !bo1.some(t => t.name === 'create_expense'))
    dung('[2] giữ đúng thứ tự danh sách nhân viên', bo1.map(t => t.name).join(',') === 'data_health_check,list_customer_debts,list_payment_due,cash_forecast,list_bank_transactions',
        bo1.map(t => t.name).join(','))
    const bo2 = boCongCuNhanVien(keToan, { tools: BO_KE_TOAN, biChan: new Set(['list_customer_debts']) })
    dung('[2] người giao thiếu quyền ⇒ công cụ đó bị loại', !bo2.some(t => t.name === 'list_customer_debts') && bo2.length === bo1.length - 1)
    const nhayCam = [...TOOL_NHAY_CAM][0]
    dung('[2] laCongCuDoc: nhạy cảm / ghi / không có ⇒ false', !laCongCuDoc(congCuGia(nhayCam, 1)) && !laCongCuDoc(congCuGia('x', 1, { write: true })) && !laCongCuDoc(undefined) && laCongCuDoc(congCuGia('x', 1)))
    const banHang = timNhanVien('ban-hang')!
    const boBH = boCongCuNhanVien(banHang, {})
    dung('[2] tiện ích Pilot chưa bật ⇒ công cụ Pilot bị loại', !boBH.some(t => t.tienIch) && boBH.length < banHang.congCu.length)
    const boBH2 = boCongCuNhanVien(banHang, { tienIch: ['shopee_pilot'] })
    dung('[2] bật shopee_pilot ⇒ chỉ thêm công cụ Shopee', boBH2.some(t => t.name === 'shopee_review_listings') && !boBH2.some(t => t.name === 'lazada_review_skus'))

    // ═══ 3. Đọc JSON ═══
    dung('[3] rào ```json', docJsonTraLoi('Đây:\n```json\n{"tomTat":"a","deXuat":[]}\n```\nhết')?.tomTat === 'a')
    dung('[3] chữ thừa trước/sau', docJsonTraLoi('Kết quả {"tomTat":"b","deXuat":[]} xong.')?.tomTat === 'b')
    dung('[3] phẩy thừa', docJsonTraLoi('{"tomTat":"c","deXuat":[{"tieuDe":"x",},],}')?.deXuat?.length === 1)
    dung('[3] không có JSON ⇒ null', docJsonTraLoi('Xin chào anh') === null && docJsonTraLoi('') === null && docJsonTraLoi(null) === null)
    dung('[3] mảng trần ⇒ null', docJsonTraLoi('[1,2]') === null)
    dung('[3] JSON hỏng ⇒ null', docJsonTraLoi('{"tomTat": "x", deXuat: }') === null)

    // ═══ 4. Dò số ═══
    const mot = (s: string) => soTrongCau(s).map(x => x.giaTri)
    const ss = (s: string) => soTrongCau(s)[0]
    dung('[4] 12.500.000đ', mot('Khách nợ 12.500.000đ.').join() === '12500000')
    dung('[4] 45 triệu ⇒ sai số ≥ 0,5 triệu', ss('còn 45 triệu')?.giaTri === 45e6 && ss('còn 45 triệu')!.saiSo >= 5e5)
    dung('[4] 1,2 tỷ ⇒ 1.200.000.000 ±50 triệu', ss('doanh thu 1,2 tỷ')?.giaTri === 1.2e9 && ss('doanh thu 1,2 tỷ')!.saiSo === 5e7)
    dung('[4] 2.5 triệu (chấm thập phân có đơn vị)', ss('2.5 triệu')?.giaTri === 2.5e6)
    dung('[4] 45tr / 300k / 1.500k', mot('45tr, 300k và 1.500k').join() === [45e6, 3e5, 1.5e6].join())
    dung('[4] 1,234,567 kiểu Anh', mot('tổng 1,234,567').join() === '1234567')
    dung('[4] 3.200.000 đồng; -1.500.000 ⇒ giá trị tuyệt đối', mot('chi 3.200.000 đồng, lệch -1.500.000').join() === '3200000,1500000')
    dung('[4] bỏ ngày, giờ, năm, %', mot('ngày 15/12/2026 lúc 08:30, tăng 12,5%, năm 2026').length === 0, mot('ngày 15/12/2026 lúc 08:30, tăng 12,5%, năm 2026').join())
    dung('[4] bỏ mã có chữ / mã đơn / số điện thoại', mot('SP001234, DH-2024-1234, 0912345678, 25120412345678, #4455').length === 0,
        mot('SP001234, DH-2024-1234, 0912345678, 25120412345678, #4455').join())
    dung('[4] bỏ số nhỏ / số đứng trước chữ', mot('3 ngày, 12 mã, 500 cái, 1500abc').length === 0, mot('3 ngày, 12 mã, 500 cái, 1500abc').join())
    dung('[4] «45 trong kho» không phải 45 triệu', mot('còn 45 trong kho').length === 0)
    dung('[4] số đếm lớn vẫn dò (1.500 SKU)', mot('có 1.500 SKU').join() === '1500')
    const duLieu = soTrongDuLieu([{ a: 12_500_000, b: [{ c: '30000000' }, { d: 'Còn nợ 7.250.000đ' }], e: -1_500_000 }, null, 'x'])
    dung('[4] dữ liệu công cụ: số, chuỗi số, số trong câu, số âm', [12_500_000, 30_000_000, 7_250_000, 1_500_000].every(v => coSoGan(duLieu, v, 0)))
    dung('[4] coSoGan: trong sai số / ngoài sai số', coSoGan(duLieu, 12_400_000, 200_000) && !coSoGan(duLieu, 12_000_000, 200_000))
    const sau = (n: number): any => (n ? { x: sau(n - 1), v: n } : { v: 0 })
    dung('[4] lồng sâu không treo', soTrongDuLieu([sau(50)]).length > 0)

    // ═══ 5. Soát mục ═══
    const dl = soTrongDuLieu([KHACH_NO])
    const ok = new Set(['list_customer_debts', 'data_health_check'])
    const s1 = soatDeXuat({
        tomTat: 'Hai việc', khongDocDuoc: [{ congCu: 'cash_forecast', lyDo: 'lỗi' }],
        deXuat: [
            mucMau(),
            mucMau({ chuDe: 'khac', tieuDe: 'Không căn cứ', bangChung: [] }),
            mucMau({ chuDe: 'khac2', tieuDe: 'Căn cứ từ công cụ hỏng', bangChung: [{ congCu: 'cash_forecast', trich: 'âm' }] }),
            mucMau({ chuDe: 'khac3', tieuDe: 'Căn cứ từ công cụ không gọi', bangChung: [{ congCu: 'profit_report', trich: 'lãi' }] }),
            mucMau({ tieuDe: 'Trùng khoá' }),
            mucMau({ chuDe: 'So lệch', tieuDe: 'Số lệch', noiDung: 'Khách Mẫu nợ 99.999.999đ', lienKet: 'https://kengi.vn/dashboard-debt?tab=x', mucDo: 'Khẩn', loai: 'Đề xuất' }),
            mucMau({ chuDe: 'Nợ quá hạn NCC!', doiTuong: '', tieuDe: 'Liên kết lạ', lienKet: '/dashboard-hack', mucDo: '???', loai: 'Yêu cầu' }),
            { tieuDe: '', bangChung: [{ congCu: 'list_customer_debts', trich: 'x' }] },
        ],
    }, { nv: keToan, congCuOk: ok, so: dl })
    dung('[5] giữ 3 mục hợp lệ', s1.hopLe.length === 3, s1.hopLe.map(h => h.tieuDe).join(' | '))
    const lyDo = (t: string) => s1.loaiBo.find(l => l.tieuDe === t)?.lyDo || ''
    dung('[5] không căn cứ ⇒ loại có lý do', /căn cứ/.test(lyDo('Không căn cứ')))
    dung('[5] căn cứ từ công cụ HỎNG ⇒ loại', /căn cứ/.test(lyDo('Căn cứ từ công cụ hỏng')))
    dung('[5] căn cứ từ công cụ KHÔNG GỌI ⇒ loại', /căn cứ/.test(lyDo('Căn cứ từ công cụ không gọi')))
    dung('[5] trùng chủ đề + đối tượng ⇒ loại', /Trùng/.test(lyDo('Trùng khoá')))
    dung('[5] thiếu tiêu đề ⇒ loại', s1.loaiBo.some(l => /tiêu đề/.test(l.lyDo)))
    const h0 = s1.hopLe[0], hLech = s1.hopLe.find(h => h.tieuDe === 'Số lệch')!, hLa = s1.hopLe.find(h => h.tieuDe === 'Liên kết lạ')!
    dung('[5] số khớp dữ liệu ⇒ không cờ', h0.soChuaKhop.length === 0, h0.soChuaKhop.join())
    dung('[5] số không có trong dữ liệu ⇒ CỜ, mục vẫn giữ', hLech.soChuaKhop.includes('99.999.999đ'), hLech.soChuaKhop.join())
    dung('[5] liên kết tuyệt đối + query ⇒ đúng mục danh sách', hLech.lienKet === '/dashboard-debt')
    dung('[5] liên kết ngoài danh sách ⇒ null', hLa.lienKet === null)
    dung('[5] chuẩn hoá mức độ / loại', hLech.mucDo === 'khan' && hLech.loai === 'de_xuat' && hLa.mucDo === 'vua' && hLa.loai === 'yeu_cau')
    dung('[5] chủ đề không dấu, đối tượng rỗng ⇒ CHUNG', hLa.chuDe === 'no_qua_han_ncc' && hLa.doiTuong === 'CHUNG' && hLa.khoa === 'ke-toan|no_qua_han_ncc|chung')
    dung('[5] khoá gồm mã nhân viên', h0.khoa === 'ke-toan|thu_no_khach|kh:kh-mau-01')
    dung('[5] căn cứ chỉ ghi công cụ đã gọi được', h0.congCuCanCu.join() === 'list_customer_debts')
    const nhieu = soatDeXuat({ deXuat: Array.from({ length: 14 }, (_, i) => mucMau({ doiTuong: `KH:${i}` })) }, { nv: keToan, congCuOk: ok, so: dl })
    dung('[5] trần 10 mục / lượt', nhieu.hopLe.length === 10 && nhieu.loaiBo.length === 4)
    dung('[5] khongDocDuoc giữ từ AI', s1.khongDocDuoc[0]?.congCu === 'cash_forecast')
    dung('[5] chuanLienKet giữ ?tab= của danh sách', chuanLienKet('/dashboard-tax-hkd', timNhanVien('thue')!) === '/dashboard-tax-hkd?tab=s3a')
    dung('[5] chuanChuDe rỗng ⇒ chung', chuanChuDe('') === 'chung' && chuanChuDe('Đơn chờ xử lý') === 'don_cho_xu_ly')

    // ═══ 6. quyetDinhGhi ═══
    const T0 = new Date('2026-12-16T01:00:00.000Z')
    const truoc = (ngay: number) => new Date(T0.getTime() - ngay * NGAY).toISOString()
    const q = (tt: any, md: any, ngay: number | null, moi: any) => quyetDinhGhi(tt ? { trangThai: tt, mucDo: md, xuLyLuc: ngay == null ? null : truoc(ngay) } : null, { mucDo: moi }, T0)
    dung('[6] chưa có ⇒ thêm', q(null, null, null, 'vua').viec === 'them')
    dung('[6] đang mở / đang làm ⇒ cập nhật', q('moi', 'vua', null, 'thap').viec === 'cap_nhat' && q('dang_lam', 'cao', null, 'khan').viec === 'cap_nhat')
    const moLai = q('bo_qua', 'vua', 2, 'khan')
    dung('[6] bỏ qua + nặng hơn ⇒ mở lại kèm lý do', moLai.viec === 'mo_lai' && /Vừa → Khẩn/.test(moLai.lyDo || ''), moLai.lyDo)
    dung('[6] bỏ qua 10 ngày, không nặng hơn ⇒ im', q('bo_qua', 'cao', 10, 'cao').viec === 'giu_im' && q('bo_qua', 'cao', 10, 'vua').viec === 'giu_im')
    dung('[6] bỏ qua 31 ngày ⇒ mở lại', q('bo_qua', 'cao', 31, 'cao').viec === 'mo_lai')
    dung('[6] xong 1 ngày ⇒ im; 4 ngày ⇒ thêm mới; nặng hơn ⇒ thêm ngay', q('xong', 'vua', 1, 'vua').viec === 'giu_im' && q('xong', 'vua', 4, 'vua').viec === 'them' && q('xong', 'vua', 1, 'cao').viec === 'them')

    // ═══ 7. Lượt chạy (kho bộ nhớ) ═══
    const kho = khoBoNho()
    let dong = T0.getTime()
    const bayGio = () => new Date(dong)
    const chung = { storeCode: 'THU', kichHoat: 'tay' as const, kho, layKey: keyGia, tools: BO_KE_TOAN, tienIch: [] as string[], bayGio, nguoiGiao: { id: 'u1', ten: 'Chủ Thử' } }
    const tl = (deXuat: any[], tomTat = 'Tình hình ổn') => JSON.stringify({ tomTat, khongDocDuoc: [], deXuat })
    const goiCo: LenhGoi[] = [{ ten: 'data_health_check' }, { ten: 'list_customer_debts' }, { ten: 'cash_forecast' }, { ten: 'supplier_debt' }]

    const l1 = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: '```json\n' + tl([mucMau(), mucMau({ chuDe: 'khac', bangChung: [{ congCu: 'cash_forecast', trich: 'x' }] })]) + '\n```' }) })
    dung('[7] lượt xong: 1 mới, 1 loại', l1.trangThai === 'xong' && l1.soMoi === 1 && l1.soLoai === 1, JSON.stringify({ t: l1.trangThai, m: l1.soMoi, l: l1.soLoai, e: l1.loi }))
    dung('[7] agent chỉ thấy công cụ ĐỌC của nhân viên', !!thamSoCuoi && !thamSoCuoi.tools!.some(t => t.write || TOOL_NHAY_CAM.has(t.name)) && thamSoCuoi.tools!.length === 5)
    dung('[7] ctx chỉ đọc, ghi nguồn «nhân viên AI»', thamSoCuoi!.ctx.scopes === 'read' && /nhân viên AI/.test(thamSoCuoi!.ctx.nguon || '') && thamSoCuoi!.maxSteps === 10)
    dung('[7] công cụ GHI agent bịa gọi ⇒ không chạy', l1.congCu.every(c => c.ten !== 'supplier_debt'))
    dung('[7] công cụ hỏng ⇒ vào «không đọc được» tự động', l1.khongDocDuoc.some(k => k.congCu === 'cash_forecast' && /Chưa đủ dữ liệu/.test(k.lyDo)))
    dung('[7] nhật ký giữ trích dữ liệu công cụ đọc được', !!l1.congCu.find(c => c.ten === 'list_customer_debts')?.trich?.includes('12500000'))
    dung('[7] chạy bằng Gemini', l1.chayBang === 'Gemini')
    const muc1 = kho._deXuat[0]
    dung('[7] mục ghi đủ: mới, lượt đầu = lượt cuối, 1 lần thấy', muc1?.trangThai === 'moi' && muc1.luotDauId === l1.id && muc1.luotCuoiId === l1.id && muc1.soLanThay === 1)

    // lượt 2: cùng mục, số đổi ⇒ cập nhật, không đẻ thêm
    dong += 60_000
    const l2 = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: (p) => (p.message.includes('thu_no_khach | KH:KH-MAU-01') ? tl([mucMau({ mucDo: 'khan' })]) : tl([])) }) })
    dung('[7] lời giao việc kèm mục đang mở', l2.soCapNhat === 1 && l2.soMoi === 0 && kho._deXuat.length === 1, JSON.stringify({ c: l2.soCapNhat, m: l2.soMoi }))
    dung('[7] cập nhật mức độ + số lần thấy + lượt cuối', kho._deXuat[0].mucDo === 'khan' && kho._deXuat[0].soLanThay === 2 && kho._deXuat[0].luotCuoiId === l2.id && kho._deXuat[0].luotDauId === l1.id)

    // bỏ qua (thiếu lý do ⇒ 400) rồi lượt 3 cùng mức ⇒ im
    const e400 = await nem(() => doiTrangThai(kho, muc1.id, 'bo_qua', { ghiChu: '  ' }))
    dung('[7] bỏ qua không lý do ⇒ 400', e400 instanceof LoiNhanVienAi && e400.status === 400)
    await doiTrangThai(kho, muc1.id, 'bo_qua', { ghiChu: 'Khách quen, hẹn cuối tháng trả', nguoi: 'Chủ Thử', bayGio: bayGio() })
    dong += 60_000
    let nhanLoiGiao = ''
    const l3 = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: (p) => { nhanLoiGiao = p.message; return tl([mucMau({ mucDo: 'khan' })]) } }) })
    dung('[7] lời giao việc kèm mục bỏ qua + lý do', nhanLoiGiao.includes('hẹn cuối tháng trả') && nhanLoiGiao.includes('ĐÃ BỎ QUA'))
    dung('[7] bỏ qua, cùng mức ⇒ im, trạng thái giữ', l3.soGiuIm === 1 && kho._deXuat[0].trangThai === 'bo_qua')
    // lượt 4: vẫn khẩn (không nặng hơn) — nhưng giả 31 ngày sau ⇒ mở lại kèm lý do cũ
    dong += 31 * NGAY
    const l4 = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: tl([mucMau({ mucDo: 'khan' })]) }) })
    const m4 = kho._deXuat[0]
    dung('[7] quá 30 ngày ⇒ mở lại, ghi lý do bỏ qua lần trước, xoá người xử lý', l4.soCapNhat === 1 && m4.trangThai === 'moi' && /Lần trước bỏ qua: Khách quen/.test(m4.ghiChu || '') && !!m4.lyDoMoLai && m4.nguoiXuLy === null && m4.xuLyLuc === null)
    // xong ⇒ 1 ngày sau cùng mức ⇒ im; 4 ngày sau ⇒ mục MỚI
    await doiTrangThai(kho, m4.id, 'xong', { nguoi: 'Chủ Thử', bayGio: bayGio() })
    dong += NGAY
    const l5 = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: tl([mucMau({ mucDo: 'khan' })]) }) })
    dung('[7] vừa xong ⇒ im', l5.soGiuIm === 1 && kho._deXuat.length === 1)
    dong += 3 * NGAY
    const l6 = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: tl([mucMau({ mucDo: 'khan' })]) }) })
    dung('[7] xong quá 3 ngày còn ⇒ mục mới, mục cũ giữ «xong»', l6.soMoi === 1 && kho._deXuat.length === 2 && kho._deXuat.filter(d => d.trangThai === 'xong').length === 1)

    // một lượt chạy / nhân viên
    let e409: any = null
    dong += 60_000
    await chayNhanVienAi({}, 'ke-toan', {
        ...chung, chay: chayGia({
            goi: [], reply: tl([]),
            giua: async () => { e409 = await nem(() => chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: [], reply: tl([]) }) })) },
        }),
    })
    dung('[7] giao lần hai khi đang chạy ⇒ 409', e409 instanceof LoiNhanVienAi && e409.status === 409)
    let khacMaOk = false
    await chayNhanVienAi({}, 'ke-toan', {
        ...chung, chay: chayGia({
            goi: [], reply: tl([]),
            giua: async () => { const l = await chayNhanVienAi({}, 'thu-kho', { ...chung, tools: [congCuGia('reorder_plan', { items: [] })], chay: chayGia({ goi: [], reply: tl([]) }) }); khacMaOk = l.trangThai === 'xong' },
        }),
    })
    dung('[7] nhân viên khác vẫn chạy song song được', khacMaOk)
    // lượt treo > 15 phút nhường chỗ
    const treo = { id: 'treo-1', ma: 'ke-toan', kichHoat: 'tay' as const, nguoiGiao: null, nguoiGiaoId: null, batDau: new Date(dong - 20 * 60_000) }
    await kho.moLuot(treo)
    const lSauTreo = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: [], reply: tl([]) }) })
    dung('[7] lượt treo > 15 phút ⇒ đánh lỗi, lượt mới chạy', lSauTreo.trangThai === 'xong' && kho._luot.find(l => l.id === 'treo-1')?.trangThai === 'loi')

    // chạm trần / sai định dạng / AI hỏng / DeepSeek dự phòng
    const lTran = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: goiCo, reply: '', chamTran: true }) })
    dung('[7] chạm trần ⇒ lỗi rõ ràng, không ghi mục', lTran.trangThai === 'loi' && /10 lượt/.test(lTran.loi || '') && lTran.congCu.length === 3)
    const soTruoc = kho._deXuat.length
    const lSai = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: [], reply: 'Dạ em đã xem xong ạ, mọi thứ ổn.' }) })
    dung('[7] sai định dạng ⇒ giữ trả lời gốc, không ghi mục', lSai.trangThai === 'sai_dinh_dang' && lSai.traLoiGoc === 'Dạ em đã xem xong ạ, mọi thứ ổn.' && kho._deXuat.length === soTruoc)
    const lHong = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: [], reply: '', nem: new Error('Key Gemini đã hết tiền (prepay) — nạp thêm ở AI Studio') }) })
    dung('[7] AI hỏng ⇒ lượt lỗi kèm NGUYÊN VĂN', lHong.trangThai === 'loi' && /hết tiền \(prepay\)/.test(lHong.loi || ''))
    const lDs = await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: [], reply: tl([]), doiSang: 'Gemini quá tải' }) })
    dung('[7] DeepSeek dự phòng ghi rõ', /DeepSeek dự phòng — Gemini quá tải/.test(lDs.chayBang || ''))

    // từ chối TRƯỚC khi mở lượt
    const soLuotTruoc = kho._luot.length
    const eKey = await nem(() => chayNhanVienAi({}, 'ke-toan', { ...chung, layKey: async () => ({ gemini: '', deepseek: '' }), chay: chayGia({ goi: [], reply: '' }) }))
    dung('[7] chưa có key ⇒ 503, không mở lượt', eKey instanceof LoiNhanVienAi && eKey.status === 503 && /Cài đặt › Trợ lý AI/.test(eKey.message) && kho._luot.length === soLuotTruoc)
    const eQuyen = await nem(() => chayNhanVienAi({}, 'thu-kho', { ...chung, tools: [congCuGia('reorder_plan', {})], biChan: new Set(['reorder_plan']), chay: chayGia({ goi: [], reply: '' }) }))
    dung('[7] không còn công cụ nào ⇒ 403, không mở lượt', eQuyen instanceof LoiNhanVienAi && eQuyen.status === 403 && kho._luot.length === soLuotTruoc)
    const eMa = await nem(() => chayNhanVienAi({}, 'giam-doc', { ...chung, chay: chayGia({ goi: [], reply: '' }) }))
    dung('[7] nhân viên lạ ⇒ 404', eMa instanceof LoiNhanVienAi && eMa.status === 404)

    // giữ 30 lượt / nhân viên
    for (let i = 0; i < GIU_LUOT_MOI_NHAN_VIEN + 5; i++) {
        dong += 1000
        await chayNhanVienAi({}, 'ke-toan', { ...chung, chay: chayGia({ goi: [], reply: tl([]) }) })
    }
    dung('[7] giữ đúng 30 lượt gần nhất / nhân viên', kho._luot.filter(l => l.ma === 'ke-toan').length === GIU_LUOT_MOI_NHAN_VIEN && kho._luot.some(l => l.ma === 'thu-kho'))

    // ═══ 8. Lịch giờ VN ═══
    const tzCu = process.env.TZ
    for (const tz of ['Asia/Ho_Chi_Minh', 'UTC', 'America/New_York']) {
        process.env.TZ = tz
        const a = lanChayKeVN(7, 0, new Date('2026-12-15T23:59:00.000Z'))    // 06:59 VN ngày 16
        const b = lanChayKeVN(7, 0, new Date('2026-12-16T00:00:00.000Z'))    // đúng 07:00 VN ⇒ mai
        const c = lanChayKeVN(7, 0, new Date('2026-12-16T17:30:00.000Z'))    // 00:30 VN ngày 17
        const d = lanChayKeVN(23, 30, new Date('2026-12-16T16:00:00.000Z'))  // 23:00 VN ngày 16
        const e = lanChayKeVN(0, 15, new Date('2026-12-31T17:20:00.000Z'))   // 00:20 VN 01/01 ⇒ 00:15 hôm sau
        dung(`[8] lanChayKeVN dưới TZ=${tz}`,
            a.toISOString() === '2026-12-16T00:00:00.000Z' && b.toISOString() === '2026-12-17T00:00:00.000Z' && c.toISOString() === '2026-12-17T00:00:00.000Z'
            && d.toISOString() === '2026-12-16T16:30:00.000Z' && e.toISOString() === '2027-01-01T17:15:00.000Z',
            [a, b, c, d, e].map(x => x.toISOString()).join(' '))
    }
    if (tzCu === undefined) delete process.env.TZ; else process.env.TZ = tzCu

    const kho2 = khoBoNho()
    let dong2 = new Date('2026-12-16T00:05:00.000Z').getTime()   // 07:05 VN
    const bg2 = () => new Date(dong2)
    const e404 = await nem(() => datLich(kho2, 'giam-doc', { batLich: true, gio: 7, phut: 0 }))
    dung('[8] đặt lịch nhân viên lạ ⇒ 404', e404 instanceof LoiNhanVienAi && e404.status === 404)
    const cd = await datLich(kho2, 'thu-kho', { batLich: true, gio: 7, phut: 0, nguoi: 'Chủ Thử', bayGio: bg2() })
    dung('[8] bật lịch lúc 07:05 ⇒ mốc 07:00 mai', cd.lanKe === '2026-12-17T00:00:00.000Z', String(cd.lanKe))
    const cd2 = await datLich(kho2, 'cham-soc', { batLich: true, gio: 99, phut: -5, bayGio: bg2() })
    dung('[8] giờ ngoài khoảng ⇒ kẹp 23:00', cd2.gio === 23 && cd2.phut === 0)
    await datLich(kho2, 'cham-soc', { batLich: false, gio: 7, phut: 0, bayGio: bg2() })
    const chungLich = { kho: kho2, layKey: keyGia, tienIch: [] as string[], bayGio: bg2, tools: [congCuGia('reorder_plan', { items: [] }), congCuGia('fanpage_list_pages', { items: [] })] }
    dung('[8] chưa tới giờ ⇒ chua-toi', await chayNhanVienAiTheoLich({}, 'THU', { ...chungLich, chay: chayGia({ goi: [], reply: tl([]) }) }) === 'chua-toi')
    dong2 = new Date('2026-12-17T00:01:00.000Z').getTime()
    let ctxLich: ToolCtx | null = null
    const r1 = await chayNhanVienAiTheoLich({}, 'THU', { ...chungLich, chay: async (p) => { ctxLich = p.ctx; return chayGia({ goi: [{ ten: 'reorder_plan' }], reply: tl([]) })(p) } })
    dung('[8] tới giờ ⇒ chạy thu-kho, lượt «lịch»', r1 === 'thu-kho:xong' && kho2._luot[0]?.kichHoat === 'lich' && kho2._luot[0]?.nguoiGiao === 'Lịch tự động', r1)
    dung('[8] lượt lịch: nguồn «theo lịch», không chi nhánh', /theo lịch/.test((ctxLich as ToolCtx | null)?.nguon || '') && (ctxLich as ToolCtx | null)?.branchId === null)
    dung('[8] chạy xong hẹn 07:00 hôm sau', (await kho2.docCaiDat()).find(c => c.ma === 'thu-kho')?.lanKe === '2026-12-18T00:00:00.000Z')
    dung('[8] gọi lại ngay ⇒ chua-toi (không chạy đúp)', await chayNhanVienAiTheoLich({}, 'THU', { ...chungLich, chay: chayGia({ goi: [], reply: tl([]) }) }) === 'chua-toi')
    dung('[8] lịch tắt (cham-soc) không bao giờ chạy', !kho2._luot.some(l => l.ma === 'cham-soc'))
    // giành nguyên tử: hai bản máy cùng giành ⇒ chỉ một
    dong2 = new Date('2026-12-18T00:00:30.000Z').getTime()
    const g1 = await kho2.gianhLichToiHan(bg2()), g2 = await kho2.gianhLichToiHan(bg2())
    dung('[8] hai bản máy giành cùng lúc ⇒ một bản được', !!g1 && g2 === null)
    // lượt lịch hỏng (chưa có key) vẫn hẹn hôm sau, không bắn lại mỗi nhịp
    dong2 = new Date('2026-12-19T00:00:30.000Z').getTime()
    await kho2.datLanKe('thu-kho', new Date('2026-12-19T00:00:00.000Z'))
    const r2 = await chayNhanVienAiTheoLich({}, 'THU', { ...chungLich, layKey: async () => ({ gemini: '', deepseek: '' }) })
    dung('[8] lịch hỏng (thiếu key) ⇒ bỏ qua có mã, vẫn hẹn hôm sau', r2 === 'thu-kho:bo-qua(503)' && (await kho2.docCaiDat()).find(c => c.ma === 'thu-kho')?.lanKe === '2026-12-20T00:00:00.000Z', r2)
    await datLich(kho2, 'thu-kho', { batLich: false, gio: 7, phut: 0, bayGio: bg2() })
    await kho2.datLanKe('thu-kho', new Date('2026-12-19T00:00:00.000Z'))
    dung('[8] tắt lịch ⇒ datLanKe không bật lại', (await kho2.docCaiDat()).find(c => c.ma === 'thu-kho')?.lanKe === null)

    // ═══ 9. Quyền xem ═══
    const dsQ = [{ congCuCanCu: ['list_customer_debts'] }, { congCuCanCu: ['tax_deadlines', 'einvoice_status'] }, { congCuCanCu: ['einvoice_status'] }]
    const q1 = locTheoQuyen(dsQ, new Set(['tax_deadlines']))
    dung('[9] mục có căn cứ từ công cụ bị chặn ⇒ ẩn + đếm', q1.thay.length === 2 && q1.an === 1)
    dung('[9] không chặn gì ⇒ giữ nguyên', locTheoQuyen(dsQ, new Set()).an === 0)
    const luotQ = l1
    const anQ = anTrichTheoQuyen(luotQ, new Set(['list_customer_debts']))
    const cq = anQ.congCu.find(c => c.ten === 'list_customer_debts')
    dung('[9] nhật ký: ẩn trích + tham số của công cụ bị chặn', !!cq && cq.trich === undefined && cq.thamSo === undefined && cq.anDoQuyen === true && anQ.congCu.find(c => c.ten === 'data_health_check')?.trich !== undefined)
    dung('[9] lượt đã đọc công cụ bị chặn ⇒ ẩn tóm tắt / trả lời gốc / tiêu đề mục loại', anQ.tomTat === null && anQ.traLoiGoc === null && anQ.anTomTatDoQuyen === true
        && anQ.loaiBo.every(x => x.tieuDe === '(ẩn do quyền)') && anQ.loaiBo.length === luotQ.loaiBo.length && luotQ.tomTat !== null)
    const anQ2 = anTrichTheoQuyen(luotQ, new Set(['cash_forecast']))   // công cụ bị chặn nhưng lượt đọc HỎNG ⇒ không có số của nó
    dung('[9] công cụ bị chặn mà lượt đọc hỏng ⇒ giữ tóm tắt', anQ2.tomTat === luotQ.tomTat && !anQ2.anTomTatDoQuyen)
    dung('[9] không chặn gì ⇒ nhật ký nguyên vẹn', anTrichTheoQuyen(luotQ, new Set()) === luotQ)

    // lời giao việc
    const lg = loiGiaoViec(keToan, { bayGio: T0, storeCode: 'THU', dangMo: [], boQua: [] })
    dung('[9] lời giao việc có giờ VN + «(không có)» khi trống', /giờ Việt Nam/.test(lg) && (lg.match(/\(không có\)/g) || []).length === 2)

    // ═══ 10. SQL (prisma giả) ═══
    const cau: { sql: string; ts: any[] }[] = []
    let bangCo = false
    const pGia: any = {
        __schema: 'store_thu_sql',
        $executeRawUnsafe: async (sql: string, ...ts: any[]) => { cau.push({ sql, ts }); if (/CREATE TABLE/.test(sql)) bangCo = true; return 1 },
        $queryRawUnsafe: async (sql: string, ...ts: any[]) => {
            cau.push({ sql, ts })
            if (/to_regclass/.test(sql)) return [{ a: bangCo, b: bangCo, c: bangCo }]
            return []
        },
    }
    dung('[10] cron: chưa có bảng ⇒ chua-dung, KHÔNG tạo bảng', await chayNhanVienAiTheoLich(pGia, 'THU', { layKey: keyGia }) === 'chua-dung' && !cau.some(c => /CREATE/.test(c.sql)))
    dung('[10] coBangNhanVienAi đọc to_regclass', (await coBangNhanVienAi(pGia)) === false)
    const ks = khoSql(pGia)
    const dx: DeXuatAi = {
        id: 'd1', ma: 'ke-toan', khoa: 'k', loai: 'yeu_cau', mucDo: 'cao', chuDe: 'c', doiTuong: 'CHUNG', tieuDe: 't', noiDung: 'n', hanhDong: 'h',
        lienKet: null, bangChung: [{ congCu: 'x', trich: 'y' }], congCuCanCu: ['x'], soChuaKhop: [], trangThai: 'moi', ghiChu: null, lyDoMoLai: null,
        nguoiXuLy: null, xuLyLuc: null, luotDauId: 'l', luotCuoiId: 'l', thayLanDau: T0.toISOString(), thayLanCuoi: T0.toISOString(), soLanThay: 1,
        capNhatLuc: T0.toISOString(),
    }
    await ks.themDeXuat(dx)
    const soDDL = cau.filter(c => /CREATE (TABLE|UNIQUE INDEX|INDEX)/.test(c.sql)).length
    await ks.suaDeXuat('d1', { trangThai: 'xong', xuLyLuc: T0.toISOString(), ghiChu: 'g', bangChung: [] })
    await ks.docDeXuat({ trangThai: ['moi', 'dang_lam'], ma: 'ke-toan' })
    await ks.moLuot({ id: 'l1', ma: 'ke-toan', kichHoat: 'tay', nguoiGiao: null, nguoiGiaoId: null, batDau: T0 })
    await ks.dongLuot('l1', { trangThai: 'xong', congCu: [], soMoi: 1 }, T0)
    await ks.luuCaiDat({ ma: 'thu-kho', batLich: true, gio: 7, phut: 0, lanKe: T0, capNhatBoi: null })
    dung('[10] tạo bảng một lần / schema', cau.filter(c => /CREATE (TABLE|UNIQUE INDEX|INDEX)/.test(c.sql)).length === soDDL && soDDL === 7, String(soDDL))
    const thuong = cau.filter(c => !/CREATE|to_regclass/.test(c.sql))
    const lech = thuong.filter(c => {
        const ph = [...c.sql.matchAll(/\$(\d+)/g)].map(m => Number(m[1]))
        return (ph.length ? Math.max(...ph) : 0) !== c.ts.length
    })
    dung('[10] mọi câu: số tham số = số chỗ $n', !lech.length, lech.map(c => c.sql.slice(0, 60)).join(' | '))
    const them = thuong.find(c => /INSERT INTO "NhanVienAiDeXuat"/.test(c.sql))!
    dung('[10] INSERT đề xuất: cột thời gian ép ::timestamptz, JSON thành chuỗi', (them.sql.match(/::timestamptz/g) || []).length === 4 && them.ts.includes(JSON.stringify([{ congCu: 'x', trich: 'y' }])))
    const sua = thuong.find(c => /UPDATE "NhanVienAiDeXuat"/.test(c.sql))!
    dung('[10] UPDATE đề xuất: chỉ cột khai, thời gian ép kiểu', /"xuLyLuc" = \$3::timestamptz/.test(sua.sql) && !/"id" =.*"id" =/.test(sua.sql) && sua.ts[0] === 'd1')
    dung('[10] cron có bảng ⇒ coBangNhanVienAi true', (await coBangNhanVienAi(pGia)) === true)

    console.log(loi ? `\n✗ ${loi} ca HỎNG` : '\n✓ Nhân viên AI: mọi ca đều đúng')
    process.exit(loi ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
