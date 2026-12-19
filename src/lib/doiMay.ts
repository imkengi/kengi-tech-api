/**
 * MÁY BỊ TINO CHẶN THÌ TỰ NGHỈ (19/12/2026 — chủ shop: "ok cho máy chủ tự đổi máy luôn đi")
 *
 * Mỗi máy Cloud Run ra mạng bằng một địa chỉ Google ngẫu nhiên. Có lúc tường lửa Tino bỏ rơi mọi gói từ đúng địa chỉ đó: máy ấy không
 * gọi được Shopee / Lazada câu nào cho tới khi bị thay, trong khi máy khác vẫn chạy. Địa chỉ không đổi được, chỉ đổi được máy ⇒ máy bị
 * chặn tự thoát, Cloud Run bật máy mới.
 *
 *  - Chỉ thoát khi đo BA lần liền thấy riêng đường tới Tino bị bỏ rơi, nơi khác vẫn tới (lib/duongTino.ts).
 *  - Chờ lúc không ai đang dùng máy và không việc nào đang dở (lib/mayDangBan.ts). Chờ không được thì thôi, nhịp sau thử lại.
 *  - Làm BÊN TRONG một yêu cầu của chính máy chủ (nhịp mỗi phút, lượt gom tin Shopee): có CPU để đo và chờ, và lúc thoát thì yêu cầu bị
 *    gãy là của mình. Máy chết lúc không có yêu cầu nào mở thì chính người bấm kế tiếp nhận lỗi 503.
 *  - Cả dịch vụ đổi tối đa LUOT_TOI_DA lần trong LUOT_HAN_GIO giờ: có hôm Tino chặn mọi máy, đổi mãi cũng vô ích.
 *
 * Trong lúc bị chặn, ngắt mạch proxy được mở sẵn: đơn Shopee hẹn lại sau, không ăn lượt thử; trước khi thoát thì kéo chúng về làm ngay.
 * Tắt: DOI_MAY_KHI_BI_CHAN=tat (vẫn đo, vẫn ngắt mạch, chỉ không thoát). Xem: GET /api/admin/do-hop-thu-webhook. Đổi bằng tay: POST
 * /api/admin/doi-may.
 */
import { dangTat } from './choXong'
import { moTaLoi } from './gomLoi'
import { giuKhoaViec, type DbKhoa } from './khoaViecNen'
import { mayDangBan, soLoiGoiDaThay, type MayBan } from './mayDangBan'
import { moNgatMachNgay, noteProxySuccess, soLanProxyHong } from './proxyBreaker'
import { ipRa, ketLuanDuong, noiThu, noiToiProxy, xemDuong, type DuongRa, type KetLuanDuong, type KetQuaNoi } from './duongTino'

const DO_HAN_MS = 5_000
const DO_SO_LAN = 3
const DO_CACH_MS = 1_500
const DO_LAI_MS = 10_000
export const LUOT_TOI_DA = 4
export const LUOT_HAN_GIO = 3
/** Máy vừa bật thì để nó chạy đã: lượt deploy còn đang gọi thử. Đã đổi hai lần mà vẫn gặp máy bị chặn thì giãn ra: nhiều khả năng Tino đang
 *  chặn mọi máy, đổi dồn dập chỉ làm người dùng phải chờ thêm. */
const tuoiToiThieuMs = (lan: number) => (lan <= 2 ? 30_000 : 5 * 60_000)
const CHO_YEN_TOI_DA_MS = 90_000
/** Phải yên chừng này mới thoát. Chờ càng lâu càng bớt kén: máy bị chặn thì đơn nào cũng đang đứng. */
const canYenMs = (daChoMs: number) => (daChoMs < 30_000 ? 1_500 : daChoMs < 60_000 ? 800 : 300)
const THONG_LAI = 'Tino thông lại với máy này'

/** Phần thay được khi kiểm (scripts/check-doi-may.ts). */
export interface PhuThuocDoiMay {
    /** Đang chạy trên Cloud Run và lời gọi sàn có đi qua Tino */
    dungDuoc(): boolean
    bat(): boolean
    xem(): Promise<DuongRa>
    /** Trong lúc chờ yên: Tino thông lại chưa */
    noiTino(): Promise<boolean>
    ipRa(): Promise<string>
    ban(duongRieng: string): MayBan
    /** Xin một lượt đổi máy của cả dịch vụ; null = hết lượt */
    xinLuot(): Promise<{ lan: number; tra(): Promise<void> } | null>
    /** Đơn đang hẹn lại vì chưa nối được ⇒ tới hạn ngay. Trả số đơn. */
    keoTinHoan(): Promise<number>
    dangTat(): boolean
    thoat(): void
    tuoiMs(): number
    bayGio(): number
    ngu(ms: number): Promise<void>
}

const moTaNoi = (k: KetQuaNoi) => `${k.host} ${k.thong ? `${k.ms} ms` : `✗ ${k.buoc}: ${k.loi}`}`

export function taoDoiMay(pt: PhuThuocDoiMay) {
    /** Đã đo ra kết luận ít nhất một lần từ lúc máy bật */
    let daDo = false
    let biChan = false
    /** Đang đo / đang chờ: mỗi lúc một lượt */
    let dangLam = false
    let sapNghi = false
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

    /** Chờ lúc yên rồi thoát. Về lại được nghĩa là KHÔNG thoát; trả lý do. */
    async function nghi(duongRieng: string, viChan: boolean, lyDo: string): Promise<string> {
        const tu = pt.bayGio()
        let doLuc = tu, dangDo = false, daThong = false
        sapNghi = true
        try {
            for (;;) {
                if (pt.dangTat()) return 'máy chủ đang tắt'
                if (daThong) return THONG_LAI
                const daCho = pt.bayGio() - tu
                const b = pt.ban(duongRieng)
                if (!b.viec.length && b.yenMs >= canYenMs(daCho)) {
                    const don = await pt.keoTinHoan().catch(e => { console.warn(`[Đổi máy] chưa kéo được đơn đang hẹn lại: ${moTaLoi(e)}`); return 0 })
                    // Câu lệnh vừa rồi mất vài chục mili giây: có người vừa bấm thì chờ tiếp
                    if (!pt.ban(duongRieng).viec.length && !pt.dangTat()) {
                        console.warn(`[Đổi máy] máy này nghỉ để Cloud Run bật máy khác: ${lyDo} · chờ yên ${(daCho / 1000).toFixed(1)}s${don ? ` · ${don} tin hẹn lại được làm ngay` : ''}`)
                        pt.thoat()
                        return 'đã thoát'
                    }
                }
                if (daCho >= CHO_YEN_TOI_DA_MS) return `chờ ${CHO_YEN_TOI_DA_MS / 1000} giây vẫn bận (${b.viec.join(', ') || 'việc nối việc'})`
                if (viChan && !dangDo && pt.bayGio() - doLuc >= DO_LAI_MS) {
                    dangDo = true
                    doLuc = pt.bayGio()
                    pt.noiTino().then(thong => { daThong = thong }, () => { /* chưa biết thì coi như còn chặn */ }).finally(() => { dangDo = false })
                }
                await pt.ngu(200)
            }
        } finally { sapNghi = false }
    }

    async function doiNeuChan(duongRieng: string): Promise<string> {
        const truoc = biChan
        const ketLuan = await doDuong()
        if (ketLuan === 'khong-ro') return noi('chưa kết luận được đường tới Tino, nhịp sau đo lại')
        if (ketLuan === 'thong') return truoc ? thongLai() : ''
        if (!pt.bat()) return noi('máy này bị Tino chặn, nhưng tự đổi máy đang tắt (DOI_MAY_KHI_BI_CHAN=tat)')
        if (pt.tuoiMs() < tuoiToiThieuMs(1)) return noi('máy này bị Tino chặn, vừa bật xong nên nhịp sau mới đổi')
        const luot = await pt.xinLuot()
        if (!luot) return noi(`máy này bị Tino chặn, giữ nguyên máy vì đã đổi ${LUOT_TOI_DA} lần trong ${LUOT_HAN_GIO} giờ — có thể Tino đang chặn mọi máy`)
        if (pt.tuoiMs() < tuoiToiThieuMs(luot.lan)) {
            await luot.tra()
            return noi(`máy này bị Tino chặn, đã đổi ${luot.lan - 1} lần nên chờ máy chạy đủ ${tuoiToiThieuMs(luot.lan) / 60_000} phút mới đổi tiếp`)
        }
        const viSao = await nghi(duongRieng, true, `bị Tino chặn (${cuoi!.chiTiet}) · lượt ${luot.lan}/${LUOT_TOI_DA}`)
        await luot.tra()   // không thoát thì không tính là một lần đổi
        return viSao === THONG_LAI ? thongLai() : noi(`máy này bị Tino chặn, chưa đổi được: ${viSao}`)
    }

    return {
        /** Máy vừa bật: đo ngay, khỏi để đơn đầu tiên treo 33 giây mới biết. Chỉ đo, không thoát. null = không đo / không ra kết quả. */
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
            dangLam = true
            try { return await doiNeuChan(duongRieng) }
            catch (e) { return noi(`lượt này hỏng: ${moTaLoi(e)}`) }
            finally { dangLam = false }
        },

        /** Quản trị bảo đổi: không xét bị chặn hay không, không tính lượt, vẫn chờ lúc yên. Về lại được = chưa đổi, kèm lý do. */
        async theoLenh(duongRieng: string): Promise<string> {
            if (!pt.dungDuoc()) return 'không chạy trên Cloud Run nên tắt là tắt hẳn'
            if (dangLam) return 'đang có lượt đo khác chạy, thử lại sau một phút'
            dangLam = true
            try { return await nghi(duongRieng, false, 'theo lệnh quản trị') } finally { dangLam = false }
        },

        sapNghi: () => sapNghi,

        trangThai: () => ({
            dungDuoc: pt.dungDuoc(), bat: pt.bat(), mayBatLuc: new Date(pt.bayGio() - pt.tuoiMs()).toISOString(), biChan, sapNghi,
            doCuoi: cuoi, raMangBang, cauCuoi, soLoiGoiRaNgoaiDaThay: soLoiGoiDaThay(),
        }),
    }
}

/** Mỗi lượt là một khoá trên CSDL tự hết sau LUOT_HAN_GIO giờ ⇒ mọi máy đếm chung, máy thoát rồi vẫn còn tính. */
export async function xinLuotDoiMay(db?: DbKhoa) {
    const hanMs = LUOT_HAN_GIO * 3600_000
    for (let lan = 1; lan <= LUOT_TOI_DA; lan++) {
        const khoa = await giuKhoaViec(`doi-may-${lan}`, { hanMs, nhipMs: hanMs, db })   // không gia hạn: lượt tính từ lúc xin
        if (khoa) return { lan, tra: khoa.tra }
    }
    return null
}

export const doiMay = taoDoiMay({
    dungDuoc: () => !!process.env.K_SERVICE && !!noiToiProxy(),
    bat: () => String(process.env.DOI_MAY_KHI_BI_CHAN || '').trim().toLowerCase() !== 'tat',
    xem: () => xemDuong(DO_HAN_MS),
    noiTino: async () => (await noiThu(noiToiProxy()!, DO_HAN_MS)).thong,
    ipRa, ban: mayDangBan, xinLuot: () => xinLuotDoiMay(),
    keoTinHoan: async () => (await import('../services/hopThuWebhook')).keoTinHoanVeNgay(),
    dangTat,
    thoat: () => process.exit(0),
    tuoiMs: () => process.uptime() * 1000,
    bayGio: () => Date.now(),
    ngu: ms => new Promise(r => setTimeout(r, ms)),
})
