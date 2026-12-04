/**
 * Bộ soát NHẬT KÝ HOẠT ĐỘNG (/api/audit-logs) — npx tsx scripts/check-nhat-ky-hoat-dong.ts [đường router]
 *
 * Vì sao (05/12/2026, đọc mã 03/12): routes/auditLogs.ts có ba lỗ:
 *   1. POST lấy userId / userName / ipAddress từ body ⇒ thu ngân, khoá API… ghi được dòng nhật ký ĐỨNG TÊN NGƯỜI KHÁC, IP tuỳ ý,
 *      action tuỳ ý. Nhật ký không chỉ để xem: importReceipts.ts (demLanTraSauKhiLap) đếm dòng `pay_supplier` /
 *      `pay_supplier_batch` để CHẶN huỷ / xoá phiếu nhập ⇒ một dòng giả là khoá được việc huỷ phiếu.
 *   2. GET chỉ có authMiddleware ⇒ mọi tài khoản (thu ngân, tài xế…) đọc được 200 dòng nhật ký của cả cửa hàng.
 *   3. GET đệm 300 giây trong RAM TỪNG bản máy (prod không có Redis, tới 3 bản) ⇒ bản khác trả nhật ký cũ tới 5 phút.
 *
 * Cách soát:
 *   A. Dựng express THẬT như src/index.ts (`trust proxy` 1, express.json), gắn router THẬT (authMiddleware → requirePermission →
 *      handler), gọi HTTP thật trên 127.0.0.1. JWT ký bằng khoá thử, KHÔNG claim schema ⇒ authMiddleware giữ prisma giả.
 *      Bảng User / AuditLog trong bộ nhớ: prisma giả hiểu ĐÚNG các dạng where / select tuyến dùng, dạng lạ ⇒ ném (lờ điều
 *      kiện là xanh oan); user.findUnique KHÔNG select ⇒ ném (cả dòng User có hạt 2FA, hash mật khẩu).
 *   B. Quét src: mọi chỗ ĐỌC AuditLog bằng Prisma có lọc theo action ⇒ action đó KHÔNG được nằm trong HANH_DONG_TAY (POST ghi
 *      tay được). Thêm một chỗ đọc mới mà lọc theo action ghi tay được là đỏ ngay. Quét rỗng (không thấy 3 chỗ đọc đã biết) cũng đỏ.
 *   Không DB, không mạng ngoài.
 *
 * Thử ngược: router trước bản vá (origin/master b1c57c8) phải ĐỎ:
 *   git show b1c57c8:src/routes/auditLogs.ts > src/routes/_auditLogs_cu.ts
 *   npx tsx scripts/check-nhat-ky-hoat-dong.ts ../src/routes/_auditLogs_cu ; rm src/routes/_auditLogs_cu.ts
 */
import fs from 'fs'
import path from 'path'
import type { AddressInfo } from 'net'
import jwt from 'jsonwebtoken'
import express from 'express'

let soCa = 0
let loi = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    soCa++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet).slice(0, 600) : ''}`)
}

// ─── Kho giả ─────────────────────────────────────────────────────────────────
type Hang = {
    id: string; userId: string | null; userName: string | null; action: string; entity: string; entityId: string | null
    details: string | null; ipAddress: string | null; deviceInfo: string | null; createdAt: Date
}
type NguoiDung = { id: string; email: string; name: string; role: string; permissions: string }

const COT_NHAT_KY = ['userId', 'userName', 'action', 'entity', 'entityId', 'details', 'ipAddress', 'deviceInfo']
const COT_TIM_KIEM = ['userName', 'details', 'entity']

function taoKho(nguoi: NguoiDung[], nhatKy: Hang[]) {
    const goi: string[] = []
    const selectDaDung: string[] = []
    const bangUser = new Map(nguoi.map(n => [n.id, n]))
    let dem = 0
    const prisma = {
        user: {
            findUnique: async (args: any) => {
                goi.push('user.findUnique')
                const { where, select, ...con } = args || {}
                if (Object.keys(con).length) throw new Error(`prisma giả: user.findUnique tham số lạ ${JSON.stringify(con)}`)
                if (!where || Object.keys(where).length !== 1 || typeof where.id !== 'string') throw new Error(`prisma giả: where lạ ${JSON.stringify(where)}`)
                if (!select || typeof select !== 'object') throw new Error('prisma giả: user.findUnique KHÔNG select — trả cả dòng User (hạt 2FA, hash mật khẩu)')
                const cot = Object.keys(select).filter(k => select[k]).sort()
                selectDaDung.push(cot.join('+'))
                const u = bangUser.get(where.id)
                return u ? Object.fromEntries(cot.map(k => [k, (u as any)[k]])) : null
            },
        },
        auditLog: {
            findMany: async (args: any) => {
                goi.push('auditLog.findMany')
                const { where = {}, orderBy, take, ...con } = args || {}
                if (Object.keys(con).length) throw new Error(`prisma giả: findMany tham số lạ ${JSON.stringify(con)}`)
                if (JSON.stringify(orderBy) !== JSON.stringify({ createdAt: 'desc' })) throw new Error(`prisma giả: orderBy lạ ${JSON.stringify(orderBy)}`)
                if (typeof take !== 'number') throw new Error('prisma giả: thiếu take')
                const khop = (h: Hang): boolean => {
                    for (const [k, v] of Object.entries(where)) {
                        if (k === 'action' || k === 'entity') {
                            if (typeof v !== 'string') throw new Error(`prisma giả: điều kiện ${k} không phải chuỗi ${JSON.stringify(v)}`)
                            if ((h as any)[k] !== v) return false
                        } else if (k === 'OR') {
                            if (!Array.isArray(v)) throw new Error('prisma giả: OR không phải mảng')
                            const trung = v.some((dk: any) => {
                                const cap = Object.entries(dk || {})
                                if (cap.length !== 1) throw new Error(`prisma giả: nhánh OR lạ ${JSON.stringify(dk)}`)
                                const [cot, phep] = cap[0] as [string, any]
                                if (!COT_TIM_KIEM.includes(cot) || typeof phep?.contains !== 'string' || phep.mode !== 'insensitive' || Object.keys(phep).length !== 2)
                                    throw new Error(`prisma giả: nhánh OR lạ ${JSON.stringify(dk)}`)
                                return String((h as any)[cot] ?? '').toLowerCase().includes(phep.contains.toLowerCase())
                            })
                            if (!trung) return false
                        } else throw new Error(`prisma giả: điều kiện lạ ${k}`)
                    }
                    return true
                }
                return nhatKy.filter(khop).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, take).map(h => ({ ...h }))
            },
            create: async (args: any) => {
                goi.push('auditLog.create')
                const { data, ...con } = args || {}
                if (Object.keys(con).length || !data) throw new Error(`prisma giả: create tham số lạ ${JSON.stringify(args)}`)
                for (const [k, v] of Object.entries(data)) {
                    if (!COT_NHAT_KY.includes(k)) throw new Error(`prisma giả: cột lạ ${k}`)
                    if (v !== undefined && v !== null && typeof v !== 'string') throw new Error(`prisma giả: cột ${k} không phải chuỗi (${typeof v})`)
                }
                if (typeof data.action !== 'string' || typeof data.entity !== 'string') throw new Error('prisma giả: thiếu action / entity (cột bắt buộc)')
                dem++
                const h: Hang = {
                    id: `nk-moi-${dem}`, userId: null, userName: null, entityId: null, details: null, ipAddress: null, deviceInfo: null,
                    ...Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined)),
                    action: data.action, entity: data.entity, createdAt: new Date(Date.now() + dem),
                }
                nhatKy.push(h)
                return { ...h }
            },
        },
    }
    return { prisma, goi, selectDaDung, nhatKy }
}

const NGUOI: NguoiDung[] = [
    { id: 'u-chu', email: 'chu@shop.vn', name: 'Chủ shop', role: 'owner', permissions: '[]' },
    { id: 'u-ad', email: 'ad@shop.vn', name: 'Quản trị', role: 'admin', permissions: '[]' },
    { id: 'u-ql', email: 'ql@shop.vn', name: 'Quản lý theo vai trò', role: 'manager', permissions: '[]' },
    { id: 'u-ql-le', email: 'qlle@shop.vn', name: 'Quản lý quyền lẻ', role: 'manager', permissions: '["products.view","transactions.view"]' },
    { id: 'u-tn', email: 'tn@shop.vn', name: 'Thu ngân Lan', role: 'cashier', permissions: '[]' },
    { id: 'u-tx', email: 'tx@shop.vn', name: 'Tài xế', role: 'driver', permissions: '[]' },
    { id: 'u-nv', email: 'nv@shop.vn', name: 'Nhân viên', role: 'staff', permissions: '["pos.view","products.view_list"]' },
    { id: 'u-nv-nk', email: 'nvnk@shop.vn', name: 'NV xem nhật ký', role: 'staff', permissions: '["activity_log.view"]' },
    { id: 'u-nv-kt', email: 'nvkt@shop.vn', name: 'NV kiểm tra', role: 'staff', permissions: '["audit.view"]' },
    { id: 'u-nv-mod', email: 'nvmod@shop.vn', name: 'NV module kiểm tra', role: 'staff', permissions: '["audit"]' },
    { id: 'u-trong', email: 'trong@shop.vn', name: '   ', role: 'staff', permissions: '[]' },
]
const mauNhatKy = (): Hang[] => [
    { id: 'nk1', userId: 'u-ql', userName: 'ql@shop.vn', action: 'update', entity: 'products', entityId: 'sp1', details: 'ql@shop.vn cập nhật products', ipAddress: '1.1.1.1', deviceInfo: '{"browser":"Chrome","os":"Windows"}', createdAt: new Date('2026-12-01T01:00:00Z') },
    { id: 'nk2', userId: 'u-tn', userName: 'tn@shop.vn', action: 'create', entity: 'orders', entityId: null, details: 'tn@shop.vn tạo mới orders', ipAddress: '2.2.2.2', deviceInfo: '{"browser":"Chrome","os":"Android"}', createdAt: new Date('2026-12-02T01:00:00Z') },
    { id: 'nk3', userId: 'u-chu', userName: 'Chủ shop', action: 'pay_debt', entity: 'Transaction', entityId: 'tx1', details: '{"amount":100000}', ipAddress: null, deviceInfo: null, createdAt: new Date('2026-12-03T01:00:00Z') },
    { id: 'nk4', userId: 'u-chu', userName: 'chu@shop.vn', action: 'delete', entity: 'products', entityId: 'sp2', details: 'chu@shop.vn xóa products', ipAddress: '3.3.3.3', deviceInfo: '{"browser":"Edge","os":"Windows"}', createdAt: new Date('2026-12-04T01:00:00Z') },
]

const token = (userId: string, role: string, them: Record<string, unknown> = {}) =>
    jwt.sign({ userId, email: `${userId}@token.vn`, role, storeCode: 'THU', ...them }, process.env.JWT_SECRET!, { algorithm: 'HS256', expiresIn: '5m' })

// ─── B. Quét chỗ đọc AuditLog ────────────────────────────────────────────────
function quetChoDoc(hanhDongTay: readonly string[]) {
    const goc = path.resolve(__dirname, '..', 'src')
    const tep: string[] = []
    const di = (d: string) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name)
            if (e.isDirectory()) { if (e.name !== 'generated') di(p) }
            else if (e.name.endsWith('.ts')) tep.push(p)
        }
    }
    di(goc)
    const docTheoAction = new Map<string, string[]>()   // action → nơi đọc
    const docKhongLocAction: string[] = []
    for (const f of tep) {
        const rel = path.relative(goc, f).replace(/\\/g, '/')
        if (rel === 'routes/auditLogs.ts') continue      // chính tuyến GET: action đến từ người xem
        const ma = fs.readFileSync(f, 'utf8')
        const re = /\.auditLog\.(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|count|groupBy|aggregate)\s*\(/g
        let m: RegExpExecArray | null
        while ((m = re.exec(ma))) {
            // lấy đúng phần đối số: đếm ngoặc từ dấu ( mở
            let sau = 0, i = m.index + m[0].length - 1
            for (; i < ma.length; i++) { if (ma[i] === '(') sau++; else if (ma[i] === ')') { sau--; if (sau === 0) break } }
            const doiSo = ma.slice(m.index, i + 1)
            const noi = `${rel}:${ma.slice(0, m.index).split('\n').length}`
            const actions = new Set<string>()
            for (const a of doiSo.matchAll(/\baction\s*:\s*(['"`])([^'"`]+)\1/g)) actions.add(a[2])
            for (const a of doiSo.matchAll(/\baction\s*:\s*\{\s*in\s*:\s*\[([^\]]*)\]/g)) for (const s of a[1].matchAll(/(['"`])([^'"`]+)\1/g)) actions.add(s[2])
            if (!actions.size) docKhongLocAction.push(noi)
            for (const a of actions) docTheoAction.set(a, [...(docTheoAction.get(a) || []), noi])
        }
    }
    const daBiet = ['pay_supplier', 'pay_supplier_batch', 'reject_return_tiktok']
    dung(`quét src: thấy đủ chỗ đọc AuditLog đã biết (${daBiet.join(', ')}) — quét không rỗng`,
        daBiet.every(a => docTheoAction.has(a)), Object.fromEntries(docTheoAction))
    const dungTay = [...docTheoAction.entries()].filter(([a]) => hanhDongTay.includes(a))
    dung('không chỗ nào ĐỌC AuditLog lọc theo action mà POST /audit-logs ghi tay được (HANH_DONG_TAY)', dungTay.length === 0, dungTay)
    console.log(`  · chỗ đọc lọc theo action: ${[...docTheoAction.keys()].join(', ')}; chỗ đọc không lọc action (chỉ hiển thị, dòng ghi tay đứng tên người ghi): ${docKhongLocAction.join(', ') || 'không'}`)
}

// ─── A. Chạy thật router ─────────────────────────────────────────────────────
async function main() {
    process.env.JWT_SECRET = 'khoa-thu-check-nhat-ky-hoat-dong'
    process.env.DATABASE_URL = 'postgresql://khong-dung-db@127.0.0.1:9/khong'   // phòng hờ: bộ soát không bao giờ chạm CSDL thật
    const duongRouter = process.argv[2] || '../src/routes/auditLogs'
    const mod: any = await import(duongRouter)
    const router = mod.default

    let kho = taoKho(NGUOI, mauNhatKy())
    const app = express()
    app.set('trust proxy', 1)                       // y như src/index.ts (Cloud Run)
    app.use(express.json({ limit: '10mb' }))
    app.use((req: any, _res, next) => { req.storePrisma = kho.prisma; next() })
    app.use('/api/audit-logs', router)
    const server = app.listen(0, '127.0.0.1')
    await new Promise(r => server.once('listening', r))
    const goc = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/audit-logs`

    const goiApi = async (method: 'GET' | 'POST', hoi: string, tok: string | null, body?: unknown, them: Record<string, string> = {}) => {
        const headers: Record<string, string> = { ...them }
        if (tok) headers.authorization = `Bearer ${tok}`
        if (body !== undefined) headers['content-type'] = 'application/json'
        const r = await fetch(goc + hoi, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined })
        let than: any = null
        try { than = await r.json() } catch { /* body-parser trả HTML khi JSON hỏng */ }
        return { ma: r.status, than }
    }
    const moi = (nhatKy: Hang[] = mauNhatKy()) => { kho = taoKho(NGUOI, nhatKy); return kho }

    try {
        // ── GET: quyền đọc — đúng quyền menu web («Nhật Ký» activity_log.view, «Kiểm Tra» audit.view)
        for (const [ten, uid, role, maMong] of [
            ['không token', null, '', 401],
            ['thu ngân (quyền theo vai trò)', 'u-tn', 'cashier', 403],
            ['tài xế (quyền theo vai trò)', 'u-tx', 'driver', 403],
            ['nhân viên quyền lẻ không có nhật ký', 'u-nv', 'staff', 403],
            ['quản lý quyền lẻ không có nhật ký (menu web cũng ẩn)', 'u-ql-le', 'manager', 403],
            ['quản lý theo vai trò (ROLE_PERMISSIONS có activity_log.view)', 'u-ql', 'manager', 200],
            ['nhân viên quyền lẻ activity_log.view (menu «Nhật Ký»)', 'u-nv-nk', 'staff', 200],
            ['nhân viên quyền lẻ audit.view (menu «Kiểm Tra»)', 'u-nv-kt', 'staff', 200],
            ['nhân viên quyền lẻ cả module audit', 'u-nv-mod', 'staff', 200],
            ['chủ cửa hàng (owner)', 'u-chu', 'owner', 200],
            ['admin', 'u-ad', 'admin', 200],
        ] as Array<[string, string | null, string, number]>) {
            const k = moi()
            const r = await goiApi('GET', '', uid ? token(uid, role) : null)
            const daDoc = k.goi.includes('auditLog.findMany')
            const ok = maMong === 200
                ? r.ma === 200 && r.than?.success === true && Array.isArray(r.than?.data) && r.than.data.length === 4 && r.than.data[0].id === 'nk4'
                : r.ma === maMong && r.than?.success === false && !daDoc
            dung(`GET ${ten} ⇒ ${maMong}${maMong === 200 ? ' (đủ 4 dòng, mới nhất trước)' : ', không đọc bảng nhật ký'}`, ok, { r, goi: k.goi })
        }
        {
            const k = moi()
            const r = await goiApi('GET', '', token('u-chu', 'owner', { apiKeyScopes: 'read' }))
            dung('GET bằng token đổi từ khoá API read (chủ tạo khoá) ⇒ 200', r.ma === 200 && r.than?.data?.length === 4, { r, goi: k.goi })
        }
        {
            const k = moi()
            await goiApi('GET', '', token('u-nv-nk', 'staff'))
            dung('requirePermission đọc quyền bằng select hẹp (permissions), không kéo cả dòng User', k.selectDaDung.length === 1 && k.selectDaDung[0] === 'permissions', k.selectDaDung)
        }

        // ── GET: không đệm — dòng mới thấy NGAY ở lượt đọc sau (prod nhiều bản máy, bộ đệm RAM từng bản)
        {
            const k = moi()
            const tok = token('u-chu', 'owner')
            const a = await goiApi('GET', '', tok)
            k.nhatKy.push({ id: 'nk-chen', userId: 'u-ql', userName: 'ql@shop.vn', action: 'update', entity: 'customers', entityId: null, details: 'ghi ở bản máy khác', ipAddress: null, deviceInfo: null, createdAt: new Date() })
            const b = await goiApi('GET', '', tok)
            dung('GET lần hai cùng bộ lọc thấy ngay dòng vừa ghi (dòng ghi ở bản máy khác không bị bộ đệm che)',
                a.than?.data?.length === 4 && b.than?.data?.length === 5 && b.than.data[0].id === 'nk-chen', { a: a.than?.data?.length, b: b.than?.data?.map((h: any) => h.id) })
            dung('mỗi lượt GET đều đọc bảng (2 lượt ⇒ 2 lần findMany)', k.goi.filter(g => g === 'auditLog.findMany').length === 2, k.goi)
        }

        // ── GET: bộ lọc
        {
            moi()
            const tok = token('u-chu', 'owner')
            const r1 = await goiApi('GET', '?action=delete&entity=products', tok)
            dung('GET ?action=delete&entity=products ⇒ đúng 1 dòng nk4', r1.ma === 200 && r1.than?.data?.length === 1 && r1.than.data[0].id === 'nk4', r1)
            const r2 = await goiApi('GET', '?search=TN%40SHOP', tok)
            dung('GET ?search= không phân biệt hoa thường (userName / details / entity)', r2.ma === 200 && r2.than?.data?.length === 1 && r2.than.data[0].id === 'nk2', r2)
            const r3 = await goiApi('GET', '?action=all&entity=all', tok)
            dung('GET ?action=all&entity=all ⇒ không lọc', r3.ma === 200 && r3.than?.data?.length === 4, r3)
        }
        for (const hoi of ['?action[]=update&action[]=delete', '?entity[not]=products', '?search[contains]=x']) {
            const k = moi()
            const r = await goiApi('GET', hoi, token('u-chu', 'owner'))
            dung(`GET ${hoi} (mảng / đối tượng) ⇒ 400, không thành toán tử Prisma, không đọc bảng`, r.ma === 400 && r.than?.success === false && !k.goi.includes('auditLog.findMany'), { r, goi: k.goi })
        }

        // ── POST: người ghi + IP do máy chủ điền, không lấy từ body
        {
            const k = moi()
            const r = await goiApi('POST', '', token('u-tn', 'cashier'), {
                userId: 'u-chu', userName: 'Chủ shop', ipAddress: '9.9.9.9', deviceInfo: '{"browser":"Gia"}',
                action: 'update', entity: 'products', entityId: 'sp1', details: 'Đổi giá bán',
            }, { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung('POST thu ngân gửi userId/userName của CHỦ ⇒ 201 nhưng dòng đứng tên THU NGÂN (userId + tên tra bảng User)',
                r.ma === 201 && h?.userId === 'u-tn' && h?.userName === 'Thu ngân Lan', { r, h })
            dung('POST: IP = địa chỉ proxy tin cậy ghi nhận (phần tử CUỐI x-forwarded-for), không phải ipAddress body (9.9.9.9) hay phần tử đầu khách tự gửi (6.6.6.6)',
                h?.ipAddress === '203.0.113.9', h?.ipAddress)
            dung('POST: deviceInfo trong body bị bỏ qua', h?.deviceInfo === null, h?.deviceInfo)
            dung('POST: action / entity / entityId / details giữ nguyên', h?.action === 'update' && h?.entity === 'products' && h?.entityId === 'sp1' && h?.details === 'Đổi giá bán', h)
            dung('POST trả lại đúng dòng đã ghi (người ghi thật)', r.than?.success === true && r.than?.data?.id === h?.id && r.than?.data?.userId === 'u-tn' && r.than?.data?.userName === 'Thu ngân Lan', r.than)
            dung('POST tra tên bằng select { name } (không kéo cả dòng User)', k.selectDaDung.join(',') === 'name', k.selectDaDung)
        }
        {
            const k = moi()
            await goiApi('POST', '', token('u-ql', 'manager'), { action: 'view', entity: 'reports' })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung('POST không có x-forwarded-for (gọi thẳng) ⇒ IP là địa chỉ socket, không rỗng', !!h?.ipAddress && /127\.0\.0\.1$/.test(h.ipAddress), h?.ipAddress)
        }
        {
            const k = moi()
            const r = await goiApi('POST', '', token('u-sa', 'superadmin'), { action: 'config', entity: 'settings' })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung('POST người không có trong bảng User của cửa hàng ⇒ ghi email trong token', r.ma === 201 && h?.userId === 'u-sa' && h?.userName === 'u-sa@token.vn', { r, h })
        }
        {
            const k = moi()
            await goiApi('POST', '', token('u-trong', 'staff'), { action: 'export', entity: 'reports' })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung('POST người có tên toàn khoảng trắng ⇒ ghi email', h?.userName === 'u-trong@token.vn', h)
        }
        {
            const k = moi()
            const r = await goiApi('POST', '', token('u-chu', 'owner', { apiKeyScopes: 'admin' }), { action: 'update', entity: 'Product', entityId: 'ckxprod001', details: '...' })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung('POST bằng khoá API (ví dụ trong trang Tài liệu API) ⇒ 201, đứng tên chủ khoá kèm "(khoá API)"', r.ma === 201 && h?.userId === 'u-chu' && h?.userName === 'Chủ shop (khoá API)', { r, h })
        }
        for (const [ten, tok, maMong] of [
            ['khoá API chỉ đọc', token('u-chu', 'owner', { apiKeyScopes: 'read' }), 403],
            ['không token', null, 401],
        ] as Array<[string, string | null, number]>) {
            const k = moi()
            const r = await goiApi('POST', '', tok, { action: 'update', entity: 'products' })
            dung(`POST ${ten} ⇒ ${maMong}, không ghi`, r.ma === maMong && !k.goi.includes('auditLog.create'), { r, goi: k.goi })
        }

        // ── POST: action chỉ trong bộ ghi tay — action máy chủ tự ghi rồi ĐỌC LẠI để quyết định thì không giả được
        for (const action of ['pay_supplier', 'pay_supplier_batch', 'reject_return_tiktok', 'dispute_return', 'pay_debt', 'status_change', 'cancel_receipt', 'lich_ncc_bat', '', 'UPDATE', ' update', 123, null, ['update'], { in: ['update'] }, undefined]) {
            const k = moi()
            const r = await goiApi('POST', '', token('u-tn', 'cashier'), { action, entity: 'ImportReceipt', entityId: 'r1', details: '{"code":"PN0001"}' })
            dung(`POST action ${JSON.stringify(action) ?? 'thiếu'} ⇒ 400, không ghi`, r.ma === 400 && r.than?.success === false && !k.goi.includes('auditLog.create'), { r, goi: k.goi })
        }
        {
            const k = moi()
            await goiApi('POST', '', token('u-tn', 'cashier'), { action: 'pay_supplier', entity: 'ImportReceipt', entityId: 'r1' })
            await goiApi('POST', '', token('u-tn', 'cashier'), { action: 'pay_supplier_batch', entity: 'ImportReceipt', details: '{"code":"PN0001"}' })
            const demChan = k.nhatKy.filter(h => h.entity === 'ImportReceipt' && (h.action === 'pay_supplier' || h.action === 'pay_supplier_batch')).length
            dung('POST không tạo được dòng mà importReceipts (demLanTraSauKhiLap) đếm để CHẶN huỷ / xoá phiếu nhập', demChan === 0, demChan)
        }
        for (const action of ['create', 'update', 'delete', 'view', 'export', 'login', 'logout', 'config']) {
            const k = moi()
            const r = await goiApi('POST', '', token('u-ql', 'manager'), { action, entity: 'products' })
            dung(`POST action "${action}" (hai trang web hiểu) ⇒ 201`, r.ma === 201 && k.goi.includes('auditLog.create'), r)
        }

        // ── POST: entity / entityId / details — kiểm dạng + độ dài, KHÔNG cắt bớt cho vừa
        for (const [ten, entity, maMong] of [
            ['thiếu', undefined, 400], ['rỗng', '', 400], ['có khoảng trắng', 'san pham', 400], ['bắt đầu bằng số', '1abc', 400],
            ['41 ký tự', 'a'.repeat(41), 400], ['mảng', ['products'], 400], ['đối tượng', { x: 1 }, 400], ['ký tự lạ', 'products;drop', 400],
            ['"Product" (trang Tài liệu API)', 'Product', 201], ['"online_orders"', 'online_orders', 201], ['40 ký tự', 'a'.repeat(40), 201],
        ] as Array<[string, unknown, number]>) {
            const k = moi()
            const r = await goiApi('POST', '', token('u-ql', 'manager'), { action: 'update', entity })
            dung(`POST entity ${ten} ⇒ ${maMong}`, r.ma === maMong && k.goi.includes('auditLog.create') === (maMong === 201), r)
        }
        for (const [ten, entityId, maMong, luu] of [
            ['số 123', 123, 201, '123'], ['có khoảng trắng hai đầu', '  sp1  ', 201, 'sp1'], ['rỗng', '', 201, null], ['null', null, 201, null],
            ['100 ký tự', 'x'.repeat(100), 201, 'x'.repeat(100)], ['101 ký tự', 'x'.repeat(101), 400, null],
            ['có xuống dòng', 'a\nb', 400, null], ['đối tượng', { id: 1 }, 400, null], ['true', true, 400, null], ['toàn khoảng trắng', '   ', 201, null],
        ] as Array<[string, unknown, number, string | null]>) {
            const k = moi()
            const r = await goiApi('POST', '', token('u-ql', 'manager'), { action: 'update', entity: 'products', entityId })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung(`POST entityId ${ten} ⇒ ${maMong}${maMong === 201 ? ` lưu ${JSON.stringify(luu)}` : ', không ghi'}`,
                r.ma === maMong && (maMong === 201 ? h?.entityId === luu : !h), { r, h })
        }
        for (const [ten, details, maMong, luu] of [
            ['2000 ký tự', 'x'.repeat(2000), 201, 'x'.repeat(2000)], ['2001 ký tự', 'x'.repeat(2001), 400, null],
            ['đối tượng', { a: 1 }, 201, '{"a":1}'], ['mảng', ['a'], 201, '["a"]'], ['số', 42, 201, '42'], ['rỗng', '', 201, null], ['null', null, 201, null],
            ['đối tượng dài quá 2000 ký tự khi đổi chuỗi', { a: 'x'.repeat(2000) }, 400, null],
        ] as Array<[string, unknown, number, string | null]>) {
            const k = moi()
            const r = await goiApi('POST', '', token('u-ql', 'manager'), { action: 'update', entity: 'products', details })
            const h = k.nhatKy.find(x => x.id.startsWith('nk-moi-'))
            dung(`POST details ${ten} ⇒ ${maMong}${maMong === 201 ? '' : ' (không cắt bớt rồi ghi)'}`,
                r.ma === maMong && (maMong === 201 ? h?.details === luu : !h), { r, h: h && { ...h, details: h.details?.slice(0, 40) } })
        }
        for (const [ten, body] of [['mảng', [{ action: 'update', entity: 'products' }]], ['không có body', undefined]] as Array<[string, unknown]>) {
            const k = moi()
            const r = await goiApi('POST', '', token('u-ql', 'manager'), body)
            dung(`POST body ${ten} ⇒ 400, không ghi`, r.ma === 400 && !k.goi.includes('auditLog.create'), { r, goi: k.goi })
        }

        // ── POST rồi GET: luồng thật trên trang
        {
            const k = moi()
            await goiApi('GET', '', token('u-chu', 'owner'))
            await goiApi('POST', '', token('u-ql', 'manager'), { action: 'export', entity: 'reports', details: 'Xuất báo cáo tháng 11' })
            const r = await goiApi('GET', '', token('u-chu', 'owner'))
            dung('POST xong GET ngay thấy dòng mới đứng đầu, đúng người ghi', r.than?.data?.[0]?.details === 'Xuất báo cáo tháng 11' && r.than.data[0].userName === 'Quản lý theo vai trò', { data0: r.than?.data?.[0], goi: k.goi })
        }

        // ── Hàm thuần + bộ action
        const kiem = mod.kiemDongNhatKy
        const tay: readonly string[] | undefined = mod.HANH_DONG_TAY
        dung('auditLogs.ts xuất kiemDongNhatKy + HANH_DONG_TAY', typeof kiem === 'function' && Array.isArray(tay))
        if (typeof kiem === 'function') {
            const kq = kiem({ action: 'update', entity: 'products', userId: 'u-chu', userName: 'Chủ shop', ipAddress: '9.9.9.9', deviceInfo: 'x' })
            dung('kiemDongNhatKy chỉ trả action / entity / entityId / details (bỏ userId, userName, ipAddress, deviceInfo của body)',
                'dong' in kq && JSON.stringify(Object.keys(kq.dong).sort()) === JSON.stringify(['action', 'details', 'entity', 'entityId']), kq)
        }
        quetChoDoc(Array.isArray(tay) ? tay : [])
    } finally {
        server.close()
        server.closeAllConnections()
    }

    console.log(`\n${soCa - loi}/${soCa} ca đạt`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error('✗ bộ soát hỏng:', e); process.exit(1) })
