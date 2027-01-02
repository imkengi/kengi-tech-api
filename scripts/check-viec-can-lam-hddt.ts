/**
 * Kiểm HAI VIỆC HOÁ ĐƠN ĐIỆN TỬ của «Việc cần làm» — npx tsx scripts/check-viec-can-lam-hddt.ts
 *
 * Lỗi đã xác nhận 01/12/2026: `hddt-cho-xuat` / `hddt-loi` đếm Transaction.vatStatus 'pending' / 'queued' / 'processing' /
 * 'error' / 'failed' — giá trị code CHƯA TỪNG ghi ⇒ hai việc không bao giờ hiện (trang Việc Cần Làm, tool MCP `viec_can_lam`),
 * trong khi sơ đồ quy trình cùng lúc đếm được hàng trăm phiếu chờ xuất và có phiếu xuất lỗi. Từ 04/12/2026 hai nơi gọi CHUNG
 * lib/demHoaDonDienTu.
 *
 * Bộ kiểm canh:
 *   1. PHẢI KÊU khi hàng đợi có phiếu / có phiếu xuất lỗi chưa xuất lại — đúng số, đúng cửa sổ (mốc bật tự xuất, không có
 *      mốc thì 30 ngày), đúng nhóm / mức / trang.
 *   2. PHẢI IM khi cửa hàng chưa cấu hình HĐĐT (không việc, không «không đọc được», không chạm bảng chưa có), khi hàng đợi
 *      trống, khi lần lỗi đã xuất lại được / quá 30 ngày / phiếu đã huỷ / hoá đơn không gắn phiếu.
 *   3. ĐỌC HỎNG ≠ 0 — dò bảng, đọc cấu hình, đọc hàng đợi, đọc hoá đơn hỏng ⇒ tên phép đo vào khongDocDuoc.
 *   4. MỘT NGUỒN với sơ đồ /workflow — cùng dữ liệu thì số của việc = số của khâu, và việc không lặp ở «Việc khác đang chờ».
 *   5. DANH SÁCH PHIẾU (09/12/2026): ≤ 20 phiếu cũ nhất trước, bấm mở đúng phiếu; hàng đợi đọc ĐÚNG cửa sổ của con số; lý
 *      do lỗi là lần GẦN NHẤT có ghi, cùng bộ lọc chi nhánh; ngày in theo giờ VN; câu danh sách / lý do hỏng thì việc vẫn
 *      hiện đủ số (chỉ thiếu ví dụ) và nói «không đọc được»; sơ đồ /workflow không tốn thêm câu hỏi nào.
 * Prisma giả, dữ liệu bịa hoàn toàn. Mốc thời gian tính theo đồng hồ thật (tinhViecCanLam tự lấy `new Date()`).
 */
import { tinhViecCanLam, type ViecCanLam } from '../src/lib/viecCanLam'
import { tinhSoDoQuyTrinh, kySoDo } from '../src/lib/soDoQuyTrinh'
import { phepDemHangDoiHoaDon } from '../src/lib/demHoaDonDienTu'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe)}` : ''}`) }
}

const MOT_NGAY = 86_400_000
const BAY_GIO = Date.now()
const truoc = (ngay: number) => new Date(BAY_GIO - ngay * MOT_NGAY)
/** 17:30 UTC 01/11 = 00:30 sáng 02/11 giờ Việt Nam — in theo ngày UTC là lệch một ngày */
const MOC_TU_XUAT = '2026-11-01T17:30:00.000Z'
const TEN_CHO = 'Hàng đợi hoá đơn điện tử'
const TEN_LOI = 'Hoá đơn điện tử lỗi'
const TEN_DS_CHO = 'Danh sách phiếu chờ xuất hoá đơn'
const TEN_LY_DO = 'Lý do xuất hoá đơn lỗi'
/** Ngày Việt Nam (UTC+7, không đổi giờ mùa) của một mốc — dd/mm/yyyy; viết thẳng ở đây để không mượn hàm đang bị kiểm */
const ngayVNTest = (d: Date, coNam = true) => {
    const [y, m, n] = new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10).split('-')
    return coNam ? `${n}/${m}/${y}` : `${n}/${m}`
}
/** 17:30 UTC của ngày `d` = 00:30 sáng HÔM SAU giờ VN — mốc bẫy cho code in ngày theo UTC / giờ máy */
const luc1730UTC = (d: Date) => { const x = new Date(d); x.setUTCHours(17, 30, 0, 0); return x }

/* ─── Prisma giả ───────────────────────────────────────────────────────────── */
const soSanh = (a: any) => (a instanceof Date ? a.getTime() : a)
function khopGiaTri(v: any, dk: any): boolean {
    if (dk === null || typeof dk !== 'object' || dk instanceof Date) return soSanh(v ?? null) === soSanh(dk)
    return Object.entries(dk).every(([toan, x]: [string, any]) => {
        if (toan === 'in') return x.map(soSanh).includes(soSanh(v))
        if (toan === 'notIn') return !x.map(soSanh).includes(soSanh(v))
        if (toan === 'not') return x === null ? v !== null && v !== undefined : soSanh(v) !== soSanh(x)
        if (toan === 'equals') return soSanh(v) === soSanh(x)
        if (v === null || v === undefined) return false
        if (toan === 'gte') return soSanh(v) >= soSanh(x)
        if (toan === 'lte') return soSanh(v) <= soSanh(x)
        if (toan === 'gt') return soSanh(v) > soSanh(x)
        if (toan === 'lt') return soSanh(v) < soSanh(x)
        throw new Error(`prisma giả chưa biết toán tử ${toan}`)
    })
}
function khop(dong: any, where: any): boolean {
    if (!where) return true
    return Object.entries(where).every(([k, dk]: [string, any]) => {
        if (k === 'OR') return dk.some((w: any) => khop(dong, w))
        if (k === 'AND') return dk.every((w: any) => khop(dong, w))
        return khopGiaTri(dong[k], dk)
    })
}
/** Chỉ trả đúng các cột được `select` — prisma giả trả thừa cột là để lọt code đọc cột không xin (memory kiem-lai-don-san). */
const chon = (d: any, select?: Record<string, any>) => (select ? Object.fromEntries(Object.keys(select).filter(k => select[k]).map(k => [k, d[k]])) : d)

/** Hai bảng HĐĐT TẠO LƯỜI (routes/einvoice ensureEInvoiceTablesFor): chưa có thì mọi lời gọi model đều NÉM như Postgres thật. */
const BANG_LUOI: Record<string, string> = { eInvoice: 'EInvoice', eInvoiceConfig: 'EInvoiceConfig' }

interface TuyChon {
    bang?: Record<string, any[]>
    /** bảng tạo lười đang có trong schema cửa hàng — mặc định có cả hai */
    coBang?: string[]
    /** dòng tổng của câu hàng đợi (routes/einvoice invoiceQueueStats) */
    hangDoi?: { n?: any; amount?: number; returns?: number }
    /** các phiếu câu DANH SÁCH hàng đợi (routes/einvoice findInvoiceQueue) trả về — prisma giả lọc cửa sổ, xếp, cắt LIMIT như Postgres */
    dsHangDoi?: any[]
    /** tên model ném lỗi; 'do' = câu dò to_regclass hỏng; 'hangDoi' = câu tổng hàng đợi hỏng; 'dsHangDoi' = câu danh sách hàng
     *  đợi hỏng; 'lyDo' = câu đọc lý do lỗi (eInvoice.findMany xin cột errorMessage) hỏng */
    hong?: string[]
}
function giaPrisma(o: TuyChon = {}) {
    const goi: string[] = []
    /** mọi lời findMany kèm tham số — để soi bộ lọc / cột xin của từng câu */
    const tim: { ten: string; a: any }[] = []
    const raw: { sql: string; params: any[] }[] = []
    const coBang = o.coBang ?? ['EInvoice', 'EInvoiceConfig']
    const ds = (ten: string): any[] => {
        goi.push(ten)
        if (o.hong?.includes(ten)) throw new Error(`đọc ${ten} hỏng`)
        if (BANG_LUOI[ten] && !coBang.includes(BANG_LUOI[ten])) throw new Error(`relation "${BANG_LUOI[ten]}" does not exist`)
        return o.bang?.[ten] ?? []
    }
    const model = (ten: string) => ({
        count: async (a: any = {}) => ds(ten).filter(d => khop(d, a.where)).length,
        findFirst: async (a: any = {}) => { const d = ds(ten).find(x => khop(x, a.where)); return d ? chon(d, a.select) : null },
        findMany: async (a: any = {}) => {
            tim.push({ ten, a })
            if (ten === 'eInvoice' && a.select?.errorMessage && o.hong?.includes('lyDo')) throw new Error('canceling statement due to statement timeout')
            let kq = ds(ten).filter(d => khop(d, a.where))
            const xep = Array.isArray(a.orderBy) ? a.orderBy[0] : a.orderBy
            if (xep) {
                const [k, chieu] = Object.entries(xep)[0] as [string, string]
                kq = [...kq].sort((x, y) => (soSanh(x[k]) > soSanh(y[k]) ? 1 : soSanh(x[k]) < soSanh(y[k]) ? -1 : 0) * (chieu === 'desc' ? -1 : 1))
            }
            if (typeof a.take === 'number') kq = kq.slice(0, a.take)
            return kq.map(d => chon(d, a.select))
        },
        groupBy: async () => { ds(ten); return [] },
        aggregate: async () => { ds(ten); return { _sum: {}, _count: { _all: 0 }, _min: {}, _max: {} } },
    })
    const goc: Record<string, any> = {
        $queryRawUnsafe: async (sql: string, ...params: any[]) => {
            raw.push({ sql, params })
            const bangDo = /to_regclass\('"(\w+)"'\)/.exec(sql)
            if (bangDo) {
                if (o.hong?.includes('do')) throw new Error('dò bảng hỏng')
                return [{ co: coBang.includes(bangDo[1]) }]
            }
            if (laCauTongHangDoi(sql)) {
                if (o.hong?.includes('hangDoi')) throw new Error('relation "OnlineOrder" does not exist')
                return [o.hangDoi ?? { n: 0, amount: 0, returns: 0 }]
            }
            if (laCauDsHangDoi(sql)) {
                if (o.hong?.includes('dsHangDoi')) throw new Error('canceling statement due to statement timeout')
                // như Postgres: lọc COALESCE(deliveredAt, orderDate) trong [$2, $3], xếp cũ trước, cắt LIMIT
                const moc = (r: any) => new Date(r.deliveredAt ?? r.orderDate).getTime()
                const tu = soSanh(params[1]), den = soSanh(params[2])
                const lim = Number(/LIMIT\s+(\d+)/i.exec(sql)?.[1])
                return (o.dsHangDoi ?? []).filter(r => moc(r) >= tu && moc(r) <= den).sort((x, y) => moc(x) - moc(y)).slice(0, lim)
            }
            return []
        },
        $queryRaw: async () => [],
    }
    const sp = new Proxy(goc, { get: (t, ten) => (typeof ten !== 'string' ? undefined : ten in t ? t[ten] : ten.startsWith('$') || ten === 'then' ? undefined : model(ten)) })
    return { sp: sp as any, goi, raw, tim }
}
/** Câu TỔNG của hàng đợi (dòng n / amount / returns) — hai câu còn lại của invoiceQueueStats có GROUP BY */
const laCauTongHangDoi = (sql: string) => sql.includes('FROM "Transaction" t') && /AS returns/.test(sql) && !/GROUP BY/i.test(sql)
/** Câu DANH SÁCH của hàng đợi (findInvoiceQueue: từng phiếu, có LIMIT) */
const laCauDsHangDoi = (sql: string) => sql.includes('FROM "Transaction" t') && /"hasBuyerInfo"/.test(sql) && /LIMIT\s+\d+/i.test(sql)
/** Câu đọc lý do lỗi = eInvoice.findMany xin cột errorMessage */
const cauLyDo = (tim: { ten: string; a: any }[]) => tim.filter(x => x.ten === 'eInvoice' && x.a.select?.errorMessage)

const cauHinh = (extra: any = { autoIssueOnDelivery: true, autoIssueSince: MOC_TU_XUAT }, x: any = {}) =>
    ({ id: 'cfg1', active: true, provider: 'gia', extra: JSON.stringify(extra), ...x })

async function chay(o: TuyChon, opts?: { branchFilter?: any }) {
    const g = giaPrisma(o)
    const kq = await tinhViecCanLam(g.sp, opts)
    const cho: ViecCanLam | undefined = kq.items.find(i => i.ma === 'hddt-cho-xuat')
    const loi: ViecCanLam | undefined = kq.items.find(i => i.ma === 'hddt-loi')
    const cauHangDoi = g.raw.find(r => laCauTongHangDoi(r.sql))
    const cauDsHangDoi = g.raw.filter(r => laCauDsHangDoi(r.sql))
    return { kq, g, cho, loi, cauHangDoi, cauDsHangDoi }
}
/** Không phép đo hoá đơn nào (con số lẫn danh sách) rơi vào «không đọc được» */
const im = (kq: { khongDocDuoc: string[] }) => ![TEN_CHO, TEN_LOI, TEN_DS_CHO, TEN_LY_DO].some(t => kq.khongDocDuoc.includes(t))

/* Hoá đơn + phiếu bán dùng cho phần xuất lỗi: mỗi dòng một lý do được / không được tính */
const hd = (x: any = {}) => ({ id: 'e' + Math.random().toString(36).slice(2), status: 'SENT', transactionId: 't1', createdAt: truoc(1), branchId: 'b1', ...x })
const phieu = (id: string, status = 'completed', branchId = 'b1') => ({ id, status, branchId, channel: 'online', createdAt: truoc(5), transactionDate: null })
const BANG_LOI = {
    eInvoiceConfig: [cauHinh()],
    transaction: [phieu('t1'), phieu('t2'), phieu('t3'), phieu('t4', 'voided'), phieu('t5'), phieu('t6', 'partial', 'b2')],
    eInvoice: [
        hd({ transactionId: 't1', status: 'ERROR', createdAt: truoc(2) }), hd({ transactionId: 't1', status: 'SENT' }),   // lỗi rồi xuất lại được
        hd({ transactionId: 't2', status: 'ERROR', createdAt: truoc(3) }), hd({ transactionId: 't2', status: 'ERROR' }),  // lỗi hai lần ⇒ MỘT phiếu
        hd({ transactionId: 't3', status: 'ERROR', createdAt: truoc(40) }),                                              // lỗi quá 30 ngày ⇒ không soi
        hd({ transactionId: 't4', status: 'ERROR' }),                                                                     // phiếu đã huỷ ⇒ hết cần hoá đơn
        hd({ transactionId: null, status: 'ERROR' }),                                                                     // hoá đơn lập tay, không gắn phiếu
        hd({ transactionId: 't5', status: 'ERROR', createdAt: truoc(2) }), hd({ transactionId: 't5', status: 'REPLACED' }),// đã có tờ (sau bị thay thế)
        hd({ transactionId: 't6', status: 'ERROR', branchId: 'b2' }),                                                     // bán chịu, chi nhánh b2 ⇒ vẫn cần HĐ
    ],
}

async function main() {
    console.log('\n▶ «Việc cần làm» — hai việc hoá đơn điện tử\n')

    /* 1 — hàng đợi: PHẢI KÊU */
    {
        const { kq, cho, cauHangDoi } = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 7, amount: 1_234_000, returns: 2 } })
        ok('1a. Hàng đợi có 7 phiếu ⇒ việc hddt-cho-xuat: 7 phiếu, 1.234.000đ, nhóm thuế, mức cảnh báo, mở /dashboard-einvoice',
            cho?.soLuong === 7 && cho.soTien === 1_234_000 && cho.nhom === 'thue' && cho.mucDo === 'canhBao' && cho.duongDan === '/dashboard-einvoice'
            && /^7 phiếu đã giao chưa có hoá đơn/.test(cho.tieuDe), cho)
        ok('1b. Cửa sổ hàng đợi = từ MỐC BẬT TỰ XUẤT tới bây giờ (y như trang HĐĐT › Hàng đợi)',
            !!cauHangDoi && +cauHangDoi.params[1] === Date.parse(MOC_TU_XUAT) && Math.abs(+cauHangDoi.params[2] - Date.now()) < 60_000, cauHangDoi?.params.slice(1, 3))
        ok('1c. Ngày mốc in theo NGÀY VIỆT NAM (17:30 UTC 01/11 = 02/11 giờ VN)', /giao từ 02\/11\/2026/.test(cho?.chiTiet || ''), cho?.chiTiet)
        ok('1d. Tự xuất đang bật ⇒ câu nói lượt 20:30; có 2 phiếu đang trả hàng ⇒ nói rõ chúng không tự xuất',
            /20:30/.test(cho?.chiTiet || '') && /2 phiếu đang có trả hàng — không tự xuất/.test(cho?.chiTiet || ''), cho?.chiTiet)
        ok('1e. …và không có gì «không đọc được»', im(kq), kq.khongDocDuoc)

        const tat = await chay({ bang: { eInvoiceConfig: [cauHinh({})] }, hangDoi: { n: 3, amount: 450_000, returns: 0 } })
        ok('1f. Chưa có mốc bật tự xuất ⇒ cửa sổ 30 ngày gần nhất; câu nói tự xuất đang TẮT; không có phiếu trả hàng thì không nhắc',
            tat.cho?.soLuong === 3 && !!tat.cauHangDoi && Math.abs(+tat.cauHangDoi.params[1] - (Date.now() - 30 * MOT_NGAY)) < 60_000
            && /TẮT/.test(tat.cho.chiTiet) && !/trả hàng/.test(tat.cho.chiTiet), [tat.cho, tat.cauHangDoi?.params.slice(1, 3)])
        const coMocTat = await chay({ bang: { eInvoiceConfig: [cauHinh({ autoIssueOnDelivery: false, autoIssueSince: MOC_TU_XUAT })] }, hangDoi: { n: 2, amount: 0, returns: 0 } })
        ok('1g. Có mốc nhưng đã TẮT tự xuất ⇒ cửa sổ vẫn từ mốc (như trang Hàng đợi) nhưng câu KHÔNG hứa lượt 20:30 sẽ xuất (lượt đêm chỉ xuất phiếu khách yêu cầu HĐ)',
            !!coMocTat.cauHangDoi && +coMocTat.cauHangDoi.params[1] === Date.parse(MOC_TU_XUAT) && /TẮT/.test(coMocTat.cho?.chiTiet || '') && !/20:30 sẽ xuất/.test(coMocTat.cho?.chiTiet || ''), coMocTat.cho?.chiTiet)
        const chuaActive = await chay({ bang: { eInvoiceConfig: [cauHinh(undefined, { active: false })] }, hangDoi: { n: 1, amount: 0, returns: 0 } })
        ok('1h. Cấu hình chưa đánh dấu active vẫn là cửa hàng đã cấu hình (getActiveConfig rơi về dòng đầu — lượt đêm cũng chạy cho cửa hàng này)', chuaActive.cho?.soLuong === 1, chuaActive.cho)
    }

    /* 2 — hàng đợi: PHẢI IM */
    {
        const chuaBang = await chay({ coBang: [], hangDoi: { n: 5, amount: 0, returns: 0 } })
        ok('2a. Cửa hàng CHƯA TỪNG cấu hình HĐĐT (chưa có bảng) ⇒ không việc nào, không «không đọc được», không đọc bảng chưa có, không chạy câu hàng đợi',
            !chuaBang.cho && !chuaBang.loi && im(chuaBang.kq) && !chuaBang.g.goi.includes('eInvoiceConfig') && !chuaBang.g.goi.includes('eInvoice') && !chuaBang.cauHangDoi,
            { khongDocDuoc: chuaBang.kq.khongDocDuoc, goi: chuaBang.g.goi.filter(t => BANG_LUOI[t]) })
        const bangRong = await chay({ hangDoi: { n: 5, amount: 0, returns: 0 } })
        ok('2b. Có bảng nhưng chưa có dòng cấu hình ⇒ cũng im (không phải 0, không phải lỗi), không chạy câu hàng đợi', !bangRong.cho && im(bangRong.kq) && !bangRong.cauHangDoi)
        const trong = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 0, amount: 0, returns: 0 } })
        ok('2c. Đã cấu hình, hàng đợi trống ⇒ không có việc', !trong.cho && im(trong.kq) && !!trong.cauHangDoi)
        const vatCu = await chay({ bang: { eInvoiceConfig: [cauHinh()], transaction: ['pending', 'queued', 'processing', 'error', 'failed'].map((v, i) => ({ ...phieu('v' + i), vatStatus: v })) } })
        ok('2d. Phiếu mang vatStatus kiểu cũ (pending/queued/error…) KHÔNG đẻ ra việc — nguồn là hàng đợi + bảng hoá đơn, không phải cột này',
            !vatCu.cho && !vatCu.loi, vatCu.kq.items.filter(i => i.nhom === 'thue'))
    }

    /* 3 — hàng đợi: ĐỌC HỎNG ≠ 0 */
    {
        const a = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 4, amount: 0, returns: 0 }, hong: ['eInvoiceConfig'] })
        ok('3a. Đọc cấu hình hỏng ⇒ «không đọc được» — KHÔNG coi là "chưa cấu hình" rồi im', a.kq.khongDocDuoc.includes(TEN_CHO) && !a.cho, a.kq.khongDocDuoc)
        const b = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hong: ['hangDoi'] })
        ok('3b. Câu hàng đợi hỏng ⇒ «không đọc được»', b.kq.khongDocDuoc.includes(TEN_CHO) && !b.cho, b.kq.khongDocDuoc)
        const c = await chay({ bang: BANG_LOI, hangDoi: { n: 4, amount: 0, returns: 0 }, hong: ['do'] })
        ok('3c. Câu dò bảng hỏng ⇒ CẢ HAI phép đo «không đọc được» (không đoán là chưa có bảng)', c.kq.khongDocDuoc.includes(TEN_CHO) && c.kq.khongDocDuoc.includes(TEN_LOI) && !c.cho && !c.loi, c.kq.khongDocDuoc)
        const d = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { amount: 0, returns: 0 } })
        ok('3d. Hàng đợi trả dòng không có số ⇒ «không đọc được», không đổi thành 0', d.kq.khongDocDuoc.includes(TEN_CHO) && !d.cho, d.kq.khongDocDuoc)
    }

    /* 4 — xuất lỗi chưa xuất lại */
    {
        const a = await chay({ bang: BANG_LOI })
        ok('4a. Xuất lỗi chưa xuất lại = 2 phiếu (t2 lỗi hai lần đếm một, t6 bán chịu vẫn cần HĐ) ⇒ việc hddt-loi GẤP, nhóm thuế, mở /dashboard-einvoice',
            a.loi?.soLuong === 2 && a.loi.mucDo === 'khan' && a.loi.nhom === 'thue' && a.loi.duongDan === '/dashboard-einvoice' && /^2 phiếu xuất hoá đơn LỖI/.test(a.loi.tieuDe), a.loi)
        ok('4b. …lỗi đã xuất lại được, lỗi quá 30 ngày, phiếu đã huỷ, HĐ không gắn phiếu, phiếu đã có tờ REPLACED đều KHÔNG tính; không có gì «không đọc được»',
            a.loi?.soLuong === 2 && im(a.kq) && !/Mới soi/.test(a.loi.chiTiet), a.kq.khongDocDuoc)
        const cn = await chay({ bang: BANG_LOI }, { branchFilter: { branchId: 'b1' } })
        ok('4c. Nhân viên chi nhánh b1 chỉ thấy lần lỗi của chi nhánh mình (cùng bộ lọc với khâu trên sơ đồ) ⇒ 1', cn.loi?.soLuong === 1, cn.loi)
        const sach = await chay({ bang: { ...BANG_LOI, eInvoice: BANG_LOI.eInvoice.filter(e => e.status !== 'ERROR') } })
        ok('4d. …im: không có lần xuất lỗi nào ⇒ không có việc', !sach.loi && im(sach.kq))
        const xuatLai = await chay({ bang: { ...BANG_LOI, eInvoice: [hd({ transactionId: 't2', status: 'ERROR', createdAt: truoc(2) }), hd({ transactionId: 't2', status: 'SENT' })] } })
        ok('4e. …im: lỗi rồi xuất lại được ⇒ không có việc', !xuatLai.loi && im(xuatLai.kq))
        const hongDoc = await chay({ bang: BANG_LOI, hong: ['eInvoice'] })
        ok('4f. Đọc bảng hoá đơn hỏng ⇒ «không đọc được», không ra "không có lỗi"', hongDoc.kq.khongDocDuoc.includes(TEN_LOI) && !hongDoc.loi, hongDoc.kq.khongDocDuoc)
        const chuaBangHd = await chay({ coBang: ['EInvoiceConfig'], bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 1, amount: 0, returns: 0 } })
        ok('4g. Chưa có bảng hoá đơn ⇒ không có việc lỗi, không «không đọc được», KHÔNG chạm bảng chưa có (đỡ rác log Prisma); việc chờ xuất vẫn kêu',
            !chuaBangHd.loi && im(chuaBangHd.kq) && !chuaBangHd.g.goi.includes('eInvoice') && chuaBangHd.cho?.soLuong === 1, { goi: chuaBangHd.g.goi.filter(t => BANG_LUOI[t]), kdd: chuaBangHd.kq.khongDocDuoc })
        const nhieu = await chay({ bang: {
            transaction: Array.from({ length: 2000 }, (_, i) => phieu('x' + i)),
            eInvoice: Array.from({ length: 2000 }, (_, i) => hd({ transactionId: 'x' + i, status: 'ERROR' })),
        } })
        ok('4h. Chạm trần 2.000 lần lỗi ⇒ câu chữ nói rõ số thật có thể nhiều hơn', nhieu.loi?.soLuong === 2000 && /Mới soi 2\.000 lần/.test(nhieu.loi.chiTiet), nhieu.loi?.chiTiet)
    }

    /* 5 — MỘT nguồn với sơ đồ quy trình /workflow */
    {
        const ky = kySoDo({})
        const g = giaPrisma({ bang: BANG_LOI, hangDoi: { n: 7, amount: 0, returns: 0 } })
        const viec = await tinhViecCanLam(g.sp)
        const sd = await tinhSoDoQuyTrinh(g.sp, { tu: ky.tu, den: ky.den, viec, hangDoiHoaDon: await phepDemHangDoiHoaDon(g.sp) })
        const khau = sd.quyTrinh.find(q => q.khoa === 'hoaDon')?.khau ?? []
        const kCho = khau.find(k => k.khoa === 'hd-cho-xuat'), kLoi = khau.find(k => k.khoa === 'hd-loi')
        const vCho = viec.items.find(i => i.ma === 'hddt-cho-xuat'), vLoi = viec.items.find(i => i.ma === 'hddt-loi')
        ok('5a. Cùng dữ liệu ⇒ số của việc = số của khâu trên sơ đồ (chờ xuất 7, xuất lỗi 2)',
            kCho?.so === 7 && vCho?.soLuong === 7 && kLoi?.so === 2 && vLoi?.soLuong === 2, { kCho: kCho?.so, vCho: vCho?.soLuong, kLoi: kLoi?.so, vLoi: vLoi?.soLuong })
        ok('5b. Hai việc đã có khâu ⇒ KHÔNG lặp lại ở «Việc khác đang chờ»', !sd.viecKhac.some(v => v.ma.startsWith('hddt-')), sd.viecKhac)
        const g2 = giaPrisma({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 4, amount: 0, returns: 0 } })
        const viec2 = await tinhViecCanLam(g2.sp)
        const sd2 = await tinhSoDoQuyTrinh(g2.sp, { tu: ky.tu, den: ky.den, viec: viec2, hangDoiHoaDon: await phepDemHangDoiHoaDon(g2.sp) })
        ok('5c. Có cấu hình + phiếu chờ xuất nhưng chưa có tờ hoá đơn nào (sơ đồ không vẽ khâu) ⇒ việc nằm ở «Việc khác đang chờ», không mất',
            sd2.viecKhac.some(v => v.ma === 'hddt-cho-xuat'), sd2.viecKhac)
    }

    /* 6 — DANH SÁCH PHIẾU của việc chờ xuất */
    {
        const Q1_GIAO = new Date(MOC_TU_XUAT)      // đúng mốc bật tự xuất (biên, vẫn trong cửa sổ) = 02/11/2026 giờ VN
        const Q3_GIAO = luc1730UTC(truoc(3))       // in theo UTC / giờ máy là lệch một ngày
        const DS = [
            { id: 'q2', receiptNumber: 'ONLINE-Q2', total: 120_000, deliveredAt: new Date('2026-11-15T03:00:00Z'), platform: 'TIKTOK', hasReturn: true, hasBuyerInfo: false },
            { id: 'q 3/x', receiptNumber: 'ONLINE-Q3', total: 0, deliveredAt: Q3_GIAO, platform: '', hasReturn: false, hasBuyerInfo: false },
            { id: 'q1', receiptNumber: 'ONLINE-Q1', total: 350_000, deliveredAt: Q1_GIAO, platform: 'shopee', hasReturn: false, hasBuyerInfo: true },
            { id: 'q0', receiptNumber: 'ONLINE-Q0', total: 1, deliveredAt: new Date('2026-10-01T00:00:00Z'), platform: 'shopee', hasReturn: false, hasBuyerInfo: false }, // giao TRƯỚC mốc
        ]
        const a = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 57, amount: 12_345_000, returns: 4 }, dsHangDoi: DS })
        const ds = a.cho?.danhSach ?? []
        ok('6a. Việc chờ xuất kèm danh sách phiếu CŨ NHẤT trước (giao sớm nhất); con số vẫn là của hàng đợi (57)',
            ds.map(d => d.ma).join(',') === 'ONLINE-Q1,ONLINE-Q2,ONLINE-Q3' && a.cho?.soLuong === 57, ds.map(d => d.ma))
        ok('6b. Mỗi dòng: ngày giao theo GIỜ VN · tiền · sàn · cờ «đang trả hàng» / «khách đã gửi thông tin xuất HĐ»; thiếu sàn thì bỏ, không in rỗng',
            ds[0]?.moTa === 'giao 02/11/2026 · 350.000đ · Shopee · khách đã gửi thông tin xuất HĐ'
            && ds[1]?.moTa === 'giao 15/11/2026 · 120.000đ · TikTok · đang trả hàng — không tự xuất'
            && ds[2]?.moTa === `giao ${ngayVNTest(Q3_GIAO)} · 0đ`, ds.map(d => d.moTa))
        ok('6c. Bấm dòng mở ĐÚNG phiếu ở trang Giao dịch (?id=, mã hoá URL)',
            ds[0]?.duongDan === '/dashboard-transactions?id=q1' && ds[2]?.duongDan === '/dashboard-transactions?id=q%203%2Fx', ds.map(d => d.duongDan))
        const tong = a.cauHangDoi, cauDs = a.cauDsHangDoi[0]
        ok('6d. Câu danh sách đọc ĐÚNG cửa sổ của con số (cùng từ / tới), xếp giao sớm trước, LIMIT 20 ⇒ phiếu giao trước mốc không lọt vào',
            a.cauDsHangDoi.length === 1 && !!tong && soSanh(cauDs.params[1]) === soSanh(tong.params[1]) && soSanh(cauDs.params[2]) === soSanh(tong.params[2])
            && /ORDER BY COALESCE\(o\."deliveredAt", o\."createdAt"\) ASC/.test(cauDs.sql) && /LIMIT 20\b/.test(cauDs.sql) && !ds.some(d => d.ma === 'ONLINE-Q0'),
            { tong: tong?.params?.slice(1, 3), ds: cauDs?.params?.slice(1, 3) })
        ok('6e. …không có gì «không đọc được»', im(a.kq), a.kq.khongDocDuoc)
        const nhieu = await chay({
            bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 25, amount: 0, returns: 0 },
            dsHangDoi: Array.from({ length: 25 }, (_, i) => ({ id: 'n' + i, receiptNumber: 'ONLINE-N' + String(i).padStart(2, '0'), total: 1000, deliveredAt: new Date(Date.parse('2026-11-10T00:00:00Z') + i * 3600_000), platform: 'shopee', hasReturn: false, hasBuyerInfo: false })),
        })
        const dsN = nhieu.cho?.danhSach ?? []
        ok('6f. 25 phiếu chờ ⇒ chỉ 20 ví dụ (20 phiếu cũ nhất), con số vẫn 25',
            dsN.length === 20 && dsN[0]?.ma === 'ONLINE-N00' && dsN[19]?.ma === 'ONLINE-N19' && nhieu.cho?.soLuong === 25, dsN.length)
        const hongDs = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 5, amount: 10, returns: 0 }, dsHangDoi: DS, hong: ['dsHangDoi'] })
        ok('6g. Câu danh sách hỏng ⇒ việc VẪN hiện đủ 5 phiếu (chỉ thiếu ví dụ); «không đọc được» ghi tên câu danh sách — không ghi oan con số',
            hongDs.cho?.soLuong === 5 && !hongDs.cho.danhSach && hongDs.kq.khongDocDuoc.includes(TEN_DS_CHO) && !hongDs.kq.khongDocDuoc.includes(TEN_CHO),
            { danhSach: hongDs.cho?.danhSach, kdd: hongDs.kq.khongDocDuoc })
        const trong = await chay({ bang: { eInvoiceConfig: [cauHinh()] }, hangDoi: { n: 0, amount: 0, returns: 0 }, dsHangDoi: DS })
        ok('6h. …im: hàng đợi 0 ⇒ không việc, không hỏi danh sách', !trong.cho && trong.cauDsHangDoi.length === 0 && im(trong.kq))
    }

    /* 7 — DANH SÁCH PHIẾU của việc xuất lỗi */
    {
        const LAN_CUOI_T2 = luc1730UTC(truoc(2))   // in theo UTC / giờ máy là lệch một ngày
        const LY_DO_DAI = 'Phát hành HĐ MTT lỗi (HTTP 400): ' + 'x'.repeat(300)
        const bang = {
            eInvoiceConfig: [cauHinh()],
            transaction: [
                { ...phieu('t2'), receiptNumber: 'ONLINE-T2', total: 350_000, transactionDate: new Date('2026-11-20T18:00:00Z') },        // bán 21/11 giờ VN
                { ...phieu('t6', 'partial', 'b2'), receiptNumber: 'ONLINE-T6', total: 1_250_000, transactionDate: new Date(MOC_TU_XUAT) }, // bán 02/11 — cũ nhất
                { ...phieu('t7'), receiptNumber: 'ONLINE-T7', total: 99_000, transactionDate: null, createdAt: truoc(5) },                // không ngày chứng từ ⇒ lúc tạo
                { ...phieu('t8'), receiptNumber: 'ONLINE-T8', total: 10_000, transactionDate: new Date('2026-11-25T00:00:00Z') },
                { ...phieu('t1'), receiptNumber: 'ONLINE-T1', total: 5 },
            ],
            eInvoice: [
                hd({ transactionId: 't2', status: 'ERROR', createdAt: truoc(3), errorMessage: 'Lý do CŨ — lần sau đã lỗi khác' }),
                hd({ transactionId: 't2', status: 'ERROR', createdAt: LAN_CUOI_T2, errorMessage: '  Phát hành HĐ MTT lỗi (HTTP 400):\n Mã số thuế người mua không hợp lệ ' }),
                hd({ transactionId: 't6', status: 'ERROR', createdAt: truoc(2), branchId: 'b2', errorMessage: '   ' }),               // nhà cung cấp không ghi lý do
                hd({ transactionId: 't7', status: 'ERROR', createdAt: truoc(4), errorMessage: 'Lý do T7 (lần có ghi gần nhất)' }),
                hd({ transactionId: 't7', status: 'ERROR', createdAt: truoc(1), errorMessage: null }),                               // lần GẦN NHẤT không ghi
                hd({ transactionId: 't8', status: 'ERROR', createdAt: truoc(1), errorMessage: LY_DO_DAI }),
                hd({ transactionId: 't1', status: 'ERROR', createdAt: truoc(1), errorMessage: 'đã xuất lại được' }), hd({ transactionId: 't1', status: 'SENT' }),
            ],
        }
        const a = await chay({ bang })
        const ds = a.loi?.danhSach ?? []
        const dong = (ma: string) => ds.find(d => d.ma === ma)
        ok('7a. Việc xuất lỗi kèm đúng các phiếu còn lỗi, CŨ NHẤT trước theo ngày chứng từ (phiếu đã xuất lại được không vào)',
            ds.map(d => d.ma).join(',') === 'ONLINE-T6,ONLINE-T2,ONLINE-T8,ONLINE-T7' && a.loi?.soLuong === 4, ds.map(d => d.ma))
        ok('7b. Lý do = câu của lần lỗi GẦN NHẤT (gọn khoảng trắng) · số lần lỗi · lần cuối theo giờ VN · ngày bán theo giờ VN · tiền',
            dong('ONLINE-T2')?.moTa === `Phát hành HĐ MTT lỗi (HTTP 400): Mã số thuế người mua không hợp lệ · lỗi 2 lần, lần cuối ${ngayVNTest(LAN_CUOI_T2, false)} · bán 21/11/2026 · 350.000đ`,
            dong('ONLINE-T2')?.moTa)
        ok('7c. Lần gần nhất không ghi lý do ⇒ lấy lần gần nhất CÓ ghi; không lần nào ghi ⇒ nói thẳng «nhà cung cấp không ghi lý do»',
            !!dong('ONLINE-T7')?.moTa.startsWith('Lý do T7 (lần có ghi gần nhất) · lỗi 2 lần, lần cuối ')
            && dong('ONLINE-T6')?.moTa === `nhà cung cấp không ghi lý do · lỗi 1 lần, lần cuối ${ngayVNTest(truoc(2), false)} · bán 02/11/2026 · 1.250.000đ`,
            [dong('ONLINE-T6')?.moTa, dong('ONLINE-T7')?.moTa])
        const t8 = dong('ONLINE-T8')?.moTa || ''
        ok('7d. Lý do quá dài ⇒ cắt gọn ≤ 160 ký tự kèm «…», phần sau vẫn đủ', /^Phát hành HĐ MTT lỗi \(HTTP 400\): x+… · lỗi 1 lần, lần cuối /.test(t8) && t8.split(' · ')[0].length <= 160, t8)
        ok('7e. Bấm dòng mở ĐÚNG phiếu ở trang Giao dịch', dong('ONLINE-T2')?.duongDan === '/dashboard-transactions?id=t2' && dong('ONLINE-T6')?.duongDan === '/dashboard-transactions?id=t6', ds.map(d => d.duongDan))
        const lyDo = cauLyDo(a.g.tim), dem = a.g.tim.find(x => x.ten === 'eInvoice' && x.a.where?.status === 'ERROR' && x.a.where?.transactionId?.not === null)
        ok('7f. Câu đọc lý do: MỘT câu, chỉ hỏi đúng các phiếu đem ra làm ví dụ, cùng cửa sổ 30 ngày với phép đếm',
            lyDo.length === 1 && [...lyDo[0].a.where.transactionId.in].sort().join(',') === 't2,t6,t7,t8' && lyDo[0].a.where.status === 'ERROR'
            && !!dem && Math.abs(soSanh(lyDo[0].a.where.OR?.[0]?.createdAt?.gte) - (BAY_GIO - 30 * MOT_NGAY)) < 60_000 && JSON.stringify(lyDo[0].a.where.OR) === JSON.stringify(dem.a.where.OR), lyDo.map(x => x.a.where))
        ok('7g. …không có gì «không đọc được»; lời khuyên KHÔNG bảo chung «bấm Thử lại» (chỉ bảo sau khi đã phát hành lại ở cổng VNPT), nói rõ lỗi trùng Fkey là đã phát hành — đừng xuất lại, ghi bù',
            im(a.kq) && /^[^]*Lỗi «chưa phát hành xong»[^.]*phát hành lại đúng tờ đó, rồi bấm «Thử lại»[^.]*\.$/.test(a.loi?.chiTiet || '') && a.loi!.chiTiet!.split('Thử lại').length === 2 && /trùng Fkey».*đừng xuất lại.*«Ghi bù»/.test(a.loi?.chiTiet || ''), { kdd: a.kq.khongDocDuoc, chiTiet: a.loi?.chiTiet })
        const cn = await chay({ bang }, { branchFilter: { branchId: 'b1' } })
        const lyDoCn = cauLyDo(cn.g.tim)
        ok('7h. Nhân viên chi nhánh b1: danh sách không có phiếu chi nhánh khác (T6); câu lý do cũng lọc chi nhánh b1',
            (cn.loi?.danhSach ?? []).map(d => d.ma).join(',') === 'ONLINE-T2,ONLINE-T8,ONLINE-T7' && lyDoCn.length === 1 && lyDoCn[0].a.where?.branchId === 'b1',
            { ds: cn.loi?.danhSach?.map(d => d.ma), where: lyDoCn.map(x => x.a.where) })
        const hongLyDo = await chay({ bang, hong: ['lyDo'] })
        const dsHong = hongLyDo.loi?.danhSach ?? []
        ok('7i. Câu lý do hỏng ⇒ việc VẪN hiện đủ 4 phiếu, từng dòng nói «chưa đọc được lý do lỗi»; «không đọc được» ghi tên câu lý do — không ghi oan con số',
            hongLyDo.loi?.soLuong === 4 && dsHong.length === 4 && dsHong.every(d => d.moTa.startsWith('chưa đọc được lý do lỗi · ') && !/lỗi \d+ lần/.test(d.moTa))
            && hongLyDo.kq.khongDocDuoc.includes(TEN_LY_DO) && !hongLyDo.kq.khongDocDuoc.includes(TEN_LOI), { ds: dsHong.map(d => d.moTa), kdd: hongLyDo.kq.khongDocDuoc })
        const nhieu = await chay({ bang: {
            transaction: Array.from({ length: 25 }, (_, i) => ({ ...phieu('m' + i), receiptNumber: 'ONLINE-M' + String(i).padStart(2, '0'), total: 1, transactionDate: new Date(Date.parse('2026-11-10T00:00:00Z') + i * 3600_000) })),
            eInvoice: Array.from({ length: 25 }, (_, i) => hd({ transactionId: 'm' + i, status: 'ERROR', errorMessage: 'L' })),
        } })
        const dsM = nhieu.loi?.danhSach ?? [], lyDoM = cauLyDo(nhieu.g.tim)
        ok('7j. 25 phiếu lỗi ⇒ 20 ví dụ cũ nhất, câu lý do hỏi đúng 20 mã đó; con số vẫn 25',
            nhieu.loi?.soLuong === 25 && dsM.length === 20 && dsM[0]?.ma === 'ONLINE-M00' && dsM[19]?.ma === 'ONLINE-M19'
            && lyDoM.length === 1 && lyDoM[0].a.where.transactionId.in.length === 20 && !lyDoM[0].a.where.transactionId.in.includes('m20'), { n: dsM.length, hoi: lyDoM[0]?.a?.where?.transactionId?.in?.length })
        const sach = await chay({ bang: { ...bang, eInvoice: bang.eInvoice.filter(e => e.status !== 'ERROR') } })
        ok('7k. …im: không có lần xuất lỗi nào ⇒ không việc, không đọc câu lý do', !sach.loi && cauLyDo(sach.g.tim).length === 0 && im(sach.kq))
        // 02/01/2027: tờ VNPT đã cấp số mà chưa phát hành xong nằm đó tới khi có người phát hành lại, không tự hết sau 30 ngày
        const lau = await chay({ bang: { ...bang, eInvoice: [
            hd({ transactionId: 't2', status: 'ERROR', createdAt: truoc(75), invoiceNumber: '9', errorMessage: 'Hoá đơn số 9 chưa phát hành xong: thử' }),
            hd({ transactionId: 't7', status: 'ERROR', createdAt: truoc(75), invoiceNumber: null, errorMessage: 'lỗi cũ không số' }),
            hd({ transactionId: 't8', status: 'ERROR', createdAt: truoc(75), invoiceNumber: '10', errorMessage: 'Hoá đơn số 10 chưa phát hành xong: thử' }), hd({ transactionId: 't8', status: 'SENT', invoiceNumber: '10' }),
        ] } })
        ok('7l. Tờ đã có số mà chưa phát hành xong ⇒ quá 30 ngày vẫn là việc phải làm, kèm lý do; lỗi không số quá 30 ngày thì thôi, tờ đã xong thì thôi',
            lau.loi?.soLuong === 1 && lau.loi.danhSach?.map(d => d.ma).join() === 'ONLINE-T2' && !!lau.loi.danhSach?.[0]?.moTa.startsWith('Hoá đơn số 9 chưa phát hành xong: thử · lỗi 1 lần') && im(lau.kq), lau.loi)
    }

    /* 8 — sơ đồ /workflow chỉ cần con số: không tốn thêm câu hỏi nào */
    {
        const ky = kySoDo({})
        const g = giaPrisma({
            bang: BANG_LOI, hangDoi: { n: 7, amount: 0, returns: 0 },
            dsHangDoi: [{ id: 'q1', receiptNumber: 'ONLINE-Q1', total: 1, deliveredAt: truoc(1), platform: 'shopee', hasReturn: false, hasBuyerInfo: false }],
        })
        const sd = await tinhSoDoQuyTrinh(g.sp, { tu: ky.tu, den: ky.den, hangDoiHoaDon: await phepDemHangDoiHoaDon(g.sp) })
        const khau = sd.quyTrinh.find(q => q.khoa === 'hoaDon')?.khau ?? []
        ok('8a. Sơ đồ vẫn ra số (chờ xuất 7, lỗi 2) mà KHÔNG hỏi danh sách hàng đợi, KHÔNG đọc câu lỗi',
            khau.find(k => k.khoa === 'hd-cho-xuat')?.so === 7 && khau.find(k => k.khoa === 'hd-loi')?.so === 2
            && g.raw.filter(r => laCauDsHangDoi(r.sql)).length === 0 && cauLyDo(g.tim).length === 0,
            { khau: khau.map(k => `${k.khoa}:${k.so}`), ds: g.raw.filter(r => laCauDsHangDoi(r.sql)).length, lyDo: cauLyDo(g.tim).length })
    }

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng\n`)
    process.exit(hong ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
