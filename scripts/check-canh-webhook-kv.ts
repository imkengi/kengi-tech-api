/**
 * Kiểm BỘ CANH WEBHOOK KIOTVIET (02/01/2027) — cron/kiotvietWebhookWatchdog.ts
 *   npx tsx scripts/check-canh-webhook-kv.ts
 *
 * Bệnh 31/12/2026: tin hoá đơn / tồn kho / đặt hàng im 41 giờ, bộ canh chạy setInterval không ghi một dòng. Nay bộ canh chạy theo
 * nhịp ngoài, ĐO bằng chứng "KiotViet có hoá đơn mới mà Kengi chưa nhận tin", tự đăng ký lại, báo chủ shop. Mỗi luật có cả ca PHẢI
 * KÊU lẫn ca PHẢI IM: báo oan lúc nửa đêm (không có hoá đơn = im là bình thường) tai hại ngang im lặng khi mất hoá đơn.
 *
 * Prisma + KiotViet GIẢ (không CSDL, không mạng). Mã hoá đơn, địa chỉ, khoá đều bịa.
 */
import fs from 'fs'
import path from 'path'
import { canhMotCuaHang, gioKiotViet, docTrangThai, LOAI_TIN, type PhuThuoc } from '../src/cron/kiotvietWebhookWatchdog'
import { TIEU_DE_CANH_KV, nhomTinCanhKiotViet, QUYEN_XEM_CANH_KV } from '../src/lib/tinCanhKiotViet'
import { phanNhomThongBao, quyenXemTin } from '../src/routes/notifications'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — ${JSON.stringify(thucTe).slice(0, 600)}` : ''}`) }
}

const PHUT = 60_000, GIO = 60 * PHUT, NGAY = 24 * GIO
const KENGI = 'https://api.vi-du.test/api/kiotviet/webhook/SHOPTHU/token-bia'
const KHAC = 'https://tu-dong.vi-du.test/webhook/abc'
const CFG = { clientId: 'cid-bia', clientSecret: 'bi-mat-bia', retailer: 'shopthu', webhookToken: 'token-bia', syncInvoices: true, syncProducts: true, syncCustomers: true }
const GOC = new Date('2027-03-10T03:00:00.000Z')        // 10:00 giờ VN
const luc = (ms: number) => new Date(GOC.getTime() + ms)
/** Giờ kiểu KiotViet: giờ VN, không múi, 7 chữ số lẻ giây */
const gioKV = (d: Date) => new Date(d.getTime() + 7 * GIO).toISOString().replace('Z', '') + '0000'
const P1001 = () => Object.assign(new Error("Can't reach database server"), { code: 'P1001' })

interface DongLog { entity: string; mode: string; startedAt: Date; details?: string | null; errors?: string | null; status?: string }
const nhan = (t: string, d: Date): DongLog => ({ entity: `${t}.999`, mode: 'webhook', startedAt: d, status: 'success' })

function taoSp(logs: DongLog[] = [], o: { loiDoc?: boolean; loiThongBao?: boolean } = {}) {
    const tin: any[] = []
    const sp: any = {
        _logs: logs, _tin: tin, _o: o,
        kiotVietSyncLog: {
            findFirst: async (a: any) => {
                if (o.loiDoc) throw P1001()
                const w = a.where
                const ds = logs.filter(r => (!w.mode || r.mode === w.mode)
                    && (!w.entity?.startsWith || r.entity.startsWith(w.entity.startsWith))
                    && (!w.startedAt?.gte || r.startedAt.getTime() >= w.startedAt.gte.getTime()))
                    .sort((x, y) => y.startedAt.getTime() - x.startedAt.getTime())
                return ds[0] ? { startedAt: ds[0].startedAt } : null
            },
            findMany: async (a: any) => {
                if (o.loiDoc) throw P1001()
                const w = a.where
                return logs.filter(r => r.entity === w.entity && r.startedAt.getTime() >= w.startedAt.gte.getTime())
                    .sort((x, y) => y.startedAt.getTime() - x.startedAt.getTime())
                    .slice(0, a.take).map(r => ({ startedAt: r.startedAt, details: r.details ?? null }))
            },
            create: async (a: any) => { logs.push({ ...a.data }); return a.data },
        },
        notification: {
            create: async (a: any) => {
                if (o.loiThongBao) throw P1001()
                const r = { id: `tb${tin.length + 1}`, ...a.data }
                tin.push(r)
                return r
            },
        },
    }
    return sp
}

/** Sáu webhook của Kengi, đang bật — ghiDe đổi từng loại (url / isActive / bỏ hẳn bằng null) */
function dsWebhook(ghiDe: Record<string, any> = {}) {
    return LOAI_TIN.map((t, i) => (t in ghiDe && ghiDe[t] === null ? null : { id: 100 + i, type: t, url: KENGI, isActive: true, ...(ghiDe[t] || {}) }))
        .filter(Boolean) as any[]
}

function taoKv(hooks0: any[], hoaDon: any[] = [], o: { loiList?: boolean; loiHoaDon?: boolean; loiTao?: boolean } = {}) {
    const goi: string[] = []
    let hooks = hooks0.map(w => ({ ...w }))
    const kv = {
        listWebhooks: async () => { goi.push('list'); if (o.loiList) throw new Error('KV 503'); return { data: hooks.map(w => ({ ...w })) } },
        deleteWebhook: async (_c: any, id: any) => { goi.push(`xoa:${id}`); hooks = hooks.filter(w => w.id !== id) },
        createWebhook: async (_c: any, type: string, url: string) => {
            goi.push(`tao:${type}`)
            if (o.loiTao) throw new Error('Type đã tồn tại')
            hooks.push({ id: `moi-${type}`, type, url, isActive: true })
        },
        invoices: async (_c: any, params: any, opts: any) => {
            goi.push(`hd:${params.fromPurchaseDate}|${opts?.pageSize}|${opts?.maxPages}|${params.includePayment}`)
            if (o.loiHoaDon) throw new Error('KV timeout')
            return { items: hoaDon.map(x => ({ ...x })) }
        },
    }
    return { kv, goi, o, dat: (h: any[]) => { hooks = h.map(w => ({ ...w })) }, hooks: () => hooks, hoaDon }
}

function taoDep(kv: any, now: Date, day: any[]): PhuThuoc {
    return { kv, bayGio: () => now, guiDay: async (_sp, title, body, extra) => { day.push({ title, body, extra }) } }
}

async function chay(sp: any, k: ReturnType<typeof taoKv>, now: Date, day: any[] = [], o: { chayThu?: boolean; thuMoc?: Date; cfg?: any } = {}) {
    k.goi.length = 0
    return canhMotCuaHang({ code: 'SHOPTHU', sp, cfg: o.cfg || CFG, myUrl: KENGI, chayThu: !!o.chayThu, thuMoc: o.thuMoc ?? null, dep: taoDep(k.kv, now, day) })
}
const dongCanh = (sp: any) => sp._logs.filter((r: DongLog) => r.entity === 'webhook-watchdog')
const coXoaTao = (goi: string[]) => goi.some(g => /^(xoa|tao):/.test(g))

async function main() {
    console.log('\n■ Giờ KiotViet (không múi ⇒ giờ VN) — chạy được ở mọi TZ')
    ok('7 chữ số lẻ giây', gioKiotViet('2027-01-02T08:02:41.3730000')?.toISOString() === '2027-01-02T01:02:41.373Z', gioKiotViet('2027-01-02T08:02:41.3730000'))
    ok('không lẻ giây', gioKiotViet('2027-01-02T08:02:41')?.toISOString() === '2027-01-02T01:02:41.000Z')
    ok('có Z giữ nguyên', gioKiotViet('2027-01-02T08:02:41.373Z')?.toISOString() === '2027-01-02T08:02:41.373Z')
    ok('có +07:00 giữ nguyên', gioKiotViet('2027-01-02T08:02:41+07:00')?.toISOString() === '2027-01-02T01:02:41.000Z')
    ok('rỗng / hỏng ⇒ null', gioKiotViet('') === null && gioKiotViet('abc') === null && gioKiotViet(null) === null && gioKiotViet(undefined) === null)

    console.log('\n■ Tin hoá đơn im có bằng chứng (ca 31/12) — PHẢI KÊU + tự đăng ký lại')
    {
        const logs = [nhan('invoice.update', luc(-41 * GIO)), nhan('stock.update', luc(-41 * GIO)), nhan('order.update', luc(-41 * GIO)),
            nhan('customer.update', luc(-10 * PHUT)), nhan('product.update', luc(-20 * PHUT))]
        const sp = taoSp(logs)
        const k = taoKv(dsWebhook(), [
            { code: 'HD-BIA-01', createdDate: gioKV(luc(-40 * GIO)), purchaseDate: gioKV(luc(-40 * GIO)) },
            { code: 'HD-BIA-02', createdDate: gioKV(luc(-30 * GIO)), purchaseDate: gioKV(luc(-30 * GIO)) },
        ])
        const day: any[] = []
        const kq = await chay(sp, k, GOC, day)
        const hd = k.goi.find(g => g.startsWith('hd:'))
        ok('hỏi KiotViet từ (tin cuối + 5 phút), một trang 100, không kèm thanh toán',
            hd === `hd:${new Date(luc(-41 * GIO).getTime() + 5 * PHUT).toISOString()}|100|1|false`, hd)
        ok('xoá rồi tạo lại hoá đơn + tồn kho + đặt hàng (cùng im từ trước)',
            ['xoa:100', 'tao:invoice.update', 'xoa:101', 'tao:stock.update', 'xoa:104', 'tao:order.update'].every(g => k.goi.includes(g)), k.goi)
        ok('KHÔNG đụng khách hàng / hàng hoá (vẫn đang về)', !k.goi.some(g => /customer|product|:102|:103/.test(g)), k.goi)
        ok('batLai đúng ba loại', JSON.stringify(kq.batLai) === JSON.stringify(['invoice.update', 'stock.update', 'order.update']), kq.batLai)
        ok('một thông báo, tiêu đề hoá đơn', sp._tin.length === 1 && sp._tin[0].title === TIEU_DE_CANH_KV.hoaDon && sp._tin[0].type === 'warning', sp._tin)
        const m = String(sp._tin[0]?.message || '')
        ok('câu báo nêu hoá đơn sớm nhất + số hoá đơn', m.includes('HD-BIA-01') && m.includes('2 hoá đơn mới'), m)
        ok('câu báo nói đã tự đăng ký lại ba đường tin', m.includes('đăng ký lại đường tin hoá đơn, tồn kho, đặt hàng'), m)
        ok('câu báo chỉ đường đồng bộ bù (KHÔNG tự bù)', m.includes('Đồng bộ theo khoảng ngày') && m.includes('Chạy thử (không ghi)') && m.includes('Ghi thật'), m)
        ok('câu báo nhắc tồn kho có thể lệch', m.includes('Tồn kho trong lúc ngừng'), m)
        ok('push: kênh có chuông don_hang, mang id tin', day.length === 1 && day[0].extra.nhom === 'don_hang' && day[0].extra.id === 'tb1' && day[0].extra.type === 'warning', day)
        const dc = dongCanh(sp)
        const tt = docTrangThai(dc[0]?.details)
        ok('một dòng nhật ký bộ canh, trạng thái đánh dấu đã báo "im" + đã tạo lại', dc.length === 1 && tt?.bao['invoice.update']?.van === 'im' && tt?.imTaoLai === true, dc)
        ok('dòng nhật ký: details KHÔNG phải JSON (trang Admin khỏi vẽ rác)', (() => { try { JSON.parse(dc[0].details); return false } catch { return true } })())

        console.log('\n■ Lượt sau, cùng sự cố — PHẢI IM (không tạo lại, không báo lại)')
        const day2: any[] = []
        await chay(sp, k, luc(10 * PHUT), day2)
        ok('không xoá / tạo', !coXoaTao(k.goi), k.goi)
        ok('không thêm thông báo', sp._tin.length === 1 && day2.length === 0, sp._tin.length)
        ok('không thêm dòng nhật ký', dongCanh(sp).length === 1)

        console.log('\n■ Sau 90 phút vẫn có hoá đơn mới không tin — báo "vẫn chưa" MỘT lần')
        k.hoaDon.push({ code: 'HD-BIA-03', createdDate: gioKV(luc(30 * PHUT)), purchaseDate: gioKV(luc(30 * PHUT)) })
        const day3: any[] = []
        await chay(sp, k, luc(90 * PHUT), day3)
        ok('báo "vẫn chưa gửi", có chuông', sp._tin.length === 2 && sp._tin[1].title === TIEU_DE_CANH_KV.vanIm && day3[0]?.extra?.nhom === 'don_hang', sp._tin.map((t: any) => t.title))
        ok('câu "vẫn chưa" nêu hoá đơn sau lần tạo lại + nhờ KiotViet', String(sp._tin[1]?.message).includes('HD-BIA-03') && String(sp._tin[1]?.message).includes('nhờ KiotViet'), sp._tin[1]?.message)
        ok('không tạo lại lần hai', !coXoaTao(k.goi), k.goi)
        await chay(sp, k, luc(100 * PHUT))
        ok('lượt sau nữa: không báo thêm', sp._tin.length === 2)

        console.log('\n■ Tin hoá đơn về lại — báo "đã về lại" MỘT lần, kênh im')
        logs.push(nhan('invoice.update', luc(110 * PHUT)))
        const day4: any[] = []
        await chay(sp, k, luc(120 * PHUT), day4)
        ok('báo đã về lại', sp._tin.length === 3 && sp._tin[2].title === TIEU_DE_CANH_KV.veLai && day4[0]?.extra?.nhom === 'he_thong', sp._tin.map((t: any) => t.title))
        ok('câu về lại nhắc đồng bộ bù', String(sp._tin[2]?.message).includes('đồng bộ bù'), sp._tin[2]?.message)
        await chay(sp, k, luc(130 * PHUT))
        ok('lượt sau: không báo về lại lần hai', sp._tin.length === 3)
    }

    console.log('\n■ PHẢI IM — tin hoá đơn mới về 20 phút trước: không hỏi KiotViet')
    {
        const sp = taoSp([nhan('invoice.update', luc(-20 * PHUT))])
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-09', createdDate: gioKV(luc(-10 * PHUT)) }])
        await chay(sp, k, GOC)
        ok('không gọi danh sách hoá đơn', !k.goi.some(g => g.startsWith('hd:')), k.goi)
        ok('không báo, không ghi', sp._tin.length === 0 && dongCanh(sp).length === 0)
    }

    console.log('\n■ PHẢI IM — ban đêm không có hoá đơn mới')
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO))])
        const k = taoKv(dsWebhook(), [])
        await chay(sp, k, GOC)
        ok('có hỏi KiotViet', k.goi.some(g => g.startsWith('hd:')))
        ok('không báo, không xoá/tạo, không ghi', sp._tin.length === 0 && !coXoaTao(k.goi) && dongCanh(sp).length === 0)
    }

    console.log('\n■ PHẢI IM — KiotViet trả hoá đơn cũ (lọc ngày không ăn) / hoá đơn tạo sát tin cuối')
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO))])
        const k = taoKv(dsWebhook(), [
            { code: 'HD-CU-1', createdDate: gioKV(luc(-400 * NGAY)) },
            { code: 'HD-CU-2', createdDate: gioKV(luc(-5 * GIO + 2 * PHUT)) },   // trong 5 phút chênh đồng hồ
        ])
        await chay(sp, k, GOC)
        ok('không báo oan', sp._tin.length === 0 && !coXoaTao(k.goi), { tin: sp._tin, goi: k.goi })
    }

    console.log('\n■ PHẢI IM — hoá đơn mới tạo 10 phút trước (KiotViet đang giao tin)')
    {
        const sp = taoSp([nhan('invoice.update', luc(-2 * GIO))])
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-10', createdDate: gioKV(luc(-10 * PHUT)) }])
        await chay(sp, k, GOC)
        ok('chưa đủ 20 phút ⇒ chưa báo', sp._tin.length === 0 && !coXoaTao(k.goi))
    }

    console.log('\n■ Hoá đơn trỏ HỆ THỐNG KHÁC (n8n) mà Kengi mới nhận 2 ngày trước — BÁO, KHÔNG giành lại')
    {
        const sp = taoSp([nhan('invoice.update', luc(-2 * NGAY))])
        const k = taoKv(dsWebhook({ 'invoice.update': { url: KHAC, isActive: false } }), [{ code: 'HD-BIA-11', createdDate: gioKV(luc(-GIO)) }])
        await chay(sp, k, GOC)
        ok('KHÔNG xoá / tạo webhook của hệ thống khác', !coXoaTao(k.goi), k.goi)
        ok('không cần hỏi hoá đơn (tình trạng đã là bằng chứng)', !k.goi.some(g => g.startsWith('hd:')), k.goi)
        const m = String(sp._tin[0]?.message || '')
        ok('báo có chuông, nêu địa chỉ hệ thống kia + đang tắt + nút thay thế', sp._tin.length === 1 && sp._tin[0].title === TIEU_DE_CANH_KV.hoaDon
            && m.includes('tu-dong.vi-du.test') && m.includes('đang tắt') && m.includes('Thay thế tất cả về Kengi'), sp._tin)
        ok('câu báo không lộ đường dẫn đầy đủ của hệ thống kia', !m.includes('/webhook/abc'), m)
        await chay(sp, k, luc(10 * PHUT))
        ok('lượt sau: không báo lại', sp._tin.length === 1)
    }
    {
        const sp = taoSp([])
        const k = taoKv(dsWebhook({ 'invoice.update': { url: KHAC } }), [{ code: 'HD-BIA-12', createdDate: gioKV(luc(-GIO)) }])
        await chay(sp, k, GOC)
        ok('PHẢI IM — cửa hàng vốn để hoá đơn cho hệ thống khác (Kengi chưa từng nhận)', sp._tin.length === 0 && !coXoaTao(k.goi) && dongCanh(sp).length === 0)
    }

    console.log('\n■ Webhook Kengi bị TẮT (khách hàng) — bật lại, báo nhẹ; tắt nữa trong 6 giờ thì bật lại mà không báo')
    {
        const logs = [nhan('invoice.update', luc(-5 * PHUT)), nhan('customer.update', luc(-GIO))]
        const sp = taoSp(logs)
        const k = taoKv(dsWebhook({ 'customer.update': { isActive: false } }))
        const day: any[] = []
        await chay(sp, k, GOC, day)
        ok('xoá rồi tạo lại đúng loại bị tắt', k.goi.includes('xoa:103') && k.goi.includes('tao:customer.update') && k.goi.filter(g => g.startsWith('tao:')).length === 1, k.goi)
        ok('báo nhẹ (kênh im)', sp._tin.length === 1 && sp._tin[0].title === TIEU_DE_CANH_KV.trucTrac && day[0]?.extra?.nhom === 'he_thong', sp._tin)
        ok('câu báo nói đã bật lại, KHÔNG nhắc đồng bộ bù hoá đơn', String(sp._tin[0]?.message).includes('đã bật lại') && !String(sp._tin[0]?.message).includes('Hoá đơn bán'), sp._tin[0]?.message)
        logs.push(nhan('customer.update', luc(5 * PHUT)))
        k.dat(dsWebhook({ 'customer.update': { isActive: false } }))
        await chay(sp, k, luc(2 * GIO))
        ok('tắt lại sau 2 giờ: vẫn bật lại', k.goi.includes('tao:customer.update'), k.goi)
        ok('…nhưng không báo (đã báo trong 6 giờ)', sp._tin.length === 1, sp._tin.length)
        ok('…và dòng nhật ký nói rõ chưa báo', String(dongCanh(sp).slice(-1)[0]?.errors).includes('Chưa báo chủ shop'), dongCanh(sp).slice(-1)[0]?.errors)
        logs.push(nhan('customer.update', luc(3 * GIO)))
        k.dat(dsWebhook({ 'customer.update': { isActive: false } }))
        await chay(sp, k, luc(7 * GIO))
        ok('tắt lại sau 7 giờ: báo lại', sp._tin.length === 2, sp._tin.length)
    }

    console.log('\n■ Webhook hoá đơn của Kengi BIẾN MẤT mà Kengi mới nhận — tạo lại + báo có chuông')
    {
        const sp = taoSp([nhan('invoice.update', luc(-3 * GIO))])
        const k = taoKv(dsWebhook({ 'invoice.update': null }))
        await chay(sp, k, GOC)
        ok('tạo (không xoá gì)', k.goi.includes('tao:invoice.update') && !k.goi.some(g => g.startsWith('xoa:')), k.goi)
        ok('báo có chuông + chỉ đồng bộ bù', sp._tin[0]?.title === TIEU_DE_CANH_KV.hoaDon && String(sp._tin[0]?.message).includes('không còn trong KiotViet')
            && String(sp._tin[0]?.message).includes('Hoá đơn bán'), sp._tin)
    }
    {
        const sp = taoSp([nhan('invoice.update', luc(-3 * GIO))])
        const k = taoKv(dsWebhook({ 'pricebook.update': null }))
        await chay(sp, k, GOC)
        ok('PHẢI IM — loại biến mất mà Kengi không nhận trong 30 ngày: để yên', !coXoaTao(k.goi) && sp._tin.length === 0, k.goi)
    }

    console.log('\n■ Tạo lại HỎNG — báo kèm nút bấm, lượt sau thử tiếp, về lại thì báo về lại')
    {
        const logs = [nhan('invoice.update', luc(-GIO))]
        const sp = taoSp(logs)
        const k = taoKv(dsWebhook({ 'invoice.update': { isActive: false } }), [], { loiTao: true })
        await chay(sp, k, GOC)
        const m = String(sp._tin[0]?.message || '')
        ok('báo "bật lại không được" + nút Đăng ký loại còn trống', sp._tin.length === 1 && m.includes('bật lại không được') && m.includes('Đăng ký loại còn trống'), m)
        ok('dòng nhật ký "failed", đánh dấu chưa chắc', dongCanh(sp)[0]?.status === 'failed' && docTrangThai(dongCanh(sp)[0]?.details)?.bao['invoice.update']?.chuaChac === true, dongCanh(sp)[0])
        await chay(sp, k, luc(10 * PHUT))
        ok('lượt sau (đã bị xoá, tạo hỏng): tạo tiếp, không báo lại', k.goi.includes('tao:invoice.update') && sp._tin.length === 1, { goi: k.goi, tin: sp._tin.length })
        k.o.loiTao = false
        await chay(sp, k, luc(20 * PHUT))
        ok('KiotViet hết lỗi: tạo được, vẫn không báo (cùng sự cố)', k.goi.includes('tao:invoice.update') && sp._tin.length === 1
            && String(dongCanh(sp).slice(-1)[0]?.errors).includes('sự cố này đã báo trước đó'), dongCanh(sp).slice(-1)[0]?.errors)
        logs.push(nhan('invoice.update', luc(25 * PHUT)))
        await chay(sp, k, luc(60 * PHUT))
        ok('nhận tin lại: báo đã về lại', sp._tin.length === 2 && sp._tin[1].title === TIEU_DE_CANH_KV.veLai, sp._tin.map((t: any) => t.title))
    }

    console.log('\n■ Ghi thông báo HỎNG — không đánh dấu đã báo; lượt sau báo nhưng KHÔNG tạo lại lần hai')
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO))], { loiThongBao: true })
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-20', createdDate: gioKV(luc(-4 * GIO)) }])
        await chay(sp, k, GOC)
        ok('đã tạo lại, chưa đánh dấu báo', k.goi.includes('tao:invoice.update') && Object.keys(docTrangThai(dongCanh(sp)[0]?.details)?.bao || {}).length === 0, dongCanh(sp)[0])
        sp._o.loiThongBao = false
        await chay(sp, k, luc(10 * PHUT))
        ok('lượt sau: báo được', sp._tin.length === 1 && sp._tin[0].title === TIEU_DE_CANH_KV.hoaDon, sp._tin)
        ok('…mà không xoá / tạo lại lần hai', !coXoaTao(k.goi), k.goi)
        ok('…câu báo nói đã tự đăng ký lại lúc lượt trước', String(sp._tin[0]?.message).includes('đã tự đăng ký lại đường tin hoá đơn lúc'), sp._tin[0]?.message)
    }

    console.log('\n■ CHẠY THỬ — không xoá/tạo, không báo, không ghi; trả câu SẼ báo')
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO)), nhan('stock.update', luc(-5 * GIO))])
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-30', createdDate: gioKV(luc(-4 * GIO)) }])
        const kq = await chay(sp, k, GOC, [], { chayThu: true })
        ok('chỉ đọc (list + hoá đơn)', !coXoaTao(k.goi) && k.goi.includes('list') && k.goi.some(g => g.startsWith('hd:')), k.goi)
        ok('không thông báo, không dòng nhật ký', sp._tin.length === 0 && dongCanh(sp).length === 0)
        ok('trả việc sẽ làm + câu sẽ báo', kq.batLai.some(b => b.startsWith('invoice.update (sẽ xoá rồi tạo lại)')) && String(kq.thongBao?.[0]).startsWith('(chạy thử)'), kq)
        ok('trả bằng chứng (mẫu mã hoá đơn)', kq.bangChung?.so === 1 && kq.bangChung?.mau[0]?.ma === 'HD-BIA-30', kq.bangChung)
    }
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * PHUT))])
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-31', createdDate: gioKV(luc(-2 * GIO)) }])
        const kq = await chay(sp, k, GOC, [], { chayThu: true, thuMoc: luc(-3 * GIO) })
        ok('chạy thử + thuMoc: giả tin cuối lúc thuMoc ⇒ thấy bằng chứng', kq.bangChung?.so === 1 && k.goi.some(g => g.startsWith(`hd:${new Date(luc(-3 * GIO).getTime() + 5 * PHUT).toISOString()}`)), { goi: k.goi, bc: kq.bangChung })
        await chay(sp, k, GOC, [], { chayThu: false, thuMoc: luc(-3 * GIO) })
        ok('chạy THẬT bỏ qua thuMoc (tin cuối thật 5 phút trước ⇒ không hỏi)', !k.goi.some(g => g.startsWith('hd:')) && sp._tin.length === 0, k.goi)
    }

    console.log('\n■ ĐỌC HỎNG ≠ KHÔNG CÓ')
    {
        const sp = taoSp([], { loiDoc: true })
        const k = taoKv(dsWebhook({ 'customer.update': { isActive: false } }))
        const kq = await chay(sp, k, GOC)
        ok('nhật ký đọc hỏng ⇒ thôi lượt, không xoá/tạo', !coXoaTao(k.goi) && kq.loi.some(l => l.includes('không đọc được nhật ký')), { goi: k.goi, loi: kq.loi })
    }
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO))])
        const k = taoKv(dsWebhook(), [], { loiHoaDon: true })
        const kq = await chay(sp, k, GOC)
        ok('hoá đơn KiotViet đọc hỏng ⇒ không báo, không tạo lại, ghi lỗi vào kết quả', sp._tin.length === 0 && !coXoaTao(k.goi) && kq.loi.some(l => l.includes('KV timeout')), kq.loi)
    }
    {
        const sp = taoSp([])
        const k = taoKv(dsWebhook(), [], { loiList: true })
        const kq = await chay(sp, k, GOC)
        ok('danh sách webhook đọc hỏng ⇒ dừng, báo lỗi trong kết quả', kq.loi.length === 1 && !coXoaTao(k.goi) && sp._tin.length === 0, kq.loi)
    }

    console.log('\n■ Cửa hàng TẮT đồng bộ hoá đơn — không soát tin hoá đơn (cửa nhận không ghi nhật ký loại đã tắt)')
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO))])
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-40', createdDate: gioKV(luc(-4 * GIO)) }])
        await chay(sp, k, GOC, [], { cfg: { ...CFG, syncInvoices: false } })
        ok('không hỏi hoá đơn, không báo', !k.goi.some(g => g.startsWith('hd:')) && sp._tin.length === 0, k.goi)
    }

    console.log('\n■ Dòng nhật ký bản cũ (không có dấu trạng thái) không làm hỏng')
    {
        const sp = taoSp([nhan('invoice.update', luc(-5 * GIO)), { entity: 'webhook-watchdog', mode: 'cron', startedAt: luc(-GIO), details: null, errors: 'bản cũ' },
            { entity: 'webhook-watchdog', mode: 'cron', startedAt: luc(-2 * GIO), details: '{"hoa-don":1}' }])
        const k = taoKv(dsWebhook(), [{ code: 'HD-BIA-50', createdDate: gioKV(luc(-4 * GIO)) }])
        await chay(sp, k, GOC)
        ok('vẫn báo sự cố mới', sp._tin.length === 1, sp._tin.length)
        ok('docTrangThai bỏ qua chuỗi lạ', docTrangThai(null) === null && docTrangThai('{"a":1}') === null && docTrangThai('CANH_WEBHOOK_KV {hong') === null)
    }

    console.log('\n■ Nhóm + quyền của tin bộ canh (chuông web + push dùng chung)')
    ok('hoá đơn ⇒ don_hang (có chuông)', phanNhomThongBao('warning', TIEU_DE_CANH_KV.hoaDon).nhom === 'don_hang' && phanNhomThongBao('warning', TIEU_DE_CANH_KV.vanIm).nhom === 'don_hang')
    ok('trục trặc / về lại ⇒ he_thong', phanNhomThongBao('warning', TIEU_DE_CANH_KV.trucTrac).nhom === 'he_thong' && phanNhomThongBao('warning', TIEU_DE_CANH_KV.veLai).nhom === 'he_thong')
    ok('route null (app chưa có màn KiotViet)', phanNhomThongBao('warning', TIEU_DE_CANH_KV.hoaDon).route === null)
    ok('chỉ người sửa được cài đặt thấy', JSON.stringify(quyenXemTin('warning', TIEU_DE_CANH_KV.hoaDon)) === JSON.stringify(QUYEN_XEM_CANH_KV))
    ok('tin warning khác GIỮ như cũ', phanNhomThongBao('warning', 'Yêu cầu mở chi nhánh đã duyệt').nhom === 'he_thong' && quyenXemTin('warning', 'Yêu cầu mở chi nhánh đã duyệt') === null)
    ok('tiêu đề lạ không phải tin bộ canh', nhomTinCanhKiotViet('KiotViet') === null)

    console.log('\n■ Nối dây: nhịp ngoài gọi bộ canh, hết setInterval')
    const goc = path.resolve(__dirname, '..')
    const tick = fs.readFileSync(path.join(goc, 'src/routes/cronTick.ts'), 'utf8')
    const index = fs.readFileSync(path.join(goc, 'src/index.ts'), 'utf8')
    ok('nhịp phút %10 === 3 mở bộ canh', /getUTCMinutes\(\) % 10 === 3\)[\s\S]{0,300}moCanhWebhookKV/.test(tick))
    ok('có đường POST /canh-webhook-kv chạy nhipCanhWebhookKV', /router\.post\('\/canh-webhook-kv'[\s\S]{0,300}nhipCanhWebhookKV/.test(tick))
    ok('index.ts không còn startKiotVietWebhookWatchdog', !/startKiotVietWebhookWatchdog/.test(index))

    console.log(`\n${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
