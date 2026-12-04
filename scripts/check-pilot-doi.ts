/* Kiểm chứng ĐỘI PILOT / TRUNG TÂM PILOT (05/12/2026) — npm run check:pilot-doi
 *
 * Chủ shop: "có thể tự vận hành 100 shop chẳng hạn". Kho đội trong bộ nhớ + prisma giả ghi lại câu SQL + đồng hồ giả. Không gọi
 * mạng, không đụng CSDL. Canh:
 *  A. Ghi đè theo gian: kẹp nhịp 15 phút..7 ngày, trần 1..1000, chế độ chỉ preview / auto.
 *  B. Lịch đội: 100 gian mới DÀN ĐỀU trong một nhịp (không ập cùng phút); chỉ gian tới hẹn chạy, hẹn sớm nhất trước; NGÂN SÁCH
 *     thời gian mỗi nhịp (gian chưa tới lượt đứng đầu hàng nhịp sau, không gian nào chạy hai lần); hai bản máy cùng quét ⇒ chia
 *     nhau gian (CAS), không chạy đúp; gian tạm dừng / đang có lượt giữ (chưa quá hạn giữ) không chạy; nhịp riêng của gian.
 *  C. Tóm tắt lượt: xong / cần người / lỗi (chu kỳ gãy, token).
 *  D. CẦU DAO: hỏng 3 lượt liên tiếp ⇒ gian TỰ tạm dừng + dòng cần người + nhật ký + báo chủ shop MỘT tin; gian khác chạy tiếp;
 *     lượt tốt xoá đếm; "cần người" không phải hỏng.
 *  E. Dừng khẩn cấp + tạm dừng gian: câu chặn máy, đọc hỏng ⇒ CHẶN (an toàn trước) và nói thật là đọc hỏng; nhật ký điều hành.
 *  F. Sửa gian: tạm dừng / chạy lại (xoá đếm lỗi, hẹn sớm), ghi đè + bỏ ghi đè, số sai ⇒ từ chối, không đổi gì ⇒ không ghi nhật ký.
 *  G. Kho SQL: đọc khi chưa có bảng ⇒ rỗng, KHÔNG tạo hộ; ghi ⇒ tạo bảng lười; giành lượt là CAS đủ điều kiện.
 *  H. Trạng thái Trung tâm Pilot: đếm đúng theo gian, gian ngoài đội / chưa uỷ quyền, trễ lịch, không lộ token.
 *  I. Nối dây (soát mã nguồn): route /api/pilot-doi, Shopee / TikTok / Lazada / Facebook theo khẩn cấp, Ads Pilot KHÔNG.
 */
import * as fs from 'fs'
import * as path from 'path'
import {
    khoDoiBoNho, khoDoiSql, chayDoi, tomTatLuot, datKhanCap, suaGianDoi, docTrangThaiMay, docChanMayCuaHang, chuanHoaRieng,
    xayTrangThaiDoi, TRAN_LOI_LIEN, GIU_LUOT_MS, type GianChay,
} from '../src/lib/pilotDoi'
import { ToolError } from '../src/lib/mcpTypes'

let loi = 0, dat = 0
const dung = (ten: string, ok: boolean, chiTiet = '') => { ok ? dat++ : loi++; console.log(`${ok ? '✓' : '✗'} ${ten}${chiTiet && !ok ? ' — ' + chiTiet : ''}`) }
const nem = async (f: () => Promise<any>) => { try { await f(); return null } catch (e: any) { return e } }
const json = (x: any) => JSON.stringify(x).slice(0, 1200)

const PHUT = 60_000, GIO = 3600_000
const T0 = Date.UTC(2026, 11, 5, 2, 0, 0)   // 09:00 giờ VN

const dsGian = (n: number, tien = 'g'): GianChay[] => Array.from({ length: n }, (_, i) => ({ id: `${tien}${i}`, name: `Gian ${tien.toUpperCase()}${i}` }))

async function main() {
    // ─── A. Ghi đè theo gian ────────────────────────────────────────────────────
    {
        const r = chuanHoaRieng({ cheDo: 'auto', nhipPhut: 5, tranGhiNgay: 5000 })
        dung('A1. nhịp < 15 phút ⇒ 15; trần > 1000 ⇒ 1000; chế độ auto giữ', r.cheDo === 'auto' && r.nhipPhut === 15 && r.tranGhiNgay === 1000, json(r))
        const r2 = chuanHoaRieng({ cheDo: 'turbo', nhipPhut: 'abc', tranGhiNgay: -3 })
        dung('A2. chế độ lạ / số lạ / số âm ⇒ bỏ (theo chung)', Object.keys(r2).length === 0, json(r2))
        dung('A3. nhịp > 7 ngày ⇒ 7 ngày', chuanHoaRieng({ nhipPhut: 99999 }).nhipPhut === 7 * 24 * 60)
    }

    // ─── B. Lịch đội ────────────────────────────────────────────────────────────
    {
        const doi = khoDoiBoNho()
        let t = T0
        const chayLan: string[] = []
        const chay100 = (buocMs: number) => chayDoi({
            kho: doi, platform: 'shopee', nhipMacDinhPhut: 180, bayGio: () => t,
            dsGian: async () => dsGian(100),
            chay: async id => { chayLan.push(id); t += buocMs; return { executionMode: 'auto', results: [{ action: 'price', status: 'succeeded', message: 'ok' }] } },
        })
        const k1 = await chay100(0)
        const hen = doi._gian.map(g => g.nextRunAt!)
        const henDau = doi._gian.filter(g => g.channelId !== 'g0').map(g => g.nextRunAt!)
        dung('B1. 100 gian mới ⇒ 100 dòng, hẹn DÀN ĐỀU trong một nhịp (không trùng phút), lượt đầu chỉ gian tới hẹn chạy',
            doi._gian.length === 100 && new Set(henDau).size === 99 && Math.min(...henDau) > T0 && Math.max(...henDau) < T0 + 180 * PHUT
            && k1.daChay.length === 1 && k1.daChay[0].channelId === 'g0', json({ n: doi._gian.length, daChay: k1.daChay, min: Math.min(...hen) - T0, max: Math.max(...hen) - T0 }))
        dung('B2. gian vừa chạy hẹn lượt kế = bây giờ + nhịp chung', doi._gian.find(g => g.channelId === 'g0')!.nextRunAt === T0 + 180 * PHUT)

        // tới cuối nhịp: cả 100 tới hẹn; mỗi gian tốn 5 giây ⇒ ngân sách 3 phút chạy 36 gian, 64 chờ nhịp sau
        t = T0 + 180 * PHUT; chayLan.length = 0
        const k2 = await chay100(5000)
        dung('B3. ngân sách thời gian mỗi nhịp: 36 gian chạy, 64 chờ nhịp sau (không bỏ, không chạy quá giờ)', k2.daChay.length === 36 && k2.conCho === 64, json({ n: k2.daChay.length, conCho: k2.conCho }))
        const thuTu = chayLan.map(id => doi._gian.find(g => g.channelId === id)!)
        dung('B4. hẹn sớm nhất chạy trước (g0 — hẹn đúng lúc cuối nhịp — xếp sau các gian đã quá hẹn)', chayLan[0] === 'g1' && !chayLan.includes('g0') && thuTu.length === 36, chayLan.slice(0, 5).join(','))
        const daChay2 = new Set(chayLan)
        chayLan.length = 0
        const k3 = await chay100(5000)
        dung('B5. nhịp sau: gian chờ đứng đầu hàng, KHÔNG gian nào của nhịp trước chạy lại', k3.daChay.length > 0 && chayLan.every(id => !daChay2.has(id)), json(chayLan.slice(0, 5)))
    }
    {
        // hai bản máy cùng quét một lúc ⇒ chia nhau gian, không gian nào chạy đúp
        const doi = khoDoiBoNho()
        await doi.damBaoGian('shopee', dsGian(10).map(g => ({ channelId: g.id, nextRunAt: T0 - PHUT })))
        const dem = new Map<string, number>()
        const may = () => chayDoi({
            kho: doi, platform: 'shopee', nhipMacDinhPhut: 60, bayGio: () => T0,
            dsGian: async () => dsGian(10),
            chay: async id => { dem.set(id, (dem.get(id) || 0) + 1); await new Promise(r => setTimeout(r, 2)); return { results: [] } },
        })
        const [a, b] = await Promise.all([may(), may()])
        dung('B6. hai bản máy cùng quét ⇒ mỗi gian chạy ĐÚNG một lần (giành lượt CAS)', dem.size === 10 && [...dem.values()].every(n => n === 1) && a.daChay.length + b.daChay.length === 10, json({ a: a.daChay.length, b: b.daChay.length, dem: [...dem.entries()] }))
    }
    {
        const doi = khoDoiBoNho()
        await doi.damBaoGian('tiktok', dsGian(3).map(g => ({ channelId: g.id, nextRunAt: T0 - PHUT })))
        await suaGianDoi(doi, { platform: 'tiktok', channelId: 'g1', tamDung: true, lyDo: 'đang sửa tay', nguoi: 'chu@shop' })
        doi._gian.find(g => g.channelId === 'g1')!.nextRunAt = T0 - PHUT
        doi._gian.find(g => g.channelId === 'g2')!.dangChayDen = T0 + 5 * PHUT     // bản máy khác đang giữ lượt
        const chay: string[] = []
        const k = await chayDoi({ kho: doi, platform: 'tiktok', nhipMacDinhPhut: 60, bayGio: () => T0, dsGian: async () => dsGian(3), chay: async id => { chay.push(id); return { results: [] } } })
        dung('B7. gian TẠM DỪNG và gian đang có lượt giữ (chưa quá hạn) không chạy', chay.join(',') === 'g0' && k.daChay.length === 1, chay.join(','))
        const k2 = await chayDoi({ kho: doi, platform: 'tiktok', nhipMacDinhPhut: 60, bayGio: () => T0 + 6 * PHUT, dsGian: async () => dsGian(3), chay: async id => { chay.push(id); return { results: [] } } })
        dung('B8. quá hạn giữ lượt (bản máy kia chết giữa lượt) ⇒ gian được chạy lại', chay.includes('g2') && !chay.includes('g1') && k2.daChay.some(d => d.channelId === 'g2'), chay.join(','))
        dung('B9. hạn giữ lượt mặc định 20 phút', GIU_LUOT_MS === 20 * PHUT)
        await suaGianDoi(doi, { platform: 'tiktok', channelId: 'g0', nhipPhut: 30, nguoi: 'chu@shop' })
        doi._gian.find(g => g.channelId === 'g0')!.nextRunAt = T0
        await chayDoi({ kho: doi, platform: 'tiktok', nhipMacDinhPhut: 60, bayGio: () => T0 + PHUT, dsGian: async () => dsGian(3), chay: async () => ({ results: [] }) })
        dung('B10. nhịp RIÊNG của gian (30 phút) thay nhịp chung (60 phút)', doi._gian.find(g => g.channelId === 'g0')!.nextRunAt === T0 + PHUT + 30 * PHUT, String(doi._gian.find(g => g.channelId === 'g0')!.nextRunAt! - T0))
        dung('B11. gian chưa uỷ quyền / không còn trong danh sách ⇒ không chạy, không tạo dòng mới', (await chayDoi({ kho: khoDoiBoNho(), platform: 'lazada', nhipMacDinhPhut: 60, bayGio: () => T0, dsGian: async () => [], chay: async () => { throw new Error('không được gọi') } })).daChay.length === 0)
    }

    // ─── C. Tóm tắt lượt ────────────────────────────────────────────────────────
    {
        const xong = tomTatLuot({ ok: true, executionMode: 'auto', results: [{ action: 'price', status: 'succeeded' }, { action: 'stock', status: 'unchanged' }] })
        const can = tomTatLuot({ ok: true, results: [{ action: 'price', status: 'draft', canNguoi: true, message: 'CHỜ NGƯỜI DUYỆT: hạ giá' }] })
        const gay = tomTatLuot({ ok: false, message: 'Gian chưa uỷ quyền' })
        const token = tomTatLuot({ ok: true, results: [{ action: 'token', status: 'failed', message: 'uỷ quyền lại' }] })
        const chuKyHong = tomTatLuot({ ok: true, results: [{ action: 'cycle', status: 'failed', message: 'đọc hỏng' }] })
        dung('C1. mọi việc xong ⇒ "xong", đếm theo trạng thái', xong.status === 'xong' && xong.tomTat.dem.succeeded === 1 && xong.tomTat.dem.unchanged === 1, json(xong))
        dung('C2. có việc chờ người ⇒ "can-nguoi" + câu việc', can.status === 'can-nguoi' && /CHỜ NGƯỜI DUYỆT/.test(can.tomTat.canNguoi[0]), json(can))
        dung('C3. chu kỳ gãy / token / dòng chu kỳ hỏng ⇒ "loi"', gay.status === 'loi' && /uỷ quyền/.test(gay.tomTat.message || '') && token.status === 'loi' && token.tomTat.token === true && chuKyHong.status === 'loi')
    }

    // ─── D. Cầu dao ─────────────────────────────────────────────────────────────
    {
        const doi = khoDoiBoNho()
        const tin: any[] = []
        const prisma: any = { notification: { create: async ({ data }: any) => { tin.push(data); return { id: `tb${tin.length}` } } } }
        let t = T0, hongY = 1
        const luot = () => chayDoi({
            kho: doi, platform: 'shopee', nhipMacDinhPhut: 60, bayGio: () => t, prisma,
            dsGian: async () => dsGian(3, 'c'),
            chay: async id => {
                if (id === 'c0') throw new Error('Shopee trả error_auth: token hết hạn')
                if (id === 'c1' && hongY-- > 0) throw new Error('mất mạng')
                if (id === 'c2') return { results: [{ action: 'price', status: 'draft', canNguoi: true, message: 'CHỜ NGƯỜI DUYỆT' }] }
                return { results: [{ action: 'price', status: 'succeeded' }] }
            },
        })
        await doi.damBaoGian('shopee', dsGian(3, 'c').map(g => ({ channelId: g.id, nextRunAt: T0 - PHUT })))
        const ketQua: any[] = []
        for (let i = 0; i < TRAN_LOI_LIEN; i++) { ketQua.push(await luot()); t += 61 * PHUT }
        const c0 = doi._gian.find(g => g.channelId === 'c0')!
        const c1 = doi._gian.find(g => g.channelId === 'c1')!
        const c2 = doi._gian.find(g => g.channelId === 'c2')!
        dung(`D1. hỏng ${TRAN_LOI_LIEN} lượt liên tiếp ⇒ gian TỰ tạm dừng (bởi máy, có lý do lần hỏng cuối)`,
            c0.tamDung && c0.tamDungBoi === 'may' && /Tự tạm dừng sau 3 lượt hỏng liên tiếp/.test(c0.lyDoTamDung || '') && /token hết hạn/.test(c0.lyDoTamDung || ''), json(c0))
        const dongCauDao = ketQua[TRAN_LOI_LIEN - 1].results.find((r: any) => /CẦU DAO/.test(r.message || ''))
        dung('D2. lượt nhảy cầu dao: dòng CẦU DAO cần người + nhật ký "cau-dao" + báo chủ shop ĐÚNG một tin',
            !!dongCauDao && dongCauDao.canNguoi === true && doi._nhatKy.filter(n => n.viec === 'cau-dao').length === 1 && tin.length === 1 && /tự tạm dừng/.test(tin[0].title), json({ dongCauDao, tin }))
        dung('D3. lượt tốt sau một lần hỏng ⇒ xoá đếm lỗi (không cộng dồn qua lượt tốt)', c1.loiLien === 0 && !c1.tamDung && c1.lastStatus === 'xong', json(c1))
        dung('D4. "cần người" KHÔNG phải hỏng ⇒ không tính vào cầu dao', c2.loiLien === 0 && c2.lastStatus === 'can-nguoi' && !c2.tamDung, json(c2))
        const truoc = tin.length
        const k4 = await luot()
        dung('D5. gian đã tự dừng thì lượt sau không chạy nữa, gian khác chạy tiếp, không báo lại', !k4.daChay.some(d => d.channelId === 'c0') && k4.daChay.length === 2 && tin.length === truoc, json(k4.daChay))
        await suaGianDoi(doi, { platform: 'shopee', channelId: 'c0', tamDung: false, nguoi: 'chu@shop' })
        const c0b = doi._gian.find(g => g.channelId === 'c0')!
        dung('D6. «Chạy lại»: bỏ tạm dừng, xoá đếm lỗi, hẹn chạy ngay', !c0b.tamDung && c0b.loiLien === 0 && c0b.lyDoTamDung === null && Math.abs(c0b.nextRunAt! - Date.now()) < 5000, json(c0b))
    }

    // ─── E. Dừng khẩn cấp + tạm dừng gian ──────────────────────────────────────
    {
        const doi = khoDoiBoNho()
        dung('E1. chưa dừng ⇒ máy được ghi', (await docTrangThaiMay(doi, 'shopee', 'x1', 'Gian X')).chanMay === null && (await docChanMayCuaHang(doi)) === null)
        const k = await datKhanCap(doi, { bat: true, lyDo: 'Giá đang sai hàng loạt', nguoi: 'chu@shop' })
        const m = await docTrangThaiMay(doi, 'tiktok', 'x1', 'Gian X')
        dung('E2. DỪNG KHẨN CẤP ⇒ mọi sàn, mọi gian bị chặn; câu nói rõ ai dừng, lý do, cách bỏ',
            !!k && /ĐANG DỪNG KHẨN CẤP/.test(m.chanMay || '') && /Giá đang sai hàng loạt/.test(m.chanMay || '') && /chu@shop/.test(m.chanMay || '') && /Trung tâm Pilot/.test(m.chanMay || '')
            && /DỪNG KHẨN CẤP/.test((await docChanMayCuaHang(doi)) || ''), m.chanMay || '')
        dung('E3. dừng khẩn cấp không lý do ⇒ lý do mặc định', /Chủ shop bấm Dừng khẩn cấp/.test((await datKhanCap(khoDoiBoNho(), { bat: true }))?.lyDo || ''))
        await datKhanCap(doi, { bat: false, nguoi: 'chu@shop' })
        dung('E4. bỏ dừng ⇒ máy ghi lại được; nhật ký có cả hai việc', (await docChanMayCuaHang(doi)) === null
            && doi._nhatKy.map(n => n.viec).join(',') === 'dung-khan-cap,bo-dung-khan-cap', doi._nhatKy.map(n => n.viec).join(','))
        await suaGianDoi(doi, { platform: 'lazada', channelId: 'x1', tamDung: true, lyDo: 'đổi kho', nguoi: 'chu@shop' })
        const g = await docTrangThaiMay(doi, 'lazada', 'x1', 'Gian X')
        const khac = await docTrangThaiMay(doi, 'lazada', 'x2', 'Gian Y')
        dung('E5. tạm dừng MỘT gian ⇒ chỉ gian đó bị chặn (câu nêu tên gian + người dừng + lý do)', /Gian "Gian X" đang TẠM DỪNG/.test(g.chanMay || '') && /đổi kho/.test(g.chanMay || '') && khac.chanMay === null, g.chanMay || '')
        const hong: any = { ...khoDoiBoNho(), docKhanCap: async () => { throw new Error('connection reset') } }
        const mh = await docTrangThaiMay(hong, 'shopee', 'x1')
        dung('E6. đọc trạng thái HỎNG ⇒ CHẶN lượt đó (an toàn trước) và nói thật là đọc hỏng — không bảo là "đang dừng"',
            /Không đọc được trạng thái Trung tâm Pilot/.test(mh.chanMay || '') && !/DỪNG KHẨN CẤP/.test(mh.chanMay || '') && /Không đọc được/.test((await docChanMayCuaHang(hong)) || ''), mh.chanMay || '')
    }

    // ─── F. Sửa gian ────────────────────────────────────────────────────────────
    {
        const doi = khoDoiBoNho()
        const g = await suaGianDoi(doi, { platform: 'shopee', channelId: 's1', cheDo: 'auto', nhipPhut: 45, tranGhiNgay: 20, nguoi: 'chu@shop', tenGian: 'Gian A' })
        dung('F1. ghi đè chế độ / nhịp / trần theo gian + nhật ký nêu thay đổi', g.rieng.cheDo === 'auto' && g.rieng.nhipPhut === 45 && g.rieng.tranGhiNgay === 20
            && doi._nhatKy.some(n => n.viec === 'sua-gian' && /ghi đè/.test(json(n.chiTiet))), json(g))
        const g2 = await suaGianDoi(doi, { platform: 'shopee', channelId: 's1', cheDo: null, nhipPhut: null, nguoi: 'chu@shop' })
        dung('F2. null = bỏ ghi đè (theo chung), giữ phần không đụng', g2.rieng.cheDo === undefined && g2.rieng.nhipPhut === undefined && g2.rieng.tranGhiNgay === 20, json(g2.rieng))
        dung('F3. số sai / chế độ lạ ⇒ từ chối (ToolError)',
            (await nem(() => suaGianDoi(doi, { platform: 'shopee', channelId: 's1', nhipPhut: 0 }))) instanceof ToolError
            && (await nem(() => suaGianDoi(doi, { platform: 'shopee', channelId: 's1', tranGhiNgay: -5 }))) instanceof ToolError
            && (await nem(() => suaGianDoi(doi, { platform: 'shopee', channelId: 's1', cheDo: 'turbo' as any }))) instanceof ToolError)
        const n = doi._nhatKy.length
        await suaGianDoi(doi, { platform: 'shopee', channelId: 's1', tamDung: false })
        dung('F4. không đổi gì (đang chạy mà bấm chạy lại) ⇒ không ghi nhật ký', doi._nhatKy.length === n)
    }

    // ─── G. Kho SQL ─────────────────────────────────────────────────────────────
    {
        const cau: string[] = []
        let coBang = false
        const pg: any = {
            $queryRawUnsafe: async (sql: string) => {
                cau.push(sql)
                if (/to_regclass/.test(sql)) return [{ g: coBang ? 'PilotGian' : null, d: coBang ? 'PilotDoi' : null }]
                return []
            },
            $executeRawUnsafe: async (sql: string) => { cau.push(sql); if (/CREATE TABLE IF NOT EXISTS "PilotDoi"/.test(sql)) coBang = true; return 1 },
        }
        const kho = khoDoiSql(pg)
        const ds = await kho.dsGian('shopee'), kc = await kho.docKhanCap(), nk = await kho.dsNhatKy(10)
        dung('G1. chưa có bảng ⇒ đọc rỗng, KHÔNG tạo bảng hộ, không câu nào đụng bảng thiếu',
            ds.length === 0 && kc === null && nk.length === 0 && !cau.some(s => /CREATE|FROM "Pilot/.test(s)), json(cau))
        await kho.luuKhanCap({ lyDo: 'thử', boi: 'chu@shop', luc: T0 })
        const iTao = cau.findIndex(s => /CREATE TABLE IF NOT EXISTS "PilotGian"/.test(s)), iGhi = cau.findIndex(s => /INSERT INTO "PilotDoi"/.test(s))
        dung('G2. lần GHI đầu ⇒ tạo bảng lười rồi mới ghi', iTao >= 0 && iGhi > iTao, json(cau.slice(-6)))
        cau.length = 0
        await kho.gianhLuot('shopee', 'c1', T0, T0 + GIO, T0 + 20 * PHUT, T0)
        const sql = cau.find(s => /UPDATE "PilotGian"/.test(s)) || ''
        dung('G3. giành lượt = CAS: đúng hẹn cũ + không tạm dừng + không ai đang giữ lượt', /"nextRunAt" IS NOT DISTINCT FROM \$3::bigint/.test(sql) && /"tamDung" = false/.test(sql) && /"dangChayDen" IS NULL OR "dangChayDen" < \$6/.test(sql), sql)
    }

    // ─── H. Trạng thái Trung tâm Pilot ──────────────────────────────────────────
    {
        const NOW = T0
        const kenh = [
            { id: 's1', name: 'Shopee A', platform: 'shopee', status: 'active', shopId: '1', accessToken: 'TOKEN-BI-MAT-1', tokenExpiresAt: new Date(NOW + 9 * 86400_000), lastSyncAt: null, createdAt: new Date(1) },
            { id: 's2', name: 'Shopee B', platform: 'shopee', status: 'active', shopId: '2', accessToken: 'TOKEN-BI-MAT-2', tokenExpiresAt: new Date(NOW - 1000), lastSyncAt: null, createdAt: new Date(2) },
            { id: 's3', name: 'Shopee C', platform: 'shopee', status: 'active', shopId: null, accessToken: null, tokenExpiresAt: null, lastSyncAt: null, createdAt: new Date(3) },
            { id: 't1', name: 'TikTok A', platform: 'tiktok', status: 'active', shopId: '9', accessToken: 'TOKEN-BI-MAT-3', tokenExpiresAt: null, lastSyncAt: null, createdAt: new Date(4) },
        ]
        const prisma: any = {
            onlineChannel: { findMany: async ({ select }: any) => kenh.map(c => Object.fromEntries(Object.keys(select).map(k => [k, (c as any)[k]]))) },
            $queryRawUnsafe: async (sql: string, ...v: any[]) => {
                if (/to_regclass\(\$1\)/.test(sql)) return [{ t: v[0] === '"ShopeePilotConfig"' ? 'ShopeePilotConfig' : null }]
                if (/FROM "ShopeePilotConfig"/.test(sql)) {
                    return [{ gian: 's1', cheDo: 'auto', schedule: JSON.stringify({ enabled: true, intervalMinutes: 60, allChannels: true }), nextRunAt: NOW - 5 * PHUT, lastRunAt: NOW - 65 * PHUT, lastResult: null }]
                }
                if (/FROM "ShopeePilotPlan"/.test(sql)) return [{ gian: 's1', n: 2 }, { gian: '', n: 1 }]
                if (/FROM "ShopeePilotWrite"/.test(sql)) return [{ gian: 's2', n: 4 }]
                if (/FROM "OnlineOrder"/.test(sql)) return [{ gian: 's1', n: 5, tong: 1250000 }]
                throw new Error(`câu lạ: ${sql.slice(0, 80)}`)
            },
        }
        const doi = khoDoiBoNho()
        await doi.damBaoGian('shopee', [{ channelId: 's1', nextRunAt: NOW - 2 * GIO }, { channelId: 's2', nextRunAt: NOW + GIO }])
        await doi.ketThucLuot('shopee', 's2', { luc: NOW - GIO, status: 'loi', tomTat: { dem: { failed: 1 }, canNguoi: ['token'] }, loiLien: 3, tuDung: { lyDo: 'Tự tạm dừng sau 3 lượt hỏng liên tiếp' } })
        await datKhanCap(doi, { bat: true, lyDo: 'thử', nguoi: 'chu@shop' })
        const st = await xayTrangThaiDoi(prisma, { tienIch: ['shopee_pilot', 'tiktok_pilot'], kho: doi, bayGio: NOW })
        const sp = st.san.find((s: any) => s.platform === 'shopee'), tt = st.san.find((s: any) => s.platform === 'tiktok')
        const g = (id: string) => [...sp.gian, ...tt.gian].find((x: any) => x.id === id)
        dung('H1. Shopee chạy «cả các gian» ⇒ gian ĐÃ uỷ quyền vào đội, gian chưa uỷ quyền đứng ngoài; TikTok một gian = gian đang chọn',
            sp.doi === true && sp.hoTroDoi === true && g('s1').trongDoi && g('s2').trongDoi && !g('s3').trongDoi && !g('s3').uyQuyen && tt.hoTroDoi === false && g('t1').trongDoi, json(st.san))
        dung('H2. đếm THEO GIAN: nháp (dòng không gian thuộc gian đang chọn), lượt ghi hôm nay, đơn 7 ngày',
            g('s1').nhapCho === 3 && g('s2').ghiHomNay === 4 && g('s1').don7Ngay === 5 && g('s1').giaTriDon7Ngay === 1250000 && g('s3').nhapCho === 0, json([g('s1'), g('s2')]))
        dung('H3. gian tự dừng: cờ + lý do + bởi máy; trễ lịch > 30 phút ⇒ cảnh báo; token hết hạn ⇒ cờ',
            g('s2').tamDung && g('s2').tamDungBoi === 'may' && g('s2').loiLien === 3 && g('s1').treLich === true && g('s2').tokenHetHan === true && !g('s1').tokenHetHan, json([g('s1'), g('s2')]))
        dung('H4. tổng quan + dừng khẩn cấp + nhật ký điều hành', st.tongQuan.soGian === 4 && st.tongQuan.tamDung === 1 && st.tongQuan.trongDoi === 3 && st.khanCap?.lyDo === 'thử' && st.nhatKy.some((n: any) => n.viec === 'dung-khan-cap'), json(st.tongQuan))
        dung('H5. KHÔNG lộ token / khoá (chỉ cờ "đã uỷ quyền")', !/TOKEN-BI-MAT/.test(JSON.stringify(st)))
        dung('H6. TikTok chưa từng mở Pilot ⇒ coDungPilot false, không tạo bảng hộ; chưa bật Facebook Pilot ⇒ không có thẻ Facebook / Ads', tt.coDungPilot === false && st.khac.length === 0)
        const st2 = await xayTrangThaiDoi(prisma, { tienIch: ['shopee_pilot'], kho: { ...khoDoiBoNho(), docKhanCap: async () => { throw new Error('mất kết nối') } } as any, bayGio: NOW })
        dung('H7. đọc kho đội hỏng ⇒ trang nói thật (loiDocDoi), không giả vờ "không dừng"', /mất kết nối/.test(st2.loiDocDoi || ''), json({ loiDocDoi: st2.loiDocDoi }))
    }

    // ─── I. Nối dây (soát mã nguồn) ─────────────────────────────────────────────
    {
        const doc = (p: string) => fs.readFileSync(path.join(__dirname, '..', 'src', p), 'utf8')
        const rt = doc('routes/pilotDoi.ts'), idx = doc('index.ts')
        const sp = doc('lib/shopeePilot.ts'), tt = doc('lib/tiktokPilot.ts'), lz = doc('lib/lazadaPilot.ts'), fb = doc('lib/facebookPilot.ts'), ads = doc('lib/facebookAdsPilot.ts')
        dung('I1. /api/pilot-doi gắn vào máy chủ; đọc + ghi đều qua xác thực, tiện ích Pilot, quyền xem Pilot',
            /app\.use\('\/api\/pilot-doi', pilotDoiRoutes\)/.test(idx)
            && /router\.get\('\/state', authMiddleware, chanChuaBat, chanXem,/.test(rt) && /router\.post\('\/:action', authMiddleware, chanChuaBat, chanXem,/.test(rt)
            && /chanXemPilot\('Trung tâm Pilot', true\)/.test(rt))
        dung('I2. ghi chỉ quản lý / chủ, khoá API chỉ đọc bị chặn; sửa gian phải đúng sàn đã bật Pilot', /const lyDo = lyDoKhongGhi\(req\)/.test(rt) && /QUAN_LY\.includes/.test(rt)
            && /apiKeyScopes/.test(rt) && /includes\(`\$\{platform\}_pilot`\)/.test(rt))
        dung('I3. Shopee: tự ghi = Tự động VÀ không bị chặn; «cả các gian» chạy theo đội', /const tuDong = cheDo === 'auto' && !may\.chanMay/.test(sp) && /const kq = await chayDoiShopee\(prisma, k, lich, doi\)/.test(sp))
        dung('I4. TikTok + Lazada: chu kỳ + thực thi máy theo khẩn cấp / tạm dừng gian; lịch bỏ lượt gian tạm dừng',
            [['tiktok', tt], ['lazada', lz]].every(([san, s]) => new RegExp(`docTrangThaiMay\\(khoDoiCua\\(ctx\\), '${san}', ch\\.id, ch\\.name\\)`).test(s)
                && /const tuDong = cfg\.executionMode === 'auto' && !may\.chanMay/.test(s) && /if \(may\.chanMay\) throw new ToolError\(may\.chanMay\)/.test(s)
                && /may\.gian\?\.tamDung && ctx\.nguoi === 'lich'/.test(s)))
        dung('I5. Facebook: chu kỳ + thực thi máy theo dừng khẩn cấp', /const tuDong = cfg\.executionMode === 'auto' && !chanMay/.test(fb) && /const chan = await docChanMayCuaHang\(khoDoiCua\(ctx\)\)/.test(fb))
        dung('I6. Ads Pilot KHÔNG theo nút dừng (chu kỳ của nó đang tự tắt chiến dịch lỗ)', !/from '\.\/pilotDoi'|docKhanCap|docChanMayCuaHang|docTrangThaiMay|chanMay/.test(ads))
    }

    console.log(`\n${dat} ca đạt, ${loi} ca hỏng`)
    if (loi) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
