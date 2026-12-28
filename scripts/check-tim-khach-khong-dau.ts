/**
 * Bộ soát TÌM KHÁCH KHÔNG DẤU — GET /api/customers?search= và lib/timKhachKhongDau.ts (28/12/2026).
 *   npx tsx scripts/check-tim-khach-khong-dau.ts
 *
 * Thu ngân gõ «tuan», «thiet bi» phải ra «Anh Tuấn», «Thiết Bị …». Trước đây chỉ ra khi gõ đủ dấu. Không DB: chạy handler THẬT với
 * storePrisma giả; câu SQL được diễn lại bằng JS trên một danh sách tên.
 */
import customersRouter from '../src/routes/customers'
import { idKhachKhongDau } from '../src/lib/timKhachKhongDau'
import { CO_DAU, KHONG_DAU } from '../src/lib/danhSachTonKho'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

const KHACH = [
    { id: 'k1', name: 'Chị Lan', invoiceCompanyName: null },
    { id: 'k2', name: 'Anh Tuấn', invoiceCompanyName: 'CÔNG TY TNHH THIẾT BỊ ĐIỆN Ổ CẮM' },
    { id: 'k3', name: 'Đặng Quỳnh Như', invoiceCompanyName: null },
    { id: 'k4', name: 'Anh Tuan 50%', invoiceCompanyName: null },
]

/** Diễn lại LIKE của Postgres (dấu \ thoát ký tự đại diện): cột đã bỏ dấu so với $3, cột còn dấu so với mẫu lọc thô $4. */
const sangRegex = (mau: string) => {
    let r = ''
    for (let i = 0; i < mau.length; i++) {
        const c = mau[i]
        if (c === '\\') r += mau[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        else if (c === '%') r += '[\\s\\S]*'
        else if (c === '_') r += '[\\s\\S]'
        else r += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }
    return new RegExp(`^${r}$`)
}
const bo = (s: string) => Array.from(s.toLowerCase()).map(ch => { const i = Array.from(CO_DAU).indexOf(ch); return i < 0 ? ch : Array.from(KHONG_DAU)[i] }).join('')

function taoPrisma(o: { sqlHong?: boolean } = {}) {
    const goi: { sql: string[]; where: any[]; tham: any[][] } = { sql: [], where: [], tham: [] }
    const prisma: any = {
        $queryRawUnsafe: async (sql: string, ...tham: any[]) => {
            goi.sql.push(sql); goi.tham.push(tham)
            if (o.sqlHong) throw new Error('CSDL chập chờn')
            const [re, tho] = [sangRegex(tham[2]), sangRegex(tham[3])]
            const khop = (s: string | null) => s !== null && tho.test(s.toLowerCase()) && re.test(bo(s))
            return KHACH.filter(k => khop(k.name) || khop(k.invoiceCompanyName)).map(k => ({ id: k.id }))
        },
        customer: {
            findMany: async (a: any) => { goi.where.push(a?.where); return [] },
            count: async () => 0,
            aggregate: async () => ({ _sum: {}, _count: 0 }),
            groupBy: async () => [],
        },
        user: { findUnique: async () => ({ id: 'u1', permissions: '[]' }), findMany: async () => [] },
        customerGroup: { findMany: async () => [] },
        storeSettings: { findFirst: async () => null },
        $queryRaw: async () => [],
    }
    return { prisma, goi }
}

const handlers: Function[] = (customersRouter as any).stack.find((l: any) => l.route?.path === '/' && l.route.methods.get)?.route.stack.map((l: any) => l.handle) || []

/** Bỏ authMiddleware (gắn sẵn req.user), chạy các bước còn lại. */
async function goiDanhSach(query: any, prisma: any): Promise<{ ma: number; than: any }> {
    return new Promise((xong, hong) => {
        const req: any = { query, params: {}, headers: {}, body: {}, method: 'GET', url: '/', originalUrl: '/api/customers', user: { userId: 'u1', role: 'admin', storeSchema: 'thu', storeCode: 'THU' }, storePrisma: prisma }
        const res: any = { ma: 200, status(m: number) { this.ma = m; return this }, json(b: any) { xong({ ma: this.ma, than: b }); return this }, setHeader() { }, set() { return this }, on() { }, once() { }, headersSent: false }
        const buoc = handlers.slice(1)
        const chay = (i: number): any => Promise.resolve(buoc[i]?.(req, res, (e?: any) => (e ? hong(e) : chay(i + 1)))).catch(hong)
        chay(0)
        setTimeout(() => hong(new Error('hết giờ chờ handler')), 8000).unref()
    })
}

const idTrongOr = (where: any): string[] => (where?.OR || []).flatMap((x: any) => x?.id?.in || [])

async function chay() {
    const tim = async (s: string) => (await idKhachKhongDau(taoPrisma().prisma, s)).join(' ')
    dung('gõ «tuan» ra cả Anh Tuấn lẫn Anh Tuan', (await tim('tuan')) === 'k2 k4', await tim('tuan'))
    dung('gõ hoa «TUAN» cũng vậy', (await tim('TUAN')) === 'k2 k4')
    dung('đ, ỳ: «dang quynh» ra Đặng Quỳnh Như', (await tim('dang quynh')) === 'k3')
    dung('tên công ty trên hoá đơn: «thiet bi dien o cam»', (await tim('thiet bi dien o cam')) === 'k2')
    dung('ký tự % người gõ được thoát: «tuan 50%» chỉ ra một khách', (await tim('tuan 50%')) === 'k4', await tim('tuan 50%'))
    dung('gạch dưới không thành ký tự đại diện', (await tim('a_h')) === '')

    // câu không cần tìm thêm ⇒ không gọi CSDL
    for (const s of ['tuấn', 'Đặng', '0912000111', 'a', '', '   ', 'x'.repeat(81)]) {
        const { prisma, goi } = taoPrisma()
        const kq = await idKhachKhongDau(prisma, s)
        dung(`«${s.slice(0, 20)}» (có dấu / chỉ có số / quá ngắn / quá dài) ⇒ không hỏi thêm CSDL`, kq.length === 0 && goi.sql.length === 0)
    }

    {
        const { prisma, goi } = taoPrisma()
        await idKhachKhongDau(prisma, 'tuan')
        dung('câu SQL: tham số hoá, có trần số dòng, đúng bảng chữ', /\$3/.test(goi.sql[0]) && /LIMIT 500/.test(goi.sql[0]) && !goi.sql[0].includes('tuan') && goi.tham[0][0] === CO_DAU && goi.tham[0][1] === KHONG_DAU && goi.tham[0][2] === '%tuan%', goi)
    }
    {
        const im = console.error
        console.error = () => { }
        const kq = await idKhachKhongDau(taoPrisma({ sqlHong: true }).prisma, 'tuan')
        console.error = im
        dung('CSDL lỗi ở câu tìm thêm ⇒ trả rỗng, không ném', Array.isArray(kq) && kq.length === 0)
    }

    // qua đúng GET /customers
    {
        const { prisma, goi } = taoPrisma()
        const kq = await goiDanhSach({ search: 'tuan', pageSize: '10' }, prisma)
        const w = goi.where.find(x => x?.OR)
        dung('GET /customers?search=tuan: thêm khách khớp không dấu vào điều kiện HOẶC', kq.ma === 200 && idTrongOr(w).join(' ') === 'k2 k4', { ma: kq.ma, w })
        dung('  vẫn giữ các cách tìm cũ (tên, số điện thoại, mã)', (w?.OR || []).length >= 4 && JSON.stringify(w.OR).includes('"contains":"tuan"'))
    }
    {
        const { prisma, goi } = taoPrisma()
        const kq = await goiDanhSach({ search: 'tuấn', pageSize: '10' }, prisma)
        const w = goi.where.find(x => x?.OR)
        dung('GET /customers?search=tuấn (gõ đủ dấu): như cũ, không hỏi thêm', kq.ma === 200 && idTrongOr(w).length === 0 && goi.sql.length === 0)
    }
    {
        const im = console.error
        console.error = () => { }
        const { prisma, goi } = taoPrisma({ sqlHong: true })
        const kq = await goiDanhSach({ search: 'tuan', pageSize: '10' }, prisma)
        console.error = im
        dung('câu tìm thêm hỏng ⇒ danh sách vẫn trả 200 theo cách tìm cũ', kq.ma === 200 && idTrongOr(goi.where.find(x => x?.OR)).length === 0)
    }
    {
        const { prisma, goi } = taoPrisma()
        const kq = await goiDanhSach({ pageSize: '10' }, prisma)
        dung('không tìm gì ⇒ không chạy câu SQL thêm', kq.ma === 200 && goi.sql.length === 0)
    }

    console.log(`\n${loi ? '✗' : '✓'} ${tong - loi}/${tong} đạt`)
    process.exit(loi ? 1 : 0)
}
chay().catch(e => { console.error('✗ bộ soát hỏng:', e); process.exit(1) })
