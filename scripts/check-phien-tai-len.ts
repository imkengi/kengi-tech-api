/**
 * Bộ soát MỞ PHIÊN TẢI VIDEO LÊN DRIVE — POST /api/drive-videos/phien-tai-len, layTokenGhiDrive (28/12/2026).
 *   npx tsx scripts/check-phien-tai-len.ts
 *
 * Đọc HỎNG ≠ chưa khai. 409 CHUA_CO_THU_MUC / CHUA_KET_NOI_DRIVE là trạm ngừng tải và mời chủ shop nối Drive; CSDL chập chờn mà cũng trả 409 thì
 * video nằm lại máy tới khi có người bấm, dù Drive vẫn nối tốt. Canh hai chiều:
 *   - đọc cài đặt hỏng (thư mục hoặc kết nối) ⇒ 503 DANG_BAN, chưa gọi Google lần nào, không lộ lỗi thô của CSDL;
 *   - đọc được mà chưa khai / chưa nối, hoặc cửa hàng chưa có cột (P2022) ⇒ vẫn 409 như cũ;
 *   - các nơi khác gọi layTokenGhiDrive không khai `docHongThiNem` ⇒ chạy y như cũ (đọc hỏng thì dùng tài khoản máy chủ).
 *
 * Không DB, không mạng: tuyến THẬT trên prisma giả (trả đúng cột được select); thư viện googleapis và fetch đều là giả.
 */
import Module from 'module'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

process.env.DATABASE_URL = 'postgresql://khong-dung-db@127.0.0.1:9/khong' // phòng hờ: bộ soát không bao giờ chạm CSDL thật
process.env.GOOGLE_OAUTH_CLIENT_ID = 'ma-gia'
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'khoa-gia'
process.env.NODE_ENV = 'production' // như máy chủ chạy thật: lỗi thô không được ra câu trả lời

// ─── Google giả ───────────────────────────────────────────────────────────────
const goiGoogle: string[] = []
let thuHoi = false // chủ shop đã gỡ quyền ⇒ Google không cấp access token
let mo: { ma: number; than?: string; phien?: string; guiLen?: any } = { ma: 200 }
const tepGoogle = require.resolve('googleapis')
const gia: any = new (Module as any)(tepGoogle, module)
gia.filename = tepGoogle
gia.loaded = true
gia.exports = {
    google: {
        auth: {
            OAuth2: class {
                setCredentials() { }
                async getAccessToken() { goiGoogle.push('chu-shop'); if (thuHoi) throw Object.assign(new Error('invalid_grant'), { code: '400' }); return { token: 'token-chu-shop' } }
            },
            GoogleAuth: class { async getAccessToken() { goiGoogle.push('may-chu'); return 'token-may-chu' } },
        },
        drive: () => ({ about: { get: async () => { goiGoogle.push('han-muc'); return { data: { storageQuota: { limit: '1000', usage: '1000' } } } } } }),
    },
}
;(require.cache as any)[tepGoogle] = gia
globalThis.fetch = (async (url: any, o: any) => {
    goiGoogle.push('mo-phien')
    mo.guiLen = { url: String(url), token: o?.headers?.Authorization, than: JSON.parse(o?.body || '{}') }
    return new Response(mo.than ?? '', { status: mo.ma, headers: mo.phien ? { location: mo.phien } : {} })
}) as any

const driveRouter = require('../src/routes/driveVideos').default
const { layTokenGhiDrive } = require('../src/lib/driveOAuth')

// ─── Gọi ──────────────────────────────────────────────────────────────────────
type Hang = Record<string, any>
const DA_NOI: Hang = { driveFolderId: 'thu-muc-gia', driveOauthToken: 'refresh-gia', driveOauthEmail: 'chu@vi-du.test' }
let docCaiDat = 0
/** `hang` = dòng StoreSettings (null = cửa hàng chưa có dòng nào); `hong` = cột nào nằm trong select là câu đọc ném lỗi đó. */
const khoGia = (hang: Hang | null, hong: Record<string, any> = {}) => ({
    storeSettings: {
        findFirst: async ({ select }: any) => {
            docCaiDat++
            for (const cot of Object.keys(select)) if (hong[cot]) throw hong[cot]
            return hang && Object.fromEntries(Object.keys(select).map((k) => [k, hang[k] ?? null]))
        },
    },
    user: { findUnique: async () => ({ permissions: '[]' }) },
})
const buoc: Function[] = driveRouter.stack.find((l: any) => l.route?.path === '/phien-tai-len' && l.route.methods.post).route.stack.map((l: any) => l.handle)
async function moPhien(storePrisma: any, o: { body?: any; role?: string } = {}) {
    goiGoogle.length = 0
    docCaiDat = 0
    const req: any = { body: { ten: 'DON_TESTVN061_1766900000000.webm', co: 5_000_000, ...o.body }, headers: {}, query: {}, params: {}, method: 'POST', storePrisma, user: { userId: 'u1', role: o.role || 'staff' } }
    const res: any = { ma: 200, than: null, status(c: number) { this.ma = c; return this }, json(b: any) { this.than = b; return this } }
    for (const b of buoc.slice(1)) { let tiep = false; await b(req, res, () => { tiep = true }); if (!tiep) break }
    return { ma: res.ma as number, than: res.than, google: [...goiGoogle] }
}

const loiPrisma = (code: string | undefined, cau: string, them: Hang = {}) => Object.assign(new Error(cau), code ? { code } : {}, them)
const THIEU_COT = loiPrisma('P2022', 'The column does not exist in the current database.')
const HONG: [string, any][] = [
    ['mất kết nối CSDL (P1001)', loiPrisma('P1001', "Can't reach database server at `192.0.2.9:5432`")],
    ['mất kết nối lúc mở client (lỗi không có code)', loiPrisma(undefined, "Can't reach database server at `192.0.2.9:5432`", { errorCode: 'P1001' })],
    ['CSDL đứt giữa câu (P1017)', loiPrisma('P1017', 'Server has closed the connection.')],
    ['CSDL hết chỗ nhận kết nối', loiPrisma(undefined, 'FATAL: remaining connection slots are reserved')],
    ['chờ kết nối quá lâu (P2024)', loiPrisma('P2024', 'Timed out fetching a new connection from the connection pool.')],
]

async function main() {
    // 1. nối đủ, CSDL khoẻ
    mo = { ma: 200, phien: 'https://phien.vi-du.test/1' }
    const du = await moPhien(khoGia(DA_NOI))
    dung('đã khai thư mục + đã nối Drive ⇒ 200 kèm uploadUrl, bằng quyền chủ shop, đúng thư mục', du.ma === 200 && du.than.data.uploadUrl === mo.phien
        && mo.guiLen.token === 'Bearer token-chu-shop' && mo.guiLen.than.parents[0] === 'thu-muc-gia' && JSON.stringify(du.google) === '["chu-shop","mo-phien"]', du)

    // 2. đọc hỏng ⇒ 503, ở câu nào cũng vậy
    for (const [cot, viec] of [['driveFolderId', 'đọc thư mục'], ['driveOauthToken', 'đọc kết nối Drive']] as const) {
        for (const [ten, e] of HONG) {
            const r = await moPhien(khoGia(DA_NOI, { [cot]: e }))
            dung(`${viec}: ${ten} ⇒ 503 DANG_BAN, chưa gọi Google, không lộ lỗi thô`, r.ma === 503 && r.than.success === false && r.than.code === 'DANG_BAN' && /Máy chủ đang bận.*Thử lại/.test(r.than.error)
                && r.google.length === 0 && !/192\.0\.2\.9|FATAL|Timed out|Server has/.test(JSON.stringify(r.than)), r)
        }
    }
    const chuShop = await moPhien(khoGia(DA_NOI, { driveFolderId: HONG[0][1], driveOauthToken: HONG[0][1] }), { role: 'admin' })
    dung('chủ shop (không qua bước đọc quyền) lúc CSDL rớt ⇒ cũng 503, không phải «chưa nối Drive»', chuShop.ma === 503 && chuShop.than.code === 'DANG_BAN', chuShop)
    dung('… CSDL khoẻ lại ⇒ mở được ngay', (await moPhien(khoGia(DA_NOI))).ma === 200)

    // 3. đọc được mà chưa khai / chưa nối ⇒ 409 như cũ
    for (const [ten, kho] of [
        ['cửa hàng chưa có dòng cài đặt', khoGia(null)], ['thư mục trống', khoGia({ ...DA_NOI, driveFolderId: '' })], ['thư mục chỉ có khoảng trắng', khoGia({ ...DA_NOI, driveFolderId: '  ' })],
        ['cửa hàng chưa có cột thư mục (P2022)', khoGia(DA_NOI, { driveFolderId: THIEU_COT })],
    ] as [string, any][]) {
        const r = await moPhien(kho)
        dung(`${ten} ⇒ 409 CHUA_CO_THU_MUC`, r.ma === 409 && r.than.code === 'CHUA_CO_THU_MUC' && r.google.length === 0, r)
    }
    for (const [ten, kho] of [
        ['chưa nối Drive', khoGia({ driveFolderId: 'thu-muc-gia' })], ['cửa hàng chưa có cột kết nối (P2022)', khoGia(DA_NOI, { driveOauthToken: THIEU_COT })],
    ] as [string, any][]) {
        const r = await moPhien(kho)
        dung(`${ten} ⇒ 409 CHUA_KET_NOI_DRIVE, không mở phiên bằng tài khoản máy chủ`, r.ma === 409 && r.than.code === 'CHUA_KET_NOI_DRIVE' && !r.google.includes('mo-phien'), r)
    }

    // 4. phần còn lại của tuyến: như cũ
    thuHoi = true
    const g = await moPhien(khoGia(DA_NOI))
    thuHoi = false
    dung('Google không cấp quyền (chủ shop đã gỡ) ⇒ vẫn 500, không nói là máy chủ bận', g.ma === 500 && g.than.code === undefined && !g.google.includes('mo-phien'), g)
    mo = { ma: 403, than: '{"error":{"code":403,"errors":[{"reason":"storageQuotaExceeded"}]}}' }
    const day = await moPhien(khoGia(DA_NOI))
    dung('Drive hết dung lượng ⇒ vẫn 507 DRIVE_DAY', day.ma === 507 && day.than.code === 'DRIVE_DAY', day)
    mo = { ma: 404, than: '{"error":{"code":404,"message":"File not found"}}' }
    dung('Google từ chối vì lý do khác ⇒ vẫn 502', (await moPhien(khoGia(DA_NOI))).ma === 502)
    mo = { ma: 200, phien: 'https://phien.vi-du.test/2' }
    const saiTen = await moPhien(khoGia(DA_NOI, { driveFolderId: HONG[0][1] }), { body: { ten: '../DON_X.webm' } })
    dung('tên tệp sai khuôn ⇒ 400, chưa đọc cài đặt', saiTen.ma === 400 && docCaiDat === 0, saiTen)
    dung('cỡ tệp sai ⇒ 400', (await moPhien(khoGia(DA_NOI), { body: { co: 0 } })).ma === 400)
    dung('không có quyền đóng hàng ⇒ 403', (await moPhien(khoGia(DA_NOI), { role: 'cashier' })).ma === 403)

    // 5. các nơi khác gọi layTokenGhiDrive: không khai tham số ⇒ như cũ
    for (const [ten, e] of [...HONG, ['thiếu cột (P2022)', THIEU_COT]] as [string, any][]) {
        const q = await layTokenGhiDrive(khoGia(DA_NOI, { driveOauthToken: e }))
        dung(`layTokenGhiDrive không khai tham số, ${ten} ⇒ vẫn dùng tài khoản máy chủ, không ném lỗi`, q.nguon === 'service-account' && q.token === 'token-may-chu', q)
    }
    const thuong = await layTokenGhiDrive(khoGia(DA_NOI)), coKhai = await layTokenGhiDrive(khoGia(DA_NOI), { docHongThiNem: true })
    dung('đọc được ⇒ khai hay không khai đều ra quyền chủ shop + email', JSON.stringify(thuong) === JSON.stringify(coKhai) && thuong.nguon === 'chu-shop' && thuong.email === 'chu@vi-du.test', [thuong, coKhai])

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch((e) => { console.error(e); process.exit(1) })
