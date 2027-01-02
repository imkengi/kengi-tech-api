/* Kiểm chứng ĐỔI ẢNH BÌA HÀNG ĐANG BÁN (02/01/2027) — npx tsx scripts/check-doi-anh-bia.ts
 * Không mạng, không DB thật: Shopee giả giữ danh sách ảnh từng bài, prisma giả hiểu đúng các câu SQL của lib/doiAnhBia.
 * Chạy lại y hệt trên SQL THẬT: PGLITE=<đường dẫn @electric-sql/pglite/dist/index.cjs> npx tsx scripts/check-doi-anh-bia.ts
 * Canh: chỉ gửi trường ảnh; ảnh cũ cất TRƯỚC khi gọi Shopee; trần 10 bài; đứt mạng; trả lại giữ ảnh người bán vừa thêm;
 * người bán tự đổi bìa thì không đụng; khung hết ngày mới tự trả. */
import { anhSauKhiDoi, anhSauKhiTra, tuChoiRo, hetKhung, doiAnhBia, traAnhBia, xemTruocDoiAnh, dsBaiDoiAnh, traAnhHetKhung, DDL_DOI_ANH_BIA, TRAN_THU } from '../src/lib/doiAnhBia'
import { DDL_KHUNG_ANH } from '../src/lib/khungAnh'
import { ShopeeService } from '../src/services/platforms/shopee'

let loi = 0
const dung = (ten: string, ok: boolean, ct = '') => { if (!ok) loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${ct && !ok ? ' — ' + ct : ''}`) }
const nem = async (f: () => any): Promise<any> => { try { await f(); return null } catch (e: any) { return e } }
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1])

/** Lõi SQL: bản giả trong bộ nhớ, hoặc PGlite nếu có biến PGLITE */
async function loiSql(khung: any[]) {
    if (process.env.PGLITE) {
        const { PGlite } = require(process.env.PGLITE)
        const db = new PGlite()
        for (const c of [...DDL_KHUNG_ANH, DDL_DOI_ANH_BIA]) await db.exec(c)
        for (const k of khung) await db.query(`INSERT INTO "KhungAnh" (id, ten, url, rong, cao, "tuNgay", "denNgay") VALUES ($1,$2,'https://x/k.png',1000,1000,$3,$4)`, [k.id, k.ten, k.tuNgay, k.denNgay])
        return {
            doc: async (s: string, ...v: any[]) => (await db.query(s, v)).rows,
            ghi: async (s: string, ...v: any[]) => (await db.query(s, v)).affectedRows ?? 0,
            lui: async (id: string, tt: string) => { await db.query(`UPDATE "AnhBiaTrenSan" SET "trangThai" = $2, "updatedAt" = now() - interval '1 hour' WHERE "itemId" = $1`, [id, tt]) },
            doiNgay: async (id: string, d: string) => { await db.query(`UPDATE "KhungAnh" SET "denNgay" = $2 WHERE id = $1`, [id, d]) },
        }
    }
    const R: any[] = []
    const treo = (r: any) => ['dang-doi', 'da-doi', 'khong-ro', 'dang-tra'].includes(r.trangThai)
    const tim = (c: string, i: string) => R.find(r => r.channelId === c && r.itemId === i)
    return {
        doc: async (s: string, ...v: any[]): Promise<any[]> => {
            if (s.includes('FROM "KhungAnh" WHERE id')) return khung.filter(k => k.id === v[0])
            if (s.includes('INSERT INTO "AnhBiaTrenSan"')) {
                if (R.filter(treo).length >= TRAN_THU) return []
                const cu = tim(v[0], v[1])
                if (cu && treo(cu)) return []
                const C = ['channelId', 'itemId', 'productId', 'sku', 'ten', 'khungId', 'khungTen', 'denNgay', 'anhCu', 'anhCuUrl', 'tyLe', 'anhBiaUrl', 'anhBiaId', 'nguoi']
                const m: any = Object.fromEntries(C.map((c, i) => [c, v[i]]))
                Object.assign(m, { anhCu: JSON.parse(m.anhCu), trangThai: 'dang-doi', ghiChu: null, updatedAt: new Date() })
                if (cu) Object.assign(cu, m); else R.push(m)
                return [{ itemId: v[1] }]
            }
            if (s.includes(`SET "trangThai" = 'dang-tra'`)) {
                const r = tim(v[0], v[1])
                const cu = r && Date.now() - +r.updatedAt > 10 * 60_000
                if (!r || !(['da-doi', 'khong-ro'].includes(r.trangThai) || (cu && ['dang-doi', 'dang-tra'].includes(r.trangThai)))) return []
                Object.assign(r, { trangThai: 'dang-tra', updatedAt: new Date() })
                return [{ ...r }]
            }
            if (s.includes('ORDER BY "updatedAt" DESC')) return R.filter(r => treo(r) || (r.channelId === v[0] && v[1].includes(r.itemId)))
            if (s.includes('ORDER BY "updatedAt" LIMIT')) return R.filter(treo).map(r => ({ ...r }))
            if (s.includes('FROM "AnhBiaTrenSan" WHERE "channelId"')) return R.filter(r => r.channelId === v[0] && r.itemId === v[1]).map(r => ({ ...r }))
            throw new Error('SQL đọc lạ: ' + s.slice(0, 90))
        },
        ghi: async (s: string, ...v: any[]): Promise<number> => {
            if (/^\s*CREATE TABLE/.test(s)) return 0
            if (s.includes('UPDATE "AnhBiaTrenSan" SET "trangThai" = $3')) { const r = tim(v[0], v[1]); Object.assign(r, { trangThai: v[2], ghiChu: v[3], anhBiaId: v[4] ?? r.anhBiaId, updatedAt: new Date() }); return 1 }
            throw new Error('SQL ghi lạ: ' + s.slice(0, 90))
        },
        lui: async (id: string, tt: string) => { const r = R.find(x => x.itemId === id); Object.assign(r, { trangThai: tt, updatedAt: new Date(Date.now() - 3600_000) }) },
        doiNgay: async (id: string, d: string) => { khung.find(k => k.id === id).denNgay = d },
    }
}

let soSchema = 0
async function dungSan(bai: Record<string, { anh: string[]; tyLe?: string; tt?: string }>) {
    const khung = [{ id: 'tet', ten: 'Tết', tuNgay: '2026-02-01', denNgay: '2027-02-28' }]
    const sql = await loiSql(khung)
    const tin: any[] = [], goi: any[] = []
    const shopee: any = {
        bai, hong: null as any, nap: 0,
        getItemBaseInfo: async (ids: number[]) => ids.filter(i => bai[i]).map(i => ({ item_id: i, item_name: `Bài ${i}`, item_status: bai[i]!.tt || 'NORMAL', has_model: false, image: { image_id_list: [...bai[i]!.anh], image_url_list: bai[i]!.anh.map(a => `https://cf/${a}`), image_ratio: bai[i]!.tyLe || '1:1' } })),
        uploadImage: async () => ({ imageId: `nap${++shopee.nap}` }),
        updateItemImages: async (id: string, anh: string[], tyLe: string) => {
            goi.push({ id, anh, tyLe, dongLuc: (await sql.doc(`SELECT * FROM "AnhBiaTrenSan" WHERE "channelId" = $1 AND "itemId" = $2`, 'g1', String(id)))[0] })
            if (shopee.hong) await shopee.hong(id, anh)
            bai[id]!.anh = [...anh]
            return [...anh]
        },
    }
    const prisma: any = {
        __schema: `thu_${++soSchema}`,
        $queryRawUnsafe: async (s: string, ...v: any[]) => (s.includes('FROM "Product"') ? v[0].map((id: string) => ({ id, sku: `S-${id}`, name: id, costPrice: 1, mergedRate: 1 })) : sql.doc(s, ...v)),
        $executeRawUnsafe: sql.ghi,
        onlineChannel: { findUnique: async (q: any) => ({ g1: { id: 'g1', platform: 'shopee', name: 'Store' }, t1: { id: 't1', platform: 'tiktok' } } as any)[q.where.id] || null },
        onlineProduct: {
            findFirst: async (q: any) => { const i = q.where.platformProductId; return bai[i] ? { id: `o${i}`, sku: `S${i}`, name: `Bài ${i}`, localProductId: i === '77' ? null : `p${i}` } : null },
            findMany: async () => Object.keys(bai).map(i => ({ platformProductId: i, name: `Bài ${i}`, sku: `S${i}`, imageUrl: null })),
        },
        productImage: { findFirst: async () => ({ url: 'https://x/chinh.png' }) },
        notification: { create: async (q: any) => { tin.push(q.data); return { id: 'n' } } },
    }
    const luu: string[] = []
    const pt: any = {
        moDichVu: async () => shopee, taiAnh: async () => JPG, guiDay: async () => { },
        anhBia: async () => ({ url: 'https://x/bia.jpg', khung: { id: 'tet', ten: 'Tết' }, dungAnhKhongNen: true }),
        kho: { luu: async (t: string) => { luu.push(t); return 'https://kho/' + t }, co: async () => null, xoa: async () => { } },
    }
    const doi = (itemId: string) => doiAnhBia(prisma, { channelId: 'g1', itemId, nguoi: 'chu' }, pt)
    const tra = (itemId: string) => traAnhBia(prisma, { channelId: 'g1', itemId }, pt)
    return { prisma, pt, shopee, bai, goi, tin, luu, sql, doi, tra }
}
const bang = (a: any, b: any) => JSON.stringify(a) === JSON.stringify(b)

async function main() {
    console.log(process.env.PGLITE ? '— SQL thật (PGlite) —' : '— SQL giả —')
    dung('còn chỗ ⇒ ảnh cũ lùi xuống vị trí 2', bang(anhSauKhiDoi(['a', 'b'], 'K'), { anh: ['K', 'a', 'b'], boBiaCu: false }))
    const chin = 'abcdefghi'.split('')
    dung('đủ 9 ảnh ⇒ chỉ thay ảnh bìa, 8 ảnh kia nguyên', bang(anhSauKhiDoi(chin, 'K'), { anh: ['K', ...chin.slice(1)], boBiaCu: true }))
    dung('trả lại giữ ảnh người bán thêm', bang(anhSauKhiTra(['K', 'a', 'b', 'moi'], 'K', ['a', 'b']), ['a', 'b', 'moi']))
    dung('trả lại bài đủ 9 ảnh ⇒ đúng danh sách cũ', bang(anhSauKhiTra(['K', ...chin.slice(1)], 'K', chin), chin))
    dung('bìa không còn là ảnh khung ⇒ không đụng', anhSauKhiTra(['z', 'K', 'a'], 'K', ['a']) === null && anhSauKhiTra(['a'], null, ['a']) === null)
    dung('lỗi rõ / không rõ', tuChoiRo(new Error('Shopee update_item: product.error_param - x')) && !tuChoiRo(new Error('fetch failed')) && !tuChoiRo(new Error('Shopee update_item: error_server - x')))
    dung('ngày cuối của khung vẫn còn treo', !hetKhung('2027-02-28', '2027-02-28') && hetKhung('2027-02-28', '2027-03-01') && !hetKhung(null, '2099-01-01'))

    { // thân gửi Shopee thật sự chỉ có ảnh
        const svc: any = new ShopeeService({ apiKey: '1', apiSecret: 's', accessToken: 't', shopId: '2' } as any)
        let than: any
        svc.httpPost = async (_u: string, b: any) => { than = b; return { response: { images: { image_id_list: ['x', 'y'] } } } }
        const r = await svc.updateItemImages('123', ['x', 'y'], '1:1')
        dung('update_item chỉ mang item_id + image', bang(than, { item_id: 123, image: { image_id_list: ['x', 'y'], image_ratio: '1:1' } }) && bang(r, ['x', 'y']))
        dung('danh sách ảnh trống ⇒ không gửi', !!(await nem(() => svc.updateItemImages('1', []))))
    }
    { // đổi rồi trả
        const t = await dungSan({ 11: { anh: ['a', 'b', 'c'] }, 77: { anh: ['a'] }, 33: { anh: ['a'], tyLe: '3:4' }, 44: { anh: ['a'], tt: 'BANNED' } })
        const x = await xemTruocDoiAnh(t.prisma, { channelId: 'g1', itemId: '11' }, t.pt)
        dung('xem trước không ghi gì lên Shopee', t.goi.length === 0 && t.shopee.nap === 0 && x.anhMoi === 'https://x/bia.jpg' && x.anhCu === 'https://cf/a' && x.denNgay === '2027-02-28')
        const d = await t.doi('11')
        dung('đổi: ảnh khung đứng đầu, ảnh cũ còn đủ', bang(t.bai[11]!.anh, ['nap1', 'a', 'b', 'c']) && d.trangThai === 'da-doi' && d.anhBiaId === 'nap1')
        dung('ảnh cũ đã nằm trong CSDL trước lúc gọi Shopee', t.goi[0].dongLuc?.trangThai === 'dang-doi' && bang(t.goi[0].dongLuc.anhCu, ['a', 'b', 'c']))
        dung('đổi lần hai khi đang treo ⇒ 409, không gọi Shopee', (await nem(() => t.doi('11')))?.status === 409 && t.goi.length === 1)
        const ds = await dsBaiDoiAnh(t.prisma, 'g1', '')
        dung('danh sách nhận ra bài đang treo', ds.treo.length === 1 && ds.bai.find(b => b.itemId === '11')?.doi?.trangThai === 'da-doi' && !ds.bai.find(b => b.itemId === '33')?.doi)
        t.bai[11]!.anh.push('them')
        const r = await t.tra('11')
        dung('trả: về ảnh cũ, giữ ảnh vừa thêm', bang(t.bai[11]!.anh, ['a', 'b', 'c', 'them']) && r.trangThai === 'da-tra')
        const n = t.goi.length
        dung('trả lần hai không gọi Shopee', (await t.tra('11')).trangThai === 'da-tra' && t.goi.length === n)
        dung('trả rồi đổi lại được', (await t.doi('11')).trangThai === 'da-doi')
        t.bai[11]!.anh = ['tu-thay', 'a']
        const m = t.goi.length
        dung('người bán tự thay bìa ⇒ trả không đụng', (await t.tra('11')).trangThai === 'da-tra' && bang(t.bai[11]!.anh, ['tu-thay', 'a']) && t.goi.length === m)
        const e77 = await nem(() => t.doi('77')), e33 = await nem(() => t.doi('33')), e44 = await nem(() => t.doi('44'))
        dung('ảnh dọc 3:4 và bài bị khoá ⇒ từ chối trước khi nạp ảnh', /3:4/.test(e33?.message) && /BANNED/.test(e44?.message) && t.goi.length === m, `${e33?.message} | ${e44?.message}`)
        dung('bài chưa nối kho ⇒ nói rõ', /chưa nối/.test(e77?.message), e77?.message)
        dung('gian không phải Shopee ⇒ từ chối', /Shopee/.test((await nem(() => doiAnhBia(t.prisma, { channelId: 't1', itemId: '11', nguoi: null }, t.pt)))?.message))
    }
    { // bài đủ 9 ảnh
        const t = await dungSan({ 9: { anh: [...chin] } })
        await t.doi('9')
        dung('9 ảnh: cất bản sao ảnh bìa cũ', t.luu.length === 1 && t.luu[0]!.includes('/bia-cu/') && t.bai[9]!.anh.length === 9)
        t.shopee.hong = (_: any, anh: string[]) => { if (anh[0] === 'a') throw new Error('Shopee update_item: error_image_unavailable - Image is invalid') }
        await t.tra('9')
        dung('mã ảnh cũ hết dùng ⇒ nạp lại từ bản cất', bang(t.bai[9]!.anh, ['nap2', ...chin.slice(1)]))
    }
    { // lỗi
        const t = await dungSan({ 1: { anh: ['a'] }, 2: { anh: ['a'] }, 3: { anh: ['a'] } })
        t.shopee.hong = () => { throw new Error('Shopee update_item: product.error_busi - Item is locked by promotion') }
        const e1 = await nem(() => t.doi('1'))
        dung('Shopee từ chối ⇒ nói nguyên văn, không tính là đang treo', /locked by promotion/.test(e1?.message) && (await dsBaiDoiAnh(t.prisma, 'g1', '')).treo.length === 0)
        t.shopee.hong = (id: string, anh: string[]) => { t.bai[id as any]!.anh = [...anh]; throw new Error('fetch failed') }
        dung('đứt mạng nhưng ảnh đã lên ⇒ nhận là đã đổi', (await t.doi('2')).trangThai === 'da-doi')
        t.shopee.hong = () => { throw new Error('fetch failed') }
        const e3 = await nem(() => t.doi('3'))
        dung('đứt mạng, ảnh chưa lên ⇒ báo chưa rõ', e3?.status === 502 && (await dsBaiDoiAnh(t.prisma, 'g1', '')).treo.some(d => d.itemId === '3' && d.trangThai === 'khong-ro'))
        t.shopee.hong = null
        dung('bài chưa rõ ⇒ trả được, không đụng ảnh gốc', (await t.tra('3')).trangThai === 'da-tra' && bang(t.bai[3]!.anh, ['a']))
        t.shopee.hong = () => { throw new Error('fetch failed') }
        const e2 = await nem(() => t.tra('2'))
        dung('trả hỏng ⇒ vẫn ghi là đang treo để làm lại', !!e2 && (await dsBaiDoiAnh(t.prisma, 'g1', '')).treo.some(d => d.itemId === '2' && d.trangThai === 'da-doi'))
        t.shopee.hong = null
        await t.sql.lui('2', 'dang-tra')
        dung('máy chết giữa lúc trả ⇒ quá 10 phút làm lại được', (await t.tra('2')).trangThai === 'da-tra' && bang(t.bai[2]!.anh, ['a']))
    }
    { // trần + tự trả khi hết ngày
        const bai: any = {}
        for (let i = 101; i <= 100 + TRAN_THU + 1; i++) bai[i] = { anh: [`a${i}`] }
        const t = await dungSan(bai)
        for (let i = 101; i <= 100 + TRAN_THU; i++) await t.doi(String(i))
        const qua = await nem(() => t.doi(String(101 + TRAN_THU)))
        dung(`bài thứ ${TRAN_THU + 1} ⇒ chặn, không sửa bài`, qua?.status === 409 && t.goi.length === TRAN_THU && bai[101 + TRAN_THU].anh.length === 1)
        dung('ngày cuối khung ⇒ chưa trả bài nào', (await traAnhHetKhung(t.prisma, t.pt, { homNay: '2027-02-28' })).tra === 0)
        await t.sql.doiNgay('tet', '2027-03-10')
        dung('chủ shop kéo dài mùa ⇒ theo ngày mới', (await traAnhHetKhung(t.prisma, t.pt, { homNay: '2027-03-01' })).tra === 0)
        t.shopee.hong = (id: string) => { if (id === '101') throw new Error('Shopee update_item: product.error_busi - khoá') }
        const k = await traAnhHetKhung(t.prisma, t.pt, { homNay: '2027-03-11', gio: 3 })
        dung('hết mùa ⇒ trả hết, một bài hỏng không chặn bài khác', k.tra === TRAN_THU - 1 && k.hong.length === 1 && bang(bai[105].anh, ['a105']) && t.tin.length === 0)
        await traAnhHetKhung(t.prisma, t.pt, { homNay: '2027-03-11', gio: 9 })
        dung('còn bài chưa trả ⇒ 9 giờ sáng báo chủ shop', t.tin.length === 1 && /1 bài/.test(t.tin[0].title))
        t.shopee.hong = null
        dung('nhịp sau trả nốt', (await traAnhHetKhung(t.prisma, t.pt, { homNay: '2027-03-11', gio: 10 })).tra === 1 && bang(bai[101].anh, ['a101']))
    }
    console.log(loi ? `\n✗ ${loi} ca HỎNG` : '\n✓ Tất cả đạt')
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.error(e); process.exit(1) })
