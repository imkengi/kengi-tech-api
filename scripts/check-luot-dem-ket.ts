/**
 * Bộ soát «LƯỢT TỰ XUẤT HOÁ ĐƠN 20:30 BỊ KẸT KHÔNG ĐƯỢC CHẶN ĐÊM SAU TRONG IM LẶNG» (18/12/2026).
 *   npx tsx scripts/check-luot-dem-ket.ts
 *
 * Sự cố 16–17/12/2026: lượt đêm 16 dừng giữa chừng mà không bao giờ kết thúc (một promise không xong), cờ «đang chạy» còn
 * nguyên; đêm 17 cùng máy đó đánh dấu «đã chạy» rồi thoát vì cờ, không một dòng log. Bộ này canh:
 *  A. HẠN GIỜ (lib/coHan): việc không bao giờ xong vẫn phải trả về; máy bị đóng băng rồi tỉnh thì không kết luận oan.
 *  B. LỊCH ĐÊM (lib/lichLuotDem) trên ĐỒNG HỒ GIẢ: lượt kẹt ⇒ nhịp nào cũng ghi bước đang kẹt, rồi gỡ, đêm sau vẫn chạy; tới giờ
 *     mà lượt trước còn chạy ⇒ nói ra, không đánh dấu «đã chạy»; lượt cũ tỉnh lại không phá lượt mới; cửa hàng chưa xong được
 *     chạy lại riêng, có trần và có báo.
 *  C. CHÍNH runQueueForStore trên CSDL giả treo ở từng bước: nêu đúng tên bước, phiếu sau vẫn xuất, phiếu đã bỏ mà tỉnh lại thì
 *     không xuất nữa — nhưng đã phát hành rồi thì vẫn ghi sổ; hỏng liên tiếp thì dừng sớm và nói ra.
 *  D. CHÍNH VnptProvider với VNPT giả không trả lời: mọi lời gọi có hạn; phát hành đứt giữa chừng thì tra Fkey.
 *  E. Các hạn khớp nhau, và không có bước chờ «trần» (không hạn) trong lượt đêm.
 *
 * Mã toàn bộ là giả TEST-… (repo công khai). Không DB, không mạng. Hạn giờ thu nhỏ còn vài chục mili giây nên chạy vài giây.
 */
import { readFileSync } from 'fs'
import { readFile } from 'fs/promises'
import { join } from 'path'
import { coHan, laLoiQuaHan } from '../src/lib/coHan'
import { taoLichDem, TheoDoiLuot, KET_MS } from '../src/lib/lichLuotDem'
import type { CuaHangDem, KetQuaCuaHang, CauHinhLichDem } from '../src/lib/lichLuotDem'
import { runQueueForStore, denGioXuatDem, HAN_LUOT_DEM } from '../src/cron/einvoiceQueue'
import { getProvider } from '../src/services/einvoice'
import { VnptProvider, HAN_VNPT } from '../src/services/einvoice/vnpt'
import { doiNamKyHieu, namVN } from '../src/lib/kyHieuHoaDon'

/** Ký hiệu của năm đang chạy. Ký hiệu lệch năm thì đường xuất dừng (lib/kyHieuHoaDon), để cứng một năm là sang năm sau bộ này tự đỏ. */
const KY_HIEU = doiNamKyHieu('C26TTT', namVN(new Date()))

let dat = 0, hong = 0
const ok = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)?.slice(0, 600)}` : ''}`) }
}
const nhom = (ten: string) => console.log(`\n── ${ten}`)
const cho = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const KHONG_BAO_GIO = () => new Promise<never>(() => { })
/** Nhường đủ vòng lặp cho mọi việc đã sẵn sàng chạy hết (đồng hồ giả: không có gì chờ theo giờ thật). */
const xa = async () => { for (let i = 0; i < 8; i++) await new Promise(r => setImmediate(r)) }
/** Chờ `p` tối đa `ms`; 'TREO' = không xong — ca thử đỏ thay vì đứng cả bộ soát. */
const toiDa = <T>(p: Promise<T>, ms = 3000): Promise<T | 'TREO'> =>
    new Promise((r, h) => { const t = setTimeout(() => r('TREO'), ms); p.then(v => { clearTimeout(t); r(v) }, e => { clearTimeout(t); h(e) }) })

async function batLog<T>(fn: () => Promise<T>): Promise<{ kq: T; log: string[] }> {
    const log: string[] = []
    const goc = [console.log, console.warn, console.error] as const
    console.log = console.warn = console.error = (...a: any[]) => { log.push(a.map(String).join(' ')) }
    try { return { kq: await fn(), log } } finally { [console.log, console.warn, console.error] = goc }
}

let loiKhongAiBat = 0
process.on('unhandledRejection', () => { loiKhongAiBat++ })

const fetchGoc = globalThis.fetch
let soLanGoiMang = 0
const chanMang = async (url: any) => { soLanGoiMang++; throw new Error(`bộ soát chặn mạng: ${String(url).slice(0, 60)}`) }
;(globalThis as any).fetch = chanMang

// ═══ A. HẠN GIỜ ═══
async function phanA() {
    nhom('A. Hạn giờ một bước chờ (lib/coHan)')
    ok('việc xong trong hạn ⇒ trả đúng giá trị', await coHan('thử', 50, async () => 7) === 7)
    ok('việc hỏng trong hạn ⇒ giữ nguyên lỗi gốc, không hoá «quá hạn»',
        await coHan('thử', 50, async () => { throw new Error('lỗi gốc') }).then(() => false, e => e.message === 'lỗi gốc' && !laLoiQuaHan(e)))
    ok('việc ném đồng bộ ⇒ cũng là từ chối bình thường',
        await coHan('thử', 50, () => { throw new Error('ném ngay') }).then(() => false, e => e.message === 'ném ngay'))
    {
        let tinHieu: AbortSignal | undefined
        const e: any = await toiDa(coHan('đọc thử', 30, t => { tinHieu = t; return KHONG_BAO_GIO() }, { anHanMs: 10 }).catch(x => x))
        ok('việc KHÔNG BAO GIỜ xong ⇒ vẫn trả về, lỗi mang tên việc', laLoiQuaHan(e) && e.viec === 'đọc thử' && /đọc thử quá \d+ giây/.test(e.message), e)
        ok('quá hạn ⇒ tín hiệu cắt được phát (fetch đang treo bị cắt, không giữ ổ cắm)', tinHieu?.aborted === true)
    }
    {
        const kq = await toiDa(coHan('thử', 30, () => cho(60).then(() => 'kịp'), { anHanMs: 200 }).catch(x => x))
        ok('xong trong lúc ân hạn ⇒ vẫn tính là xong', kq === 'kịp', kq)
    }
    {
        // Máy bị cắt CPU: vòng lặp đứng im qua cả hạn, trong lúc đó phản hồi đã về nằm chờ. Tỉnh lại, hẹn giờ chạy TRƯỚC khi đọc.
        const p = coHan('đọc tệp', 60, () => readFile(__filename, 'utf8').then(s => s.length > 0), { anHanMs: 3000 })
        await Promise.resolve()
        const t = Date.now(); while (Date.now() - t < 150) { /* đóng băng */ }
        ok('máy đóng băng qua cả hạn rồi tỉnh, phản hồi đã có sẵn ⇒ KHÔNG kết luận quá hạn', await toiDa(p.catch(() => false), 8000) === true)
    }
    {
        let conHan = true
        const kq = await toiDa(coHan('thử', 70, async (_t, giaHan) => { for (let i = 0; i < 12; i++) { await cho(20); conHan = giaHan() && conHan } return 'đủ' }, { anHanMs: 30 }).catch(x => x))
        ok('việc dài nhưng vẫn tiến (gia hạn mỗi nhịp) ⇒ không bị cắt', kq === 'đủ' && conHan, kq)
        let sau: boolean | undefined
        await coHan('thử', 20, async (t, giaHan) => { await new Promise(r => t.addEventListener('abort', r)); sau = giaHan() }, { anHanMs: 10 }).catch(() => { })
        await xa()
        ok('gia hạn sau khi đã quá hạn ⇒ false, không sống lại', sau === false, sau)
    }
    {
        const truoc = loiKhongAiBat
        await coHan('thử', 20, async () => { await cho(50); throw new Error('hỏng muộn') }, { anHanMs: 5 }).catch(() => { })
        await cho(60)
        ok('việc cũ hỏng SAU khi đã bỏ ⇒ không thành unhandledRejection (làm sập tiến trình)', loiKhongAiBat === truoc)
    }
}

// ═══ B. LỊCH ĐÊM ═══
const PHUT = 60_000
const A: CuaHangDem = { schema: 'test_a', name: 'TEST-A' }
const B: CuaHangDem = { schema: 'test_b', name: 'TEST-B' }

/** Lịch trên đồng hồ giả, khung giờ là CHÍNH hàm của cron (13:30→24:00 UTC). `toi(gio)` = chỉnh đồng hồ rồi đập MỘT nhịp. */
function dungLich(o: Partial<CauHinhLichDem> & Pick<CauHinhLichDem, 'chay'>, cuaHang: CuaHangDem[] = [A, B]) {
    let nay = 0
    const hetLan: { ten: string; lyDo: string; soLan: number }[] = []
    const lich = taoLichDem({
        ten: '[TEST]', docCuaHang: async () => cuaHang, dongHo: () => nay,
        denGio: denGioXuatDem,
        khiHetLan: async (ch, lyDo, soLan) => { hetLan.push({ ten: ch.name, lyDo, soLan }) },
        ...o,
    })
    const toi = async (gio: string) => {
        nay = Date.parse(gio.length > 5 ? `${gio}:00Z` : `2026-12-18T${gio}:00Z`)
        const kq = lich.nhip()
        await xa()
        return kq
    }
    return { lich, toi, hetLan, sang: (ms: number) => { nay += ms } }
}

async function phanB() {
    nhom('B. Lịch đêm trên đồng hồ giả (lib/lichLuotDem)')
    {
        const daChay: string[] = []
        const { kq: r, log } = await batLog(async () => {
            const { toi } = dungLich({ chay: async ch => { daChay.push(ch.name); return {} } })
            return [await toi('10:00'), await toi('13:20'), await toi('13:30'), await toi('13:40'), await toi('23:50'),
                await toi('2026-12-19T00:10'), await toi('2026-12-19T13:30')]
        })
        ok('trước 13:30 UTC không chạy; tới giờ chạy MỘT lượt; hết đêm không chạy lại; đêm sau chạy tiếp',
            r.join() === 'chua-toi-gio,chua-toi-gio,bat-dau,da-chay,da-chay,chua-toi-gio,bat-dau' && daChay.join() === 'TEST-A,TEST-B,TEST-A,TEST-B', { r, daChay })
        ok('có dòng bắt đầu và dòng xong của lượt', log.some(l => /lượt #1 \(đêm 2026-12-18\) bắt đầu/.test(l)) && log.some(l => /lượt #1 .*xong: 2\/2 cửa hàng/.test(l)), log)
    }
    {
        // ĐÚNG SỰ CỐ: lượt đêm 18 đứng im ở một bước không bao giờ xong
        let dem19: string[] = []
        let treo = true
        const { kq: r, log } = await batLog(async () => {
            const { toi } = dungLich({
                soLanChayLai: 1,
                chay: async (ch, luot) => {
                    luot.sang('bước treo thử')
                    if (treo) await KHONG_BAO_GIO()
                    dem19.push(`${luot.ngay} ${ch.name}`)
                    return {}
                },
            })
            const r = [await toi('13:30'), await toi('13:40'), await toi('13:50'), await toi('14:00')]
            const r2 = [await toi('14:10'), await toi('14:20'), await toi('14:30')]
            treo = false
            return [...r, ...r2, await toi('2026-12-19T13:30')]
        })
        ok('lượt kẹt: nhịp sau vẫn báo «đang chạy» kèm cửa hàng + bước đang đứng (không im lặng)',
            r[1] === 'dang-chay' && log.some(l => /đang chạy 10 phút — TEST-A · bước «bước treo thử» 600s/.test(l)), log.slice(0, 4))
        ok('đứng yên 30 phút ⇒ cảnh báo KẸT nêu bước rồi GỠ, chạy lại ngay cửa hàng chưa xong',
            r[3] === 'chay-lai' && log.some(l => /⚠ lượt #1 .*KẸT: đứng yên 30 phút ở bước «bước treo thử».*GỠ/.test(l))
            && log.some(l => /lượt #2 .*chạy lại: TEST-A, TEST-B/.test(l)), { r, log })
        ok('ĐÊM SAU VẪN CHẠY dù cả lượt chính lẫn lượt chạy lại đêm trước đều kẹt', r[7] === 'bat-dau' && dem19.join() === '2026-12-19 TEST-A,2026-12-19 TEST-B', { r, dem19 })
    }
    {
        // Lượt đêm trước CÒN TIẾN khi tới giờ đêm sau (không phải kẹt): phải nói ra và chạy ngay khi rảnh, không nuốt mất đêm
        const xong: (() => void)[] = []
        const ngay: string[] = []
        const { kq: r, log } = await batLog(async () => {
            let luotDau: TheoDoiLuot | undefined
            const { toi } = dungLich({
                toiDaMs: 100 * 60 * PHUT,
                chay: async (_ch, luot) => { luotDau ??= luot; ngay.push(luot.ngay); await new Promise<void>(x => xong.push(x)); return {} },
            }, [A])
            const r = [await toi('23:50')]
            luotDau!.sang('vẫn làm'); r.push(await toi('2026-12-19T13:30'))
            luotDau!.sang('vẫn làm'); r.push(await toi('2026-12-19T13:40'))
            xong[0](); await xa()
            return [...r, await toi('2026-12-19T13:50')]
        })
        ok('tới giờ mà lượt trước còn chạy ⇒ GHI LOG là đang chờ', r[1] === 'dang-chay' && log.some(l => /ĐÃ TỚI GIỜ lượt đêm 2026-12-19, chờ lượt này xong/.test(l)), { r, log })
        ok('… và KHÔNG đánh dấu «đêm nay đã chạy»: rảnh là chạy ngay', r[3] === 'bat-dau' && ngay.join() === '2026-12-18,2026-12-19', { r, ngay })
    }
    {
        // Kẹt thật: lượt cũ tỉnh lại sau khi lượt mới đã chạy
        const thaCu: (() => void)[] = []
        const da: string[] = []
        const { kq: r, log } = await batLog(async () => {
            const { lich, toi } = dungLich({
                chay: async (ch, luot) => {
                    da.push(`#${luot.so} ${ch.name}`)
                    if (luot.so <= 2) await new Promise<void>(x => thaCu.push(x))
                    return {}
                },
            })
            await toi('13:30'); await toi('13:40'); await toi('13:50'); await toi('14:00')     // lượt 1 bị gỡ, lượt 2 đang chạy
            const luot2 = lich.luotDangChay()
            thaCu[0](); await xa()                                                             // lượt 1 tỉnh lại
            const con = lich.luotDangChay() === luot2 && luot2?.so === 2
            thaCu[1](); await xa(); thaCu[2](); await xa()                                     // lượt 2 xong cả hai cửa hàng
            return { con, cuoi: lich.luotDangChay(), nhip: await toi('14:10') }
        })
        ok('lượt cũ tỉnh lại KHÔNG xoá cờ của lượt mới đang chạy', r.con, r)
        ok('lượt cũ KHÔNG làm tiếp cửa hàng sau (lượt mới làm rồi)', da.join() === '#1 TEST-A,#2 TEST-A,#2 TEST-B', da)
        ok('… có ghi log là đã dừng, và không ghi «xong» thay lượt mới', log.some(l => /lượt #1 tỉnh lại sau khi đã bị gỡ/.test(l)) && !log.some(l => /lượt #1 .*xong:/.test(l)), log)
        ok('lượt mới xong thì cờ được nhả', r.cuoi === null && r.nhip === 'da-chay', r)
    }
    {
        // Lượt dài mà vẫn tiến ⇒ không gỡ; máy đóng băng 45 phút rồi tỉnh ⇒ không gỡ oan; cả lượt quá 6 giờ ⇒ gỡ
        const { kq: r } = await batLog(async () => {
            let l1!: TheoDoiLuot
            const { toi } = dungLich({ chay: async (_c, luot) => { l1 ??= luot; await KHONG_BAO_GIO(); return {} } }, [A])
            await toi('13:30')
            const deu: string[] = []
            for (const g of ['14:00', '14:29', '14:58', '15:27']) { l1.sang('phiếu kế'); deu.push(await toi(g)) }
            l1.sang('phiếu kế')
            const bang = [await toi('15:30'), await toi('16:20')]             // nhịp đầu sau 50 phút đóng băng
            l1.sang('chạy tiếp')
            const tiep = await toi('16:30')
            const lau: string[] = []
            for (const g of ['17:00', '17:30', '18:00', '18:30', '19:00', '19:20']) { l1.sang('phiếu kế'); lau.push(await toi(g)) }
            l1.sang('phiếu kế')
            return { deu, bang, tiep, lau, quaLau: await toi('19:31'), go: l1.lyDoGo }
        })
        ok('lượt dài 2 giờ nhưng vẫn tiến ⇒ không bị gỡ', r.deu.every(x => x === 'dang-chay'), r)
        ok('máy không được cấp CPU 50 phút rồi tỉnh ⇒ chưa gỡ ở nhịp đầu, lượt chạy tiếp được', r.bang.join() === 'dang-chay,dang-chay' && r.tiep === 'dang-chay', r)
        ok('cả lượt quá 6 giờ ⇒ gỡ', r.lau.every(x => x === 'dang-chay') && r.quaLau === 'chay-lai' && /chạy quá lâu, 361 phút/.test(r.go || ''), r)
    }
    {
        let lan = 0
        const { kq: r, log } = await batLog(async () => {
            const { toi } = dungLich({ docCuaHang: async () => { if (++lan <= 2) throw new Error('P1001 giả'); return [A] }, chay: async () => ({}) })
            return [await toi('13:30'), await toi('13:40'), await toi('13:50'), await toi('14:00')]
        })
        ok('đọc danh sách cửa hàng hỏng ⇒ ghi Fatal, nhịp sau thử lại tới khi được', r.join() === 'bat-dau,bat-dau,bat-dau,da-chay' && log.filter(l => /Fatal/.test(l)).length === 2, { r, log })
    }
    {
        const { kq: r, log } = await batLog(async () => {
            const { toi } = dungLich({ docCuaHang: KHONG_BAO_GIO, hanDocCuaHangMs: 20, anHanMs: 10, chay: async () => ({}) })
            const r = [await toi('13:30')]
            await cho(80)
            return [...r, await toi('13:40')]
        })
        ok('đọc danh sách cửa hàng TREO ⇒ hết hạn cũng là Fatal nêu tên bước, nhịp sau thử lại', r.join() === 'bat-dau,bat-dau' && log.some(l => /Fatal.*đọc danh sách cửa hàng/.test(l)), { r, log })
    }
    {
        const da: string[] = []
        const { kq: r, log } = await batLog(async () => {
            const l = dungLich({
                chay: async (ch, luot): Promise<KetQuaCuaHang> => {
                    da.push(`#${luot.so} ${ch.name}`)
                    if (ch === B) return luot.so % 2 ? { chayLai: 'VNPT không trả lời (giả)' } : Promise.reject(new Error('đứt CSDL (giả)'))
                    return {}
                },
            })
            const nhip: string[] = []
            for (const g of ['13:30', '13:40', '14:00', '14:10', '15:00', '15:10', '16:30', '16:40', '20:00', '23:50']) nhip.push(`${g} ${await l.toi(g)}`)
            await xa()
            const hetLan = [...l.hetLan]
            nhip.push(await l.toi('2026-12-19T13:30'))
            return { nhip, hetLan }
        })
        ok('cửa hàng chưa xong được chạy lại RIÊNG, giãn 30 → 60 → 90 phút, tối đa 3 lần',
            da.join() === '#1 TEST-A,#1 TEST-B,#2 TEST-B,#3 TEST-B,#4 TEST-B,#5 TEST-A,#5 TEST-B' &&
            r.nhip.join() === '13:30 bat-dau,13:40 cho-chay-lai,14:00 chay-lai,14:10 cho-chay-lai,15:00 chay-lai,15:10 cho-chay-lai,16:30 chay-lai,16:40 da-chay,20:00 da-chay,23:50 da-chay,bat-dau', { da, nhip: r.nhip })
        ok('hết lần chạy lại ⇒ báo đúng MỘT lần cho cửa hàng đó, kèm lý do cuối', r.hetLan.length === 1 && r.hetLan[0].ten === 'TEST-B' && r.hetLan[0].lyDo === 'đứt CSDL (giả)' && r.hetLan[0].soLan === 3, r.hetLan)
        ok('lỗi từng cửa hàng có trong log', log.some(l => /Lỗi store TEST-B: đứt CSDL \(giả\)/.test(l)), log)
    }
    {
        const so: string[] = []
        await batLog(async () => {
            const { toi } = dungLich({
                chay: async (ch, luot, hongDemNay) => {
                    so.push(`#${luot.so} ${ch.name}: ${[...hongDemNay].join('+') || '-'}`)
                    hongDemNay.add(`${ch.name}/${luot.so}`)
                    return ch === B && luot.so < 3 ? { chayLai: 'dở' } : {}
                },
            })
            for (const g of ['13:30', '14:00', '15:00', '2026-12-19T13:30']) await toi(g)
        })
        ok('sổ phiếu hỏng trong đêm: riêng từng cửa hàng, giữ qua các lượt chạy lại, đêm sau làm lại từ đầu',
            so.join() === '#1 TEST-A: -,#1 TEST-B: -,#2 TEST-B: TEST-B/1,#3 TEST-B: TEST-B/1+TEST-B/2,#4 TEST-A: -,#4 TEST-B: -', so)
    }
    {
        const truoc = loiKhongAiBat
        const { kq: r, log } = await batLog(async () => {
            const { toi } = dungLich({
                soLanChayLai: 0, khiHetLan: async () => { throw new Error('không gửi được tin (giả)') },
                loiBoQua: e => String((e as any)?.message).includes('does not exist'),
                chay: async ch => { throw new Error(ch === A ? 'relation "EInvoice" does not exist' : 'lỗi thật (giả)') },
            })
            return [await toi('13:30'), await toi('13:40')]
        })
        ok('cửa hàng không có bảng HĐĐT ⇒ bỏ qua, không chạy lại, vẫn có tên ở dòng tổng', r.join() === 'bat-dau,da-chay' && log.some(l => /xong: 1\/2 cửa hàng.*TEST-A: bỏ qua/.test(l)) && !log.some(l => /Lỗi store TEST-A/.test(l)), { r, log })
        ok('báo «chưa xong» hỏng ⇒ chỉ ghi log, không làm sập tiến trình', loiKhongAiBat === truoc && log.some(l => /TEST-B: báo lượt chưa xong hỏng/.test(l)), log)
    }
}

// ═══ C. LƯỢT ĐÊM THẬT TRÊN CSDL GIẢ ═══
interface PhieuGia { id: string; receiptNumber: string; sku: string; combo?: boolean }
type Khi = (buoc: string, ma: string) => unknown

/** CSDL giả: `n` phiếu đủ tồn kho thuế. `khi(bước, mã phiếu)` chạy trước MỖI truy vấn — trả promise treo/chậm hoặc ném. Trả kết
 *  quả theo `select`. Truy vấn lạ ⇒ ném để thấy ngay đường xuất đã đổi. */
function csdlGia(n: number, khi: Khi = () => { }, o: { combo?: boolean; cauHinh?: any } = {}) {
    const ds: PhieuGia[] = Array.from({ length: n }, (_, i) => ({ id: `tx-${i + 1}`, receiptNumber: `TEST-${i + 1}`, sku: 'TEST-X', combo: o.combo }))
    const hoaDon: any[] = [], tin: any[] = []
    const ma = (id: unknown) => ds.find(p => p.id === id)?.receiptNumber || ''
    const chon = (r: any, s: any): any => !s ? r : Object.fromEntries(Object.keys(s).filter(k => s[k]).map(k => [k, s[k] === true ? r[k] : r[k] && chon(r[k], s[k].select)]))
    const dong = (p: PhieuGia) => ({
        id: `${p.id}-d`, transactionId: p.id, productId: 'p-x', productName: 'Hàng thử', sku: p.sku, quantity: 1, baseQuantity: 1, lineTotal: 10000,
        unitPrice: 10000, discount: 0, product: { id: 'p-x', sku: p.sku, name: 'Hàng thử', bundleId: p.combo ? 'b-1' : null, baseUnit: 'Cái', invoiceUnit: null, unitConversions: [] },
    })
    const daXuat = (id: string) => hoaDon.some(h => h.transactionId === id && h.status === 'SENT')
    const prisma: any = {
        async $queryRawUnsafe(sql: string, ..._p: any[]) {
            if (sql.includes('AS "hasBuyerInfo"')) {
                await khi('hàng đợi', '')
                const lim = Number((sql.match(/LIMIT (\d+)/) || [])[1] ?? 1e9), off = Number((sql.match(/OFFSET (\d+)/) || [])[1] ?? 0)
                return ds.filter(p => !daXuat(p.id)).slice(off, off + lim).map(p => ({
                    id: p.id, receiptNumber: p.receiptNumber, total: 10000, deliveredAt: new Date(Date.now() - 86400_000), hasReturn: false, hasBuyerInfo: false, platform: 'test',
                }))
            }
            // Cửa hàng không bán Shopee MII: chưa có bảng khiếu nại riêng của kênh này; cũng chưa có bảng giữ số phí của đơn đã dọn
            if (/to_regclass\('"(Mii(TraHang|DoiSoat)|PhiSanDon)"'\)/.test(sql)) { await khi('dò bảng MII', ''); return [{ co: false }] }
            if (sql.includes('"ImportReceiptItem"')) { await khi('tồn nhập', ''); return [{ k: 'test-x', q: 10_000 }] }
            if (sql.includes(`e."invoiceType" <> 'ADJUSTMENT'`) || sql.includes(`adj."invoiceType" = 'ADJUSTMENT'`)) return []
            if (sql.includes(`LIKE 'ONLINE-SPE-%'`)) { await khi('soát HĐ đã xuất', ''); return [] }
            if (sql.includes('"DeviceToken"')) return []
            throw new Error(`SQL lạ (bộ soát chưa biết): ${sql.replace(/\s+/g, ' ').slice(0, 80)}`)
        },
        async $executeRawUnsafe() { await khi('tạo bảng', ''); return 0 },
        eInvoiceConfig: {
            async findFirst() {
                await khi('cấu hình', '')
                return o.cauHinh === undefined ? {
                    id: 'cfg', active: true, provider: 'vnpt', companyName: 'Cửa hàng thử', serialNo: KY_HIEU, templateId: '1',
                    extra: JSON.stringify({ autoIssueOnDelivery: true, autoIssueSince: new Date(Date.now() - 30 * 86400_000).toISOString() }),
                } : o.cauHinh
            },
        },
        eInvoice: {
            async findMany(a: any) { if (a.where.status === 'ERROR') await khi('xem lại tờ', ''); return [] },
            async findFirst(a: any) { await khi(a.where.status === 'ERROR' ? 'tìm tờ treo' : 'chống trùng', ma(a.where.transactionId)); return null },
            async create(a: any) { await khi('lưu HĐ', ma(a.data.transactionId)); hoaDon.push(a.data); return { id: `hd-${hoaDon.length}`, ...a.data } },
        },
        transaction: {
            async findMany() { return [] },
            async findUnique(a: any) {
                await khi('đọc phiếu', ma(a.where.id))
                const p = ds.find(x => x.id === a.where.id)!
                return { id: p.id, receiptNumber: p.receiptNumber, status: 'completed', vatBuyerInfo: null, total: 10000, subtotal: 10000, tax: 0, customerName: 'Khách thử', branchId: null, customer: null, items: [dong(p)] }
            },
            async update(a: any) { await khi('ghi phiếu', ma(a.where.id)); return {} },
        },
        transactionItem: { async findMany(a: any) { return ds.map(p => chon(dong(p), a.select)) } },
        onlineOrder: { async findUnique() { return null } },
        storeSettings: { async findFirst() { return null } },
        bundle: { async findUnique() { await khi('combo', ''); return { id: 'b-1', items: JSON.stringify([{ productId: 'p-y', quantity: 1, originalPrice: 10000 }]) } } },
        product: { async findUnique() { return { id: 'p-y', sku: 'TEST-X', name: 'Hàng thử', baseUnit: 'Cái', unitConversions: [] } }, async findFirst() { return null } },
        notification: { async create(a: any) { await khi('tạo tin', ''); const t = { id: `tb-${tin.length + 1}`, ...a.data }; tin.push(t); return t } },
    }
    return { prisma, hoaDon, tin, daXuat: () => hoaDon.filter(h => h.status === 'SENT').map(h => ma(h.transactionId)) }
}

const vnptGia: any = getProvider('vnpt')
let goiNcc: string[] = []
/** NCC giả: mặc định phát hành được ngay; `khi(lần thứ, transactionId)` trả promise/giá trị khác để treo, từ chối, quá hạn. */
let nccKhi: (lan: number, txId: string) => any = () => undefined
vnptGia.issueInvoice = async (_c: any, d: any) => {
    goiNcc.push(String(d.transactionId))
    const lan = goiNcc.length
    return await nccKhi(lan, String(d.transactionId)) ?? { success: true, invoiceNumber: String(lan).padStart(8, '0'), lookupCode: 'TEST' }
}
vnptGia.sendInvoiceEmail = async () => { throw new Error('bộ soát: không được gửi email') }

const HAN_THU = { buocMs: 60, phieuMs: 60, guiTinMs: 60, anHanMs: 10 }
async function chayDem(db: ReturnType<typeof csdlGia>, o: { luot?: TheoDoiLuot; ncc?: typeof nccKhi; han?: typeof HAN_THU; hongDemNay?: Set<string> } = {}) {
    goiNcc = []
    nccKhi = o.ncc ?? (() => undefined)
    const { kq, log } = await batLog(() => toiDa(
        runQueueForStore(`test_ket_${Math.random().toString(36).slice(2, 8)}`, 'TEST', db.prisma, { nghiMs: 0, han: o.han ?? HAN_THU, luot: o.luot, hongDemNay: o.hongDemNay })
            .then(kq => ({ kq }), loi => ({ loi: loi as any })), 5000))
    const r = kq === 'TREO' ? { treo: true } as any : kq as any
    return { ...r, log, goi: [...goiNcc], daXuat: db.daXuat(), tin: db.tin } as
        { treo?: boolean; kq?: KetQuaCuaHang; loi?: any; log: string[]; goi: string[]; daXuat: string[]; tin: any[] }
}
const tongKet = (log: string[]) => log.find(l => /quét \d+ phiếu, xét \d+ phiếu đủ điều kiện → gọi NCC \d+ lần: xuất \d+, lỗi \d+/.test(l)) || ''

async function phanC() {
    nhom('C. CHÍNH lượt đêm (runQueueForStore) trên CSDL giả treo từng bước')
    {
        const r = await chayDem(csdlGia(4))
        ok('không gì treo ⇒ xuất đủ, có dòng tổng kết đúng câu cũ, không đòi chạy lại', r.daXuat.length === 4 && /quét 4 phiếu, xét 4 phiếu đủ điều kiện → gọi NCC 4 lần: xuất 4, lỗi 0 · /.test(tongKet(r.log)) && !r.kq?.chayLai && !/DỪNG SỚM/.test(tongKet(r.log)), r)
    }
    for (const [buoc, tenBuoc] of [['chống trùng', 'chốt chống trùng'], ['đọc phiếu', 'đọc phiếu'], ['lưu HĐ', 'lưu hoá đơn'], ['ghi phiếu', 'ghi số lên phiếu']] as const) {
        const r = await chayDem(csdlGia(4, (b, ma) => b === buoc && ma === 'TEST-2' ? KHONG_BAO_GIO() : undefined))
        const conLai = r.daXuat.filter(x => x !== 'TEST-2').join()
        ok(`CSDL treo ở «${tenBuoc}» của phiếu 2 ⇒ bỏ đúng phiếu đó, nêu đúng bước, phiếu 3–4 vẫn xuất, có tổng kết`,
            !r.treo && conLai === 'TEST-1,TEST-3,TEST-4' && r.log.some(l => l.includes('BỎ phiếu TEST-2') && l.includes(`kẹt ở bước «${tenBuoc}»`)) && /xuất 3, lỗi 1/.test(tongKet(r.log)), { treo: r.treo, daXuat: r.daXuat, log: r.log })
    }
    {
        const r = await chayDem(csdlGia(3), { ncc: lan => lan === 1 ? KHONG_BAO_GIO() : undefined })
        ok('nhà cung cấp không bao giờ trả lời ⇒ bỏ phiếu ở «gọi nhà cung cấp», phiếu sau vẫn xuất', r.daXuat.join() === 'TEST-2,TEST-3' && r.log.some(l => /BỎ phiếu TEST-1 .*«gọi nhà cung cấp»/.test(l)), r)
        ok('tin tổng kết nói phiếu kẹt ở bước nào', r.tin.length === 1 && /TEST-1: quá \d+ giây, kẹt ở bước «gọi nhà cung cấp»/.test(r.tin[0].message), r.tin)
    }
    {
        // Phiếu 1 treo TRƯỚC khi gọi NCC, tỉnh lại khi lượt đã đi tiếp ⇒ không được xuất nữa
        let tha: () => void = () => { }
        const db = csdlGia(3, (b, ma) => b === 'đọc phiếu' && ma === 'TEST-1' ? new Promise<void>(r => { tha = r }) : undefined)
        const r = await chayDem(db)
        tha(); await cho(30)
        ok('phiếu đã bỏ mà tỉnh lại TRƯỚC khi gọi nhà cung cấp ⇒ dừng, không xuất ngoài lượt', r.goi.length === 2 && goiNcc.length === 2 && !db.daXuat().includes('TEST-1'), { goi: goiNcc, daXuat: db.daXuat() })
    }
    {
        // Phiếu 1 quá hạn TRONG lúc NCC phát hành, rồi NCC trả lời thành công ⇒ HĐ có thật, phải vào sổ
        let tha: (v: any) => void = () => { }
        const db = csdlGia(2)
        await chayDem(db, { ncc: lan => lan === 1 ? new Promise(r => { tha = r }) : undefined })
        const truoc = db.daXuat().includes('TEST-1')
        tha({ success: true, invoiceNumber: '00000099', lookupCode: 'TEST' }); await cho(30)
        ok('phiếu đã bỏ nhưng nhà cung cấp PHÁT HÀNH XONG MUỘN ⇒ vẫn ghi sổ (không để hoá đơn mồ côi)', !truoc && db.daXuat().includes('TEST-1') && db.hoaDon.some(h => h.invoiceNumber === '00000099'), db.daXuat())
    }
    {
        const r = await chayDem(csdlGia(8), { ncc: () => KHONG_BAO_GIO() })
        ok('3 phiếu liền quá hạn ⇒ DỪNG SỚM, không đốt cả đêm', r.goi.length === 3 && /3 phiếu liền không xong trong hạn/.test(r.kq?.chayLai || ''), r)
        ok('… dòng tổng kết và tin báo nói còn bao nhiêu phiếu chưa tới lượt', /DỪNG SỚM: .*còn 5 phiếu chưa tới lượt/.test(tongKet(r.log)) && /còn 5 phiếu chưa tới lượt, hệ thống tự chạy lại/.test(r.tin[0]?.message || ''), { tk: tongKet(r.log), tin: r.tin })
    }
    {
        const quaHan = { success: false, quaHan: true, errorMessage: 'VNPT đăng nhập quá 45 giây không xong (giả)' }
        const r = await chayDem(csdlGia(8), { ncc: () => quaHan })
        ok('nhà cung cấp tự báo quá hạn 3 phiếu liền ⇒ cũng dừng sớm', r.goi.length === 3 && !!r.kq?.chayLai, r.kq)
        const r2 = await chayDem(csdlGia(8), { ncc: lan => lan % 3 ? quaHan : undefined })
        ok('quá hạn chập chờn (2 hỏng 1 được) ⇒ KHÔNG dừng, đi hết hàng đợi', r2.goi.length === 8 && !r2.kq?.chayLai, r2)
        const r3 = await chayDem(csdlGia(15), { ncc: () => ({ success: false, errorMessage: 'chứng thư hết hạn (giả)' }) })
        ok('nhà cung cấp TỪ CHỐI (có trả lời) ⇒ không phải quá hạn, đi hết như cũ', r3.goi.length === 15 && !r3.kq?.chayLai && /xuất 0, lỗi 15/.test(tongKet(r3.log)), r3.kq)
        const r4 = await chayDem(csdlGia(15, b => { if (b === 'đọc phiếu') throw new Error('đứt CSDL (giả)') }))
        ok('10 phiếu liền ném lỗi ⇒ dừng sớm, còn 5 phiếu', r4.goi.length === 0 && /10 phiếu liền bị lỗi/.test(r4.kq?.chayLai || '') && /còn 5 phiếu chưa tới lượt/.test(tongKet(r4.log)), { kq: r4.kq, tk: tongKet(r4.log) })
    }
    for (const [ten, soHong, csdl, ncc] of [
        ['10 phiếu hỏng dữ liệu', 10, () => { throw new Error('dữ liệu phiếu hỏng (giả)') }, undefined],
        ['3 phiếu luôn treo', 3, KHONG_BAO_GIO, undefined],
        ['3 phiếu nhà cung cấp luôn để quá hạn', 3, undefined, { success: false, quaHan: true, errorMessage: 'VNPT quá hạn (giả)' }],
    ] as const) {
        // Phiếu hỏng RIÊNG nằm đúng đầu hàng đợi: cầu dao dừng lượt đầu, lượt chạy lại trong đêm phải đi qua chúng
        const db = csdlGia(soHong + 4, (b, ma) => b === 'đọc phiếu' && Number(ma.slice(5)) <= soHong ? csdl?.() : undefined)
        const hongDemNay = new Set<string>()
        const o = { hongDemNay, ncc: (_lan: number, txId: string) => Number(txId.slice(3)) <= soHong ? ncc : undefined }
        const l1 = await chayDem(db, o)
        const l2 = await chayDem(db, o)
        ok(`${ten} ở ĐẦU hàng đợi ⇒ lượt đầu dừng, lượt chạy lại bỏ qua chúng và xuất hết phiếu sau`,
            !!l1.kq?.chayLai && l1.daXuat.length === 0 && l2.daXuat.length === 4 && !l2.kq?.chayLai && new RegExp(`để lại ${soHong} phiếu đã hỏng ở lượt trước`).test(tongKet(l2.log)), { l1: l1.kq, l2: l2.kq, daXuat: l2.daXuat, tk: tongKet(l2.log) })
    }
    for (const [buoc, ten] of [['tạo bảng', 'kiểm bảng HĐĐT'], ['cấu hình', 'đọc cấu hình HĐĐT'], ['hàng đợi', 'đọc hàng đợi'], ['dò bảng MII', 'đọc hàng đợi'], ['tồn nhập', 'đọc chốt tồn kho thuế']] as const) {
        const r = await chayDem(csdlGia(2, b => b === buoc ? KHONG_BAO_GIO() : undefined))
        ok(`CSDL treo ở «${ten}» ⇒ lượt ném lỗi nêu tên bước (lịch chạy lại), không đứng im`, !r.treo && laLoiQuaHan(r.loi) && r.loi.message.includes(`bước «${ten}»`), { treo: r.treo, loi: r.loi?.message })
    }
    {
        const r = await chayDem(csdlGia(2, b => b === 'soát HĐ đã xuất' ? KHONG_BAO_GIO() : undefined))
        ok('treo ở việc phụ «soát HĐ đã xuất» ⇒ ghi log rồi vẫn xuất đủ', r.daXuat.length === 2 && r.log.some(l => /soát HĐ đã xuất hỏng — bước «soát HĐ đã xuất» quá/.test(l)), r)
        const rx = await chayDem(csdlGia(2, b => b === 'xem lại tờ' ? KHONG_BAO_GIO() : undefined))
        ok('treo ở việc phụ «xem lại tờ với VNPT» ⇒ ghi log, lượt vẫn kết thúc đủ 2 tờ và có dòng tổng kết', !rx.treo && !rx.loi && !rx.kq?.chayLai && rx.daXuat.length === 2 && /xuất 2, lỗi 0/.test(tongKet(rx.log))
            && rx.log.some(l => /chưa xem lại được các tờ với VNPT — bước «xem lại tờ với VNPT» quá/.test(l)), rx)
        const r2 = await chayDem(csdlGia(2, b => b === 'tạo tin' ? KHONG_BAO_GIO() : undefined))
        ok('treo ở việc phụ «tạo tin tổng kết» ⇒ lượt vẫn kết thúc, dòng tổng kết vẫn có trong log', !r2.treo && !r2.loi && /xuất 2, lỗi 0/.test(tongKet(r2.log)), r2)
        const r3 = await chayDem(csdlGia(2, b => { if (b === 'cấu hình') throw new Error('P1001 giả') }))
        ok('đọc cấu hình HỎNG ⇒ báo lỗi, không hiểu nhầm là «chưa cấu hình» rồi bỏ qua cả đêm', r3.loi?.message === 'P1001 giả', r3)
        const r4 = await chayDem(csdlGia(2, undefined, { cauHinh: null }))
        ok('chưa cấu hình thật ⇒ bỏ qua, có ghi chú cho dòng tổng của lượt', r4.kq?.ghiChu === 'chưa cấu hình HĐĐT' && r4.goi.length === 0, r4)
        const r5 = await chayDem(csdlGia(0))
        ok('hàng đợi rỗng ⇒ vẫn có một dòng log (phân biệt được với «lượt không chạy»)', r5.log.some(l => /quét 0 phiếu, không phiếu nào đủ điều kiện xuất/.test(l)), r5.log)
    }
    {
        const r = await chayDem(csdlGia(10, b => b === 'combo' ? cho(15) : undefined, { combo: true }), { han: { buocMs: 70, phieuMs: 500, guiTinMs: 500, anHanMs: 20 } })
        ok('bung combo 10 phiếu lâu hơn hạn một bước nhưng VẪN TIẾN ⇒ không bị cắt', r.daXuat.length === 10, { loi: r.loi?.message, daXuat: r.daXuat.length })
    }
    {
        const luot = new TheoDoiLuot(1, '2026-12-18')
        luot.moCuaHang('TEST')
        const mo: string[] = []
        const r = await chayDem(csdlGia(5, (b, ma) => { if (b === 'chống trùng') mo.push(ma) }), { luot, ncc: lan => { if (lan === 2) luot.lyDoGo = 'kẹt (giả)' } })
        ok('lượt bị lịch gỡ giữa chừng ⇒ dừng hẳn, không mở phiếu kế', r.goi.length === 2 && mo.join() === 'TEST-1,TEST-2', { goi: r.goi, mo })
        ok('… không gửi tin tổng kết thay lượt mới, chỉ để dấu vết trong log', r.tin.length === 0 && !tongKet(r.log) && r.log.some(l => /lượt này đã bị gỡ \(kẹt \(giả\)\) — dừng ở đây, đã xuất 2/.test(l)), r)
    }
    ok('cả phần C không chạm mạng', soLanGoiMang === 0, soLanGoiMang)
}

// ═══ D. VNPT GIẢ KHÔNG TRẢ LỜI ═══
const CAU_HINH: any = { apiUrl: 'https://goc-a.test', apiKey: 'TEST_admin', apiSecret: 'x', templateId: '2', serialNo: KY_HIEU, extra: '{}' }
const HOA_DON: any = { transactionId: 'tx-thu-1', total: 11000, vatAmount: 1000, vatRate: 10, buyerName: 'Khách thử', items: [{ name: 'Hàng thử', quantity: 1, unitPrice: 10000, amount: 10000 }] }

type TraLoi = any | 'TREO' | 'TREO_THAN' | 'DUT'
async function voiVnpt<T>(tra: (duong: string, url: string) => TraLoi, fn: (p: VnptProvider) => Promise<T>) {
    const goi: { duong: string; url: string; tinHieu?: AbortSignal }[] = []
    ;(globalThis as any).fetch = (url: string, init: any = {}) => {
        const duong = url.replace(/^https:\/\/[^/]+\/(admin-api|pos-api)\/api\/v1\/saas\//, '').replace(/\?.*/, '')
        goi.push({ duong, url, tinHieu: init.signal })
        const kq = tra(duong, url)
        if (kq === 'DUT') return Promise.reject(new TypeError('fetch failed'))
        // Treo HẲN, không nghe tín hiệu: hạn phải đúng cả khi thư viện mạng không chịu buông
        if (kq === 'TREO') return KHONG_BAO_GIO()
        return Promise.resolve({ status: 200, ok: true, text: kq === 'TREO_THAN' ? KHONG_BAO_GIO : async () => JSON.stringify(kq) })
    }
    const tu = Date.now()
    try {
        const { kq, log } = await batLog(() => toiDa(fn(new VnptProvider())))
        return { kq: kq as any, goi, log, ms: Date.now() - tu }
    } finally { (globalThis as any).fetch = chanMang }
}
const DANG_NHAP = { err_code: '0', data: { access_token: 't', clientId: 'c' } }
const CHUNG_THU = { data: { datas: [{ actived: 1, flag_valid: 1, type: 'HSM', serial: 'TEST', serial_number: 'TEST' }] } }
const coSo = (so: string) => ({ err_code: '0', data: { id: 1, shdon: so, mccqt: 'TEST-TRACUU' } })

async function phanD() {
    nhom('D. CHÍNH VnptProvider, VNPT giả không trả lời')
    const goc = { ...HAN_VNPT }
    Object.assign(HAN_VNPT, { dangNhapMs: 40, goiMs: 40, phatHanhMs: 60, traLaiMs: 40, choTraLaiMs: 5, anHanMs: 10 })
    const moi = (n: number) => ({ ...CAU_HINH, apiUrl: `https://goc-${n}.test` })     // gốc riêng mỗi ca: provider nhớ gốc/chứng thư
    const voiCt = (n: number) => ({ ...moi(n), extra: JSON.stringify({ typeCert: 'HSM', serialNumber: 'TEST' }) })
    const tra = (ghi: Record<string, TraLoi>) => (d: string) => d in ghi ? ghi[d] : d === 'auth' ? DANG_NHAP : d === 'ca-config/findAll' ? CHUNG_THU : { err_code: '1', message: `bộ soát chưa giả ${d}` }
    const PH = 'posinvoice/create-and-publish', TRA = 'portal/get-pos-by-fkey'
    try {
        {
            const r = await voiVnpt(tra({ auth: 'TREO' }), p => p.issueInvoice(moi(1), HOA_DON))
            ok('đăng nhập treo ⇒ trả lỗi quá hạn nêu «đăng nhập», không đứng im', r.kq !== 'TREO' && r.kq.success === false && r.kq.quaHan === true && /đăng nhập quá/.test(r.kq.errorMessage), r.kq)
            const soGoc = new Set(r.goi.map(g => new URL(g.url).host)).size
            ok('… mỗi gốc API chỉ chờ MỘT hạn (không thử tên đăng nhập thứ hai trên gốc đã chết)', r.goi.length === soGoc, r.goi.map(g => g.url))
            ok('mọi lời gọi đều mang tín hiệu cắt, hết hạn thì cắt', r.goi.length > 0 && r.goi.every(g => g.tinHieu?.aborted === true))
        }
        {
            const r = await voiVnpt(tra({ 'ca-config/findAll': 'TREO' }), p => p.issueInvoice(moi(2), HOA_DON))
            ok('đọc chứng thư treo ⇒ trả lỗi quá hạn', r.kq !== 'TREO' && r.kq.success === false && r.kq.quaHan === true, r.kq)
        }
        {
            const r = await voiVnpt(tra({ [PH]: 'TREO', [TRA]: coSo('123') }), p => p.issueInvoice(voiCt(3), HOA_DON))
            ok('phát hành treo mà VNPT ĐÃ phát hành ⇒ tra Fkey, nhận đúng số', r.kq.success === true && String(r.kq.invoiceNumber).endsWith('123'), r.kq)
            ok('… chỉ gửi lệnh phát hành MỘT lần', r.goi.filter(g => g.duong === PH).length === 1, r.goi.map(g => g.duong))
        }
        {
            const r = await voiVnpt(tra({ [PH]: 'DUT', [TRA]: coSo('124') }), p => p.issueInvoice(voiCt(4), HOA_DON))
            ok('mạng đứt giữa lúc phát hành ⇒ cũng tra Fkey, nhận số', r.kq.success === true && String(r.kq.invoiceNumber).endsWith('124'), r.kq)
            const r2 = await voiVnpt(tra({ [PH]: 'TREO_THAN', [TRA]: coSo('125') }), p => p.issueInvoice(voiCt(5), HOA_DON))
            ok('VNPT trả đầu rồi treo THÂN phản hồi ⇒ hạn vẫn cắt được', r2.kq !== 'TREO' && r2.kq.success === true, r2.kq)
        }
        {
            const r = await voiVnpt(tra({ [PH]: 'TREO', [TRA]: { err_code: '1', data: null } }), p => p.issueInvoice(voiCt(6), HOA_DON))
            ok('phát hành treo, tra chưa thấy ⇒ vẫn là LỖI quá hạn và nói rõ chưa biết đã phát hành hay chưa', r.kq.success === false && r.kq.quaHan === true && /chưa rõ VNPT đã phát hành hay chưa/.test(r.kq.errorMessage), r.kq)
            const r2 = await voiVnpt(tra({ [PH]: 'TREO', [TRA]: 'TREO' }), p => p.issueInvoice(voiCt(7), HOA_DON))
            ok('phát hành treo, tra cũng treo ⇒ vẫn trả về', r2.kq !== 'TREO' && r2.kq.success === false && r2.kq.quaHan === true && r2.ms < 2000, r2)
        }
        {
            const r = await voiVnpt(tra({ [PH]: coSo('127'), [TRA]: 'TREO' }), p => p.issueInvoice(voiCt(12), HOA_DON))
            ok('phát hành xong kèm mã, xem lại thì treo ⇒ nhận theo lời đáp, xem lại nhiều nhất 3 lần', r.kq.success === true && r.kq.invoiceNumber === '127' && r.kq.lookupCode === 'TEST-TRACUU'
                && r.goi.filter(g => g.duong === TRA).length === 1 && r.goi.filter(g => g.duong === PH).length === 1, { kq: r.kq, goi: r.goi.map(g => g.duong) })
            const r2 = await voiVnpt(tra({ [PH]: { err_code: '0', data: { shdon: '128' } }, [TRA]: 'TREO' }), p => p.issueInvoice(voiCt(13), HOA_DON))
            ok('… không kèm mã của cơ quan thuế ⇒ chưa phải là xong, giữ số để hỏi lại, không đứng im', r2.kq !== 'TREO' && r2.kq.success === false && r2.kq.chuaPhatHanhXong === true && r2.kq.invoiceNumber === '128'
                && r2.goi.filter(g => g.duong === TRA).length <= 3 && r2.goi.filter(g => g.duong === PH).length === 1, { kq: r2.kq, goi: r2.goi.map(g => g.duong) })
        }
        {
            const r = await voiVnpt(tra({ [PH]: { err_code: '1', message: 'Chứng thư không đúng (giả)' } }), p => p.issueInvoice(voiCt(8), HOA_DON))
            ok('VNPT từ chối ⇒ lỗi thường, KHÔNG gắn cờ quá hạn, không đi tra Fkey', r.kq.success === false && !r.kq.quaHan && !r.goi.some(g => g.duong === TRA), r)
            const r2 = await voiVnpt(tra({ auth: { err_code: '9', message: 'sai mật khẩu (giả)' } }), p => p.issueInvoice(moi(9), HOA_DON))
            ok('VNPT từ chối đăng nhập ⇒ không phải quá hạn', r2.kq.success === false && !r2.kq.quaHan, r2.kq)
        }
        {
            const r = await voiVnpt(tra({ 'invoice-adjustment/save-and-publish': 'TREO', [TRA]: coSo('126') }),
                p => p.adjustInvoice(voiCt(10), 'txthu1', { ...HOA_DON, transactionId: 'tx-thu-1A' }))
            ok('hoá đơn ĐIỀU CHỈNH treo ⇒ báo lỗi «xem trên cổng VNPT», KHÔNG tự nhận theo Fkey (có thể là bản điều chỉnh lần trước)',
                r.kq !== 'TREO' && r.kq.success === false && /xem trên cổng VNPT/.test(r.kq.errorMessage) && !r.goi.some(g => g.duong === TRA), { kq: r.kq, goi: r.goi.map(g => g.duong) })
        }
        {
            const r = await voiVnpt(tra({ [TRA]: 'TREO' }), p => p.findByFkey(voiCt(11), 'abc'))
            ok('tra Fkey treo (nhánh «trùng Fkey») ⇒ trả «không thấy», không đứng im', r.kq !== 'TREO' && r.kq.found === false, r.kq)
        }
    } finally { Object.assign(HAN_VNPT, goc) }
}

// ═══ E. KHỚP HẠN + SOÁT NGUỒN ═══
function phanE() {
    nhom('E. Các hạn khớp nhau, không còn bước chờ không hạn')
    const an = HAN_VNPT.anHanMs
    // Trường hợp xấu nhất của đường VNPT trong một phiếu: đăng nhập dò 3 gốc + chứng thư + phát hành + tra Fkey + xem lại tờ 3 lần + (đăng nhập + gửi email)
    const vnpt = 3 * (HAN_VNPT.dangNhapMs + an) + (HAN_VNPT.dangNhapMs + an) + (HAN_VNPT.phatHanhMs + an) + (HAN_VNPT.goiMs + an)
        + 3 * (HAN_VNPT.traLaiMs + an) + 2 * HAN_VNPT.choTraLaiMs + (HAN_VNPT.dangNhapMs + an) + (HAN_VNPT.goiMs + an)
    ok('hạn một phiếu dài hơn tổng hạn VNPT bên trong (để lỗi VNPT được xử đúng chỗ, có tra Fkey)', HAN_LUOT_DEM.phieuMs > vnpt, { phieu: HAN_LUOT_DEM.phieuMs, vnpt })
    ok('mọi hạn trong lượt ngắn hơn ngưỡng gỡ lượt kẹt (không gỡ oan lượt đang chờ đúng luật)', Math.max(HAN_LUOT_DEM.phieuMs, HAN_LUOT_DEM.buocMs) + 60_000 < KET_MS, { ...HAN_LUOT_DEM, KET_MS })
    const boChuThich = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
    const doc = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8').replace(/\r\n/g, '\n')
    const vn = boChuThich(doc('src/services/einvoice/vnpt.ts'))
    ok('vnpt.ts chỉ có MỘT chỗ gọi fetch (hàm goi có hạn) — thêm chỗ gọi trần là mất hạn', (vn.match(/\bfetch\(/g) || []).length === 1, (vn.match(/.*\bfetch\(.*/g) || []).map(s => s.trim()))
    const cron = boChuThich(doc('src/cron/einvoiceQueue.ts'))
    const than = cron.slice(cron.indexOf('export async function runQueueForStore'), cron.indexOf('async function soatHoaDonDaXuat'))
    const tran = [...than.matchAll(/\bawait\s+(?!lam\(|theo\.lam\(|coHan\(|nghi\(\)|chayLuotDem|import\()[^\n]*/g)].map(m => m[0].trim())
    ok('trong runQueueForStore mọi `await` đều có hạn (lam/theo.lam/coHan)', than.length > 2000 && tran.length === 0, tran)
    ok('cron gọi đúng lịch mới (không còn cờ running không hạn)', /lich\.nhip\(\)/.test(cron) && !/\blet running\b/.test(cron))
    ok('cron đưa cho lượt đêm sổ theo dõi VÀ sổ phiếu hỏng trong đêm', /runQueueForStore\([^)]*\{\s*luot,\s*hongDemNay\s*\}\)/.test(cron))
}

async function main() {
    await phanA()
    await phanB()
    await phanC()
    await phanD()
    phanE()
    ok('không một lỗi nào rơi ra ngoài (unhandledRejection)', loiKhongAiBat === 0, loiKhongAiBat)
    ;(globalThis as any).fetch = fetchGoc
    console.log(`\n${dat}/${dat + hong} ca đạt`)
    process.exit(hong ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
