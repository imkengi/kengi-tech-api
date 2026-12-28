/**
 * Bộ soát GHI LƯỢT ĐÓNG HÀNG — POST /api/packing-logs, POST /ghi-bu, GET /kiem-trung (28/12/2026).
 *   npx tsx scripts/check-dong-goi-ghi-bu.ts      (chạy cả với TZ=UTC)
 *
 *  - GHI BÙ: POST / đóng dấu giờ NHẬN nên lượt trạm giữ lại qua đêm không ghi được nữa. /ghi-bu ghi vào đúng ngày VN + giờ của `luc`; gửi lại
 *    bao nhiêu lần cũng một lượt; quá 7 ngày / ở tương lai ⇒ 400 GIO_KHONG_HOP_LE, không ghi gì; danh tính chỉ lấy từ token.
 *  - CHẤM CÔNG theo lượt ghi bù: đúng dòng công như lúc đó có mạng, không lấy giờ gửi làm giờ vào ca, không đẻ dòng thứ hai, không đè lên ngày
 *    quản lý đã chốt vắng / nghỉ phép.
 *  - HOA THƯỜNG: trạm bật Caps Lock quét ra «spxvn…» ⇒ vẫn nhận ra đơn đã đóng, vẫn một lượt, và mã LƯU nối được với đơn sàn (chạy thật bảng
 *    điều khiển đơn online + bot kiểm mã vận đơn trên nhật ký vừa ghi).
 *  - MỘT ĐƠN MỘT MÃ: tem in cả mã vận đơn lẫn mã đơn; quét mã nào cũng lưu mã vận đơn của đơn (đơn chưa có thì lưu mã vừa quét), cùng người cùng
 *    ngày quét hai mã của một đơn vẫn là một lượt, dòng cũ lưu mã khác vẫn nhận ra. /kiem-trung giữ nguyên dạng; mã được hỏi
 *    chưa có lượt nào thì tra tiếp theo các mã kia của đơn (app máy tính trước 0.9.0 chỉ hỏi bằng đúng mã vừa quét).
 *  - LƯỢT KHÁC: đơn đã có người khác đóng (hoặc chính người đó, ngày khác) ⇒ trả thêm lanKhac { nguoiDong, luc } của lượt gần nhất, cả khi lượt
 *    này đã ghi từ lần gửi trước (trạm gửi lại vì mất câu trả lời); không có / đọc hỏng ⇒ KHÔNG có khoá này, việc ghi vẫn xong.
 *  - TRA TRƯỚC KHI GHI BỊ HỎNG (tìm đơn, tìm lượt cũ): POST / vẫn ghi, vì trạm web và app trước 0.8.0 không gửi lại; /ghi-bu trả lỗi cho trạm gửi
 *    lại, trừ khi cửa hàng thiếu cột / thiếu bảng. Ô mã vận đơn ghi chữ dùng chung («Tự giao») không được làm mã của đơn.
 *
 * Không DB: handler THẬT (bỏ authMiddleware) trên kho giả có khoá duy nhất như Postgres; so không kể hoa thường = ILIKE, % và _ là ký tự đại diện
 * như Prisma gửi xuống thật. Đồng hồ ghim 08:02 sáng 28/12/2026 giờ VN. Mã đơn đều là mã giả.
 */
import packingRouter from '../src/routes/packingLogs'
import onlineOrdersRouter from '../src/routes/onlineOrders'
import { kiemTin } from '../src/lib/donGoiChoDvvc'
import { docDonSapTre } from '../src/lib/nhacDonSapTre'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const PHUT = 60_000, NGAY = 24 * 60 * PHUT
const DateThat = globalThis.Date
let bayGio = DateThat.parse('2026-12-28T08:02:00+07:00')
globalThis.Date = new Proxy(DateThat, {
    construct: (D, thamSo, nt) => Reflect.construct(D, thamSo.length ? thamSo : [bayGio], nt),
    get: (D, k, nhan) => (k === 'now' ? () => bayGio : Reflect.get(D, k, nhan)),
})
/** Giờ VN ⇒ mili giây, vd vn('27 21:10') = 21:10 ngày 27/12/2026. */
const vn = (s: string) => DateThat.parse(`2026-12-${s.replace(' ', 'T')}:00+07:00`)
const iso = (d: any) => (d ? new DateThat(d).toISOString() : d)

// ─── kho giả ──────────────────────────────────────────────────────────────────
type Hang = Record<string, any>
const NGUOI: Hang[] = [
    { id: 'u1', name: 'Thợ Đóng', username: 'dong1', role: 'staff', permissions: '[]' },
    { id: 'u2', name: 'Chị Hoa', username: 'hoa', role: 'staff', permissions: '[]' },
    { id: 'u3', name: 'Thợ Sửa', username: 'sua', role: 'warranty', permissions: '[]' },
    { id: 'chu', name: 'Chủ Shop', username: 'chu', role: 'admin', permissions: '[]' },
]
const thoatRe = (c: string) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const ilike = (giaTri: string, mau: string) =>
    new RegExp('^' + mau.replace(/\\([\s\S])|[\s\S]/g, (m, c) => (c !== undefined ? thoatRe(c) : m === '%' ? '[\\s\\S]*' : m === '_' ? '[\\s\\S]' : thoatRe(m))) + '$', 'i').test(giaTri)
const so = (x: any) => (x instanceof DateThat ? x.getTime() : x)
function khop(r: Hang, where: Hang = {}): boolean {
    return Object.entries(where).every(([k, v]) => {
        if (k === 'OR') return (v as Hang[]).some((w) => khop(r, w))
        if (k === 'NOT') return !khop(r, v as Hang)
        const x = r[k] ?? null
        if (v === null || typeof v !== 'object' || v instanceof DateThat) return so(x) === so(v)
        const o = v as Hang
        if (o.mode === 'insensitive') return x !== null && ilike(String(x), o.equals)
        return (!('in' in o) || o.in.includes(x)) && (!('not' in o) || x !== o.not) && (!('gte' in o) || (x !== null && so(x) >= so(o.gte)))
            && (!('gt' in o) || (x !== null && so(x) > so(o.gt))) && (!('lt' in o) || (x !== null && so(x) < so(o.lt))) && (!('lte' in o) || (x !== null && so(x) <= so(o.lte)))
    })
}
const chon = (r: Hang, select?: Hang) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k] ?? null])) : { ...r })
const loiCsdl = (code?: string) => Object.assign(new Error("Can't reach database server"), code ? { code } : {})
/** `hong` = câu nào của bảng nào ném lỗi gì (trả falsy ⇒ chạy bình thường). */
function taoKho(o: { don?: Hang[]; dong?: Hang[]; cong?: Hang[]; hong?: (ten: string, a: Hang) => any } = {}) {
    const bang: Record<string, Hang[]> = { onlineOrder: o.don || [], packingLog: o.dong || [], attendance: o.cong || [], user: NGUOI }
    let stt = 0
    const daDoc: string[] = []
    const lam = (ten: string) => {
        const hong = (a: any) => { const e = o.hong?.(ten, a); if (e) throw e }
        const tim = (a: any = {}) => {
            daDoc.push(ten)
            hong(a)
            const ds = (bang[ten] || []).filter((r) => khop(r, a.where))
            const [cot, chieu] = Object.entries(a.orderBy || {})[0] || []
            return (cot ? [...ds].sort((x, y) => (so(x[cot]) - so(y[cot])) * (chieu === 'desc' ? -1 : 1)) : ds).slice(0, a.take ?? Infinity).map((r) => chon(r, a.select))
        }
        return {
            findMany: async (a: any) => tim(a), findFirst: async (a: any) => tim(a)[0] ?? null, findUnique: async (a: any) => tim(a)[0] ?? null,
            count: async (a: any) => tim(a).length, groupBy: async () => [],
            create: async (a: any) => {
                hong(a)
                if (ten === 'packingLog' && bang.packingLog.some((r) => r.userId === a.data.userId && r.orderCode === a.data.orderCode && so(r.workDate) === so(a.data.workDate))) {
                    throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
                }
                if (a.data.id && bang[ten].some((r) => r.id === a.data.id)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
                const r = { id: `${ten}${++stt}`, createdAt: new Date(), ...a.data }
                bang[ten].push(r)
                return r
            },
            update: async (a: any) => { hong(a); return Object.assign(bang[ten].find((r) => r.id === a.where.id)!, a.data) },
        }
    }
    const prisma: any = new Proxy({}, { get: (_t, ten: string) => (ten === 'then' ? undefined : lam(ten)) })
    return { prisma, don: bang.onlineOrder, dong: bang.packingLog, cong: bang.attendance, daDoc }
}
type Kho = ReturnType<typeof taoKho>

async function goi(kho: Kho, router: any, method: 'get' | 'post', duong: string, o: { body?: any; query?: any; ai?: string } = {}) {
    const ai = NGUOI.find((u) => u.id === (o.ai || 'u1'))!
    const buoc: Function[] = router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method]).route.stack.map((l: any) => l.handle)
    const req: any = { params: {}, query: o.query || {}, headers: {}, method: method.toUpperCase(), body: o.body, storePrisma: kho.prisma, user: { userId: ai.id, email: `${ai.username}@shop.vn`, role: ai.role, branchId: 'cn1' } }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma as number, than: res.than, d: res.than?.data }
}
const dong = (kho: Kho, orderCode: any, them: any = {}, ai?: string) => goi(kho, packingRouter, 'post', '/', { body: { orderCode, ...them }, ai })
const bu = (kho: Kho, orderCode: any, luc: any, them: any = {}, ai?: string) => goi(kho, packingRouter, 'post', '/ghi-bu', { body: { orderCode, luc, ...them }, ai })
const kiemTrung = (kho: Kho, orderCode: string) => goi(kho, packingRouter, 'get', '/kiem-trung', { query: { orderCode } })
const cong = (r?: Hang) => r && [iso(r.date), iso(r.checkIn), iso(r.checkOut), r.status]
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

async function main() {
    const HOM_NAY = '2026-12-28T00:00:00.000Z', HOM_QUA = '2026-12-27T00:00:00.000Z'

    // ── POST / : như cũ ───────────────────────────────────────────────────────────────────────────────
    const a = taoKho()
    const a1 = await dong(a, ' TESTVN001 ')
    const khuon = Object.keys(a1.d).sort()
    dung('POST /: ghi một lượt vào hôm nay, giờ nhận, tên từ bảng nhân viên', a1.ma === 200 && a1.d.daGhi && !a1.d.trungLap && a1.d.soDonHomNay === 1 && a1.d.nguoiDong === 'Thợ Đóng'
        && a.dong.length === 1 && a.dong[0].orderCode === 'TESTVN001' && iso(a.dong[0].workDate) === HOM_NAY && so(a.dong[0].createdAt) === bayGio, { a1, dong: a.dong })
    dung('POST /: đơn đầu tiên mở công, giờ vào = lúc đóng', a1.d.chamCong === 'moi' && bang(cong(a.cong[0]), [HOM_NAY, iso(bayGio), iso(bayGio), 'present']) && a.cong[0].note === 'Tự chấm công từ việc đóng gói', a.cong)
    bayGio += 30 * PHUT
    const a2 = await dong(a, 'TESTVN001')
    dung('POST /: quét lại cùng đơn trong ngày ⇒ trungLap, không đếm thêm, giờ ra vẫn đẩy tới', a2.d.trungLap && !a2.d.daGhi && a2.d.soDonHomNay === 1 && a2.d.chamCong === 'capNhat' && a.dong.length === 1
        && a.cong.length === 1 && iso(a.cong[0].checkIn) === iso(vn('28 08:02')) && so(a.cong[0].checkOut) === bayGio, { a2, cong: a.cong })
    bayGio = vn('28 08:02')
    const a3 = await dong(taoKho(), 'TESTVN001', { luc: vn('27 21:10'), userId: 'u2', workDate: HOM_QUA })
    dung('POST / kèm luc / userId ⇒ bỏ qua: đường này không lùi ngày, không đóng hộ', a3.d.soDonHomNay === 1 && a3.d.nguoiDong === 'Thợ Đóng', a3)
    const som = taoKho({ cong: [{ id: 'c1', userId: 'u1', date: new Date(vn('28 06:30')), checkIn: new Date(vn('28 06:30')), checkOut: null, status: 'present', createdAt: new Date(vn('28 06:30')) }] })
    await dong(som, 'TESTVN001')
    dung('POST /: đã bấm chấm công lúc 06:30 sáng ⇒ gộp vào dòng đó, không đẻ dòng công thứ hai', som.cong.length === 1 && iso(som.cong[0].checkIn) === iso(vn('28 06:30')) && so(som.cong[0].checkOut) === bayGio, som.cong)
    for (const duong of ['/', '/ghi-bu']) {
        const r = await goi(taoKho(), packingRouter, 'post', duong, { body: { orderCode: 'TESTVN001', luc: bayGio }, ai: 'u3' })
        const t = await goi(taoKho(), packingRouter, 'post', duong, { body: { orderCode: '  ', luc: bayGio } })
        dung(`POST ${duong}: thiếu quyền ⇒ 403; thiếu mã ⇒ 400`, r.ma === 403 && t.ma === 400, [r, t])
    }

    // ── ghi bù ────────────────────────────────────────────────────────────────────────────────────────
    const b = taoKho({ dong: ['TESTVN900', 'TESTVN901'].map((ma) => ({ id: ma, userId: 'u1', userName: 'Thợ Đóng', orderCode: ma, workDate: new Date(HOM_NAY), createdAt: new Date(bayGio) })) })
    const b1 = await bu(b, 'TESTVN002', vn('27 21:10'))
    dung('ghi bù 21:10 hôm qua ⇒ vào NGÀY HÔM QUA, createdAt = giờ đóng thật', b1.ma === 200 && b1.d.daGhi && b.dong.length === 3 && iso(b.dong[2].workDate) === HOM_QUA && iso(b.dong[2].createdAt) === iso(vn('27 21:10')), { b1, dong: b.dong })
    dung('… trả lời cùng dạng với POST /; soDonHomNay vẫn là số đơn của HÔM NAY', bang(Object.keys(b1.d).sort(), khuon) && b1.d.soDonHomNay === 2 && b1.d.nguoiDong === 'Thợ Đóng', b1)
    const lai = [await bu(b, 'TESTVN002', vn('27 21:10')), await bu(b, 'testvn002', vn('27 21:10'))]
    dung('… gửi lại (kể cả khác hoa thường) ⇒ vẫn một lượt, báo trungLap', b.dong.length === 3 && lai.every((r) => r.ma === 200 && r.d.trungLap && !r.d.daGhi), lai)
    const k = await kiemTrung(b, 'TESTVN002')
    dung('… quét lại đơn đó ở trạm khác ⇒ báo đã đóng, đúng người, đúng giờ đóng', k.d.trung && k.d.soLan === 1 && k.d.lanCuoi.nguoiDong === 'Thợ Đóng' && iso(k.d.lanCuoi.luc) === iso(vn('27 21:10')), k)
    const dua = taoKho()
    const kqDua = await Promise.all([bu(dua, 'TESTVN003', vn('27 21:10')), bu(dua, 'TESTVN003', vn('27 21:10'))])
    dung('… hai lượt gửi cùng lúc ⇒ một lượt', dua.dong.length === 1 && kqDua.filter((r) => r.d.daGhi).length === 1 && kqDua.every((r) => r.ma === 200), kqDua)
    await bu(b, 'TESTVN002', vn('27 21:10'), { userId: 'u1', userName: 'Người khác' }, 'u2')
    dung('người khác ghi bù cùng đơn ⇒ lượt riêng, danh tính theo TOKEN chứ không theo thân gửi lên', b.dong.length === 4 && b.dong[3].userId === 'u2' && b.dong[3].userName === 'Chị Hoa', b.dong[3])
    for (const [luc, ngay] of [['27 00:00', '2026-12-27'], ['26 23:59', '2026-12-26'], ['27 06:59', '2026-12-27'], ['28 00:30', '2026-12-28']] as const) {
        const c = taoKho()
        await bu(c, 'TESTVN004', vn(luc))
        dung(`đóng lúc ${luc.slice(3)} ngày ${luc.slice(0, 2)}/12 giờ VN ⇒ ngày làm việc ${ngay}`, iso(c.dong[0]?.workDate) === `${ngay}T00:00:00.000Z` && c.cong.length === 1 && iso(c.cong[0].date) === `${ngay}T00:00:00.000Z`, c)
    }
    for (const [ten, luc, nhan] of [
        ['đúng 7 ngày trước', bayGio - 7 * NGAY, true], ['quá 7 ngày 1 giây', bayGio - 7 * NGAY - 1000, false],
        ['nhanh đúng 5 phút (đồng hồ trạm lệch)', bayGio + 5 * PHUT, true], ['ở tương lai 5 phút 1 giây', bayGio + 5 * PHUT + 1000, false],
        ['tính bằng giây thay vì mili giây', Math.round(vn('27 21:10') / 1000), false], ['không gửi', undefined, false], ['= null', null, false],
        ['là chuỗi', '2026-12-27T21:10:00+07:00', false], ['là NaN', NaN, false],
    ] as [string, any, boolean][]) {
        const c = taoKho()
        const r = await bu(c, 'TESTVN005', luc)
        dung(`luc ${ten} ⇒ ${nhan ? 'ghi' : '400 GIO_KHONG_HOP_LE, không ghi gì'}`, nhan ? r.ma === 200 && c.dong.length === 1
            : r.ma === 400 && r.than.code === 'GIO_KHONG_HOP_LE' && r.than.success === false && !!r.than.error && c.dong.length === 0 && c.cong.length === 0, r)
    }

    // ── chấm công theo lượt ghi bù ────────────────────────────────────────────────────────────────────
    const c = taoKho()
    for (const g of ['21:10', '20:45', '21:30', '21:10']) await bu(c, `TESTVN1${g.replace(':', '')}`, vn(`27 ${g}`))
    dung('ngày chưa có dòng công: các lượt tới lộn thứ tự ⇒ MỘT dòng, vào = lượt sớm nhất, ra = lượt muộn nhất, không dính giờ gửi', c.cong.length === 1
        && bang(cong(c.cong[0]), [HOM_QUA, iso(vn('27 20:45')), iso(vn('27 21:30')), 'present']), c.cong)
    dung('… ghi chú nói rõ dòng này do trạm gửi bù, lúc nào', c.cong[0].note === 'Tự chấm công từ việc đóng gói (trạm gửi bù lúc 08:02 28/12/2026)', c.cong[0].note)
    const cl2 = taoKho()
    const kqCl = await Promise.all([bu(cl2, 'TESTVN110', vn('28 07:10')), dong(cl2, 'TESTVN111')])
    dung('gửi bù đúng lúc vừa đóng xong một đơn, chưa có dòng công ⇒ MỘT dòng, vào 07:10, ra = lúc nhận', cl2.cong.length === 1 && cl2.dong.length === 2
        && bang(cong(cl2.cong[0]), [HOM_NAY, iso(vn('28 07:10')), iso(bayGio), 'present']) && kqCl.every((r) => r.ma === 200 && r.d.daGhi && r.d.chamCong !== 'boQua'), { kqCl, cong: cl2.cong })
    const dongCong = (them: Hang) => ({ id: 'c1', userId: 'u1', date: new Date(HOM_QUA), checkIn: new Date(vn('27 08:00')), checkOut: new Date(vn('27 20:40')), status: 'present', note: null, role: 'staff', createdAt: new Date(vn('27 08:00')), ...them })
    const thu = async (them: Hang, luc: string) => { const x = taoKho({ cong: [dongCong(them)] }); const r = await bu(x, 'TESTVN006', vn(luc)); return { r, x, c: cong(x.cong[0]) } }
    const t1 = await thu({}, '27 21:10')
    dung('ngày đã có công 08:00–20:40, ghi bù lượt 21:10 ⇒ giờ vào giữ nguyên, giờ ra 21:10', t1.x.cong.length === 1 && t1.r.d.chamCong === 'capNhat' && bang(t1.c, [HOM_QUA, iso(vn('27 08:00')), iso(vn('27 21:10')), 'present']), t1.c)
    const t2 = await thu({}, '27 15:00')
    dung('… ghi bù lượt 15:00 ⇒ không kéo giờ ra lùi lại', bang(t2.c, [HOM_QUA, iso(vn('27 08:00')), iso(vn('27 20:40')), 'present']), t2.c)
    const t3 = await thu({ checkOut: null }, '27 21:10')
    dung('… công còn mở (quên chấm ra) ⇒ giờ ra = lượt đóng cuối, như lúc có mạng', iso(t3.x.cong[0].checkOut) === iso(vn('27 21:10')), t3.c)
    for (const status of ['absent', 'leave']) {
        const t = await thu({ status, checkIn: null, checkOut: null }, '27 21:10')
        dung(`ngày quản lý đã chốt «${status}» ⇒ ghi lượt đóng, KHÔNG điền giờ vào ca`, t.r.d.daGhi && t.x.dong.length === 1 && t.r.d.chamCong === 'boQua' && bang(t.c, [HOM_QUA, null, null, status]), t)
    }
    const hong = taoKho({ hong: (ten) => ten === 'attendance' && new Error('bảng công hỏng') })
    const h = await bu(hong, 'TESTVN007', vn('27 21:10'))
    dung('bảng công hỏng ⇒ lượt đóng vẫn ghi (chamCong: boQua)', h.ma === 200 && h.d.daGhi && h.d.chamCong === 'boQua' && hong.dong.length === 1, h)

    // ── hoa thường ────────────────────────────────────────────────────────────────────────────────────
    const don = (them: Hang) => ({ id: 'd1', orderNumber: 'SPE-TEST01', trackingNumber: 'TESTVN061', externalOrderId: 'TEST01', platform: 'shopee', channelName: 'Shop thử', status: 'PROCESSED', total: 100000, netRevenue: 0, createdAt: new Date(vn('27 10:00')), shippedAt: null, shipByDate: null, shippingCarrier: 'SPX Express', ...them })
    const luu = async (d: Hang, quet: string) => { const x = taoKho({ don: [don(d)] }); await dong(x, quet); return x.dong[0]?.orderCode }
    dung('Caps Lock: quét ra chữ thường ⇒ lưu đúng mã vận đơn thật', await luu({}, 'testvn061') === 'TESTVN061')
    dung('đơn thật có chữ thường trong mã ⇒ lưu đúng như đơn, dù app gửi chữ HOA', await luu({ trackingNumber: 'TestVn-061a' }, 'TESTVN-061A') === 'TestVn-061a')
    dung('đơn chưa có mã vận đơn, quét mã đơn ⇒ lưu đúng mã đơn', await luu({ trackingNumber: null }, 'spe-test01') === 'SPE-TEST01')
    dung('đơn chưa đồng bộ về ⇒ lưu chữ HOA', await luu({}, 'testvn999') === 'TESTVN999')
    dung('mã có gạch dưới không khớp nhầm đơn khác', await luu({ trackingNumber: 'TESTX061' }, 'test_061') === 'TEST_061')
    const m = taoKho({ don: [don({})] })
    await dong(m, 'testvn061')
    const m2 = await dong(m, 'TESTVN061')
    dung('cùng người quét lại sau khi tắt Caps Lock ⇒ trungLap, không đếm hai đơn', m.dong.length === 1 && m2.d.trungLap && m2.d.soDonHomNay === 1, m.dong)
    dung('trạm khác hỏi kiểu chữ nào cũng ra ĐÃ ĐÓNG', (await Promise.all(['TESTVN061', 'testvn061', 'TestVn061'].map((x) => kiemTrung(m, x)))).every((r) => r.d.trung && r.d.soLan === 1))
    const cu = taoKho({ dong: [{ id: 'x', userId: 'u1', userName: 'Thợ Đóng', orderCode: 'testvn061', workDate: new Date(HOM_NAY), createdAt: new Date(bayGio) }] })
    const cu1 = await kiemTrung(cu, 'TESTVN061')
    const cu2 = await dong(cu, 'TESTVN061')
    dung('dòng cũ đã lưu chữ thường ⇒ vẫn báo đã đóng, vẫn không đếm thêm', cu1.d.trung && cu2.d.trungLap && cu.dong.length === 1, { cu1, cu2 })
    const dd = taoKho({ dong: [{ id: 'x', userId: 'u1', userName: 'Thợ Đóng', orderCode: 'TESTX061', workDate: new Date(HOM_NAY), createdAt: new Date(bayGio) }] })
    dung('mã lạ có _ hoặc % ⇒ không báo nhầm đơn khác là đã đóng', !(await kiemTrung(dd, 'TEST_061')).d.trung && !(await kiemTrung(dd, '%')).d.trung && (await dong(dd, 'TEST_061')).d.daGhi)
    const dongBo = taoKho()
    await bu(dongBo, 'TESTVN-061A', vn('27 21:10'))
    dongBo.prisma.onlineOrder.create({ data: don({ trackingNumber: 'TestVn-061a' }) })
    dung('đơn đồng bộ về GIỮA hai lần gửi, mã khác hoa thường ⇒ gửi lại vẫn một lượt', (await bu(dongBo, 'TESTVN-061A', vn('27 21:10'))).d.trungLap && dongBo.dong.length === 1, dongBo.dong)

    // ── một đơn một mã ────────────────────────────────────────────────────────────────────────────────
    const DONG = (them: Hang) => ({ id: 'cu1', userId: 'u1', userName: 'Thợ Đóng', orderCode: 'TESTVN061', workDate: new Date(HOM_NAY), createdAt: new Date(vn('28 07:30')), ...them })
    for (const [ten, quet] of [['mã đơn trên tem', 'TEST01'], ['mã đơn, Caps Lock', 'test01'], ['mã đơn trong Kengi', 'SPE-TEST01']] as const) {
        dung(`quét ${ten} (${quet}) ⇒ lưu mã vận đơn của đơn`, await luu({}, quet) === 'TESTVN061')
        const x = taoKho({ don: [don({})] })
        await bu(x, quet, vn('27 21:10'))
        dung(`… ghi bù cũng vậy`, x.dong.length === 1 && x.dong[0].orderCode === 'TESTVN061', x.dong)
    }
    for (const trong of [null, '', '  ']) dung(`mã vận đơn của đơn = ${JSON.stringify(trong)} ⇒ lưu mã vừa quét, đúng hoa thường như đơn`, await luu({ trackingNumber: trong, externalOrderId: 'Test01' }, 'TEST01') === 'Test01')
    for (const [truoc, sau] of [['TESTVN061', 'TEST01'], ['TEST01', 'TESTVN061'], ['SPE-TEST01', 'test01']] as const) {
        const x = taoKho({ don: [don({})] })
        const r = [await dong(x, truoc), await dong(x, sau), await bu(x, sau, bayGio)]
        dung(`cùng người, cùng ngày quét ${truoc} rồi ${sau} ⇒ trungLap, vẫn một lượt, vẫn 1 đơn`, r[0].d.daGhi && x.dong.length === 1
            && r.slice(1).every((y) => y.ma === 200 && y.d.trungLap && !y.d.daGhi && y.d.soDonHomNay === 1 && !('lanKhac' in y.d)), r)
    }
    for (const ma of ['TEST01', 'spe-test01', 'testvn061']) {
        const x = taoKho({ don: [don({})], dong: [DONG({ orderCode: ma })] })
        dung(`dòng cũ hôm nay đã lưu «${ma}» ⇒ cùng người quét mã vận đơn không đẻ dòng thứ hai`, (await dong(x, 'TESTVN061')).d.trungLap && x.dong.length === 1, x.dong)
    }
    const cho = taoKho({ don: [don({ trackingNumber: null })] })
    await dong(cho, 'TEST01')
    cho.don[0].trackingNumber = 'TESTVN061'
    dung('đóng lúc đơn chưa có mã vận đơn, có rồi thì quét lại bằng mã vận đơn ⇒ vẫn lượt đó', (await dong(cho, 'TESTVN061')).d.trungLap && cho.dong.length === 1, cho.dong)
    const ve = taoKho()
    await bu(ve, 'test01', vn('27 21:10'))
    ve.don.push(don({}))
    dung('gửi bằng mã đơn, đơn đồng bộ về GIỮA hai lần gửi ⇒ gửi lại vẫn một lượt', (await bu(ve, 'test01', vn('27 21:10'))).d.trungLap && ve.dong.length === 1 && ve.dong[0].orderCode === 'TEST01', ve.dong)
    const gop = taoKho({ don: [don({}), don({ id: 'd2', orderNumber: 'TIK-TEST03', externalOrderId: 'TEST03' })] })
    await dong(gop, 'TEST01')
    dung('hai đơn gộp chung một kiện (cùng mã vận đơn) ⇒ một lượt', (await dong(gop, 'TEST03')).d.trungLap && gop.dong.length === 1, gop.dong)
    const kien = taoKho({ don: [don({ orderNumber: 'MII-TEST02', externalOrderId: 'TEST02', platform: 'mii', trackingNumber: 'TESTVN071, TESTVN072' })] })
    const kienKq = [await dong(kien, 'TESTVN071'), await dong(kien, 'TESTVN072', {}, 'u2')]
    dung('đơn nhiều kiện: quét mã vận đơn từng kiện ⇒ mỗi kiện một lượt, không báo nhầm là đóng trùng', kien.dong.length === 2 && kienKq.every((r) => r.d.daGhi && !('lanKhac' in r.d)), kienKq)
    await dong(kien, 'TEST02')
    dung('… quét mã đơn ⇒ lưu nguyên ô mã vận đơn của đơn (nơi đọc so cả ô)', kien.dong[2]?.orderCode === 'TESTVN071, TESTVN072', kien.dong)
    const hoi = taoKho({ don: [don({})], dong: [DONG({})] })
    const hoiKq = [await kiemTrung(hoi, 'testvn061'), await kiemTrung(hoi, 'TEST01')]
    dung('GET /kiem-trung: nguyên dạng cũ; hỏi bằng mã đơn vẫn ra lượt đã lưu mã vận đơn', hoiKq.every((r) => r.ma === 200 && bang(Object.keys(r.d), ['orderCode', 'trung', 'soLan', 'lanDau', 'lanCuoi'])
        && r.d.trung && r.d.soLan === 1 && r.d.lanCuoi.nguoiDong === 'Thợ Đóng') && hoiKq[1].d.orderCode === 'TEST01', hoiKq)
    for (const quet of ['TEST01', 'test01', 'SPE-TEST01', 'TESTVN061']) {
        const x = taoKho({ don: [don({})] })
        await dong(x, quet)
        dung(`app cũ: quét «${quet}» đóng xong, người khác quét lại đúng mã đó ⇒ báo đã đóng`, (await kiemTrung(x, quet)).d.trung, x.dong)
    }
    dung('GET /kiem-trung: đơn khác đã đóng, đơn này chưa ⇒ không báo nhầm', !(await kiemTrung(taoKho({ don: [don({}), don({ id: 'd2', orderNumber: 'TIK-TEST03', externalOrderId: 'TEST03', trackingNumber: 'TESTVN063' })], dong: [DONG({})] }), 'TEST03')).d.trung)
    for (const [ma, traDuoc] of [['P1001', false], ['P2022', true], ['P2021', true]] as const) {
        const x = taoKho({ don: [don({})], hong: (ten) => ten === 'onlineOrder' && loiCsdl(ma) })
        const r = await kiemTrung(x, 'TEST01')
        dung(`GET /kiem-trung: tra đơn hỏng (${ma}) ⇒ ${traDuoc ? 'trả lời theo mã được hỏi' : 'báo lỗi, không nói «chưa ai đóng»'}`, traDuoc ? r.ma === 200 && r.d.trung === false : r.ma === 500 && !r.d, r)
    }

    for (const chu of ['Tự giao', 'TU GIAO', 'TUGIAO', 'chua-co-ma', 'chưa có', 'N/A', '-']) {
        const x = taoKho({ don: [don({ trackingNumber: chu }), don({ id: 'd2', orderNumber: 'TIK-TEST03', externalOrderId: 'TEST03', trackingNumber: chu })] })
        const r = [await dong(x, 'TEST01'), await dong(x, 'TEST03'), await dong(x, 'spe-test01'), await dong(x, 'TEST03', {}, 'u2')]
        dung(`hai đơn cùng ghi «${chu}» ở ô mã vận đơn ⇒ hai lượt, đơn này không bị coi là đơn kia đã đóng`, bang(x.dong.map((y) => y.orderCode), ['TEST01', 'TEST03', 'TEST03'])
            && r[1].d.daGhi && !('lanKhac' in r[1].d) && r[2].d.trungLap && r[3].d.lanKhac?.nguoiDong === 'Thợ Đóng', [r, x.dong])
    }
    for (const ma of ['GTESTGHN', 'TEST1234.MN1.A1.123456', '861234567890', 'TESTVN081, GTESTGHN']) dung(`mã vận đơn dạng ${ma} ⇒ vẫn là mã thật`, await luu({ trackingNumber: ma }, 'TEST01') === ma)

    // ── câu tra trước khi ghi bị hỏng ─────────────────────────────────────────────────────────────────
    for (const [ten, ma] of [['mất kết nối', 'P1001'], ['chờ kết nối quá lâu', 'P2024'], ['lỗi không có mã', undefined], ['cửa hàng thiếu cột', 'P2022'], ['cửa hàng chưa có bảng đơn sàn', 'P2021']] as const) {
        const hongDon = (bangNao: string) => bangNao === 'onlineOrder' && loiCsdl(ma)
        const x = taoKho({ don: [don({})], hong: hongDon })
        const r = [await dong(x, 'testvn061'), await dong(x, 'TESTVN061')]
        dung(`POST /, tra đơn hỏng (${ten}) ⇒ vẫn ghi bằng mã vừa quét, chấm công, quét lại vẫn trungLap`, r[0].ma === 200 && r[0].d.daGhi && bang(Object.keys(r[0].d).sort(), khuon) && r[1].d?.trungLap
            && x.dong.length === 1 && x.dong[0].orderCode === 'TESTVN061' && x.cong.length === 1, r)
        const y = taoKho({ don: [don({})], hong: hongDon })
        const b = await bu(y, 'TEST01', vn('27 21:10'))
        const guiLaiDuoc = ma !== 'P2022' && ma !== 'P2021'
        dung(`ghi bù, tra đơn hỏng (${ten}) ⇒ ${guiLaiDuoc ? 'báo lỗi cho trạm gửi lại, chưa ghi gì' : 'ghi bằng mã vừa quét (gửi lại cũng vậy thôi)'}`, guiLaiDuoc
            ? b.ma === 500 && b.than.success === false && !y.dong.length && !y.cong.length : b.ma === 200 && b.d.daGhi && y.dong[0]?.orderCode === 'TEST01', b)
    }
    let rot = false
    const mat = taoKho({ don: [don({})], hong: (ten) => rot && ten === 'onlineOrder' && loiCsdl('P1001') })
    const matKq = [await bu(mat, 'TEST01', vn('27 21:10'))]
    rot = true; matKq.push(await bu(mat, 'TEST01', vn('27 21:10')))
    rot = false; matKq.push(await bu(mat, 'TEST01', vn('27 21:10')))
    dung('ghi bù rồi mất câu trả lời, gửi lại đúng lúc tra đơn hỏng ⇒ không đẻ dòng thứ hai mang mã khác', bang(matKq.map((r) => r.ma), [200, 500, 200]) && matKq[2].d.trungLap && mat.dong.length === 1, matKq)
    const TRA_LUOT_CU = (ten: string, a: Hang) => ten === 'packingLog' && a.select?.id && loiCsdl('P2024')
    const cuHong = taoKho({ dong: [DONG({})], hong: TRA_LUOT_CU })
    const cuKq = [await dong(cuHong, 'TESTVN061'), await dong(cuHong, 'TESTVN062'), await bu(cuHong, 'TESTVN063', vn('27 21:10'))]
    dung('tra lượt cũ hỏng ⇒ POST / vẫn ghi, mã đã có thì khoá duy nhất chặn; ghi bù thì báo lỗi', cuKq[0].d?.trungLap && cuKq[1].d?.daGhi && cuKq[2].ma === 500 && bang(cuHong.dong.map((y) => y.orderCode), ['TESTVN061', 'TESTVN062']), cuKq)
    const chet = await dong(taoKho({ hong: (ten) => (ten === 'onlineOrder' || ten === 'packingLog') && loiCsdl('P1001') }), 'TESTVN061')
    dung('CSDL hỏng hẳn ⇒ 500, không nói dối là đã ghi', chet.ma === 500 && chet.than.success === false, chet)

    // ── số lần hỏi CSDL: pool chỉ có 1 kết nối, trạm chờ /kiem-trung xong mới quay ────────────────────
    const demDoc = async (f: (x: Kho) => Promise<any>, o: any = {}) => { const x = taoKho({ don: [don({})], ...o }); await f(x); return x.daDoc.join(' ') }
    const soLan = [await demDoc((x) => kiemTrung(x, 'TESTVN061')), await demDoc((x) => kiemTrung(x, 'TESTVN061'), { dong: [DONG({})] }), await demDoc((x) => dong(x, 'TESTVN061')), await demDoc((x) => dong(x, 'TESTVN061'), { dong: [DONG({})] })]
    dung('/kiem-trung: chưa ai đóng thì thêm câu tìm đơn + câu nhật ký theo các mã kia, đã đóng rồi thì chỉ thêm tên người đóng; POST /: không thêm câu nào ngoài bảy câu này', bang(soLan, [
        'user packingLog onlineOrder packingLog', 'user packingLog user', 'user user onlineOrder packingLog attendance packingLog packingLog', 'user user onlineOrder packingLog attendance packingLog packingLog']), soLan)

    // ── lượt đóng khác của cùng đơn ───────────────────────────────────────────────────────────────────
    const hai = taoKho({ don: [don({})] })
    const an = await dong(hai, 'TESTVN061')
    bayGio += 40_000
    const hoa = await dong(hai, 'TESTVN061', {}, 'u2')
    dung('hai người đóng chồng giờ: người ghi trước không thấy gì', an.d.daGhi && bang(Object.keys(an.d).sort(), khuon), an)
    dung('… người ghi sau có lanKhac đúng tên + giờ người kia, luc ra ISO', hoa.d.daGhi && !hoa.d.trungLap && hai.dong.length === 2
        && JSON.stringify(hoa.d.lanKhac) === `{"nguoiDong":"Thợ Đóng","luc":"${iso(vn('28 08:02'))}"}`, hoa)
    const guiLai = await dong(hai, 'TESTVN061', {}, 'u2')
    dung('… người đó gửi lại vì câu trả lời lần trước mất dọc đường ⇒ trungLap, VẪN kèm lanKhac của người kia', guiLai.d.trungLap && !guiLai.d.daGhi
        && hai.dong.length === 2 && bang(guiLai.d.lanKhac, { nguoiDong: 'Thợ Đóng', luc: iso(vn('28 08:02')) }), guiLai)
    const muon = await bu(hai, 'test01', vn('27 21:10'))
    dung('… ghi bù lượt hôm qua của người thứ nhất, bằng mã đơn ⇒ lanKhac là lượt GẦN NHẤT', muon.d.daGhi && bang(muon.d.lanKhac, { nguoiDong: 'Chị Hoa', luc: iso(vn('28 08:02') + 40_000) }), muon)
    bayGio = vn('28 08:02')
    const HOM_TRUOC = { workDate: new Date(HOM_QUA), createdAt: new Date(vn('27 15:20')) }
    for (const [ten, cuKhac, nguoiDong] of [
        ['chính người đó đóng HÔM QUA', { ...HOM_TRUOC }, 'Thợ Đóng'], ['dòng cũ lưu mã đơn', { ...HOM_TRUOC, userId: 'u2', orderCode: 'test01' }, 'Chị Hoa'],
        ['dòng cũ ghi tên = email ⇒ tên trong danh sách nhân viên', { ...HOM_TRUOC, userId: 'u2', userName: 'hoa@vi-du.test' }, 'Chị Hoa'],
        ['nhân viên đã xoá ⇒ tên đã lưu', { ...HOM_TRUOC, userId: 'u9', userName: 'Người Cũ' }, 'Người Cũ'],
    ] as [string, Hang, string][]) for (const [duong, ghi] of [['POST /', dong], ['ghi bù', (x: Kho, ma: string) => bu(x, ma, bayGio)]] as const) {
        const x = taoKho({ don: [don({})], dong: [DONG(cuKhac)] })
        const r = await ghi(x, 'TESTVN061')
        dung(`${duong}, ${ten} ⇒ lanKhac`, r.d.daGhi && x.dong.length === 2 && bang(r.d.lanKhac, { nguoiDong, luc: iso(vn('27 15:20')) }), r)
    }
    const rieng = taoKho({ don: [don({})], dong: [DONG({ ...HOM_TRUOC, userId: 'u2', orderCode: 'TESTVN062' })] })
    dung('đơn khác đã đóng ⇒ không có khoá lanKhac', bang(Object.keys((await dong(rieng, 'TESTVN061')).d).sort(), khuon))
    const docHong = taoKho({ don: [don({})], dong: [DONG({ ...HOM_TRUOC, userId: 'u2' })], hong: (ten, a) => ten === 'packingLog' && a.where?.NOT && loiCsdl('P1001') })
    const dh = [await dong(docHong, 'TESTVN061'), await bu(docHong, 'TESTVN061', vn('27 21:10'))]
    dung('đọc lượt khác bị hỏng ⇒ bỏ khoá, hai lượt vẫn ghi xong', dh.every((r) => r.ma === 200 && r.d.daGhi && bang(Object.keys(r.d).sort(), khuon)) && docHong.dong.length === 3, dh)
    const cungLuc = taoKho({ don: [don({})] })
    const cl = await Promise.all([dong(cungLuc, 'TESTVN061'), dong(cungLuc, 'TEST01', {}, 'u2')])
    dung('hai người gửi đúng cùng lúc, hai mã khác nhau ⇒ hai lượt cùng một mã, ít nhất một người được báo', cungLuc.dong.length === 2 && cungLuc.dong.every((r) => r.orderCode === 'TESTVN061')
        && cl.every((r) => r.d.daGhi) && cl.some((r) => r.d.lanKhac), cl)

    // ── các nơi đọc nhật ký nối được lượt vừa ghi ─────────────────────────────────────────────────────
    for (const [ten, quet] of [['Caps Lock', 'testvn061'], ['mã đơn trên tem', 'TEST01']] as const) {
        const noi = taoKho({ don: [don({ shipByDate: new Date(vn('28 18:00')) })] })
        const chuaGoi = await docDonSapTre(noi.prisma)
        await dong(noi, quet)
        await dong(noi, 'TESTVN061', {}, 'u2')
        const dk = await goi(noi, onlineOrdersRouter, 'get', '/bang-dieu-khien', { ai: 'chu' })
        dung(`quét bằng ${ten}, người khác quét lại bằng mã vận đơn: bảng điều khiển nối ra đơn, đếm MỘT đơn, doanh số không cộng đôi`, dk.ma === 200 && dk.d.theoLucDong.khongNoiDuoc === 0
            && dk.d.theoLucDong.tien === 100000 && dk.d.dongGoi.daDongHomNay === 1, dk.d?.theoLucDong ?? dk)
        const bot = await kiemTin(noi.prisma, { ma: 'TESTVN061' }, {})
        dung('… bot kiểm mã vận đơn: ĐÃ GÓI', /đã gói/.test(bot.traLoi) && !/CHƯA GÓI/.test(bot.traLoi), bot.traLoi)
        const lay = await kiemTin(noi.prisma, { noiDung: 'spx' }, {})
        dung('… bot danh sách chờ ĐVVC lấy: có đơn đó, không còn đơn chưa gói', lay.dvvc?.daGoi === 1 && lay.dvvc.chuaGoi === 0, lay)
        const nhac = await docDonSapTre(noi.prisma)
        dung('… tin nhắc sắp trễ: chưa đóng thì nhắc, đóng rồi thì thôi', chuaGoi.tong.sapToiChuaGoi === 1 && chuaGoi.coViec && nhac.tong.sapToiDaGoi === 1 && nhac.tong.sapToiChuaGoi === 0 && !nhac.coViec, [chuaGoi.tong, nhac.tong])
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
