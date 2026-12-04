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
    /** tên model ném lỗi; 'do' = câu dò to_regclass hỏng; 'hangDoi' = câu hàng đợi hỏng */
    hong?: string[]
}
function giaPrisma(o: TuyChon = {}) {
    const goi: string[] = []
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
            return []
        },
        $queryRaw: async () => [],
    }
    const sp = new Proxy(goc, { get: (t, ten) => (typeof ten !== 'string' ? undefined : ten in t ? t[ten] : ten.startsWith('$') || ten === 'then' ? undefined : model(ten)) })
    return { sp: sp as any, goi, raw }
}
/** Câu TỔNG của hàng đợi (dòng n / amount / returns) — hai câu còn lại của invoiceQueueStats có GROUP BY */
const laCauTongHangDoi = (sql: string) => sql.includes('FROM "Transaction" t') && /AS returns/.test(sql) && !/GROUP BY/i.test(sql)

const cauHinh = (extra: any = { autoIssueOnDelivery: true, autoIssueSince: MOC_TU_XUAT }, x: any = {}) =>
    ({ id: 'cfg1', active: true, provider: 'gia', extra: JSON.stringify(extra), ...x })

async function chay(o: TuyChon, opts?: { branchFilter?: any }) {
    const g = giaPrisma(o)
    const kq = await tinhViecCanLam(g.sp, opts)
    const cho: ViecCanLam | undefined = kq.items.find(i => i.ma === 'hddt-cho-xuat')
    const loi: ViecCanLam | undefined = kq.items.find(i => i.ma === 'hddt-loi')
    const cauHangDoi = g.raw.find(r => laCauTongHangDoi(r.sql))
    return { kq, g, cho, loi, cauHangDoi }
}
const im = (kq: { khongDocDuoc: string[] }) => !kq.khongDocDuoc.includes(TEN_CHO) && !kq.khongDocDuoc.includes(TEN_LOI)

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

    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng\n`)
    process.exit(hong ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
