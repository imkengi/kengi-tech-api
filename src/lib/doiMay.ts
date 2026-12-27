/**
 * MÁY BỊ TINO CHẶN THÌ TỰ ĐỔI MÁY (19/12/2026 — chủ shop: "ok cho máy chủ tự đổi máy luôn đi")
 *
 * Mỗi máy Cloud Run ra mạng bằng một địa chỉ Google ngẫu nhiên. Có lúc tường lửa Tino bỏ rơi mọi gói từ đúng địa chỉ đó: máy ấy không
 * gọi được Shopee / Lazada câu nào cho tới khi bị thay, trong khi máy khác vẫn chạy. Địa chỉ không đổi được, chỉ đổi được máy.
 *
 *  - Chỉ đổi khi đo BA lần liền thấy riêng đường tới Tino bị bỏ rơi, nơi khác vẫn tới (lib/duongTino.ts), và máy này chỉ còn trông vào
 *    Tino: máy đang gọi thẳng Shopee / Lazada được (lib/goiSan.ts) thì giữ, máy thay vào chưa chắc có địa chỉ đã khai ở sàn.
 *  - Cách chính: ra một bản mới y hệt (lib/banMoi.ts). Không ai phải chờ. Việc nền trên máy này được đợi nửa phút, quá nữa thì bị cắt như
 *    ở mọi lần deploy; riêng lượt xuất hoá đơn đêm thì không cắt, xong mới đổi.
 *  - Dự phòng, khi không ra bản mới được, hoặc ra rồi mà khách vẫn vào máy này (traffic đang ghim): tắt máy lúc không ai dùng. Kém hơn: ai
 *    bấm đúng lúc đó phải chờ máy mới lên, và máy thay trong cùng một bản hay quay lại đúng những địa chỉ cũ.
 *  - Làm BÊN TRONG một yêu cầu của chính máy chủ (nhịp mỗi phút, lượt gom tin Shopee): có CPU để đo và chờ, và nếu phải tắt máy thì yêu cầu
 *    bị gãy là của mình. Máy chết lúc không có yêu cầu nào mở thì chính người bấm kế tiếp nhận lỗi 503.
 *  - Cả dịch vụ đổi được mấy lần liền tay rồi nửa giờ một lần (LUOT_PHUT): có hôm Tino chặn mọi máy, đổi mãi cũng vô ích.
 *
 * Trong lúc bị chặn, ngắt mạch proxy được mở sẵn: đơn Shopee hẹn lại sau, không ăn lượt thử; lúc đổi máy thì kéo chúng về làm ngay.
 * Tắt: DOI_MAY_KHI_BI_CHAN=tat (vẫn đo, vẫn ngắt mạch, chỉ không đổi). Xem: GET /api/admin/do-hop-thu-webhook. Đổi bằng tay: POST
 * /api/admin/doi-may.
 */
import { raBanMoi, type KetQuaRaBan } from './banMoi'
import { dangTat } from './choXong'
import { moTaLoi } from './gomLoi'
import { chiConTino } from './goiSan'
import { giuKhoaViec, type DbKhoa } from './khoaViecNen'
import { mayDangBan, soLoiGoiDaThay, type MayBan } from './mayDangBan'
import { moNgatMachNgay, noteProxySuccess, soLanProxyHong } from './proxyBreaker'
import { ipRa, ketLuanDuong, noiThu, noiToiProxy, xemDuong, type DuongRa, type KetLuanDuong, type KetQuaNoi } from './duongTino'

const DO_HAN_MS = 5_000
const DO_SO_LAN = 3
const DO_CACH_MS = 1_500
const DO_LAI_MS = 10_000
/** Mỗi lượt đổi của cả dịch vụ giữ chỗ chừng này phút: ba lượt đầu liền tay, dùng hết thì nửa giờ mới có một lượt. */
export const LUOT_PHUT = [180, 180, 180, 30]
/** Hai lần đổi cách nhau ít nhất chừng này: máy khác của bản cũ cũng bị chặn thì đừng ra thêm bản nữa trong lúc khách đang được chuyển. */
const GIAN_MS = 75_000
/** Máy vừa bật thì để nó chạy đã: lượt deploy còn đang chuyển khách sang. */
const TUOI_TOI_THIEU_MS = 30_000
/** Ra bản mới rồi thì khách phải sang hết trong chừng này. Quá đó mà máy này vẫn nhận nhịp ⇒ bản mới không nhận khách. */
const KHACH_SANG_MS = 3 * 60_000
/** Đợi việc nền trước khi ra bản mới. Ngắn: chúng chạy lại được, còn máy bị chặn thì đơn nào cũng đang đứng */
const CHO_VIEC_NEN_MS = 30_000
/** Đợi lúc yên để tắt máy: cắt ngang tại chỗ, nên phải xong hết mới được tắt */
const CHO_YEN_MS = 90_000
const LAM_NOT_MS = 30_000
/** Phải yên chừng này mới tắt máy. Chờ càng lâu càng bớt kén: máy bị chặn thì đơn nào cũng đang đứng. */
const canYenMs = (daChoMs: number) => (daChoMs < 30_000 ? 1_500 : daChoMs < 60_000 ? 800 : 300)
const THONG_LAI = 'Tino thông lại với máy này'

export interface LuotDoi { lan: number; tra(): Promise<void> }

/** Phần thay được khi kiểm (scripts/check-doi-may.ts). */
export interface PhuThuocDoiMay {
    /** Đang chạy trên Cloud Run và lời gọi sàn có đi qua Tino */
    dungDuoc(): boolean
    bat(): boolean
    /** Không app nào gọi thẳng được: mất Tino là máy này không gọi được sàn câu nào */
    chiConTino(): boolean
    xem(): Promise<DuongRa>
    /** Trong lúc chờ: Tino thông lại chưa */
    noiTino(): Promise<boolean>
    ipRa(): Promise<string>
    ban(duongRieng: string): MayBan
    /** Xin một lượt đổi máy của cả dịch vụ; trả chuỗi = lý do chưa được đổi */
    xinLuot(): Promise<LuotDoi | string>
    /** Đơn đang hẹn lại vì chưa nối được ⇒ tới hạn ngay. Trả số đơn. */
    keoTinHoan(): Promise<number>
    raBanMoi(): Promise<KetQuaRaBan>
    dangTat(): boolean
    thoat(): void
    tuoiMs(): number
    bayGio(): number
    ngu(ms: number): Promise<void>
}

/** 'xong' = đã có bản mới thay. 'thoi' = chưa đổi gì. 'khong-len' = ra bản mới mà không lên được: vẫn tính là một lần đổi. */
interface KetCuc { kq: 'xong' | 'thoi' | 'khong-len'; cau: string }

const moTaNoi = (k: KetQuaNoi) => `${k.host} ${k.thong ? `${k.ms} ms` : `✗ ${k.buoc}: ${k.loi}`}`
const vanBan = (viec: string, hanMs: number): string => `chờ ${hanMs / 1000} giây vẫn bận (${viec})`

export function taoDoiMay(pt: PhuThuocDoiMay) {
    /** Đã đo ra kết luận ít nhất một lần từ lúc máy bật */
    let daDo = false
    let biChan = false
    /** Đang đo / đang chờ: mỗi lúc một lượt */
    let dangLam = false
    let sapNghi = false
    /** Bản mới mà máy này đã ra để thay mình */
    let banMoi: { ten: string; luc: number } | null = null
    /** Không có quyền ra bản mới ⇒ chỉ còn cách tắt máy */
    let chiTatDuoc = false
    let cuoi: { ketLuan: KetLuanDuong; luc: string; chiTiet: string } | null = null
    let raMangBang = ''
    let cauCuoi = '', cauLuc = 0

    /** Ghi log; cùng một câu thì 10 phút mới nhắc lại. */
    const noi = (cau: string): string => {
        if (cau !== cauCuoi || pt.bayGio() - cauLuc > 10 * 60_000) {
            console.warn(`[Đổi máy] ${cau}`)
            cauCuoi = cau
            cauLuc = pt.bayGio()
        }
        return cau
    }

    const thongLai = () => {
        biChan = false
        noteProxySuccess()
        return noi(THONG_LAI)
    }

    /** Đo đường tới Tino rồi chỉnh ngắt mạch theo kết quả. Lần đầu phải thấy chặn ba lần liền; đã biết bị chặn thì đo lại một lần. */
    async function doDuong(): Promise<KetLuanDuong> {
        for (let con = biChan ? 1 : DO_SO_LAN; ;) {
            const d = await pt.xem()
            const ketLuan = ketLuanDuong(d)
            cuoi = { ketLuan, luc: new Date(pt.bayGio()).toISOString(), chiTiet: [d.tino, ...d.doiChung].map(moTaNoi).join(' · ') }
            if (ketLuan === 'chan' && --con > 0) { await pt.ngu(DO_CACH_MS); continue }
            if (ketLuan === 'chan') { biChan = true; moNgatMachNgay() }
            if (ketLuan !== 'khong-ro') daDo = true
            return ketLuan
        }
    }

    /** Chờ tới lúc không còn gì vướng ('' = hết vướng). Trả '' = được làm, khác '' = lý do thôi. Hạn chờ tính từ `tu`; quá hạn thì chỉ còn
     *  `quaHan` giữ lại được. */
    async function choLuc(duongRieng: string, viChan: boolean, tu: number, hanMs: number, vuong: (b: MayBan, daChoMs: number) => string, quaHan = vuong): Promise<string> {
        let doLuc = pt.bayGio(), dangDo = false, daThong = false
        for (;;) {
            if (pt.dangTat()) return 'máy chủ đang tắt'
            if (daThong) return THONG_LAI
            const daCho = pt.bayGio() - tu, ban = pt.ban(duongRieng)
            if (!vuong(ban, daCho)) return ''
            if (daCho >= hanMs) { const con = quaHan(ban, daCho); return con && vanBan(con, hanMs) }
            if (viChan && !dangDo && pt.bayGio() - doLuc >= DO_LAI_MS) {
                dangDo = true
                doLuc = pt.bayGio()
                pt.noiTino().then(thong => { daThong = thong }, () => { /* chưa biết thì coi như còn chặn */ }).finally(() => { dangDo = false })
            }
            await pt.ngu(200)
        }
    }

    const keoTin = () => pt.keoTinHoan().catch(e => { console.warn(`[Đổi máy] chưa kéo được đơn đang hẹn lại: ${moTaLoi(e)}`); return 0 })

    /** Ra bản mới thay máy này. Yêu cầu đang mở không phải chờ (máy này còn sống để trả lời nốt); việc nền thì đợi một chút, vì khách sang hết
     *  là máy này hết CPU. Trả null = cách này không dùng được. */
    async function raBan(duongRieng: string, viChan: boolean, lyDo: string): Promise<KetCuc | null> {
        const tu = pt.bayGio()
        sapNghi = true   // lượt gom thôi nhận việc: tin đang chờ để dành cho máy của bản mới
        try {
            const khong = await choLuc(duongRieng, viChan, tu, CHO_VIEC_NEN_MS, b => b.viecNen.join(', '), b => b.khongCat.join(', '))
            if (khong) return { kq: 'thoi', cau: khong }
            const don = await keoTin()
            const r = await pt.raBanMoi()
            if (r.kq === 'khong-duoc') {
                chiTatDuoc = true
                noi(`không tự ra bản mới được (${r.chiTiet}), còn cách tắt máy`)
                return null
            }
            if (r.kq !== 'xong') return { kq: r.kq === 'ban-ron' ? 'thoi' : 'khong-len', cau: `bản mới chưa lên: ${r.chiTiet}` }
            banMoi = { ten: r.chiTiet, luc: pt.bayGio() }
            const conDo = pt.ban(duongRieng).viecNen.join(', ')
            console.warn(`[Đổi máy] đã ra bản ${r.chiTiet} thay máy này: ${lyDo} · ${((banMoi.luc - tu) / 1000).toFixed(1)}s${don ? ` · ${don} tin hẹn lại được làm ngay` : ''}${conDo && ` · việc nền còn dở: ${conDo}`}`)
        } finally { sapNghi = false }
        // Yêu cầu này còn mở thì máy này còn CPU để làm nốt việc dở
        for (const het = pt.bayGio() + LAM_NOT_MS; pt.ban(duongRieng).viec.length && pt.bayGio() < het && !pt.dangTat();) await pt.ngu(200)
        return { kq: 'xong', cau: `đã ra bản ${banMoi.ten}` }
    }

    /** Chờ lúc yên rồi tắt máy. Về lại được nghĩa là KHÔNG tắt; trả lý do. */
    async function nghi(duongRieng: string, viChan: boolean, lyDo: string): Promise<string> {
        const tu = pt.bayGio()
        sapNghi = true
        try {
            for (;;) {
                const khong = await choLuc(duongRieng, viChan, tu, CHO_YEN_MS, (b, daCho) => b.viec.join(', ') || (b.yenMs < canYenMs(daCho) ? 'việc nối việc' : ''))
                if (khong) return khong
                const don = await keoTin()
                // Câu lệnh vừa rồi mất vài chục mili giây: có người vừa bấm thì chờ tiếp
                if (!pt.ban(duongRieng).viec.length && !pt.dangTat()) {
                    console.warn(`[Đổi máy] máy này nghỉ để Cloud Run bật máy khác: ${lyDo} · chờ yên ${((pt.bayGio() - tu) / 1000).toFixed(1)}s${don ? ` · ${don} tin hẹn lại được làm ngay` : ''}`)
                    pt.thoat()
                    return 'đã thoát'
                }
                if (pt.bayGio() - tu >= CHO_YEN_MS) return vanBan('việc nối việc', CHO_YEN_MS)
                await pt.ngu(200)
            }
        } finally { sapNghi = false }
    }

    async function doi(duongRieng: string, viChan: boolean, lyDo: string, tatMay = false): Promise<KetCuc> {
        const r = tatMay || chiTatDuoc || banMoi ? null : await raBan(duongRieng, viChan, lyDo)
        return r ?? { kq: 'thoi', cau: await nghi(duongRieng, viChan, lyDo) }
    }

    async function doiNeuChan(duongRieng: string): Promise<string> {
        const truoc = biChan
        const ketLuan = await doDuong()
        if (ketLuan === 'khong-ro') return noi('chưa kết luận được đường tới Tino, nhịp sau đo lại')
        if (ketLuan === 'thong') return truoc ? thongLai() : ''
        if (!pt.bat()) return noi('máy này bị Tino chặn, nhưng tự đổi máy đang tắt (DOI_MAY_KHI_BI_CHAN=tat)')
        if (!pt.chiConTino()) return noi('máy này không tới được Tino, giữ nguyên máy vì không chỉ trông vào Tino (còn app gọi thẳng sàn được, hoặc chưa app nào gọi)')
        if (pt.tuoiMs() < TUOI_TOI_THIEU_MS) return noi('máy này bị Tino chặn, vừa bật xong nên nhịp sau mới đổi')
        const luot = await pt.xinLuot()
        if (typeof luot === 'string') return noi(`máy này bị Tino chặn, giữ nguyên máy vì ${luot}`)
        const r = await doi(duongRieng, true, `bị Tino chặn (${cuoi!.chiTiet}) · lượt ${luot.lan}/${LUOT_PHUT.length}`)
        if (r.kq === 'xong') return r.cau
        if (r.kq === 'thoi') await luot.tra()   // chưa đổi gì thì không tính là một lần đổi
        return r.cau === THONG_LAI ? thongLai() : noi(`máy này bị Tino chặn, chưa đổi được: ${r.cau}`)
    }

    return {
        /** Máy vừa bật: đo ngay, khỏi để đơn đầu tiên treo nửa phút mới biết. Chỉ đo, không đổi. null = không đo / không ra kết quả. */
        async lucBat(): Promise<KetLuanDuong | null> {
            if (!pt.dungDuoc() || dangLam) return null
            dangLam = true
            try {
                const [ketLuan, ip] = await Promise.all([doDuong(), pt.ipRa()])
                raMangBang = ip
                const cau = `[Đường Tino] máy mới ${ketLuan === 'thong' ? 'nối được' : ketLuan === 'chan' ? '⛔ BỊ CHẶN' : 'chưa đo ra'}: ${cuoi!.chiTiet}${ip ? ` · ra mạng bằng ${ip}` : ''}`
                if (ketLuan === 'thong') console.log(cau)
                else console.warn(cau)
                return ketLuan
            } catch (e) {
                console.warn(`[Đường Tino] lúc máy bật chưa đo được: ${moTaLoi(e)}`)
                return null
            } finally { dangLam = false }
        },

        /**
         * Gọi ở CUỐI một yêu cầu của chính máy chủ, lúc yêu cầu đó còn mở (`duongRieng` = đường của nó). Bình thường về ngay, không đo gì.
         * Trả câu tóm tắt, '' = không có chuyện. Không bao giờ ném.
         */
        async neuBiChan(duongRieng: string): Promise<string> {
            if (!pt.dungDuoc() || dangLam || pt.dangTat()) return ''
            if (daDo && !biChan && soLanProxyHong() === 0) return ''
            if (banMoi && pt.bayGio() - banMoi.luc < KHACH_SANG_MS) return ''
            dangLam = true
            try { return await doiNeuChan(duongRieng) }
            catch (e) { return noi(`lượt này hỏng: ${moTaLoi(e)}`) }
            finally { dangLam = false }
        },

        /** Quản trị bảo đổi: không xét bị chặn hay không, không tính lượt. `tatMay` = dùng cách dự phòng. */
        async theoLenh(duongRieng: string, tatMay = false): Promise<{ doi: boolean; cau: string }> {
            if (!pt.dungDuoc()) return { doi: false, cau: 'không chạy trên Cloud Run' }
            if (dangLam) return { doi: false, cau: 'đang có lượt đo khác chạy, thử lại sau một phút' }
            dangLam = true
            try {
                const r = await doi(duongRieng, false, 'theo lệnh quản trị', tatMay)
                return { doi: r.kq === 'xong', cau: r.cau }
            } finally { dangLam = false }
        },

        sapNghi: () => sapNghi,

        trangThai: () => ({
            dungDuoc: pt.dungDuoc(), bat: pt.bat(), mayBatLuc: new Date(pt.bayGio() - pt.tuoiMs()).toISOString(), biChan, sapNghi,
            doCuoi: cuoi, raMangBang, banMoi: banMoi && { ten: banMoi.ten, luc: new Date(banMoi.luc).toISOString() }, chiTatDuoc,
            cauCuoi, soLoiGoiRaNgoaiDaThay: soLoiGoiDaThay(),
        }),
    }
}

/** Mỗi lượt là một khoá trên CSDL tự hết hạn ⇒ mọi máy đếm chung, máy bị thay rồi vẫn còn tính. */
export async function xinLuotDoiMay(db?: DbKhoa): Promise<LuotDoi | string> {
    const xin = (ten: string, hanMs: number) => giuKhoaViec(`doi-may-${ten}`, { hanMs, nhipMs: hanMs, db })   // không gia hạn: tính từ lúc xin
    const gian = await xin('gian', GIAN_MS)
    if (!gian) return 'vừa có máy được đổi xong'
    for (const [i, phut] of LUOT_PHUT.entries()) {
        const khoa = await xin(String(i + 1), phut * 60_000)
        if (khoa) return { lan: i + 1, tra: async () => { await khoa.tra(); await gian.tra() } }
    }
    await gian.tra()
    return `đã đổi ${LUOT_PHUT.length} lần mà vẫn vậy, ${LUOT_PHUT.at(-1)} phút mới đổi tiếp một lần — có thể Tino đang chặn mọi máy`
}

export const doiMay = taoDoiMay({
    dungDuoc: () => !!process.env.K_SERVICE && !!noiToiProxy(),
    bat: () => String(process.env.DOI_MAY_KHI_BI_CHAN || '').trim().toLowerCase() !== 'tat',
    chiConTino,
    xem: () => xemDuong(DO_HAN_MS),
    noiTino: async () => (await noiThu(noiToiProxy()!, DO_HAN_MS)).thong,
    ipRa, ban: mayDangBan, xinLuot: () => xinLuotDoiMay(),
    keoTinHoan: async () => (await import('../services/hopThuWebhook')).keoTinHoanVeNgay(),
    raBanMoi: () => raBanMoi(),
    dangTat,
    thoat: () => process.exit(0),
    tuoiMs: () => process.uptime() * 1000,
    bayGio: () => Date.now(),
    ngu: ms => new Promise(r => setTimeout(r, ms)),
})
