/**
 * Bộ soát IP NGƯỜI GỌI — npx tsx scripts/check-ip-nguoi-goi.ts
 *
 * Vì sao (05/12/2026): năm chỗ lấy IP bằng phần tử ĐẦU của header X-Forwarded-For — phần người gọi tự điền được:
 * middleware nhật ký tự động (mọi dòng AuditLog), thiết bị tin cậy 2FA, hai nhật ký thuế, và KHOÁ ĐẾM trần lượt AI theo IP
 * của Tarot (mỗi lượt đổi header là vượt trần, đốt khoá AI của chủ trang). Google Front End của Cloud Run NỐI IP thật vào
 * CUỐI header; app đặt `trust proxy` 1 ⇒ req.ip = phần tử cuối = IP thật. Đo prod 05/12: gửi header giả tới api.kengi.vn,
 * bộ đếm rate-limit (khoá theo req.ip) vẫn trừ chung một bộ với lượt không gửi header (6/6 lượt).
 *
 * Cách soát:
 *   A. src/index.ts đặt `trust proxy` ĐÚNG MỘT lần, giá trị 1. Đổi thành true ⇒ req.ip lại là phần tử đầu (giả được).
 *   B. Quét src: không tệp nào đọc header IP do người gọi tự khai (x-forwarded-for, x-real-ip, cf-connecting-ip…) — lấy IP
 *      qua lib/ipNguoiGoi.ts hoặc req.ip. Năm chỗ đã biết phải gọi ipNguoiGoi (quét không thấy là đỏ, tránh xanh vì quét rỗng).
 *   C. Chạy thật: express `trust proxy` 1 + ipNguoiGoi, gọi HTTP trên 127.0.0.1 với header đúng dạng GFE đưa vào container.
 *   D. Middleware nhật ký tự động THẬT (middleware/auditLogger.ts) + prisma giả: POST kèm header giả ⇒ ipAddress và
 *      deviceInfo.ip là IP thật.
 *   Không DB, không mạng ngoài.
 *
 * Thử ngược: trên mã trước bản vá (origin/master c70335a) bộ soát ĐỎ — B thấy 5 chỗ đọc header, C không nạp được
 * lib/ipNguoiGoi.ts, D ghi 6.6.6.6.
 */
import fs from 'fs'
import path from 'path'
import type { AddressInfo } from 'net'
import express from 'express'

let soCa = 0
let loi = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    soCa++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet).slice(0, 600) : ''}`)
}

const SRC = path.resolve(__dirname, '..', 'src')

/** Header mang IP do người gọi (hoặc proxy trung gian) tự điền — Cloud Run KHÔNG xoá chúng trước khi vào container. */
const HEADER_IP_TU_KHAI = /['"`](x-forwarded-for|x-real-ip|cf-connecting-ip|true-client-ip|x-client-ip|x-cluster-client-ip|fastly-client-ip|forwarded)['"`]/i
/** Chỗ GHI header này vào lời gọi máy chủ tự gọi chính nó (29/12/2026, cửa MCP bán hàng): nhật ký của việc AI làm phải mang IP người
 *  gọi thật. Không phải đọc header người ngoài — IP đưa vào đây phải lấy từ ipNguoiGoi (soát ngay dưới). */
const GHI_KHI_TU_GOI: Record<string, RegExp> = { 'lib/goiNoiBo.ts': /^if \(phien\.ip\) headers\['x-forwarded-for'\] = phien\.ip$/ }
const CHO_PHAI_GOI = ['middleware/auditLogger.ts', 'routes/auth.ts', 'routes/tarot.ts', 'routes/tax.ts', 'routes/taxAudit.ts']

function tepTs(thuMuc: string): string[] {
    const kq: string[] = []
    for (const m of fs.readdirSync(thuMuc, { withFileTypes: true })) {
        const p = path.join(thuMuc, m.name)
        if (m.isDirectory()) {
            if (m.name !== 'generated' && m.name !== 'node_modules') kq.push(...tepTs(p))
        } else if (m.name.endsWith('.ts')) kq.push(p)
    }
    return kq
}

function soatTinh() {
    // A — trust proxy
    const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8')
    const datTrust = [...index.matchAll(/\.set\(\s*['"]trust proxy['"]\s*,\s*([^)]*)\)/g)].map(m => m[1]!.trim())
    dung(`index.ts đặt trust proxy đúng một lần, giá trị 1 (đang thấy ${JSON.stringify(datTrust)})`,
        datTrust.length === 1 && datTrust[0] === '1', datTrust)

    // B — không ai đọc header IP tự khai; năm chỗ đã biết đi qua ipNguoiGoi
    const docHeader: string[] = []
    const goiHam = new Set<string>()
    let soTep = 0
    for (const tep of tepTs(SRC)) {
        soTep++
        const tuongDoi = path.relative(SRC, tep).replace(/\\/g, '/')
        fs.readFileSync(tep, 'utf8').split('\n').forEach((d, i) => {
            if (HEADER_IP_TU_KHAI.test(d) && !GHI_KHI_TU_GOI[tuongDoi]?.test(d.trim())) docHeader.push(`${tuongDoi}:${i + 1}: ${d.trim().slice(0, 120)}`)
            if (/\bipNguoiGoi\(/.test(d) && tuongDoi !== 'lib/ipNguoiGoi.ts') goiHam.add(tuongDoi)
        })
    }
    dung(`quét được src (${soTep} tệp .ts)`, soTep > 100, soTep)
    dung('không tệp nào trong src đọc header IP người gọi tự khai (x-forwarded-for, x-real-ip…)', docHeader.length === 0, docHeader)
    // IP của phiên đi kèm lời gọi nội bộ: mọi chỗ dựng phiên đều lấy qua ipNguoiGoi
    const cuaBanHang = fs.readFileSync(path.join(SRC, 'routes/mcpBanHang.ts'), 'utf8')
    const datIp = [...cuaBanHang.matchAll(/\bip(?::| =) ([^,}\n]+)/g)].map(m => m[1]!.trim())
    dung('lời gọi nội bộ của cửa MCP bán hàng mang IP lấy từ ipNguoiGoi', datIp.length === 2 && datIp.every(x => x === 'ipNguoiGoi(req)'), datIp)
    const thieu = CHO_PHAI_GOI.filter(t => !goiHam.has(t))
    dung(`5 chỗ đã biết lấy IP qua ipNguoiGoi (${CHO_PHAI_GOI.join(', ')})`, thieu.length === 0, { thieu, dangGoi: [...goiHam] })
}

async function nghe(app: express.Express) {
    const server = app.listen(0, '127.0.0.1')
    await new Promise<void>(r => server.once('listening', () => r()))
    const { port } = server.address() as AddressInfo
    return { server, url: `http://127.0.0.1:${port}` }
}

async function soatHam() {
    let ham: ((req: any, toiDa?: number) => string | null) | undefined
    try {
        ham = (await import('../src/lib/ipNguoiGoi')).ipNguoiGoi
    } catch (e: any) {
        dung('nạp được lib/ipNguoiGoi.ts', false, String(e?.message || e).slice(0, 200))
        return
    }
    dung('lib/ipNguoiGoi.ts xuất hàm ipNguoiGoi', typeof ham === 'function')
    if (typeof ham !== 'function') return
    const f = ham

    const app = express()
    app.set('trust proxy', 1)
    app.get('/ip', (req, res) => { res.json({ ip: f(req) }) })
    const { server, url } = await nghe(app)
    try {
        const CA: Array<[string, string | undefined, (ip: unknown) => boolean]> = [
            ['người gọi gửi 6.6.6.6, GFE nối IP thật 203.0.113.9 ⇒ 203.0.113.9', '6.6.6.6, 203.0.113.9', ip => ip === '203.0.113.9'],
            ['người gọi gửi chuỗi ba IP giả ⇒ vẫn lấy phần GFE nối', '1.1.1.1, 2.2.2.2, 6.6.6.6, 198.51.100.4', ip => ip === '198.51.100.4'],
            ['IP thật là IPv6 ⇒ giữ nguyên', '6.6.6.6, 2001:db8::7', ip => ip === '2001:db8::7'],
            ['không header (gọi thẳng như máy thử) ⇒ IP socket', undefined, ip => typeof ip === 'string' && /127\.0\.0\.1$/.test(ip)],
        ]
        for (const [ten, xff, ok] of CA) {
            const r = await fetch(url + '/ip', { headers: xff ? { 'X-Forwarded-For': xff } : {} })
            const ip = (await r.json() as any)?.ip
            dung(`ipNguoiGoi: ${ten}`, ok(ip), { ip })
        }
    } finally {
        server.close()
        server.closeAllConnections()
    }

    dung('ipNguoiGoi: req.ip rỗng ⇒ lùi về địa chỉ socket', f({ ip: undefined, socket: { remoteAddress: '10.1.2.3' } }) === '10.1.2.3')
    dung('ipNguoiGoi: không có địa chỉ nào ⇒ null', f({ ip: '', socket: {} }) === null)
    dung('ipNguoiGoi: cắt độ dài (mặc định 64, Tarot 60)',
        f({ ip: 'a'.repeat(100), socket: {} })?.length === 64 && f({ ip: 'a'.repeat(100), socket: {} }, 60)?.length === 60)
}

async function soatMiddlewareNhatKy() {
    const { auditLoggerMiddleware } = await import('../src/middleware/auditLogger')
    const ghi: any[] = []
    const app = express()
    app.set('trust proxy', 1)
    app.use(express.json())
    app.use((req: any, _res, next) => {
        req.user = { userId: 'u-1', email: 'thu-ngan@vi-du.vn', role: 'cashier' }
        req.storePrisma = { auditLog: { create: async (a: any) => { ghi.push(a?.data); return a?.data } } }
        next()
    })
    app.use(auditLoggerMiddleware as any)
    app.post('/api/products', (_req, res) => { res.status(201).json({ success: true, data: { id: 'sp-1' } }) })
    const { server, url } = await nghe(app)
    try {
        const goi = async (xff?: string) => {
            ghi.length = 0
            const headers: Record<string, string> = {
                'Content-Type': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0',
            }
            if (xff) headers['X-Forwarded-For'] = xff
            const r = await fetch(url + '/api/products', { method: 'POST', headers, body: JSON.stringify({ name: 'Bút bi' }) })
            await r.text()
            // auditLog.create được gọi đồng bộ trong res.json (bắn rồi quên) ⇒ đã có khi phản hồi về
            const d = ghi[0]
            let tb: any = null
            try { tb = JSON.parse(d?.deviceInfo || 'null') } catch { tb = null }
            return { ma: r.status, soDong: ghi.length, ip: d?.ipAddress, ipThietBi: tb?.ip }
        }
        const a = await goi('6.6.6.6, 203.0.113.9')
        dung('nhật ký tự động: POST kèm X-Forwarded-For giả ⇒ ipAddress = IP thật', a.ma === 201 && a.soDong === 1 && a.ip === '203.0.113.9', a)
        dung('nhật ký tự động: deviceInfo.ip cũng là IP thật', a.ipThietBi === '203.0.113.9', a)
        const b = await goi()
        dung('nhật ký tự động: không header ⇒ IP socket', typeof b.ip === 'string' && /127\.0\.0\.1$/.test(b.ip), b)
    } finally {
        server.close()
        server.closeAllConnections()
    }
}

async function main() {
    soatTinh()
    await soatHam()
    await soatMiddlewareNhatKy()
    console.log(`\n${soCa - loi}/${soCa} ca đạt`)
    // exitCode chứ không process.exit: thoát ngang lúc socket đang đóng thì Node trên Windows chết vì assert (mã 127)
    process.exitCode = loi ? 1 : 0
}

main().catch(e => { console.error('✗ bộ soát hỏng:', e); process.exitCode = 1 })
