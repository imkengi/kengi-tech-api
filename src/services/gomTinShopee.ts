/**
 * GOM PUSH ĐƠN SHOPEE RỒI MỚI HỎI (19/12/2026)
 *
 * Mỗi sự kiện Shopee tới BA lần (ba app cùng trỏ một địa chỉ, thân y hệt, chữ ký khác nhau) và một đơn ra nhiều sự kiện liền
 * nhau. Bản cũ xử lý từng tin: mỗi tin một lượt gọi get_order_detail qua proxy Tino ⇒ chừng MƯỜI lượt hỏi cho một đơn; chủ shop
 * xếp hàng loạt buổi sáng là dồn hàng trăm lượt vào proxy, Tino treo, và mã vận đơn (nằm SẴN trong push mã 4) phải chờ theo.
 *
 * Nay là một dây chuyền, mỗi lúc MỘT lượt cho cả dịch vụ (khoá 'xa-tin-shopee' trên CSDL):
 *   1. routes/webhooks.ts ghi push vào hộp thư rồi trả lời Shopee ngay; chưa có lượt nào chạy thì đánh thức một lượt.
 *   2. Lượt gom chạy trong yêu cầu RIÊNG (POST /api/cron/xa-tin-shopee) nên có CPU tới khi xong. Cứ ~0,7 giây nhặt tin mới: kiểm
 *      chữ ký, bỏ bản lặp, GHI MÃ VẬN ĐƠN NGAY (không chờ Shopee), rồi xếp đơn vào hàng của gian.
 *   3. Mỗi gian một hàng đơn, hỏi tối đa 25 đơn một lượt. Đang vắng thì hỏi NGAY; đang dồn thì hai lượt hỏi của một gian cách nhau ít
 *      nhất một giây, tin tới trong lúc đó gom vào lượt sau. (Bản đầu cho mọi đơn chờ gom 2 giây: lúc vắng trạng thái về chậm hơn
 *      hẳn cách cũ. Hỏi ngay thì Shopee đã trả trạng thái mới, đã đối chiếu từng sự kiện với câu trả lời đầu tiên.)
 *      Tin tới SAU khi đã bắt đầu hỏi luôn có một lượt hỏi nữa ⇒ không bỏ lỡ trạng thái nào.
 * Hỏng thì đúng lịch thử lại của hộp thư (30 giây, 2 phút, 10 phút, 30 phút, 2 giờ); ngắt mạch proxy thì hoãn 2 phút, không ăn
 * lượt thử. Lỡ đánh thức thì nhịp mỗi phút (routes/cronTick.ts) nhặt. Tắt cả cách này: biến môi trường SHOPEE_GOM_TIN=tat.
 */
import crypto from 'crypto'
import { laLoiMatKetNoi } from '../lib/prisma'
import { moTaLoi } from '../lib/gomLoi'
import { dangTat } from '../lib/choXong'
import { doiMay } from '../lib/doiMay'
import { giuKhoaViec, type KhoaViec } from '../lib/khoaViecNen'
import { kichYeuCauRieng, tuGoiDuoc } from '../lib/yeuCauRieng'
import type { PlatformOrder } from './platforms/base'
import {
    NGAN_SACH_MS, KHOA_XA_TIN_SHOPEE, gomTinShopeeBat, ghiChoGom, nhatLoGom, ghiKetLuanLo, goTinGomKet, conTinGomBoVo,
    ketLuanTin, nhanPush, boPush, xongPush,
    type TinGom, type TinPush, type KetLuan,
} from './hopThuWebhook'

/** Những gì push nói sẵn về một đơn, khỏi hỏi Shopee. */
export interface TuPush { maVanDon: string; ngayNhan: Date | null }
/** `chiDienTrong`: tin chạy lại, mã này đã ghi ở lần trước ⇒ chỉ điền khi đơn chưa có mã, không đè mã mới hơn. */
export interface MaVanDonMoi { maDon: string; maVanDon: string; chiDienTrong?: boolean }

/** Một gian Shopee đã mở: routes/webhooks.ts cấp, dùng CHUNG các hàm với đường xử lý từng tin. */
export interface GianShopee {
    ten: string
    /** Giữ / nhả client CSDL của cửa hàng suốt lượt (lib/prisma.giuClient). */
    giu(): () => void
    /** Mã đơn trong push; '' = push không mang mã đơn */
    maDon(tin: TinPush): string
    tuPush(tin: TinPush): TuPush
    /** null = chữ ký đúng; chuỗi = lý do bỏ */
    kiemChuKy(tin: TinPush): string | null
    /** Ghi mã vận đơn cho các đơn ĐÃ có trong hệ thống; trả số đơn vừa đổi mã */
    ghiMaVanDon(ds: MaVanDonMoi[]): Promise<number>
    /** Hỏi chi tiết tối đa 50 đơn trong một lượt gọi */
    hoiDon(maDon: string[]): Promise<PlatformOrder[]>
    /** Lỗi hỏi này do chính dữ liệu của một đơn trong lô (chia nhỏ hỏi lại thì các đơn khác qua được) hay không */
    loiCuaDon(e: unknown): boolean
    /** Lưu một đơn vừa hỏi được (tạo / cập nhật, nối kho, đảo đơn huỷ…). Mã vận đơn trong push chỉ điền khi đơn chưa có mã. */
    luuDon(maDon: string, chiTiet: PlatformOrder, tuPush: TuPush): Promise<void>
}

/** Phần thay được khi kiểm (scripts/check-gom-shopee.ts). */
export interface PhuThuocGom {
    moGian(shopId: string): Promise<GianShopee | null>
    giuKhoa(): Promise<KhoaViec | null>
    goKet(): Promise<number>
    nhat(toiDa: number): Promise<TinGom[]>
    ghi(ds: Array<{ id: string; kl: KetLuan }>): Promise<void>
    conBoVo(): Promise<boolean>
    /** Yêu cầu này sắp hết giờ mà còn tin: mở yêu cầu khác làm tiếp */
    moLuotMoi(): Promise<boolean>
    ngu(ms: number): Promise<void>
    bayGio(): number
}

let moGianThat: PhuThuocGom['moGian'] | null = null
/** webhooks.ts đăng ký lúc nạp module — tránh vòng import hai chiều. */
export function dangKyGianShopee(f: PhuThuocGom['moGian']): void { moGianThat = f }

const ngu = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const THAT: PhuThuocGom = {
    moGian: shopId => {
        if (!moGianThat) throw new Error('chưa đăng ký cách mở gian Shopee')
        return moGianThat(shopId)
    },
    /* Kiên nhẫn 3 giây: lượt trước có thể đang trả khoá. Phải DÀI hơn khoảng "vừa đánh thức xong" ở danhThucGom, để tin tới trong
     * khoảng đó luôn có người nhặt. */
    giuKhoa: () => giuKhoaViec(KHOA_XA_TIN_SHOPEE, { hanMs: 60_000, nhipMs: 15_000, kienNhanMs: 3_000 }),
    goKet: goTinGomKet, nhat: nhatLoGom, ghi: ghiKetLuanLo, conBoVo: conTinGomBoVo, moLuotMoi: () => danhThucGom(), ngu, bayGio: () => Date.now(),
}

const LO_NHAT = 300
const LO_HOI = 25
/** Một lô chia nhỏ hỏi lại tối đa chừng này lượt HỎNG (một đơn lạ trong 25 đơn mất khoảng 6); quá nữa là lỗi chung, đừng hỏi dồn. */
const CHIA_HONG_TOI_DA = 12
const NHIP_NHAT_MS = 700
/** Hai lượt hỏi của một gian BẮT ĐẦU cách nhau ít nhất chừng này. Lượt đầu của một đợt không phải chờ. */
const CACH_HOI_MS = 1_000
const NAN_MS = 2_000
/** Thôi nhận tin mới sau chừng này, tính từ đầu yêu cầu (Cloud Run cắt yêu cầu ở 15 phút); còn tin thì yêu cầu khác làm tiếp. */
const NHAN_TOI_DA_MS = 8 * 60_000
/** Đơn còn xếp hàng sau chừng này thì trả lại hộp thư. */
const LAM_TOI_DA_MS = 11 * 60_000
/** Dấu trong ghi chú: mã vận đơn của tin này đã ghi ở lần trước ⇒ lần chạy lại chỉ điền chỗ trống, không đè mã mới hơn. */
export const DAU_DA_GHI_MA = '[đã ghi mã vận đơn]'

interface DonCho { maDon: string; tin: TinGom[]; maVanDon: string; maLuc: number; ngayNhan: Date | null }
/** `hoiLuc`: lượt hỏi gần nhất của gian bắt đầu lúc nào (trong lượt gom này). */
interface HangGian { gian: GianShopee; nha: () => void; cho: Map<string, DonCho>; hoiLuc: number; chay: Promise<void> | null }

const demTrang = () => ({ tin: 0, banLap: 0, boQua: 0, don: 0, luotHoi: 0, maVanDon: 0, hong: 0 })
/** Đếm từ lúc bản máy này khởi động — hiện ở GET /api/admin/do-hop-thu-webhook. */
const tong = { nhan: 0, khongDung: 0, luot: 0, lamTaiCho: 0, kichHong: 0, ...demTrang() }
export const thongKeGom = () => ({ bat: gomTinShopeeBat(), ...tong })
/** Push loại không dùng: trả 200 rồi thôi, chỉ đếm. */
export const demTinKhongDung = () => { tong.khongDung++ }

/** Chưa làm tới: trả lại hộp thư nguyên vẹn, tới hạn gần như ngay, không ăn lượt thử. */
const traLai = (lyDo: string): KetLuan => ({ trangThai: 'cho', sauGiay: 1, ghiChu: lyDo, traLuot: true })

const lucTin = (t: TinGom) => Number(t.body?.timestamp) || Math.floor(t.nhanLuc.getTime() / 1000)

/** MỘT lượt gom. `tuLuc`: yêu cầu này mở từ lúc nào. null = lượt khác đang giữ khoá. */
async function motLuot(pt: PhuThuocGom, tuLuc: number): Promise<{ hetGio: boolean } | null> {
    const khoa = await pt.giuKhoa()
    if (!khoa) return null
    const batDau = pt.bayGio()
    const dem = demTrang()
    const hang = new Map<string, HangGian>()
    /** băm thân → mã tin nhận nó (trong lượt này); tin khác cùng thân là bản lặp. So cả mã tin: chính nó chạy lại thì không phải lặp. */
    const daNhan = new Map<string, string>()
    const hetGioLam = () => dangTat() || pt.bayGio() - tuLuc > LAM_TOI_DA_MS

    const ket = async (tin: TinGom[], lam: (t: TinGom) => KetLuan, daGhiMa = false) => {
        if (!tin.length) return
        await pt.ghi(tin.map(t => {
            const kl = lam(t)
            // Còn chạy lại thì giữ dấu "đã ghi mã vận đơn" trong ghi chú
            const giuDau = kl.sauGiay != null && (t.ghiChu.includes(DAU_DA_GHI_MA) || (daGhiMa && !!hang.get(t.shopId)?.gian.tuPush(t).maVanDon))
            return { id: t.id, kl: giuDau ? { ...kl, ghiChu: `${DAU_DA_GHI_MA} ${kl.ghiChu ?? ''}` } : kl }
        }))
    }

    /** Bước nhanh: kiểm chữ ký, bỏ bản lặp, ghi mã vận đơn, xếp hàng. Không gọi Shopee. */
    const nhanCuaGian = async (shopId: string, ds: TinGom[]) => {
        let h = hang.get(shopId)
        let conLai = ds
        try {
            const gian = await pt.moGian(shopId)   // đọc lại mỗi lần: token / khoá mới nhất. Đọc hỏng thì NÉM ⇒ thử lại, không bỏ tin
            if (!gian) {
                dem.boQua += ds.length
                await ket(ds, t => ketLuanTin(t, boPush(`không có kênh Shopee nào mang shop_id=${shopId}`)))
                return
            }
            if (h) h.gian = gian
            else hang.set(shopId, h = { gian, nha: gian.giu(), cho: new Map(), hoiLuc: -Infinity, chay: null })

            const bo = new Map<string, string>()   // mã tin → lý do bỏ
            const nhan: Array<{ t: TinGom; maDon: string; tuPush: TuPush }> = []
            for (const t of ds) {
                const bam = crypto.createHash('sha256').update(t.rawBody ?? t.id).digest('base64')
                const goc = daNhan.get(bam)
                if (goc && goc !== t.id) { bo.set(t.id, 'bản lặp của cùng một sự kiện (nhiều app cùng gửi)'); dem.banLap++; continue }
                const maDon = gian.maDon(t)
                const sai = maDon ? gian.kiemChuKy(t) : 'push không có ordersn'
                if (sai) { bo.set(t.id, sai); dem.boQua++; continue }
                daNhan.set(bam, t.id)   // chỉ bản ĐÚNG chữ ký mới được coi là bản gốc
                nhan.push({ t, maDon, tuPush: gian.tuPush(t) })
            }
            await ket(ds.filter(t => bo.has(t.id)), t => ketLuanTin(t, boPush(bo.get(t.id)!)))
            conLai = nhan.map(n => n.t)
            if (!nhan.length) return

            // Mã vận đơn nằm sẵn trong push ⇒ ghi trước khi hỏi Shopee. Một đơn nhiều mã trong cùng lô: sự kiện sau cùng thắng.
            const ma = new Map<string, MaVanDonMoi & { luc: number }>()
            for (const { t, maDon, tuPush } of nhan) {
                if (!tuPush.maVanDon || lucTin(t) < (ma.get(maDon)?.luc ?? -1)) continue
                ma.set(maDon, { maDon, maVanDon: tuPush.maVanDon, chiDienTrong: t.ghiChu.includes(DAU_DA_GHI_MA), luc: lucTin(t) })
            }
            if (ma.size) dem.maVanDon += await gian.ghiMaVanDon([...ma.values()])

            for (const { t, maDon, tuPush } of nhan) {
                let d = h.cho.get(maDon)
                if (!d) h.cho.set(maDon, d = { maDon, tin: [], maVanDon: '', maLuc: -1, ngayNhan: null })
                d.tin.push(t)
                if (tuPush.maVanDon && lucTin(t) >= d.maLuc) { d.maVanDon = tuPush.maVanDon; d.maLuc = lucTin(t) }
                if (tuPush.ngayNhan) d.ngayNhan = tuPush.ngayNhan
            }
            khoiDong(h)
        } catch (e) {
            dem.hong += conLai.length
            await ket(conLai, t => ketLuanTin(t, { loai: 'nem', loi: e }))
        }
    }

    /** Mỗi gian một người làm. Nhìn lại hàng lúc người làm vừa nghỉ: đơn xếp vào đúng khoảnh khắc đó không được nằm lại. */
    const khoiDong = (h: HangGian): void => {
        if (h.chay) return
        h.chay = hoiVaLuu(h)
            // Không được phép ném (lỗi từng đơn đã bắt bên trong); lỡ có thì tin nằm lại 'dang' và lượt sau gỡ ra làm lại
            .catch(e => { console.error(`[Gom Shopee] gian ${h.gian.ten}: ${moTaLoi(e)}`); h.cho.clear() })
            .finally(() => { h.chay = null; if (h.cho.size) khoiDong(h) })
    }

    /** Hỏi Shopee một lô rồi lưu từng đơn. Một đơn hỏng không kéo các đơn khác theo. */
    const lamLo = async (gian: GianShopee, lo: DonCho[], chia = { hong: 0 }): Promise<void> => {
        const hong = async (ds: DonCho[], e: unknown) => {
            const tin = ds.flatMap(d => d.tin)
            dem.hong += tin.length
            await ket(tin, t => ketLuanTin(t, { loai: 'nem', loi: e }), true)
        }
        let chiTiet: Map<string, PlatformOrder>
        try {
            dem.luotHoi++
            chiTiet = new Map((await gian.hoiDon(lo.map(d => d.maDon))).map(o => [o.externalOrderId, o]))
        } catch (e) {
            if (lo.length === 1 || !gian.loiCuaDon(e) || ++chia.hong >= CHIA_HONG_TOI_DA) return hong(lo, e)
            const giua = Math.ceil(lo.length / 2)
            await lamLo(gian, lo.slice(0, giua), chia)
            return lamLo(gian, lo.slice(giua), chia)
        }
        const xong: TinGom[] = []
        for (const d of lo) {
            if (dangTat()) { await ket(d.tin, () => traLai('máy chủ đang tắt — lượt sau làm tiếp'), true); continue }
            try {
                const o = chiTiet.get(d.maDon)
                if (!o) throw new Error(`Không lấy được chi tiết đơn ${d.maDon} từ Shopee`)
                await gian.luuDon(d.maDon, o, { maVanDon: d.maVanDon, ngayNhan: d.ngayNhan })
                dem.don++
                xong.push(...d.tin)
            } catch (e) {
                await hong([d], e)
            }
        }
        await ket(xong, t => ketLuanTin(t, xongPush()))
    }

    /** Người làm của một gian: hỏi ngay, lượt sau cách lượt trước một nhịp, tới khi hết hàng. */
    const hoiVaLuu = async (h: HangGian) => {
        while (h.cho.size) {
            const choThem = h.hoiLuc + CACH_HOI_MS - pt.bayGio()
            if (choThem > 0 && h.cho.size < LO_HOI && !hetGioLam()) await pt.ngu(choThem)
            if (hetGioLam()) {
                const con = [...h.cho.values()].flatMap(d => d.tin)
                h.cho.clear()
                await ket(con, () => traLai('lượt gom dừng giữa chừng — lượt sau làm tiếp'), true)
                return
            }
            // Lấy lô ra khỏi hàng TRƯỚC khi hỏi: tin mới của đúng đơn đó tới giữa chừng sẽ xếp hàng lại và được hỏi thêm một lượt
            const lo = [...h.cho.values()].slice(0, LO_HOI)
            for (const d of lo) h.cho.delete(d.maDon)
            h.hoiLuc = pt.bayGio()
            await lamLo(h.gian, lo)
        }
    }

    let hetGio = false
    try {
        await pt.goKet()
        let nhanCuoi = pt.bayGio()
        for (;;) {
            if (!khoa.conGiu() || dangTat() || doiMay.sapNghi()) break
            if (pt.bayGio() - tuLuc > NHAN_TOI_DA_MS) { hetGio = true; break }
            const ds = await pt.nhat(LO_NHAT)
            if (ds.length) {
                dem.tin += ds.length
                const theoGian = new Map<string, TinGom[]>()
                for (const t of ds) theoGian.set(t.shopId, [...(theoGian.get(t.shopId) ?? []), t])
                await Promise.all([...theoGian].map(([shopId, tin]) => nhanCuaGian(shopId, tin)))
            }
            if (ds.length || [...hang.values()].some(h => h.chay)) nhanCuoi = pt.bayGio()
            else if (pt.bayGio() - nhanCuoi >= NAN_MS) break
            if (ds.length < LO_NHAT) await pt.ngu(NHIP_NHAT_MS)
        }
    } finally {
        // Đơn đã nhận thì làm nốt rồi mới trả khoá
        const dangLam = () => [...hang.values()].map(h => h.chay).filter(Boolean)
        while (dangLam().length) await Promise.all(dangLam())
        for (const h of hang.values()) h.nha()
        await khoa.tra()
    }
    tong.luot++
    for (const k of Object.keys(dem) as Array<keyof typeof dem>) tong[k] += dem[k]
    if (dem.tin) {
        console.log(`[Gom Shopee] ${((pt.bayGio() - batDau) / 1000).toFixed(1)}s: ${dem.tin} tin (${dem.banLap} bản lặp, ${dem.boQua} bỏ) → ${dem.don} đơn, `
            + `${dem.luotHoi} lượt hỏi Shopee, ${dem.maVanDon} mã vận đơn ghi ngay${dem.hong ? `, ${dem.hong} tin hẹn chạy lại` : ''}`)
    }
    return { hetGio }
}

/**
 * Chạy tới khi hết tin. Trả khoá rồi nhìn lại một lần: tin ghi vào đúng lúc sắp trả khoá thấy "đang có người làm" nên không đánh
 * thức ai — không nhìn lại thì nó nằm chờ tới nhịp phút sau.
 */
export async function chayGomShopee(pt: PhuThuocGom = THAT): Promise<string> {
    const tu = pt.bayGio()
    let luot = 0
    for (;;) {
        if (doiMay.sapNghi()) return 'may-sap-nghi'   // máy này đang chờ yên để nhường chỗ cho máy khác, đừng mở việc mới
        const kq = await motLuot(pt, tu)
        if (!kq) return luot ? `xong ${luot} lượt, có lượt khác nối tiếp` : 'dang-co-luot-khac'
        luot++
        if (dangTat()) return 'may-chu-dang-tat'
        await pt.ngu(300)
        if (!(await pt.conBoVo())) return `xong ${luot} lượt`
        if (kq.hetGio || pt.bayGio() - tu > NHAN_TOI_DA_MS) {
            // Yêu cầu này sắp chạm hạn 15 phút của Cloud Run ⇒ mở yêu cầu mới làm tiếp
            return `het-gio → ${(await pt.moLuotMoi()) ? 'đã mở lượt mới' : 'nhịp phút sau làm tiếp'}`
        }
    }
}

let dangKich: Promise<boolean> | null = null
let kichDuocLuc = 0

/**
 * Đánh thức lượt gom. Trên Cloud Run: gọi một yêu cầu riêng, chờ thấy đầu đáp tối đa 0,8 giây; nhiều tin tới cùng lúc thì chờ
 * chung một lời gọi. Không gọi được (hoặc máy lập trình) ⇒ làm ngay trong yêu cầu này tối đa ngân sách cũ, như trước đây.
 */
export async function danhThucGom(): Promise<boolean> {
    if (Date.now() - kichDuocLuc < 1_500) return true
    dangKich ??= (async () => {
        if (tuGoiDuoc()) {
            const kq = await kichYeuCauRieng('xa-tin-shopee', { choMs: 800 })
            if (kq.trangThai !== 'hong') { kichDuocLuc = Date.now(); return true }
            tong.kichHong++
            console.warn(`[Gom Shopee] không mở được yêu cầu riêng (${kq.cau}) — làm ngay trong yêu cầu này`)
        }
        tong.lamTaiCho++
        const viec = chayGomShopee().catch(e => { console.error(`[Gom Shopee] lượt gom hỏng: ${moTaLoi(e)}`) })
        await Promise.race([viec, ngu(NGAN_SACH_MS)])
        return false
    })().finally(() => { dangKich = null })
    return dangKich
}

/** Nhịp mỗi phút (routes/cronTick.ts): tin hẹn chạy lại đã tới giờ, hoặc lượt trước chết giữa chừng ⇒ đánh thức. */
export async function nhipGomShopee(): Promise<string> {
    if (!gomTinShopeeBat()) return 'tat'
    if (!(await conTinGomBoVo())) return 'khong-co'
    return (await danhThucGom()) ? 'da-danh-thuc' : 'lam-tai-cho'
}

/**
 * Cửa nhận push đơn: ghi hộp thư → đánh thức lượt gom nếu chưa có → trả lời. Ghi không kịp / mất kết nối CSDL ⇒ 503 cho Shopee
 * đẩy lại (như nhanPush). Câu ghi hỏng vì lý do khác ⇒ lùi về đường từng tin, đừng trả 503 hàng loạt.
 */
export async function nhanPushDon(p: Parameters<typeof nhanPush>[0], traLoi200: () => void, traLoi503: () => void): Promise<void> {
    tong.nhan++
    const ghi = ghiChoGom(p)
    let hen: NodeJS.Timeout | undefined
    const kip = await Promise.race([
        ghi.then(() => true, () => true),
        new Promise<false>(r => { hen = setTimeout(() => r(false), NGAN_SACH_MS) }),
    ])
    if (hen) clearTimeout(hen)
    if (!kip) {
        console.error(`[Gom Shopee] ghi push quá ${NGAN_SACH_MS}ms — trả 503 cho Shopee đẩy lại; ghi được muộn thì lượt gom sau vẫn nhặt`)
        ghi.catch(e => console.error(`[Gom Shopee] ghi chậm rồi hỏng luôn, chờ Shopee đẩy lại: ${moTaLoi(e)}`))
        traLoi503()
        return
    }
    let dong: { id: string; dangXa: boolean } | null
    try {
        dong = await ghi
    } catch (e) {
        if (laLoiMatKetNoi(e)) {
            console.error(`[Gom Shopee] ❌ KHÔNG ghi được push (mất kết nối DB) — trả 503 để Shopee đẩy lại: ${moTaLoi(e)}`)
            traLoi503()
            return
        }
        console.error(`[Gom Shopee] ❌ câu ghi hỏng — lùi về đường xử lý từng tin: ${moTaLoi(e)}`)
        await nhanPush(p, traLoi200, traLoi503)
        return
    }
    // Đánh thức TRƯỚC khi trả lời: trả lời xong là Cloud Run cắt CPU, lời gọi có thể không kịp đi. null = bản đã có, khỏi làm lại.
    if (dong && !dong.dangXa) await danhThucGom().catch(e => console.error(`[Gom Shopee] không đánh thức được, nhịp phút sau nhặt: ${moTaLoi(e)}`))
    traLoi200()
}
