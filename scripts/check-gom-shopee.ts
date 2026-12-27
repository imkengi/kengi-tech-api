/**
 * check-gom-shopee — gom push đơn Shopee rồi mới hỏi + việc dài chạy trong yêu cầu riêng (19/12/2026).
 *
 * Bệnh: một sự kiện Shopee tới ba lần, một đơn ra nhiều sự kiện, mỗi tin một lượt gọi ngược Shopee ⇒ đợt xếp đơn buổi sáng dồn hàng trăm
 * lượt vào proxy Tino, mã vận đơn (nằm sẵn trong push) phải chờ theo. Và năm báo cáo AI lúc 7 giờ chạy NGAY trong nhịp mỗi phút nên
 * giữ nhịp 10–15 phút, mọi việc đứng sau phải chờ.
 *
 *  A. Lượt gom (services/gomTinShopee.ts) trên hộp thư giả + đồng hồ giả: bỏ bản lặp, kiểm chữ ký, ghi mã vận đơn TRƯỚC khi hỏi, vắng thì
 *     hỏi ngay, dồn thì hỏi theo lô có giãn nhịp, tin tới giữa lúc hỏi được hỏi thêm, một đơn hỏng không kéo đơn khác, trả khoá rồi
 *     nhìn lại, hết giờ thì mở lượt mới.
 *  B. ketLuanTin: cùng luật thử lại / hoãn / bỏ cuộc với đường từng tin.
 *  C. Khoá việc nền trên CSDL (lib/khoaViecNen.ts) với CSDL giả.
 *  D. Yêu cầu riêng (lib/yeuCauRieng.ts) qua máy chủ HTTP thật trên máy này: đầu đáp về ngay, sai khoá 401, ba kết cục khi gọi.
 *  E. Cửa nhận push: loại không dùng ⇒ 200 và KHÔNG đụng CSDL; mất CSDL ⇒ 503; công tắc SHOPEE_GOM_TIN=tat về đường cũ.
 *  F. Nhịp phút: trên Cloud Run chỉ MỞ yêu cầu tác vụ AI, không chạy trong nhịp.
 *  G. ShopeeService.layChiTietNhieuDon: hạn giờ riêng, phân biệt lỗi của đơn với lỗi mạng / token / quá nhịp.
 *  H. Nối dây + chỉ mục + thời gian nhớ kết quả kiểm CORS.
 *  I. Hỏi kẹp (lib/hoiKep.ts): lượt hỏi treo thì có lượt song song trả lời thay; không bao giờ tệ hơn không kẹp; lệnh ghi không kẹp.
 *
 * Không gọi ra ngoài, không đụng CSDL thật. Chạy: npm run check:gomshopee
 */
import fs from 'fs'
import http from 'http'
import path from 'path'
import type { PhuThuocGom, GianShopee } from '../src/services/gomTinShopee'
import type { TinGom, KetLuan } from '../src/services/hopThuWebhook'

// CSDL trỏ vào cổng chết TRƯỚC khi nạp mã nguồn: ca nào lỡ đụng CSDL thì hỏng ngay tại đây, không bao giờ tới máy chủ thật
process.env.DATABASE_URL = 'postgresql://kiem:kiem@127.0.0.1:1/kiem?connect_timeout=1'
process.env.STORE_DATABASE_URL = process.env.DATABASE_URL
for (const k of ['REDIS_URL', 'K_SERVICE', 'SHOPEE_FORWARD_PROXY', 'SHOPEE_GOM_TIN', 'WEBHOOK_NGAN_SACH_MS']) delete process.env[k]
process.env.ADMIN_KEY = 'khoa-thu-cho-bo-kiem'

let dat = 0, hong = 0
function ca(ten: string, dung: boolean, them?: unknown) {
    if (dung) dat++
    else { hong++; logGoc.log(`  ✗ ${ten}${them === undefined ? '' : ` — ${typeof them === 'string' ? them : JSON.stringify(them)}`}`) }
}
const logGoc = { log: console.log, warn: console.warn, error: console.error }
const imLog = () => { console.log = console.warn = console.error = () => { } }
const moLog = () => { Object.assign(console, logGoc) }
const doc = (tep: string) => fs.readFileSync(path.join(__dirname, '..', tep), 'utf8').replace(/\r\n/g, '\n')
const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))

// ─── Đồng hồ giả: mọi lượt ngủ xếp hàng theo giờ ảo, hết việc chờ thì nhảy tới mốc kế ───
class DongHo {
    // Neo theo giờ thật: hopThuWebhook tính tuổi tin bằng Date.now(), neo ngày cứng thì quá 24 giờ là A7 đỏ oan
    nay = Math.floor(Date.now() / 1000) * 1000
    private cho: Array<{ luc: number; stt: number; r: () => void }> = []
    private stt = 0
    ngu = (ms: number) => new Promise<void>(r => { this.cho.push({ luc: this.nay + Math.max(0, ms), stt: this.stt++, r }) })
    async chay<T>(viec: Promise<T>, tranGio = 60 * 60_000): Promise<T> {
        let xong = false, kq: any, loi: any
        viec.then(v => { kq = v; xong = true }, e => { loi = e; xong = true })
        const het = this.nay + tranGio
        while (!xong) {
            for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r))
            if (xong) break
            const ke = this.cho.sort((a, b) => a.luc - b.luc || a.stt - b.stt).shift()
            if (!ke) throw new Error('đồng hồ giả: việc đứng im, không ai đang ngủ')
            if (ke.luc > het) throw new Error('đồng hồ giả: chạy quá trần')
            this.nay = Math.max(this.nay, ke.luc)
            ke.r()
        }
        if (loi) throw loi
        return kq
    }
}

interface Dong { id: string; shopId: string; body: any; chuKy: string; tt: string; lan: number; hen: number; batDau: number; ghiChu: string; nhan: number; xong?: number }

/** Hộp thư giả + gian giả trên đồng hồ giả. */
function sanKhau() {
    const dh = new DongHo()
    const dong: Dong[] = []
    const viec: string[] = []            // nhật ký theo thứ tự xảy ra
    const don = new Map<string, { ma: string; lanLuu: number }>()   // đơn ĐÃ có trong hệ thống
    const hoi: string[][] = []
    const lucHoi: Array<{ shop: string; luc: number }> = []
    const khoa = { chu: null as string | null, cacLan: 0, mat: false }
    const sk = {
        dh, dong, viec, don, hoi, lucHoi, khoa,
        treHoiMs: 1_000, treLuuMs: 50,
        loiHoi: null as null | ((ds: string[]) => unknown),
        loiLuu: null as null | ((ma: string) => unknown),
        thieu: new Set<string>(),
        khongCoGian: new Set<string>(),
        loiMoGian: null as unknown,
        khiTraKhoa: null as null | (() => void),
        moiLuot: 0, giuClient: 0,
        them(o: { shop?: string; ma?: number; don?: string; mvd?: string; ts?: number; ky?: string; than?: any }) {
            const body = o.than ?? { code: o.ma ?? 3, shop_id: Number(o.shop ?? 1), timestamp: o.ts ?? Math.floor(dh.nay / 1000), data: { ordersn: o.don ?? 'D1', ...(o.mvd ? { tracking_no: o.mvd } : {}) } }
            const d: Dong = { id: String(dong.length + 1), shopId: o.shop ?? '1', body, chuKy: o.ky ?? `dung-${dong.length}`, tt: 'cho', lan: 0, hen: dh.nay, batDau: 0, ghiChu: '', nhan: dh.nay }
            dong.push(d)
            return d
        },
        /** Hẹn giờ ảo: `ms` nữa thì làm `f` */
        sau(ms: number, f: () => void) { void dh.ngu(ms).then(f) },
        tt: (d: Dong) => `${d.tt}:${d.lan}`,
    }
    const gian = (shopId: string): GianShopee => ({
        ten: `Gian ${shopId}`,
        giu: () => { sk.giuClient++; return () => { sk.giuClient-- } },
        maDon: t => String(t.body?.data?.ordersn || ''),
        tuPush: t => ({ maVanDon: String(t.body?.data?.tracking_no || ''), ngayNhan: null }),
        kiemChuKy: t => (t.signature.startsWith('sai') ? 'chữ ký không khớp' : null),
        ghiMaVanDon: async ds => {
            let n = 0
            for (const d of ds) {
                viec.push(`ma ${d.maDon}=${d.maVanDon}${d.chiDienTrong ? ' (điền trống)' : ''}`)
                const o = don.get(d.maDon)
                if (o && o.ma !== d.maVanDon && !(d.chiDienTrong && o.ma)) { o.ma = d.maVanDon; n++ }
            }
            return n
        },
        hoiDon: async ds => {
            hoi.push(ds)
            lucHoi.push({ shop: shopId, luc: dh.nay })
            viec.push(`hoi ${shopId} ×${ds.length}`)
            await dh.ngu(sk.treHoiMs)
            const e = sk.loiHoi?.(ds)
            if (e) throw e
            return ds.filter(d => !sk.thieu.has(d)).map(d => ({ externalOrderId: d }) as any)
        },
        loiCuaDon: (e: any) => !!e?.cuaDon,
        luuDon: async (ma, _ct, tu) => {
            await dh.ngu(sk.treLuuMs)
            const e = sk.loiLuu?.(ma)
            if (e) throw e
            const o = don.get(ma)
            don.set(ma, { ma: o?.ma || tu.maVanDon, lanLuu: (o?.lanLuu || 0) + 1 })
            viec.push(`luu ${ma}`)
        },
    })
    const pt: PhuThuocGom = {
        moGian: async id => { if (sk.loiMoGian) throw sk.loiMoGian; return sk.khongCoGian.has(id) ? null : gian(id) },
        giuKhoa: async () => {
            if (khoa.chu) return null
            const chu = `luot-${++khoa.cacLan}`
            khoa.chu = chu
            return {
                ten: 'xa-tin-shopee', conGiu: () => !khoa.mat && khoa.chu === chu,
                tra: async () => { sk.khiTraKhoa?.(); if (khoa.chu === chu) khoa.chu = null },
            }
        },
        goKet: async () => {
            let n = 0
            for (const d of dong) if (d.tt === 'dang' && dh.nay - d.batDau > 4 * 60_000) { d.tt = 'loi'; d.hen = dh.nay; n++ }
            return n
        },
        nhat: async toiDa => {
            const ra = dong.filter(d => (d.tt === 'cho' || d.tt === 'loi') && d.hen <= dh.nay).slice(0, toiDa)
            return ra.map((d): TinGom => {
                d.tt = 'dang'; d.lan++; d.batDau = dh.nay
                return { id: d.id, platform: 'shopee', body: d.body, rawBody: Buffer.from(JSON.stringify(d.body)), signature: d.chuKy, pushUrl: '', nhanLuc: new Date(d.nhan), soLanThu: d.lan, shopId: d.shopId, ghiChu: d.ghiChu }
            })
        },
        ghi: async ds => {
            for (const { id, kl } of ds) {
                const d = dong.find(x => x.id === id)!
                d.tt = kl.trangThai; d.ghiChu = kl.ghiChu ?? ''
                if (kl.traLuot) d.lan = Math.max(0, d.lan - 1)
                if (kl.sauGiay != null) d.hen = dh.nay + kl.sauGiay * 1000
                else d.xong = dh.nay
            }
        },
        conBoVo: async () => !khoa.chu && dong.some(d => ((d.tt === 'cho' || d.tt === 'loi') && d.hen <= dh.nay) || (d.tt === 'dang' && dh.nay - d.batDau > 4 * 60_000)),
        moLuotMoi: async () => { sk.moiLuot++; return true },
        ngu: dh.ngu, bayGio: () => dh.nay,
    }
    return { ...sk, sk, pt }
}

async function main() {
    const gom = await import('../src/services/gomTinShopee')
    const hop = await import('../src/services/hopThuWebhook')
    const ycr = await import('../src/lib/yeuCauRieng')
    const kvn = await import('../src/lib/khoaViecNen')
    const choXong = await import('../src/lib/choXong')
    const { DAU_DA_GHI_MA, chayGomShopee } = gom

    // ═══ A. LƯỢT GOM ═══
    imLog()
    {
        // A1. 1 đơn, 4 sự kiện, mỗi sự kiện 3 bản thân y hệt
        const { sk, pt, dh, dong, hoi, don } = sanKhau()
        for (const ma of [3, 4, 15, 47]) for (let b = 0; b < 3; b++) sk.them({ ma, don: 'D1', ...(ma === 4 ? { mvd: 'VD1' } : {}) })
        const tu = dh.nay
        const kq = await dh.chay(chayGomShopee(pt))
        ca('A1 mười hai tin của một đơn ⇒ ĐÚNG MỘT lượt hỏi Shopee', hoi.length === 1, hoi)
        ca('A1b bốn sự kiện xong, tám bản lặp bỏ', dong.filter(d => d.tt === 'xong').length === 4 && dong.filter(d => d.tt === 'bo' && /bản lặp/.test(d.ghiChu)).length === 8, dong.map(sk.tt))
        ca('A1c đơn lưu một lần, có mã vận đơn từ push', don.get('D1')?.lanLuu === 1 && don.get('D1')?.ma === 'VD1', [...don])
        ca('A1d vắng ⇒ hỏi NGAY, xong ngay khi Shopee trả lời (giả: hỏi 1 giây + lưu 0,05 giây), không ngồi chờ gom', dong.filter(d => d.tt === 'xong').every(d => d.xong! - tu <= 1_100), dong.map(d => d.xong! - tu))
        ca('A1e lượt tự kết thúc, trả khoá, nhả client', /^xong/.test(kq) && sk.khoa.chu === null && sk.giuClient === 0, kq)
    }
    {
        // A2. bản sai chữ ký tới TRƯỚC bản đúng: bản đúng vẫn phải được xử lý (không bị coi là bản lặp của bản sai)
        const { sk, pt, dh, dong, hoi } = sanKhau()
        const sai = sk.them({ ky: 'sai' }), dung = sk.them({}), lap = sk.them({ ky: 'sai' })
        await dh.chay(chayGomShopee(pt))
        ca('A2 bản sai chữ ký bị bỏ kèm lý do, bản đúng vẫn xử lý', sai.tt === 'bo' && /chữ ký/.test(sai.ghiChu) && dung.tt === 'xong' && lap.tt === 'bo' && hoi.length === 1, dong.map(d => [d.tt, d.ghiChu]))
        const b = sanKhau()
        b.sk.them({ ky: 'sai' }); b.sk.them({ don: '' })
        await b.dh.chay(chayGomShopee(b.pt))
        ca('A2b chỉ có bản sai chữ ký / không có mã đơn ⇒ KHÔNG hỏi Shopee, không lưu gì', b.hoi.length === 0 && b.don.size === 0 && b.dong.every(d => d.tt === 'bo'))
    }
    {
        // A3. 60 đơn cùng lúc
        const { sk, pt, dh, dong, hoi, don } = sanKhau()
        for (let i = 0; i < 60; i++) sk.them({ don: `D${i}` })
        await dh.chay(chayGomShopee(pt))
        ca('A3 sáu mươi đơn ⇒ ba lượt hỏi, mỗi lượt ≤ 25 đơn, không đơn nào hỏi hai lần', hoi.map(h => h.length).join() === '25,25,10' && new Set(hoi.flat()).size === 60, hoi.map(h => h.length))
        ca('A3b đủ 60 đơn được lưu', don.size === 60 && dong.every(d => d.tt === 'xong'))
    }
    {
        // A4. mã vận đơn ghi TRƯỚC khi hỏi, kể cả khi Shopee chậm; sự kiện sau cùng thắng dù tới trước
        const { sk, pt, dh, viec, don } = sanKhau()
        don.set('D1', { ma: '', lanLuu: 0 })
        sk.treHoiMs = 30_000
        sk.them({ ma: 4, don: 'D1', mvd: 'MOI', ts: 200 }); sk.them({ ma: 4, don: 'D1', mvd: 'CU', ts: 100 })
        let lucCoMa = 0
        const tu = dh.nay
        const canh = (async () => { while (!don.get('D1')?.ma) await dh.ngu(100); lucCoMa = dh.nay - tu })()
        await dh.chay(chayGomShopee(pt)); await canh
        ca('A4 mã vận đơn vào đơn trước lượt hỏi Shopee, trong vòng một giây', viec.findIndex(v => v.startsWith('ma ')) < viec.findIndex(v => v.startsWith('hoi ')) && lucCoMa <= 1_000, { viec, lucCoMa })
        ca('A4b hai mã cho một đơn ⇒ giữ mã của sự kiện SAU CÙNG', don.get('D1')?.ma === 'MOI', [...don])
    }
    {
        // A5. tin mới của đúng đơn đang được hỏi ⇒ phải có thêm một lượt hỏi (trạng thái có thể đổi sau khi Shopee trả lời)
        const { sk, pt, dh, hoi, dong } = sanKhau()
        sk.treHoiMs = 5_000
        sk.them({ don: 'D1', ma: 3 })
        sk.sau(4_000, () => { sk.them({ don: 'D1', ma: 30 }) })
        await dh.chay(chayGomShopee(pt))
        ca('A5 tin tới giữa lúc hỏi ⇒ hỏi thêm một lượt, không bỏ lỡ', hoi.length === 2 && dong.every(d => d.tt === 'xong'), hoi)
    }
    {
        // A6. hỏng mạng: hẹn 30 giây, đánh dấu đã ghi mã; lượt sau chỉ điền chỗ trống
        const { sk, pt, dh, viec, don } = sanKhau()
        don.set('D1', { ma: '', lanLuu: 0 })
        sk.loiHoi = () => new Error('fetch failed')
        const t = sk.them({ ma: 4, don: 'D1', mvd: 'VD1' }), t3 = sk.them({ ma: 3, don: 'D1' })
        await dh.chay(chayGomShopee(pt))
        const soHoiLan1 = sk.hoi.length
        ca("A6 hỏi hỏng ⇒ 'loi' lần 1, hẹn ~30 giây", sk.tt(t) === 'loi:1' && sk.tt(t3) === 'loi:1' && Math.abs(t.hen - dh.nay) < 30_000, [t, t3])
        ca('A6b mã vận đơn ĐÃ ghi dù hỏi hỏng; ghi chú có dấu', don.get('D1')?.ma === 'VD1' && t.ghiChu.startsWith(DAU_DA_GHI_MA) && !t3.ghiChu.includes(DAU_DA_GHI_MA), [t.ghiChu, t3.ghiChu])
        don.get('D1')!.ma = 'VD2-moi-hon'     // trong lúc chờ, push khác đã đổi mã
        sk.loiHoi = null
        dh.nay += 31_000
        await dh.chay(chayGomShopee(pt))
        ca('A6c chạy lại ⇒ xong, KHÔNG đè mã mới hơn', t.tt === 'xong' && don.get('D1')?.ma === 'VD2-moi-hon' && viec.includes('ma D1=VD1 (điền trống)'), { viec, don: [...don] })
        ca('A6d cứu được ở lần 2 thì ghi rõ', /lần 2/.test(t.ghiChu), t.ghiChu)
        ca('A6e hỏng mạng chỉ tốn MỘT lượt hỏi (không chia nhỏ hỏi dồn), chạy lại thêm một', soHoiLan1 === 1 && sk.hoi.length === 2, [soHoiLan1, sk.hoi.length])
    }
    {
        // A7. ngắt mạch proxy: hoãn 2 phút, không ăn lượt thử
        const { sk, pt, dh } = sanKhau()
        const { proxyCircuitError } = await import('../src/lib/proxyBreaker')
        sk.loiHoi = () => proxyCircuitError()
        const t = sk.them({})
        await dh.chay(chayGomShopee(pt))
        ca("A7 proxy ngắt mạch ⇒ 'cho' +120 giây, lần thử vẫn 0", sk.tt(t) === 'cho:0' && t.hen - t.nhan > 110_000, t)
    }
    {
        // A8. một đơn lạ làm hỏng cả lượt hỏi ⇒ chia đôi tới khi cô lập; lỗi token thì không chia
        const { sk, pt, dh, dong, hoi, don } = sanKhau()
        sk.loiHoi = ds => (ds.includes('D7') ? Object.assign(new Error('Shopee chê đơn D7'), { cuaDon: true }) : null)
        for (let i = 0; i < 20; i++) sk.them({ don: `D${i}` })
        await dh.chay(chayGomShopee(pt))
        ca('A8 một đơn lạ không kéo 19 đơn kia theo', don.size === 19 && dong.filter(d => d.tt === 'xong').length === 19 && dong[7]!.tt === 'loi', dong.map(sk.tt))
        ca('A8b số lượt hỏi thêm có chừng (≤ 12)', hoi.length <= 12, hoi.length)
        const b = sanKhau()
        b.sk.loiHoi = () => new Error('Shopee get_order_detail: invalid_access_token')
        for (let i = 0; i < 20; i++) b.sk.them({ don: `D${i}` })
        await b.dh.chay(chayGomShopee(b.pt))
        ca('A8c lỗi không phải của đơn ⇒ MỘT lượt hỏi, cả lô hẹn lại', b.hoi.length === 1 && b.dong.every(d => b.sk.tt(d) === 'loi:1'), b.hoi.length)
        const c = sanKhau()
        c.sk.loiHoi = () => Object.assign(new Error('Shopee chê cả lô'), { cuaDon: true })
        for (let i = 0; i < 25; i++) c.sk.them({ don: `D${i}` })
        await c.dh.chay(chayGomShopee(c.pt))
        ca('A8d lỗi chung mà trông như lỗi của đơn ⇒ chia có chừng rồi hẹn lại, không hỏi dồn từng đơn', c.hoi.length <= 24 && c.dong.every(d => c.sk.tt(d) === 'loi:1'), c.hoi.length)
    }
    {
        // A9. một đơn lưu hỏng / Shopee không trả một đơn ⇒ chỉ tin của đơn đó hẹn lại
        const { sk, pt, dh, dong } = sanKhau()
        sk.loiLuu = ma => (ma === 'D2' ? new Error('lưu hỏng') : null)
        sk.thieu.add('D3')
        for (let i = 0; i < 6; i++) sk.them({ don: `D${i}` })
        await dh.chay(chayGomShopee(pt))
        ca('A9 hỏng đơn nào hẹn lại đúng đơn đó', dong.map(d => d.tt).join() === 'xong,xong,loi,loi,xong,xong', dong.map(sk.tt))
        ca('A9b nói rõ đơn nào Shopee không trả', /D3/.test(dong[3]!.ghiChu), dong[3]!.ghiChu)
    }
    {
        // A10. không cửa hàng nào mang shop_id ⇒ bỏ; ĐỌC HỎNG khi dò ⇒ thử lại (không đọc được ≠ không có)
        const { sk, pt, dh } = sanKhau()
        sk.khongCoGian.add('9')
        const la = sk.them({ shop: '9' })
        await dh.chay(chayGomShopee(pt))
        ca('A10 shop lạ ⇒ bỏ kèm lý do', la.tt === 'bo' && /shop_id=9/.test(la.ghiChu))
        const b = sanKhau()
        b.sk.loiMoGian = new Error('Timed out fetching a new connection')
        const t = b.sk.them({})
        await b.dh.chay(chayGomShopee(b.pt))
        ca('A10b dò cửa hàng hỏng ⇒ hẹn lại, KHÔNG bỏ', b.sk.tt(t) === 'loi:1', t)
    }
    {
        // A11. lượt khác đang giữ khoá ⇒ về ngay, không đụng tin nào
        const { sk, pt, dh } = sanKhau()
        sk.khoa.chu = 'nguoi-khac'
        const t = sk.them({})
        const kq = await dh.chay(chayGomShopee(pt))
        ca('A11 đang có lượt khác ⇒ về ngay, tin còn nguyên', kq === 'dang-co-luot-khac' && sk.tt(t) === 'cho:0')
    }
    {
        // A12. tin ghi vào đúng lúc sắp trả khoá (cửa nhận thấy "đang có người làm" nên không đánh thức ai)
        const { sk, pt, dh } = sanKhau()
        let muon: Dong | null = null
        sk.khiTraKhoa = () => { if (!muon) muon = sk.them({ don: 'MUON' }) }
        sk.them({})
        await dh.chay(chayGomShopee(pt))
        ca('A12 trả khoá rồi nhìn lại ⇒ tin tới đúng lúc đó vẫn xong', (muon as Dong | null)?.tt === 'xong' && sk.khoa.cacLan === 2, { muon, lan: sk.khoa.cacLan })
    }
    {
        // A13. mất khoá giữa chừng ⇒ thôi nhặt tin mới, tin đã nhặt vẫn làm nốt
        const { sk, pt, dh } = sanKhau()
        sk.treHoiMs = 3_000
        const t1 = sk.them({})
        sk.sau(2_500, () => { sk.khoa.mat = true; sk.khoa.chu = 'nguoi-khac'; sk.them({ don: 'SAU' }) })
        await dh.chay(chayGomShopee(pt))
        ca('A13 mất khoá ⇒ làm nốt tin đã nhặt, không nhặt thêm', t1.tt === 'xong' && sk.dong[1]!.tt === 'cho', sk.dong.map(sk.tt))
    }
    {
        // A14. tin về liên miên quá ngân sách ⇒ dừng, mở yêu cầu mới; không tin nào kẹt 'dang'
        const { sk, pt, dh, dong } = sanKhau()
        let i = 0
        const bom = () => { if (i < 700) { sk.them({ don: `L${i++}` }); sk.sau(1_000, bom) } }
        bom()
        const tu = dh.nay
        const kq = await dh.chay(chayGomShopee(pt))
        ca('A14 quá 8 phút ⇒ dừng nhận, mở yêu cầu mới, dưới 12 phút', /het-gio/.test(kq) && sk.moiLuot === 1 && dh.nay - tu < 12 * 60_000 && dh.nay - tu > 7 * 60_000, { kq, phut: (dh.nay - tu) / 60_000 })
        ca("A14b không tin nào nằm lại 'dang'", dong.every(d => d.tt !== 'dang'))
    }
    {
        // A15. Shopee chậm kéo dài: đơn chưa tới lượt được trả về hộp thư, không ăn lượt thử
        const { sk, pt, dh, dong } = sanKhau()
        sk.treHoiMs = 200_000
        for (let i = 0; i < 200; i++) sk.them({ don: `D${i}` })
        const tu = dh.nay
        await dh.chay(chayGomShopee(pt))
        ca('A15 hỏi quá chậm ⇒ dừng trước hạn 15 phút của Cloud Run, đơn chưa làm trả lại nguyên vẹn',
            dh.nay - tu < 15 * 60_000 && dong.every(d => d.tt === 'xong' || sk.tt(d) === 'cho:0') && dong.some(d => d.tt === 'cho'), { phut: (dh.nay - tu) / 60_000, tt: [...new Set(dong.map(sk.tt))] })
    }
    {
        // A16. máy chủ đang tắt
        const { sk, pt, dh, dong } = sanKhau()
        sk.treLuuMs = 1_000
        for (let i = 0; i < 10; i++) sk.them({ don: `D${i}` })
        sk.sau(6_500, () => choXong.batCoDangTat())
        const kq = await dh.chay(chayGomShopee(pt))
        choXong._resetCoDangTat()
        ca('A16 đang tắt máy ⇒ dừng giữa chừng, đơn chưa lưu trả lại không ăn lượt thử', kq === 'may-chu-dang-tat' && dong.some(d => d.tt === 'xong') && dong.some(d => sk.tt(d) === 'cho:0') && dong.every(d => d.tt !== 'dang'), dong.map(sk.tt))
    }
    {
        // A17. gian chậm không kéo gian kia
        const { sk, pt, dh } = sanKhau()
        const goc = pt.moGian
        pt.moGian = async id => {
            const g = (await goc(id))!
            return id === '2' ? { ...g, hoiDon: async ds => { await dh.ngu(60_000); return g.hoiDon(ds) } } : g
        }
        const cham = sk.them({ shop: '2', don: 'C1' }), nhanh = sk.them({ shop: '1', don: 'N1' })
        await dh.chay(chayGomShopee(pt))
        ca('A17 gian Shopee trả chậm không làm gian khác chờ', nhanh.xong! - nhanh.nhan < 5_000 && cham.tt === 'xong' && cham.xong! - cham.nhan > 55_000, [nhanh.xong! - nhanh.nhan, cham.xong! - cham.nhan])
    }
    {
        // A18. hỏng đủ 6 lần ⇒ bỏ cuộc; lịch giãn đúng 30s, 2', 10', 30', 2 giờ
        const { sk, pt, dh } = sanKhau()
        sk.loiHoi = () => new Error('hỏng mãi')
        const t = sk.them({})
        const gian: number[] = []
        for (let i = 0; i < 8 && t.tt !== 'hong'; i++) {
            await dh.chay(chayGomShopee(pt))
            if (t.tt === 'loi') { gian.push(Math.round((t.hen - t.batDau) / 1000)); dh.nay = t.hen }
        }
        ca('A18 hỏng đủ 6 lần ⇒ bỏ cuộc, giãn nhịp như hộp thư', sk.tt(t) === 'hong:6' && [30, 120, 600, 1800, 7200].every((s, k) => Math.abs(gian[k]! - s) <= 5), gian)
    }
    {
        // A19. tin lượt trước bỏ dở ('dang' quá 4 phút) được gỡ ra làm lại
        const { sk, pt, dh } = sanKhau()
        const t = sk.them({}); t.tt = 'dang'; t.lan = 1; t.batDau = dh.nay - 5 * 60_000
        await dh.chay(chayGomShopee(pt))
        ca('A19 tin bỏ dở được nhặt lại', sk.tt(t) === 'xong:2', t)
    }
    {
        // A20. ba bản của một sự kiện không tới cùng lúc: bản đầu được hỏi ngay, hai bản sau là bản lặp ⇒ không hỏi thêm
        const { sk, pt, dh, dong, hoi } = sanKhau()
        sk.treHoiMs = 300
        sk.them({ don: 'D1', ts: 7 })
        for (const ms of [300, 900]) sk.sau(ms, () => { sk.them({ don: 'D1', ts: 7 }) })
        await dh.chay(chayGomShopee(pt))
        ca('A20 bản lặp tới rải rác ⇒ vẫn MỘT lượt hỏi, đơn xong trong nửa giây', hoi.length === 1 && dong[0]!.xong! - dong[0]!.nhan <= 500 && dong.slice(1).every(d => d.tt === 'bo'), { hoi: hoi.length, tt: dong.map(d => [d.tt, d.xong! - d.nhan]) })
        // Sự kiện kế của đúng đơn đó tới sau 0,4 giây: hỏi thêm một lượt, không phải chờ lâu
        const b = sanKhau()
        b.sk.treHoiMs = 300
        b.sk.them({ don: 'D1', ma: 3 })
        b.sk.sau(400, () => { b.sk.them({ don: 'D1', ma: 30 }) })
        await b.dh.chay(chayGomShopee(b.pt))
        ca('A20b sự kiện kế của đơn đó ⇒ lượt hỏi thứ hai, cách lượt đầu ít nhất một giây, xong dưới 1,5 giây', b.hoi.length === 2 && b.sk.lucHoi[1]!.luc - b.sk.lucHoi[0]!.luc >= 1_000 && b.dong[1]!.xong! - b.dong[1]!.nhan <= 1_500, b.sk.lucHoi)
    }
    {
        // A21. đợt dồn: cứ 0,1 giây một đơn, suốt 15 giây, Shopee trả lời nhanh ⇒ số lượt hỏi theo thời gian, không theo số tin
        const { sk, pt, dh, dong, hoi } = sanKhau()
        sk.treHoiMs = 300; sk.treLuuMs = 5
        for (let i = 0; i < 150; i++) sk.sau(i * 100, () => { sk.them({ don: `D${i}` }) })
        sk.them({ don: 'DAU' })
        // một gian khác chỉ có một đơn lẻ tới giữa đợt
        let le: Dong | null = null
        sk.sau(7_050, () => { le = sk.them({ shop: '2', don: 'LE' }) })
        await dh.chay(chayGomShopee(pt))
        const g1 = sk.lucHoi.filter(x => x.shop === '1').map(x => x.luc), cach = g1.slice(1).map((x, i) => x - g1[i]!)
        ca('A21 dồn 150 đơn trong 15 giây ⇒ không quá 18 lượt hỏi', hoi.length <= 18 && hoi.flat().length === 152, hoi.length)
        ca('A21b hai lượt hỏi của một gian cách nhau ít nhất một giây', cach.every(c => c >= 1_000), cach)
        ca('A21c không đơn nào phải chờ quá 2,5 giây', dong.every(d => d.tt === 'xong' && d.xong! - d.nhan <= 2_500), Math.max(...dong.map(d => d.xong! - d.nhan)))
        ca('A21d gian khác có đơn lẻ giữa đợt ⇒ không bị nhịp của gian kia giữ lại', (le as Dong | null)!.xong! - (le as Dong | null)!.nhan <= 1_100, le)
    }
    {
        // A22. máy đang chờ yên để nhường chỗ cho máy khác (lib/doiMay.ts): lượt gom không được giữ chân nó
        const { doiMay } = await import('../src/lib/doiMay')
        const goc = doiMay.sapNghi
        const a = sanKhau()
        a.sk.them({ don: 'D1' })
        doiMay.sapNghi = () => true
        const kq = await a.dh.chay(chayGomShopee(a.pt))
        ca('A22 máy sắp nghỉ ⇒ không mở lượt gom, tin nằm nguyên chờ máy khác', kq === 'may-sap-nghi' && a.khoa.cacLan === 0 && a.sk.tt(a.dong[0]!) === 'cho:0', { kq, tt: a.dong.map(a.sk.tt) })
        doiMay.sapNghi = goc
        const b = sanKhau()
        b.sk.them({ don: 'D1' })
        // tin về không ngớt: mỗi nửa giây một đơn, suốt năm phút
        for (let i = 1; i <= 600; i++) b.sk.sau(i * 500, () => { b.sk.them({ don: `E${i}` }) })
        b.sk.sau(10_000, () => { doiMay.sapNghi = () => true })
        const tu = b.dh.nay
        const kq2 = await b.dh.chay(chayGomShopee(b.pt))
        doiMay.sapNghi = goc
        ca('A22b đang gom giữa đợt dồn thì máy sắp nghỉ ⇒ làm nốt rồi dừng trong vài giây, trả khoá, không bỏ dở tin nào', kq2 === 'may-sap-nghi' && b.dh.nay - tu < 14_000
            && b.khoa.chu === null && b.dong.every(d => d.tt !== 'dang') && b.dong.some(d => d.tt === 'cho'), { kq2, s: (b.dh.nay - tu) / 1000 })
    }
    moLog()

    // ═══ B. ketLuanTin ═══
    {
        const { ketLuanTin, xongPush, boPush, hoanPush } = hop
        const nay = Date.now(), tin = (lan: number, tuoiMs = 0) => ({ nhanLuc: new Date(nay - tuoiMs), soLanThu: lan })
        const nem = (m: string) => ({ loai: 'nem' as const, loi: new Error(m) })
        const k = (x: KetLuan) => `${x.trangThai}/${x.sauGiay ?? '-'}/${x.traLuot ? 'tra' : '-'}`
        ca('B1 xong / bỏ', k(ketLuanTin(tin(1), xongPush(), nay)) === 'xong/-/-' && k(ketLuanTin(tin(1), boPush('x'), nay)) === 'bo/-/-')
        ca('B2 hoãn có chủ đích: trả lượt; quá 3 giờ ⇒ bỏ cuộc', k(ketLuanTin(tin(1), hoanPush('đợi', 60), nay)) === 'cho/60/tra' && k(ketLuanTin(tin(1, 4 * 3600_000), hoanPush('đợi', 60), nay)) === 'hong/-/-')
        ca('B3 ném: 30s, 120s, 600s, 1800s, 7200s rồi bỏ cuộc', [1, 2, 3, 4, 5, 6].map(n => k(ketLuanTin(tin(n), nem('hỏng'), nay))).join() === 'loi/30/-,loi/120/-,loi/600/-,loi/1800/-,loi/7200/-,hong/-/-')
        const { proxyCircuitError } = await import('../src/lib/proxyBreaker')
        ca('B4 ngắt mạch: hoãn 120s không ăn lượt dù đã 6 lần; quá 24 giờ mới bỏ', k(ketLuanTin(tin(6), { loai: 'nem', loi: proxyCircuitError() }, nay)) === 'cho/120/tra' && k(ketLuanTin(tin(1, 25 * 3600_000), { loai: 'nem', loi: proxyCircuitError() }, nay)) === 'hong/-/-')
        ca('B5 năm mã push đơn', hop.MA_PUSH_DON_SHOPEE.join() === '3,4,15,30,47')
    }

    // ═══ C. KHOÁ VIỆC NỀN ═══
    {
        const bang = new Map<string, { chu: string; hetHan: number }>()
        let chet = false, soTao = 0
        const db: any = {
            async $executeRawUnsafe(sql: string, ...v: any[]) {
                if (chet) throw new Error("Can't reach database server")
                if (/CREATE TABLE/.test(sql)) { soTao++; return 0 }
                const r = bang.get(v[0]); if (r && r.chu === v[1]) { r.hetHan = Date.now(); return 1 } return 0
            },
            async $queryRawUnsafe(sql: string, ...v: any[]) {
                if (chet) throw new Error("Can't reach database server")
                const r = bang.get(v[0])
                if (/^INSERT/.test(sql.trim())) {
                    if (r && r.hetHan > Date.now()) return []
                    bang.set(v[0], { chu: v[1], hetHan: Date.now() + v[2] }); return [{ chu: v[1] }]
                }
                if (r && r.chu === v[1]) { r.hetHan = Date.now() + v[2]; return [{ chu: v[1] }] }
                return []
            },
        }
        imLog()
        const a = await kvn.giuKhoaViec('thu', { hanMs: 200, nhipMs: 40, db })
        const b = await kvn.giuKhoaViec('thu', { hanMs: 200, db })
        ca('C1 chỉ một người giữ', !!a && b === null && soTao === 1)
        await ngu(350)
        ca('C2 có nhịp gia hạn ⇒ quá hạn gốc vẫn giữ', a!.conGiu() && (await kvn.giuKhoaViec('thu', { hanMs: 200, db })) === null)
        const cho = kvn.giuKhoaViec('thu', { hanMs: 200, nhipMs: 40, kienNhanMs: 2_000, db })
        await ngu(60); await a!.tra()
        const c = await cho
        ca('C3 kiên nhẫn chờ thì giành được ngay khi người trước trả', !!c && c.conGiu() && !a!.conGiu())
        bang.get('thu')!.chu = 'ke-khac'; bang.get('thu')!.hetHan = Date.now() + 60_000
        await ngu(100)
        ca('C4 bị giành mất ⇒ conGiu() = false', !c!.conGiu())
        await c!.tra()
        ca('C5 trả khoá không đụng khoá của người khác', bang.get('thu')!.chu === 'ke-khac' && bang.get('thu')!.hetHan > Date.now() + 30_000)
        const d = await kvn.giuKhoaViec('thu2', { hanMs: 150, nhipMs: 30, db })
        chet = true
        await ngu(60); const conNgay = d!.conGiu(); await ngu(200)
        ca('C6 CSDL đứt: còn hạn thì vẫn giữ, quá hạn thì tự coi là mất', conNgay && !d!.conGiu())
        let nem = false
        try { await kvn.giuKhoaViec('thu3', { db }) } catch { nem = true }
        ca('C7 không đọc được CSDL ⇒ NÉM, không trả «có người giữ»', nem)
        await d!.tra()
        moLog()
    }

    // ═══ D. YÊU CẦU RIÊNG ═══
    const khoa = ycr.khoaNhip(process.env.ADMIN_KEY!)
    const nhanGoi: Array<{ url: string; khoa: string }> = []
    let kieu: 'that' | '500' | 'im' = 'that'
    let viecMs = 400, viecNem = false
    const srv = http.createServer((req, res) => {
        nhanGoi.push({ url: String(req.url), khoa: String(req.headers['x-cron-key'] || '') })
        if (kieu === 'im') return
        if (kieu === '500') { res.statusCode = 500; res.end('x'); return }
        // khoác thêm các hàm của Express mà phucVuYeuCauRieng dùng
        const r: any = Object.assign(res, { status(c: number) { res.statusCode = c; return r }, json(x: unknown) { res.end(JSON.stringify(x)) } })
        void ycr.phucVuYeuCauRieng(req as any, r, async () => { await ngu(viecMs); if (viecNem) throw new Error('hỏng giữa chừng'); return 'xong viec' })
    })
    const cong: number = await new Promise(r => srv.listen(0, '127.0.0.1', () => r((srv.address() as any).port)))
    {
        imLog()
        process.env.PUBLIC_API_URL = `http://127.0.0.1:${cong}/api/`
        const t0 = Date.now()
        const r = await fetch(`http://127.0.0.1:${cong}/api/cron/viec`, { method: 'POST', headers: { 'x-cron-key': khoa } })
        const dauDap = Date.now() - t0
        const than: any = await r.json()
        ca('D1 đầu đáp về NGAY, thân về khi xong việc', r.status === 200 && dauDap < 250 && Date.now() - t0 >= 380 && than.data.kq === 'xong viec', { dauDap, than })
        const sai = await fetch(`http://127.0.0.1:${cong}/api/cron/viec`, { method: 'POST', headers: { 'x-cron-key': 'sai' } })
        ca('D2 sai khoá ⇒ 401, việc không chạy', sai.status === 401 && (await sai.json() as any).success === false)
        const thang = await fetch(`http://127.0.0.1:${cong}/api/cron/viec`, { method: 'POST', headers: { 'x-cron-key': process.env.ADMIN_KEY! } })
        ca('D2b dùng thẳng ADMIN_KEY ⇒ 401', thang.status === 401); await thang.text()
        viecNem = true
        const hongGiua: any = await (await fetch(`http://127.0.0.1:${cong}/api/cron/viec`, { method: 'POST', headers: { 'x-cron-key': khoa } })).json()
        viecNem = false
        ca('D3 việc ném ⇒ vẫn đóng yêu cầu gọn, nói rõ lỗi', /^loi: .*hỏng giữa chừng/.test(hongGiua.data.kq), hongGiua)
        nhanGoi.length = 0
        const t1 = Date.now(); viecMs = 1_500
        const k1 = await ycr.kichYeuCauRieng('tac-vu-ai')
        ca('D4 gọi được ⇒ về trước khi việc xong, đúng đường dẫn (gốc có sẵn /api), đúng khoá', k1.trangThai === 'nhan' && Date.now() - t1 < 1_000 && nhanGoi[0]?.url === '/api/cron/tac-vu-ai' && nhanGoi[0]?.khoa === khoa, { k1, nhanGoi })
        kieu = '500'
        ca('D5 bên kia lỗi ⇒ «hong»', (await ycr.kichYeuCauRieng('x')).trangThai === 'hong')
        kieu = 'im'
        const t2 = Date.now()
        ca('D6 bên kia im ⇒ «chua-ro» đúng hạn chờ', (await ycr.kichYeuCauRieng('x', { choMs: 300 })).trangThai === 'chua-ro' && Date.now() - t2 < 1_000)
        kieu = 'that'; viecMs = 10
        process.env.PUBLIC_API_URL = 'http://127.0.0.1:1'
        ca('D7 không nối được ⇒ «hong», không ném', (await ycr.kichYeuCauRieng('x')).trangThai === 'hong')
        const ak = process.env.ADMIN_KEY; delete process.env.ADMIN_KEY
        ca('D8 thiếu ADMIN_KEY ⇒ «hong»; mọi khoá gửi tới đều sai', (await ycr.kichYeuCauRieng('x')).trangThai === 'hong' && !ycr.dungKhoaNhip(khoa) && !ycr.dungKhoaNhip(''))
        process.env.ADMIN_KEY = ak
        ca('D9 máy lập trình (không có K_SERVICE) ⇒ không tự gọi máy chủ thật', ycr.tuGoiDuoc() === false)
        moLog()
    }

    // ═══ E. CỬA NHẬN PUSH ═══
    {
        imLog()
        const webhook = (await import('../src/routes/webhooks')).default as any
        const cua = webhook.stack.find((l: any) => l.route?.path === '/shopee' && l.route?.methods?.post).route.stack[0].handle
        const { registryPrisma } = await import('../src/lib/prisma')
        const gui = async (body: any) => {
            const t = Date.now()
            let ma = 0
            const res: any = { status(c: number) { ma = c; return this }, end() { return this }, json() { return this } }
            await cua({ body, rawBody: Buffer.from(JSON.stringify(body)), header: () => 'ky', protocol: 'https', get: () => 'x', originalUrl: '/api/webhooks/shopee' }, res)
            return { ma, ms: Date.now() - t }
        }
        const truoc = gom.thongKeGom()
        const kq = []
        for (const code of [5, 7, 8, 9, 99, undefined]) kq.push(await gui({ code, shop_id: 1, data: {} }))
        ca('E1 loại push không dùng ⇒ 200 ngay, không đụng CSDL (CSDL đang chết), có đếm', kq.every(k => k.ma === 200 && k.ms < 200) && gom.thongKeGom().khongDung - truoc.khongDung === 6, kq)
        ca('E2 code 0 (Shopee bấm Verify) vẫn 200', (await gui({ code: 0 })).ma === 200)
        const mat = await gui({ code: 3, shop_id: 1, data: { ordersn: 'D1' } })
        ca('E3 push đơn mà mất CSDL ⇒ 503 cho Shopee đẩy lại', mat.ma === 503, mat)
        ca('E3b đếm push đơn qua cửa gom', gom.thongKeGom().nhan - truoc.nhan === 1)
        process.env.SHOPEE_GOM_TIN = 'tat'
        const cu = await gui({ code: 3, shop_id: 1, data: { ordersn: 'D1' } })
        ca('E4 công tắc SHOPEE_GOM_TIN=tat ⇒ đi đường cũ (không qua cửa gom)', cu.ma === 503 && gom.thongKeGom().nhan - truoc.nhan === 1 && gom.thongKeGom().bat === false, cu)
        ca('E4b công tắc tắt ⇒ nhịp phút không đánh thức lượt gom', (await gom.nhipGomShopee()) === 'tat')
        delete process.env.SHOPEE_GOM_TIN
        void registryPrisma
        moLog()
    }

    // ═══ F. NHỊP PHÚT CHỈ MỞ YÊU CẦU TÁC VỤ AI ═══
    {
        imLog()
        const cron = await import('../src/cron/aiAgentCron')
        process.env.K_SERVICE = 'thu'; process.env.PUBLIC_API_URL = `http://127.0.0.1:${cong}`
        nhanGoi.length = 0; viecMs = 3_000
        const kq = await cron.quetTuNgoai()
        ca('F1 trên Cloud Run: nhịp gọi yêu cầu riêng rồi đi tiếp', kq === 'kich 200' && nhanGoi.filter(g => g.url === '/api/cron/tac-vu-ai').length === 1, { kq, nhanGoi })
        delete process.env.K_SERVICE
        let nem = ''
        try { nem = await cron.quetTuNgoai() } catch (e: any) { nem = `nem ${String(e?.message).slice(0, 60)}` }
        ca('F2 máy lập trình: chạy tại chỗ (không gọi mạng); CSDL chết thì nói ra', nhanGoi.filter(g => g.url === '/api/cron/tac-vu-ai').length === 1 && /^nem |^loi/.test(nem), nem)
        moLog()
    }
    srv.closeAllConnections(); srv.close()

    // ═══ G. layChiTietNhieuDon ═══
    {
        const { ShopeeService } = await import('../src/services/platforms/shopee')
        const sv = new ShopeeService({ apiKey: '1', apiSecret: 'x', accessToken: 'x', shopId: '1' } as any)
        const fetchGoc = globalThis.fetch
        const traVe = (o: any) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } })
        const loi = async (f: () => Promise<any>) => { try { await f(); return null } catch (e: any) { return e } }
        imLog()
        let soGoi = 0
        globalThis.fetch = ((_u: any, o: any) => { soGoi++; return new Promise((_r, j) => o.signal.addEventListener('abort', () => j(Object.assign(new Error('aborted'), { name: 'AbortError' })))) }) as any
        const t0 = Date.now()
        const treo = await loi(() => sv.layChiTietNhieuDon(['A'], 60))
        ca('G1 Shopee treo ⇒ cắt theo hạn riêng (60 ms × 3 lần + nghỉ), không chờ 30 giây', soGoi === 3 && Date.now() - t0 < 6_000 && /quá 0\.06s/.test(String(treo?.message)), { soGoi, ms: Date.now() - t0, m: treo?.message })
        ca('G1b lỗi mạng KHÔNG tính là lỗi của đơn', !ShopeeService.laLoiCuaDon(treo))
        const thuMa = async (error: string) => { globalThis.fetch = (async () => traVe({ error, message: 'm' })) as any; return ShopeeService.laLoiCuaDon(await loi(() => sv.layChiTietNhieuDon(['A', 'B']))) }
        ca('G2 Shopee chê dữ liệu ⇒ chia nhỏ hỏi lại', await thuMa('error_not_found') && await thuMa('error_param') && await thuMa('order.order_list_invalid'))
        ca('G2c khoá app hết hạn / sai chữ ký / gian bị khoá ⇒ không chia (hỏng cả gian)', !(await thuMa('error_partner_key_expired')) && !(await thuMa('error_sign')) && !(await thuMa('error_shop_banned')) && !(await thuMa('invalid_partner_id')))
        ca('G2b token / quyền / quá nhịp / máy Shopee bận ⇒ không chia', !(await thuMa('invalid_access_token')) && !(await thuMa('error_auth')) && !(await thuMa('error_permission')) && !(await thuMa('error_rate_limit')) && !(await thuMa('error_server')) && !(await thuMa('error_inner')))
        globalThis.fetch = (async (u: any) => traVe(/get_channel_list/.test(String(u)) ? { response: { logistics_channel_list: [] } } : { response: { order_list: [{ order_sn: 'A', order_status: 'SHIPPED', item_list: [] }] } })) as any
        const ok = await sv.layChiTietNhieuDon(['A', 'B'])
        ca('G3 trả đúng đơn Shopee có, đơn thiếu thì vắng mặt', ok.length === 1 && ok[0]!.externalOrderId === 'A')
        ca('G4 quá 50 đơn một lượt ⇒ ném', !!(await loi(() => sv.layChiTietNhieuDon(Array.from({ length: 51 }, (_, i) => `D${i}`)))))
        globalThis.fetch = fetchGoc
        moLog()
    }

    // ═══ I. HỎI KẸP ═══
    {
        const { hoiKep } = await import('../src/lib/hoiKep')
        /** Kịch bản từng lượt gọi: sau `ms` thì trả `kq` hoặc ném `loi`; ms = Infinity là treo tới khi bị huỷ */
        const san = (kb: Array<{ ms: number; kq?: any; loi?: string; khongCoCho?: boolean }>) => {
            const nk = { goi: 0, huy: [] as number[], kep: [] as number[] }
            const goi = (huy: AbortSignal, coCho: () => void) => {
                const i = nk.goi++, k = kb[i]!
                if (!k.khongCoCho) coCho()
                return new Promise<any>((r, j) => {
                    huy.addEventListener('abort', () => { nk.huy.push(i + 1); j(Object.assign(new Error('aborted'), { name: 'AbortError' })) })
                    if (k.ms !== Infinity) setTimeout(() => (k.loi ? j(new Error(k.loi)) : r(k.kq)), k.ms)
                })
            }
            return { nk, chay: async (sauMs: number) => {
                const t = Date.now()
                const kq = await hoiKep(goi, sauMs, { dungDuoc: (x: any) => x !== 'qua-tai', khiKep: l => nk.kep.push(l) }).then(v => ({ v }), e => ({ e: e.message }))
                return { ...kq, ms: Date.now() - t } as { v?: any; e?: string; ms: number }
            } }
        }
        const chua: unknown[] = []
        const batNem = (e: unknown) => { chua.push(e) }
        process.on('unhandledRejection', batNem)
        const a = san([{ ms: 10, kq: 'A' }]), ra = await a.chay(60)
        await ngu(90)
        ca('I1 trả lời nhanh ⇒ đúng MỘT lời gọi', ra.v === 'A' && a.nk.goi === 1 && !a.nk.kep.length && !a.nk.huy.length, { ra, nk: a.nk })
        const b = san([{ ms: Infinity }, { ms: 10, kq: 'B' }]), rb = await b.chay(60)
        ca('I2 lượt đầu treo ⇒ lượt hỏi thêm trả lời thay, lượt treo bị huỷ', rb.v === 'B' && rb.ms < 400 && b.nk.goi === 2 && b.nk.huy.join() === '1' && b.nk.kep.join() === '2', { rb, nk: b.nk })
        const c = san([{ ms: 110, kq: 'A' }, { ms: 5_000, kq: 'B' }]), rc = await c.chay(60)
        ca('I3 lượt đầu chậm mà vẫn về trước ⇒ dùng lượt đầu, huỷ lượt hỏi thêm', rc.v === 'A' && c.nk.goi === 2 && c.nk.huy.join() === '2' && c.nk.kep.join() === '1', { rc, nk: c.nk })
        const d = san([{ ms: 10, loi: 'đứt' }]), rd = await d.chay(60)
        await ngu(90)
        ca('I4 lượt đầu hỏng sớm ⇒ báo hỏng ngay, không hỏi thêm (bên gọi có nhịp thử lại riêng)', rd.e === 'đứt' && d.nk.goi === 1, { rd, nk: d.nk })
        const e = san([{ ms: 160, kq: 'A' }, { ms: 10, kq: 'qua-tai' }]), re = await e.chay(60)
        ca('I5 lượt hỏi thêm bị cổng từ chối ⇒ chờ tiếp lượt đầu, không lấy câu từ chối', re.v === 'A', re)
        const e2 = san([{ ms: 160, kq: 'A' }, { ms: 10, loi: 'đứt' }]), re2 = await e2.chay(60)
        ca('I5b lượt hỏi thêm đứt mạng ⇒ vẫn chờ lượt đầu', re2.v === 'A', re2)
        const f = san([{ ms: 120, kq: 'qua-tai' }, { ms: 10, loi: 'đứt' }]), rf = await f.chay(60)
        ca('I6 không lượt nào dùng được ⇒ trả đúng câu trả lời có, như khi không kẹp', rf.v === 'qua-tai', rf)
        const g = san([{ ms: 120, loi: 'lỗi đầu' }, { ms: 10, loi: 'lỗi sau' }]), rg = await g.chay(60)
        ca('I6b cả hai hỏng ⇒ ném lỗi của lượt đầu, không treo', rg.e === 'lỗi đầu' && g.nk.goi === 2, rg)
        const g2 = san([{ ms: 120, loi: 'lỗi đầu' }, { ms: 10, kq: 'qua-tai' }]), rg2 = await g2.chay(60)
        ca('I6c lượt đầu đứt mạng, lượt thêm bị cổng từ chối ⇒ vẫn là đứt mạng (bên gọi thử lại), không thành «đã có trả lời»', rg2.e === 'lỗi đầu' && g2.nk.kep.join() === '0', { rg2, nk: g2.nk })
        const g3 = san([{ ms: 90, loi: 'lỗi đầu' }, { ms: 90, kq: 'qua-tai' }]), rg3 = await g3.chay(60)
        ca('I6d như trên nhưng lượt đầu hỏng TRƯỚC ⇒ kết cục vẫn theo lượt đầu', rg3.e === 'lỗi đầu' && g3.nk.goi === 2, { rg3, nk: g3.nk })
        const h = san([{ ms: 200, kq: 'A', khongCoCho: true }]), rh = await h.chay(40)
        ca('I7 lượt đầu còn xếp hàng (chưa gửi đi) ⇒ chưa tính giờ, không hỏi thêm', rh.v === 'A' && h.nk.goi === 1, { rh, nk: h.nk })

        // Qua ShopeeService thật, có proxy: lượt đầu treo
        const { ShopeeService } = await import('../src/services/platforms/shopee')
        const { thongKeHangChoProxy } = await import('../src/lib/proxyBreaker')
        const fetchGoc = globalThis.fetch
        process.env.SHOPEE_FORWARD_PROXY = 'https://trung-chuyen.test/x.php'
        process.env.GOI_THANG_SAN = 'tat'   // mọi lời gọi phải qua proxy
        imLog()
        const goiDich: string[] = []
        let treoLuot = 1, treMs = 0
        globalThis.fetch = (async (_u: any, o: any) => {
            const dich = String(JSON.parse(o.body).url), stt = goiDich.push(dich)
            if (stt === treoLuot) return new Promise((_r, j) => o.signal.addEventListener('abort', () => j(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
            if (treMs) await ngu(treMs)
            return new Response(JSON.stringify(/get_channel_list/.test(dich) ? { response: { logistics_channel_list: [] } } : { response: { order_list: [{ order_sn: 'A', order_status: 'SHIPPED', item_list: [] }] } }), { status: 200 })
        }) as any
        const sv = new ShopeeService({ apiKey: '1', apiSecret: 'x', accessToken: 'x', shopId: 'kep-1' } as any)
        const t0 = Date.now(), kq = await sv.layChiTietNhieuDon(['A'], 5_000, 80), ms = Date.now() - t0
        ca('I8 lượt hỏi đơn treo ⇒ có trả lời ngay sau lượt hỏi thêm, không chờ hết hạn', kq[0]?.externalOrderId === 'A' && ms < 1_000 && goiDich.filter(x => /get_order_detail/.test(x)).length === 2, { ms, goiDich: goiDich.length })
        await ngu(30)
        ca('I8b lượt treo bị huỷ ⇒ trả lại chỗ gọi proxy', thongKeHangChoProxy().dangGoi === 0, thongKeHangChoProxy())
        goiDich.length = 0; treoLuot = 1
        const tCu = Date.now(), loiCu = await sv.layChiTietNhieuDon(['A'], 60).then(() => null, (x: any) => x)
        ca('I8c không bật kẹp ⇒ giữ nguyên cách cũ (hết hạn rồi thử lại)', loiCu === null && Date.now() - tCu >= 1_000 && goiDich.length === 2, { n: goiDich.length, ms: Date.now() - tCu })
        goiDich.length = 0; treoLuot = -1; treMs = 120
        await (sv as any).shopeeFetch('https://san.test/doc', 'GET', undefined, 1, 5_000, 20)
        const soDoc = goiDich.length; goiDich.length = 0
        await (sv as any).shopeeFetch('https://san.test/ghi', 'POST', {}, 1, 5_000, 20)
        await ngu(20)
        ca('I9 cùng một cổng chậm: lệnh ĐỌC được hỏi thêm, lệnh GHI thì không bao giờ', soDoc === 2 && goiDich.length === 1, { soDoc, ghi: goiDich.length })
        globalThis.fetch = fetchGoc
        delete process.env.SHOPEE_FORWARD_PROXY; delete process.env.GOI_THANG_SAN
        moLog()
        ca('I10 không lời hứa nào hỏng mà bỏ rơi', chua.length === 0, chua.map(x => String(x)))
        process.off('unhandledRejection', batNem)
        ca('I11 lượt gom có bật kẹp, mốc nhỏ hơn hạn', /layChiTietNhieuDon\(ds, HAN_HOI_LO_MS, KEP_HOI_LO_MS\)/.test(doc('src/routes/webhooks.ts')))
    }

    // ═══ H. NỐI DÂY ═══
    {
        const tick = doc('src/routes/cronTick.ts'), wh = doc('src/routes/webhooks.ts'), cron = doc('src/cron/aiAgentCron.ts'), hopThu = doc('src/services/hopThuWebhook.ts')
        ca('H1 hai đường yêu cầu riêng đều kiểm khoá qua phucVuYeuCauRieng', /router\.post\('\/tac-vu-ai'[\s\S]{0,120}phucVuYeuCauRieng\(req, res, chayTacVuAi\)/.test(tick) && /router\.post\('\/xa-tin-shopee'[\s\S]{0,120}phucVuYeuCauRieng\(req, res/.test(tick))
        ca('H2 nhịp phút vớt tin Shopee trước các việc khác', tick.indexOf('nhipGomShopee()') > 0 && tick.indexOf('nhipGomShopee()') < tick.indexOf('nhipMktTuNgoai()'))
        ca('H3 tác vụ AI: khoá CSDL, trả trong finally, có ngân sách giờ', /giuKhoaViec\(KHOA_TAC_VU_AI/.test(cron) && /finally \{\s*await khoa\?\.tra\(\)\s*dangChay = false/.test(cron) && /if \(hetGio\(\)\) break\s+\/\/ chưa giành/.test(cron))
        ca('H4 lượt gom và đường từng tin dùng CHUNG hàm lưu đơn, kiểm chữ ký, đọc khoá', (wh.match(/await luuDonShopee\(|=> luuDonShopee\(/g) || []).length === 2 && (wh.match(/kiemChuKyShopee\(tin, channel/g) || []).length === 2 && (wh.match(/khoaKyCuaGian\(channel, storePrisma\)/g) || []).length === 2)
        ca('H5 đọc khoá gian anh em hỏng ⇒ ném (thiếu khoá là bỏ oan push thật)', !/videoPartnerKey: true \},\s*\}\)\.catch/.test(wh))
        ca('H6 lượt quét chung để yên push đơn cho lượt gom, trừ khi quá hạn 3 phút', /NOT \(\$3::boolean AND \$\{LA_PUSH_DON\} AND "henLuc" > now\(\) - interval '3 minutes'\)/.test(hopThu) && /COALESCE\("loaiPush", -1\) IN/.test(hopThu))
        ca('H7 nhặt lô giành từng dòng (FOR UPDATE SKIP LOCKED)', /LIMIT \$1::int FOR UPDATE SKIP LOCKED/.test(hopThu))
        const coCors = /app\.use\(cors\(\{[\s\S]*?\}\)\)/.exec(doc('src/index.ts'))?.[0] || ''
        ca('H8 trình duyệt nhớ kết quả kiểm CORS 2 giờ', /maxAge: 7200/.test(coCors))
        const sch = doc('prisma/schema-store.prisma'), adm = doc('src/routes/admin.ts')
        const khoi = (ten: string) => new RegExp(`model ${ten} \\{[\\s\\S]*?\\n\\}`).exec(sch)?.[0] || ''
        for (const [bang, cot] of [['ProductImage', 'productId'], ['ImportReceiptItem', 'receiptId'], ['Notification', 'createdAt']] as const) {
            ca(`H9 chỉ mục ${bang}(${cot}): lược đồ và /admin/migrate khớp tên`, khoi(bang).includes(`@@index([${cot}])`) && adm.includes(`"${bang}_${cot}_idx"`))
        }
        ca('H10 chỉ mục FlashSalePlan: tạo cùng bảng và trong /admin/migrate', /FlashSalePlan_status_channelId_idx/.test(doc('src/routes/flashSales.ts')) && /SQL_CHI_MUC_FLASH_SALE/.test(adm))
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exitCode = 1
}
main().then(() => process.exit(process.exitCode ?? 0)).catch(e => { Object.assign(console, logGoc); console.error(e); process.exit(1) })
