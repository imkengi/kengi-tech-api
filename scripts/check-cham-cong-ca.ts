/**
 * Bộ soát CHẤM CÔNG — POST/PUT/DELETE/GET /api/attendance (10/11/2026, viết lại 01/12/2026).
 *   npx tsx scripts/check-cham-cong-ca.ts
 *
 * 10/11: POST chỉ đọc { userId, userName, role, date, note }, đặt checkIn = LÚC GỬI, không có checkOut. "Chốt ca" của
 * POS web gửi checkIn = đầu ca + checkOut = lúc chốt ⇒ mọi bản ghi ca mang giờ vào = giờ chốt, không giờ ra (ca 0 phút).
 * PUT checkOut hỏng (new Date('rác')) lọt xuống Prisma ⇒ 500.
 *
 * 01/12 (soát phần Nhân sự):
 *  - QUYỀN: trước đây cả năm route chỉ cần đăng nhập — thu ngân sửa / xoá được bảng công cả tiệm. Nay xem / chấm hộ /
 *    sửa / xoá cần attendance.*; TỰ PHỤC VỤ (chấm công, xem, đóng công đang mở CỦA CHÍNH MÌNH) giữ cho Chốt ca POS.
 *  - MỘT NGƯỜI MỘT NGÀY (VN) MỘT DÒNG: POST gặp dòng cùng ngày thì gộp (vào sớm nhất, ra muộn nhất) — như đóng gói.
 *  - Lọc ?date= theo NGÀY VN (trước đây ngày UTC ⇒ ca 00:00–07:00 sáng rơi sang hôm trước).
 *  - Tên hiện = tên trong danh sách Nhân viên (đóng gói từng ghi EMAIL vào userName).
 *  - Bỏ đệm 300 giây (đệm trong bộ nhớ từng bản Cloud Run).
 *
 * Không DB: chạy handler THẬT (bỏ authMiddleware, gắn sẵn req.user) với storePrisma giả.
 */
import attendanceRouter from '../src/routes/attendance'
import { docGioCa, docGioRa, laLoiGio, LECH_DONG_HO_MS, gopChamCong } from '../src/lib/chamCong'
import { khoangNgayVN, ngayVN } from '../src/lib/lichCa'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const cacBuoc = (router: any, method: string, duong: string): Function[] =>
    router.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.map((l: any) => l.handle) || []

type BanGhi = Record<string, any>
type NguoiDung = { id: string; name?: string | null; username?: string | null; email?: string | null; role: string; permissions?: string | null; employeeStatus?: string }

const NGUOI: NguoiDung[] = [
    { id: 'u1', name: 'Chủ Tiệm', email: 'a@b.c', role: 'owner', employeeStatus: 'active' },
    { id: 'u2', name: 'Bán Hàng', email: 'ban@b.c', role: 'staff', employeeStatus: 'active' },
    { id: 'tn', name: 'Thu Ngân', email: 'tn@b.c', role: 'cashier', permissions: null, employeeStatus: 'active' },
    { id: 'ql', name: 'Quản Lý', email: 'ql@b.c', role: 'manager', permissions: null, employeeStatus: 'active' },
    { id: 'xem', name: 'Chỉ Xem', email: 'xem@b.c', role: 'manager', permissions: JSON.stringify(['attendance.view']), employeeStatus: 'active' },
    { id: 'nghi', name: 'Đã Nghỉ', email: 'nghi@b.c', role: 'staff', employeeStatus: 'inactive' },
]

const ms = (v: any) => (v instanceof Date ? v.getTime() : new Date(v).getTime())
function khop(r: BanGhi, where: any): boolean {
    for (const [k, v] of Object.entries(where || {})) {
        if (v && typeof v === 'object' && !(v instanceof Date)) {
            const x = ms(r[k])
            const o: any = v
            if (o.gte !== undefined && !(x >= ms(o.gte))) return false
            if (o.gt !== undefined && !(x > ms(o.gt))) return false
            if (o.lt !== undefined && !(x < ms(o.lt))) return false
            if (o.lte !== undefined && !(x <= ms(o.lte))) return false
        } else if (r[k] !== v) return false
    }
    return true
}

function taoPrismaGia(ban: BanGhi[], nguoi: NguoiDung[] = NGUOI) {
    const goi: string[] = []
    let seq = 0
    const prisma: any = {
        attendance: {
            create: async (a: any) => {
                goi.push('create')
                if (ban.some((x) => x.id === a.data.id)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' })
                const r = { id: `a${ban.length + 1}-${++seq}`, createdAt: new Date(Date.now() + seq), ...a.data }
                ban.push(r)
                return { ...r }
            },
            update: async (a: any) => {
                goi.push('update')
                const r = ban.find((x) => x.id === a.where.id)
                if (!r) throw new Error('Record to update not found')
                Object.assign(r, a.data)
                return { ...r }
            },
            deleteMany: async (a: any) => {
                goi.push('deleteMany')
                const truoc = ban.length
                for (let i = ban.length - 1; i >= 0; i--) if (khop(ban[i], a.where)) ban.splice(i, 1)
                return { count: truoc - ban.length }
            },
            findUnique: async (a: any) => {
                goi.push('findUnique')
                const r = ban.find((x) => x.id === a.where.id)
                return r ? { ...r } : null
            },
            findFirst: async (a: any) => {
                goi.push('findFirst')
                const ds = ban.filter((x) => khop(x, a.where)).sort((p, q) => ms(p.createdAt) - ms(q.createdAt))
                return ds[0] ? { ...ds[0] } : null
            },
            findMany: async (a: any) => {
                goi.push('findMany')
                return ban.filter((x) => khop(x, a?.where)).map((x) => ({ ...x }))
            },
        },
        user: {
            findUnique: async (a: any) => {
                const u = nguoi.find((x) => x.id === a.where.id)
                return u ? { ...u } : null
            },
            findMany: async () => nguoi.map((u) => ({ ...u })),
            count: async (a: any) => nguoi.filter((u) => khop(u, a?.where)).length,
        },
    }
    return { prisma, goi }
}

async function goiRoute(method: string, duong: string, prisma: any, opts: { body?: any; params?: any; query?: any; nguoi?: string } = {}) {
    const buoc = cacBuoc(attendanceRouter, method, duong)
    if (!buoc.length) throw new Error(`không thấy route ${method} ${duong}`)
    const ai = NGUOI.find((u) => u.id === (opts.nguoi || 'u1'))!
    const req: any = {
        params: opts.params || {}, query: opts.query || {}, headers: {}, method: method.toUpperCase(), body: opts.body,
        storePrisma: prisma, user: { userId: ai.id, email: ai.email, role: ai.role, storeSchema: 'store_thu_cham_cong', branchId: 'cn1' },
    }
    const res: any = { ma: 200, than: null as any, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma as number, than: res.than }
}

const iso = (d: Date | null | undefined) => (d instanceof Date ? d.toISOString() : d)
const dem = (goi: string[], ten: string) => goi.filter((x) => x === ten).length

async function main() {
    // ── hàm thuần: đọc giờ ──────────────────────────────────────────────────────────────────────────────
    const now = new Date('2026-11-10T09:31:00.000Z')
    const dau = '2026-11-10T01:00:00.000Z', cuoi = '2026-11-10T09:30:00.000Z'

    const a = docGioCa({}, now)
    dung('không gửi giờ ⇒ như cũ: vào = bây giờ, chưa ra, ngày = bây giờ (nút Check-in không đổi)',
        !laLoiGio(a) && iso(a.checkIn) === iso(now) && a.checkOut === null && iso(a.date) === iso(now), a)

    const b = docGioCa({ checkIn: dau, checkOut: cuoi, status: 'present' }, now)
    dung('Chốt ca POS web (checkIn đầu ca, checkOut lúc chốt) ⇒ GIỮ đúng hai giờ, ngày công = giờ vào',
        !laLoiGio(b) && iso(b.checkIn) === dau && iso(b.checkOut) === cuoi && iso(b.date) === dau, b)

    const c = docGioCa({ checkin: dau, checkout: cuoi }, now)
    dung('nhận cả checkin/checkout chữ thường (đúng trang Tài liệu API)', !laLoiGio(c) && iso(c.checkIn) === dau && iso(c.checkOut) === cuoi, c)

    const d = docGioCa({ checkIn: cuoi, checkOut: dau }, now)
    dung('giờ ra TRƯỚC giờ vào ⇒ lỗi (không lặng lẽ lưu)', laLoiGio(d) && /trước/.test(d.loi), d)

    const e = docGioCa({ checkIn: new Date(now.getTime() + LECH_DONG_HO_MS + 60_000).toISOString() }, now)
    dung('giờ vào ở tương lai (quá 5 phút lệch đồng hồ) ⇒ lỗi', laLoiGio(e) && /tương lai/.test(e.loi), e)

    const f = docGioCa({ checkIn: new Date(now.getTime() + 4 * 60_000).toISOString() }, now)
    dung('lệch đồng hồ ≤ 5 phút ⇒ vẫn nhận', !laLoiGio(f), f)

    const g = docGioCa({ checkIn: 'rác' }, now)
    dung('giờ vào không đọc được ⇒ lỗi nêu nguyên giá trị (KHÔNG thay bằng bây giờ)', laLoiGio(g) && /checkIn/.test(g.loi) && /rác/.test(g.loi), g)

    const h = docGioCa({ checkOut: { a: 1 } }, now)
    dung('giờ ra sai kiểu (object) ⇒ lỗi', laLoiGio(h), h)

    const i = docGioCa({ checkIn: Date.parse(dau) }, now)
    dung('giờ vào dạng số mili-giây ⇒ nhận', !laLoiGio(i) && iso(i.checkIn) === dau, i)

    const j = docGioCa({ checkIn: dau, date: '2026-11-09' }, now)
    dung('có gửi date ⇒ dùng date đó làm ngày công', !laLoiGio(j) && iso(j.date) === new Date('2026-11-09').toISOString(), j)

    const k = docGioCa({ date: 'không phải ngày' }, now)
    dung('date hỏng ⇒ lỗi (trước đây Invalid Date lọt xuống Prisma ⇒ 500)', laLoiGio(k), k)

    const l = docGioCa({ checkOut: dau }, now)
    dung('chỉ gửi giờ ra (đã qua) mà không giờ vào ⇒ vào = bây giờ ⇒ ra trước vào ⇒ lỗi', laLoiGio(l), l)

    dung('docGioRa: không gửi ⇒ null', docGioRa({}, now) === null)
    dung('docGioRa: hỏng ⇒ lỗi', laLoiGio(docGioRa({ checkOut: 'rác' }, now)))
    const m = docGioRa({ checkout: cuoi }, now)
    dung('docGioRa: chữ thường ⇒ nhận', m instanceof Date && iso(m) === cuoi, m)
    dung('docGioRa: tương lai ⇒ lỗi', laLoiGio(docGioRa({ checkOut: '2099-01-01T00:00:00Z' }, now)))

    // ── hàm thuần: gộp một người một ngày ─────────────────────────────────────────────────────────────────
    {
        const t = (s: string) => new Date(`2026-11-20T${s}:00.000Z`)
        const g1 = gopChamCong({ checkIn: t('01:00'), checkOut: t('05:00'), note: 'đóng gói', role: 'staff' },
            { checkIn: t('00:30'), checkOut: t('10:00'), note: 'Ca POS', role: 'cashier' })
        dung('gộp: vào SỚM hơn + ra MUỘN hơn ⇒ lấy cả hai; vai trò có sẵn thì giữ, ghi chú mới nối dưới ghi chú có sẵn',
            iso(g1.checkIn as Date) === iso(t('00:30')) && iso(g1.checkOut as Date) === iso(t('10:00')) && g1.note === 'đóng gói\nCa POS' && !('role' in g1), g1)
        const g1b = gopChamCong({ checkIn: t('00:30'), checkOut: t('10:00'), note: 'đóng gói\nCa POS', role: 'staff' },
            { checkIn: t('05:00'), checkOut: t('10:00'), note: 'Ca POS', role: 'cashier' })
        dung('gộp: gửi lại ca thứ hai trong ngày ⇒ {} (ghi chú không lặp)', Object.keys(g1b).length === 0, g1b)
        const g1c = gopChamCong({ checkIn: t('00:30'), checkOut: t('10:00'), note: 'x'.repeat(1990), role: 'staff' }, { checkIn: t('05:00'), checkOut: t('10:00'), note: 'Ca POS thiếu 5.000' })
        dung('gộp: ghi chú đã quá dài ⇒ giữ nguyên cái cũ', !('note' in g1c), g1c)
        const g2 = gopChamCong({ checkIn: t('01:00'), checkOut: null, note: null, role: null },
            { checkIn: t('02:00'), checkOut: null, note: 'x', role: 'staff' })
        dung('gộp: vào muộn hơn ⇒ giữ giờ vào cũ; ghi chú / vai trò trống ⇒ điền', !('checkIn' in g2) && !('checkOut' in g2) && g2.note === 'x' && g2.role === 'staff', g2)
        const g3 = gopChamCong({ checkIn: t('01:00'), checkOut: t('05:00'), note: 'a', role: 'b' },
            { checkIn: t('01:00'), checkOut: t('05:00'), note: 'a', role: 'b' })
        dung('gộp: gửi lại y hệt ⇒ {} (không ghi gì — gửi lại an toàn)', Object.keys(g3).length === 0, g3)
        const g4 = gopChamCong({ checkIn: t('01:00'), checkOut: t('09:00'), note: null, role: null },
            { checkIn: t('03:00'), checkOut: t('04:00') })
        dung('gộp: ca nằm GỌN trong công sẵn có ⇒ không đổi giờ', Object.keys(g4).length === 0, g4)
    }

    // ── handler THẬT: chấm công (chủ tiệm) ──────────────────────────────────────────────────────────────
    const truoc = Date.now()
    {
        const ban: BanGhi[] = []
        const { prisma, goi } = taoPrismaGia(ban)
        const gioDau = new Date(Date.now() - 8 * 3600_000).toISOString()
        const gioCuoi = new Date(Date.now() - 60_000).toISOString()
        const r = await goiRoute('post', '/', prisma, {
            body: { userId: 'u1', userName: 'Chủ Tiệm', role: 'owner', checkIn: gioDau, checkOut: gioCuoi, status: 'present', note: 'Ca POS: 12 đơn' },
        })
        dung('POST chốt ca POS ⇒ 201, lưu ĐÚNG giờ vào / ra gửi lên',
            r.ma === 201 && iso(ban[0]?.checkIn) === gioDau && iso(ban[0]?.checkOut) === gioCuoi && iso(ban[0]?.date) === gioDau,
            { ma: r.ma, than: r.than, ban })
        dung('POST: giữ branchId của phiên + ghi chú', ban[0]?.branchId === 'cn1' && ban[0]?.note === 'Ca POS: 12 đơn', ban[0])

        const r2 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', userName: 'tên gõ tay', role: 'staff' } })
        const vao = ban[1]?.checkIn instanceof Date ? ban[1].checkIn.getTime() : 0
        dung('POST trang Chấm công (không gửi giờ) ⇒ 201, vào = lúc gửi, chưa ra — như cũ',
            r2.ma === 201 && vao >= truoc - 1000 && vao <= Date.now() + 1000 && ban[1]?.checkOut === null, { ma: r2.ma, ban: ban[1] })
        dung('POST: tên lưu = tên trong danh sách Nhân viên (không tin tên gõ tay / email)', ban[1]?.userName === 'Bán Hàng', ban[1])

        const r3 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', checkIn: 'rác' } })
        dung('POST giờ vào hỏng ⇒ 400 nêu lỗi, KHÔNG tạo bản ghi', r3.ma === 400 && /checkIn/.test(r3.than?.error || '') && dem(goi, 'create') === 2, { ma: r3.ma, than: r3.than, goi })

        const r4 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', checkIn: gioCuoi, checkOut: gioDau } })
        dung('POST giờ ra trước giờ vào ⇒ 400', r4.ma === 400, r4)

        const r5 = await goiRoute('post', '/', prisma, { body: { userName: 'Bán Hàng' } })
        dung('POST thiếu userId ⇒ 400', r5.ma === 400 && /userId/.test(r5.than?.error || ''), r5)

        const r6 = await goiRoute('post', '/', prisma, { body: { userId: 'khong-co-ai' } })
        dung('POST userId không có trong danh sách Nhân viên ⇒ 404, KHÔNG tạo', r6.ma === 404 && dem(goi, 'create') === 2, r6)

        const r7 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', status: 'bừa' } })
        dung('POST trạng thái lạ ⇒ 400', r7.ma === 400 && /Trạng thái/.test(r7.than?.error || ''), r7)
    }

    // ── gộp cùng NGÀY VN ────────────────────────────────────────────────────────────────────────────────
    {
        // 20/11 giờ VN: đóng gói mở công 08:00–12:00 (01:00Z–05:00Z)
        const ban: BanGhi[] = [{
            id: 'dg', userId: 'u2', userName: 'ban@b.c', role: 'staff', createdAt: new Date('2026-11-20T01:00:00Z'),
            date: new Date('2026-11-20T01:00:00Z'), checkIn: new Date('2026-11-20T01:00:00Z'), checkOut: new Date('2026-11-20T05:00:00Z'),
            status: 'present', note: 'Tự chấm công từ việc đóng gói',
        }]
        const { prisma, goi } = taoPrismaGia(ban)
        const g1 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', checkIn: '2026-11-20T00:30:00Z', checkOut: '2026-11-20T10:00:00Z', note: 'Ca POS' } })
        dung('POST cùng ngày VN với công đóng gói ⇒ 200 gop:true, VẪN MỘT dòng, vào 07:30 / ra 17:00 VN',
            g1.ma === 200 && g1.than?.gop === true && ban.length === 1
            && iso(ban[0].checkIn) === '2026-11-20T00:30:00.000Z' && iso(ban[0].checkOut) === '2026-11-20T10:00:00.000Z', { g1, ban })
        dung('gộp: ghi chú đóng gói GIỮ nguyên, ghi chú chốt ca xuống dòng dưới; tên trả về = tên Nhân viên',
            ban[0].note === 'Tự chấm công từ việc đóng gói\nCa POS' && g1.than?.data?.userName === 'Bán Hàng', g1.than)

        const capNhat = dem(goi, 'update')
        const g2 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', checkIn: '2026-11-20T00:30:00Z', checkOut: '2026-11-20T10:00:00Z' } })
        dung('POS gửi lại y hệt (mạng chập chờn) ⇒ 200, không ghi thêm, không đẻ dòng trùng',
            g2.ma === 200 && dem(goi, 'update') === capNhat && ban.length === 1 && !!g2.than?.data?.checkOut, { g2, goi })

        // 23:30 VN 20/11 = 16:30Z 20/11; 00:30 VN 21/11 = 17:30Z 20/11 — CÙNG ngày UTC, KHÁC ngày VN
        const g3 = await goiRoute('post', '/', prisma, { body: { userId: 'u2', checkIn: '2026-11-20T17:30:00Z', checkOut: '2026-11-20T20:00:00Z' } })
        dung('ca 00:30 sáng VN hôm sau (cùng ngày UTC) ⇒ 201 dòng MỚI — tách ngày theo giờ VN, không theo UTC',
            g3.ma === 201 && ban.length === 2, { g3, ban })

        const g4 = await goiRoute('post', '/', prisma, { body: { userId: 'u1', checkIn: '2026-11-20T02:00:00Z', checkOut: '2026-11-20T03:00:00Z' } })
        dung('người KHÁC cùng ngày ⇒ dòng riêng (201)', g4.ma === 201 && ban.length === 3, g4)

        const ban2: BanGhi[] = []
        const hai = await Promise.all(['Ca 1', 'Ca 2'].map((note, i) => goiRoute('post', '/', taoPrismaGia(ban2).prisma, {
            body: { userId: 'u2', checkIn: `2026-11-20T0${1 + i * 4}:00:00Z`, checkOut: `2026-11-20T0${4 + i * 4}:00:00Z`, note } })))
        dung('hai lượt chấm công tới CÙNG LÚC, chưa có dòng nào ⇒ MỘT dòng, giờ vào sớm nhất, ra muộn nhất, đủ hai ghi chú',
            ban2.length === 1 && hai.map((r) => r.ma).sort().join() === '200,201' && ban2[0].note === 'Ca 1\nCa 2'
            && iso(ban2[0].checkIn) === '2026-11-20T01:00:00.000Z' && iso(ban2[0].checkOut) === '2026-11-20T08:00:00.000Z', { hai, ban2 })
    }

    // ── GET: lọc theo ngày VN, tên hiện ─────────────────────────────────────────────────────────────────
    {
        const ban: BanGhi[] = [
            // 01:00 VN 01/12 — ngày UTC vẫn là 30/11
            { id: 'r1', userId: 'u1', userName: 'a@b.c', createdAt: new Date(1), date: new Date('2026-11-30T18:00:00Z'), checkIn: new Date('2026-11-30T18:00:00Z'), checkOut: null, status: 'present' },
            // 23:00 VN 30/11
            { id: 'r2', userId: 'u2', userName: 'ban@b.c', createdAt: new Date(2), date: new Date('2026-11-30T16:00:00Z'), checkIn: new Date('2026-11-30T16:00:00Z'), checkOut: null, status: 'late' },
        ]
        const { prisma } = taoPrismaGia(ban)
        const n1 = await goiRoute('get', '/', prisma, { query: { date: '2026-12-01' } })
        dung('GET ?date=2026-12-01 ⇒ chỉ công 01:00 sáng VN 01/12 (trước đây lọc ngày UTC ⇒ rơi sang 30/11)',
            n1.ma === 200 && n1.than?.data?.length === 1 && n1.than.data[0].id === 'r1', n1.than)
        const n2 = await goiRoute('get', '/', prisma, { query: { date: '2026-11-30' } })
        dung('GET ?date=2026-11-30 ⇒ chỉ công 23:00 VN 30/11', n2.than?.data?.length === 1 && n2.than.data[0].id === 'r2', n2.than)
        const n3 = await goiRoute('get', '/', prisma, { query: { from: '2026-11-30', to: '2026-12-01' } })
        dung('GET ?from=&to= ⇒ cả hai ngày', n3.than?.data?.length === 2, n3.than)
        dung('GET: tên hiện = tên Nhân viên, không phải EMAIL đóng gói từng ghi',
            n3.than?.data?.find((x: any) => x.id === 'r1')?.userName === 'Chủ Tiệm' && n3.than?.data?.find((x: any) => x.id === 'r2')?.userName === 'Bán Hàng', n3.than)
        const n4 = await goiRoute('get', '/', prisma, { query: { date: '30/11/2026' } })
        dung('GET ?date= sai dạng ⇒ 400 (không lặng lẽ trả rỗng)', n4.ma === 400, n4)
    }

    // ── PUT / DELETE ────────────────────────────────────────────────────────────────────────────────────
    {
        const ban: BanGhi[] = [{ id: 'a1', userId: 'u1', userName: 'Chủ Tiệm', createdAt: new Date(), checkIn: new Date(Date.now() - 3600_000), checkOut: null, date: new Date(), status: 'present', note: 'giữ' }]
        const { prisma, goi } = taoPrismaGia(ban)
        const q = { date: ngayVN(new Date()) }
        const g1 = await goiRoute('get', '/', prisma, { query: q })
        dung('GET danh sách ⇒ 200, 1 bản ghi chưa ra', g1.ma === 200 && g1.than?.data?.length === 1 && g1.than.data[0].checkOut === null, g1)

        const ra = new Date(Date.now() - 60_000).toISOString()
        const p1 = await goiRoute('put', '/:id', prisma, { params: { id: 'a1' }, body: { checkOut: ra, note: null, status: null } })
        dung('PUT check-out (Android gửi kèm note:null, status:null) ⇒ 200, lưu giờ ra, GIỮ ghi chú',
            p1.ma === 200 && iso(ban[0].checkOut) === ra && ban[0].note === 'giữ' && ban[0].status === 'present', { p1, ban })

        const g2 = await goiRoute('get', '/', prisma, { query: q })
        dung('GET sau PUT ⇒ thấy giờ ra MỚI ngay (không còn đệm 300 giây)', iso(g2.than?.data?.[0]?.checkOut) === ra, g2.than)

        const p2 = await goiRoute('put', '/:id', prisma, { params: { id: 'a1' }, body: { checkOut: 'rác' } })
        dung('PUT giờ ra hỏng ⇒ 400 (trước đây 500), KHÔNG ghi', p2.ma === 400 && dem(goi, 'update') === 1, { p2, goi })

        const p3 = await goiRoute('put', '/:id', prisma, { params: { id: 'a1' }, body: { checkOut: new Date(Date.now() - 2 * 3600_000).toISOString() } })
        dung('PUT giờ ra trước giờ vào ⇒ 400', p3.ma === 400, p3)

        const p4 = await goiRoute('put', '/:id', prisma, { params: { id: 'a1' }, body: { note: '' } })
        dung('PUT note "" ⇒ xoá ghi chú', p4.ma === 200 && ban[0].note === null, { p4, ban })

        const p5 = await goiRoute('put', '/:id', prisma, { params: { id: 'a1' }, body: { status: 'nghỉ' } })
        dung('PUT trạng thái lạ ⇒ 400', p5.ma === 400, p5)

        const p6 = await goiRoute('put', '/:id', prisma, { params: { id: 'khong-co' }, body: { checkOut: ra } })
        dung('PUT mã không tồn tại ⇒ 404 (trước đây 500)', p6.ma === 404, p6)

        const d1 = await goiRoute('delete', '/:id', prisma, { params: { id: 'a1' } })
        const g3 = await goiRoute('get', '/', prisma, { query: q })
        dung('DELETE rồi GET ⇒ danh sách rỗng', d1.ma === 200 && g3.than?.data?.length === 0, { d1, g3: g3.than })
        const d2 = await goiRoute('delete', '/:id', prisma, { params: { id: 'a1' } })
        dung('DELETE lần hai ⇒ 404 (trước đây 500)', d2.ma === 404, d2)
    }

    // ── /stats: hôm nay theo giờ VN, tỉ lệ trên người ĐANG LÀM ──────────────────────────────────────────
    {
        const dauNgay = khoangNgayVN(ngayVN(new Date())).gte.getTime()
        const ban: BanGhi[] = [
            { id: 's1', userId: 'u1', userName: 'x', createdAt: new Date(1), date: new Date(dauNgay + 60_000), checkIn: new Date(dauNgay + 60_000), checkOut: null, status: 'present' },
            { id: 's2', userId: 'u2', userName: 'x', createdAt: new Date(2), date: new Date(dauNgay + 120_000), checkIn: new Date(dauNgay + 120_000), checkOut: null, status: 'late' },
            { id: 's3', userId: 'tn', userName: 'x', createdAt: new Date(3), date: new Date(dauNgay - 60_000), checkIn: new Date(dauNgay - 60_000), checkOut: null, status: 'present' },
        ]
        const { prisma } = taoPrismaGia(ban)
        const s = await goiRoute('get', '/stats', prisma)
        const soDangLam = NGUOI.filter((u) => u.employeeStatus === 'active').length
        dung('/stats ⇒ đếm đúng hôm nay (giờ VN), tỉ lệ = (có mặt + muộn) / người ĐANG LÀM (bỏ người đã nghỉ)',
            s.ma === 200 && s.than?.data?.today === 2 && s.than.data.present === 1 && s.than.data.late === 1
            && s.than.data.totalEmployees === soDangLam && s.than.data.rate === Math.round((2 / soDangLam) * 100), s.than)
    }

    // ── QUYỀN: thu ngân chỉ tự phục vụ ──────────────────────────────────────────────────────────────────
    {
        const ban: BanGhi[] = [
            { id: 'cu-mo', userId: 'tn', userName: 'Thu Ngân', createdAt: new Date(1), date: new Date(), checkIn: new Date(Date.now() - 3600_000), checkOut: null, status: 'present' },
            { id: 'cu-dong', userId: 'tn', userName: 'Thu Ngân', createdAt: new Date(2), date: new Date(Date.now() - 86400_000), checkIn: new Date(Date.now() - 90000_000), checkOut: new Date(Date.now() - 86400_000), status: 'present' },
            { id: 'nguoi-khac', userId: 'u2', userName: 'Bán Hàng', createdAt: new Date(3), date: new Date(), checkIn: new Date(Date.now() - 3600_000), checkOut: null, status: 'present' },
        ]
        const { prisma, goi } = taoPrismaGia(ban)
        const tn = { nguoi: 'tn' }
        const x1 = await goiRoute('get', '/', prisma, { ...tn, query: { userId: 'tn' } })
        dung('thu ngân: xem công CỦA MÌNH ⇒ 200 (POS tra trước khi gửi lại)', x1.ma === 200 && x1.than?.data?.length === 2, x1)
        const x2 = await goiRoute('get', '/', prisma, { ...tn })
        dung('thu ngân: xem bảng công CẢ TIỆM ⇒ 403', x2.ma === 403, x2)
        const x3 = await goiRoute('get', '/', prisma, { ...tn, query: { userId: 'u2' } })
        dung('thu ngân: xem công người khác ⇒ 403', x3.ma === 403, x3)
        const x4 = await goiRoute('get', '/stats', prisma, { ...tn })
        dung('thu ngân: /stats ⇒ 403', x4.ma === 403, x4)

        const raMo = new Date(Date.now() - 60_000).toISOString()
        const z0 = await goiRoute('put', '/:id', prisma, { ...tn, params: { id: 'cu-mo' }, body: { checkOut: raMo, status: 'late' } })
        dung('thu ngân: đóng công của mình mà kèm ĐỔI trạng thái ⇒ 403, không ghi gì', z0.ma === 403 && ban.find((r) => r.id === 'cu-mo')?.checkOut === null, z0)
        const z1 = await goiRoute('put', '/:id', prisma, { ...tn, params: { id: 'cu-mo' }, body: { checkOut: raMo } })
        dung('thu ngân: đóng công ĐANG MỞ của mình ⇒ 200', z1.ma === 200 && iso(ban.find((r) => r.id === 'cu-mo')?.checkOut) === raMo, z1)
        const z2 = await goiRoute('put', '/:id', prisma, { ...tn, params: { id: 'cu-dong' }, body: { checkOut: new Date(Date.now() - 1000).toISOString() } })
        dung('thu ngân: sửa giờ ra công ĐÃ ĐÓNG của mình (kéo dài hôm qua) ⇒ 403', z2.ma === 403, z2)
        const z3 = await goiRoute('put', '/:id', prisma, { ...tn, params: { id: 'nguoi-khac' }, body: { checkOut: raMo } })
        dung('thu ngân: sửa công người khác ⇒ 403', z3.ma === 403, z3)
        const z4 = await goiRoute('delete', '/:id', prisma, { ...tn, params: { id: 'cu-dong' } })
        dung('thu ngân: xoá công (kể cả của mình) ⇒ 403', z4.ma === 403 && ban.some((r) => r.id === 'cu-dong'), z4)

        const vao = new Date(Date.now() - 5 * 3600_000).toISOString(), raCa = new Date(Date.now() - 120_000).toISOString()
        const y1 = await goiRoute('post', '/', prisma, { ...tn, body: { userId: 'tn', checkIn: vao, checkOut: raCa, status: 'present', note: 'Ca POS' } })
        dung('thu ngân: Chốt ca POS cho CHÍNH MÌNH (sau khi đã đóng công) ⇒ 200/201 (không cần quyền attendance.*)', y1.ma === 200 || y1.ma === 201, y1)
        const taoTruoc = dem(goi, 'create')
        const y2 = await goiRoute('post', '/', prisma, { ...tn, body: { userId: 'u2' } })
        dung('thu ngân: chấm công HỘ người khác ⇒ 403, không tạo', y2.ma === 403 && dem(goi, 'create') === taoTruoc, y2)

        // quản lý chưa gán quyền chi tiết ⇒ theo vai trò (manager có 'attendance')
        const q1 = await goiRoute('get', '/', prisma, { nguoi: 'ql' })
        const q2 = await goiRoute('post', '/', prisma, { nguoi: 'ql', body: { userId: 'u1' } })
        const q3 = await goiRoute('delete', '/:id', prisma, { nguoi: 'ql', params: { id: 'nguoi-khac' } })
        dung('quản lý (theo vai trò): xem cả tiệm / chấm hộ / xoá ⇒ được', q1.ma === 200 && (q2.ma === 201 || q2.ma === 200) && q3.ma === 200, { q1: q1.ma, q2, q3 })

        // người được gán RIÊNG attendance.view ⇒ chỉ xem
        const v1 = await goiRoute('get', '/', prisma, { nguoi: 'xem' })
        const v2 = await goiRoute('post', '/', prisma, { nguoi: 'xem', body: { userId: 'u1' } })
        const v3 = await goiRoute('delete', '/:id', prisma, { nguoi: 'xem', params: { id: 'cu-dong' } })
        dung('chỉ có attendance.view: xem được, chấm hộ / xoá ⇒ 403', v1.ma === 200 && v2.ma === 403 && v3.ma === 403, { v1: v1.ma, v2: v2.ma, v3: v3.ma })
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}

main().catch((e) => {
    console.error(e)
    process.exit(1)
})
