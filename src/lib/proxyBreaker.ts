/**
 * NGẮT MẠCH CHO PROXY CHUYỂN TIẾP (Tino)
 *
 * App Shopee / Lazada chưa khai địa chỉ máy chủ thì lời gọi đi qua proxy trên kengi.vn
 * để mượn IP tĩnh đã whitelist (chọn đường: lib/goiSan.ts). Khi proxy không kết nối
 * được (01/08/2026: Cloud Run bị chặn ở tầng TCP, `ConnectTimeoutError ...
 * kengi.vn:443`), mỗi lệnh gọi vẫn thử đủ 3 lần, mỗi lần chờ tới 10s trước khi undici
 * bỏ cuộc. Một lượt đồng bộ vài trăm đơn biến thành hàng nghìn kết nối chết:
 *
 *   - đốt sạch ngân sách 300s của Cloud Run → 504, không việc gì xong
 *   - và tệ hơn: hosting dùng chung thường TỰ BAN khi thấy dồn dập, nên chính
 *     việc thử lại liên tục có thể kéo dài thời gian bị chặn
 *
 * Ngắt mạch: sau N lần hỏng liên tiếp thì nghỉ COOLDOWN, trong lúc nghỉ mọi lệnh
 * gọi trả lỗi NGAY kèm lý do rõ ràng, thay vì mỗi cái treo 30s. Có một lần thành
 * công là đóng lại ngay.
 *
 * Trạng thái nằm trong tiến trình (không dùng Redis) — cố ý: mỗi instance Cloud
 * Run tự quan sát đường mạng của chính nó, và mất trạng thái khi khởi động lại
 * chỉ nghĩa là thử lại sớm hơn, không gây hại.
 */

import { phanLoaiLoiMang } from './loiMang'

const FAIL_THRESHOLD = 5          // số lần hỏng liên tiếp thì mở mạch
const COOLDOWN_MS = 2 * 60_000    // nghỉ 2 phút rồi cho thử lại

let consecutiveFailures = 0
let openedAt = 0

/** Mạch đang mở (đang nghỉ) → chưa nên gọi proxy. */
export function proxyCircuitOpen(): boolean {
    if (openedAt === 0) return false
    if (Date.now() - openedAt > COOLDOWN_MS) {
        // Hết giờ nghỉ: cho MỘT lượt đi thử. Hỏng nữa thì mở lại ngay vì
        // consecutiveFailures vẫn đang ở ngưỡng.
        openedAt = 0
        return false
    }
    return true
}

/** Đầu câu lỗi ngắt mạch — bên xử lý hay bọc lỗi lại thành chuỗi mới (mất cờ), nên nhận diện cả theo chữ. */
const DAU_NGAT_MACH = 'Proxy chuyển tiếp đang mất kết nối'

/** `chuaGui: true` — ngắt mạch chặn TRƯỚC khi gửi: lệnh ghi chắc chắn chưa tới sàn (khác lỗi mạng giữa chừng = không rõ, X-22).
 *  `ngatMachProxy: true` — để hộp thư webhook biết đây là "chưa gửi được", không phải "gửi rồi hỏng". */
export function proxyCircuitError(): Error {
    const conLai = Math.max(0, COOLDOWN_MS - (Date.now() - openedAt))
    return Object.assign(new Error(
        `${DAU_NGAT_MACH} (${consecutiveFailures} lần hỏng liên tiếp) — ` +
        `tạm dừng gọi ${Math.ceil(conLai / 1000)}s nữa. Kiểm tra firewall/IP whitelist ở hosting Tino.`
    ), { chuaGui: true, ngatMachProxy: true })
}

/** Đầu câu lỗi hàng chờ QUÁ TẢI (19/11/2026) — lệnh bị từ chối TRƯỚC khi gửi, như ngắt mạch. */
const DAU_QUA_TAI = 'Hàng chờ gọi proxy đang quá tải'

/** Lỗi do ngắt mạch / hàng chờ quá tải chặn (lệnh CHƯA gửi tới proxy) — kể cả khi bị bọc thành chuỗi khác ở tầng trên.
 *  Bên nhận xử lý như nhau: không thử lại ngay, không tính là proxy hỏng, hộp thư webhook hoãn không ăn lượt thử. */
export function laLoiNgatMachProxy(e: any): boolean {
    if (!e) return false
    if (e.ngatMachProxy === true) return true
    const s = String(e.message ?? e)
    return s.includes(DAU_NGAT_MACH) || s.includes(DAU_QUA_TAI)
}

const DAU_CHUA_NOI = 'chưa nối được tới bên kia, lệnh chưa gửi'

/**
 * Lỗi cuối của một lời gọi sàn đã thử hết các lượt. MỌI lượt đều chưa nối được thì nói thẳng ra (cờ `chuaNoiDuoc` + câu chữ): hộp thư
 * webhook hẹn lại mà không tính là một lần thử (19/12/2026). Cờ này KHÔNG phải ngắt mạch (proxy hỏng thật, vẫn đếm) và cũng không phải
 * `chuaGui`: các lệnh ghi giữ nguyên cách xử "không rõ" của chúng.
 */
export function loiHetLuotGoi(noi: string, cacLoi: any[], hanMs: number): Error {
    const cuoi = cacLoi[cacLoi.length - 1]
    const chuaNoi = cacLoi.length > 0 && cacLoi.every(e => phanLoaiLoiMang(e).chuaToi)
    return Object.assign(new Error(
        `Gọi ${noi} thất bại sau ${cacLoi.length} lần` +
        `${cuoi?.name === 'AbortError' ? ` (quá ${hanMs / 1000}s)` : ''}${chuaNoi ? ` — ${DAU_CHUA_NOI}` : ''}: ${cuoi?.message || cuoi}`
    ), chuaNoi ? { chuaNoiDuoc: true } : {})
}

/** Cả lỗi đã bị tầng trên bọc lại thành chuỗi khác (mất cờ) cũng nhận ra. */
export const laLoiChuaNoiDuoc = (e: any): boolean => !!e && (e.chuaNoiDuoc === true || String(e.message ?? e).includes(DAU_CHUA_NOI))

export function noteProxySuccess(): void {
    if (consecutiveFailures > 0) {
        console.log(`[Proxy] kết nối lại được sau ${consecutiveFailures} lần hỏng — đóng ngắt mạch`)
    }
    consecutiveFailures = 0
    openedAt = 0
}

export function noteProxyFailure(): void {
    consecutiveFailures++
    if (consecutiveFailures >= FAIL_THRESHOLD && openedAt === 0) {
        openedAt = Date.now()
        console.error(
            `[Proxy] MỞ NGẮT MẠCH sau ${consecutiveFailures} lần hỏng liên tiếp — ` +
            `nghỉ ${COOLDOWN_MS / 1000}s. Gọi tiếp lúc này chỉ đốt thời gian và có thể kéo dài thời gian bị chặn.`
        )
    }
}

/** Số lời gọi hỏng liên tiếp tới giờ (0 = lời gọi gần nhất được) — lib/doiMay.ts thấy khác 0 thì đo lại đường tới Tino. */
export const soLanProxyHong = () => consecutiveFailures

/** Đã đo chắc là máy này không tới được proxy (lib/doiMay.ts) ⇒ ngắt mạch ngay, khỏi chờ đủ 5 lời gọi mỗi cái treo 33 giây. */
export function moNgatMachNgay(): void {
    consecutiveFailures = Math.max(consecutiveFailures, FAIL_THRESHOLD)
    openedAt = Date.now()
}

/* ─── HÀNG CHỜ GỌI PROXY (17/11/2026) ─────────────────────────────────────────
 *
 * 16/11/2026 13:43:45 Shopee dồn ~140 push trong 5 giây vào MỘT bản Cloud Run; mỗi push gọi ngược
 * Shopee qua proxy NGAY ⇒ cả trăm kết nối cùng lúc từ một IP tới hosting dùng chung Tino. Một phút
 * sau bản đó "fetch failed" liền 770 lần tới 19:42, trong khi bản khác vẫn gọi được (15:18, 15:50)
 * ⇒ tường lửa Tino chặn RIÊNG IP đó ~6 giờ: 804 push bỏ cuộc, flash sale tự xếp hỏng, đồng bộ đơn
 * đứng (AutoSync kéo bù lúc 20:16). Ngày 01/08 cũng từng bị chặn ở tầng TCP như vậy.
 *
 * Nay mỗi bản chỉ cho tối đa PROXY_DONG_THOI_TOI_DA (mặc định 6) lời gọi proxy cùng lúc; phần còn
 * lại XẾP HÀNG theo thứ tự tới (chỗ trống trao thẳng cho người đợi lâu nhất). Một đợt 140 push vẫn
 * được nhận đủ (hộp thư ghi trước khi gọi), chỉ phần gọi ngược Shopee giãn ra vài chục giây.
 *  - Hẹn giờ của từng lời gọi tính từ lúc CÓ CHỖ — chờ hàng không ăn vào hạn 30s (bên gọi lo).
 *  - Bên gọi đọc HẾT thân phản hồi trong `viec` — kết nối chỉ rảnh khi thân đã về.
 *  - Có chỗ rồi mới xét lại ngắt mạch: mạch mở trong lúc chờ ⇒ hỏng NGAY (lệnh chưa gửi), khỏi để
 *    cả hàng lần lượt đâm vào một proxy đang chết.
 * Trạng thái trong tiến trình như ngắt mạch: mỗi bản tự giữ hàng của mình.
 *
 * ─── HÀNG CHỜ CÓ ĐÁY (19/11/2026) ───
 * 19/11 07:11 VN một đợt vài trăm push Shopee (chủ shop xếp đơn giao hàng loạt) dồn vào bản chính; hàng chờ của bản đó
 * KHÔNG BAO GIỜ VƠI: 441 lúc 08 giờ ⇒ 2.976 lúc 20 giờ, "đang gọi 6/6" suốt 13 giờ, 12–13 giờ đêm vẫn tăng đúng bằng số
 * push mới về (ra = 0) ⇒ cả 6 chỗ bị giữ bởi lời gọi KHÔNG BAO GIỜ XONG dù có hẹn giờ hủy 30 s (bản bị bóp CPU ngoài
 * request — không rõ chỗ treo). Hệ quả: 2.784 push Shopee kẹt "dang" rồi "loi" (lượt quét 15' đẩy lại ⇒ thêm lời gọi vào
 * cùng hàng chết), AutoSync treo từ 05:57 VN, token Shopee hết hạn 17:31 VN không ai làm mới ⇒ đơn Shopee không về cả ngày.
 * Nay hàng chờ có đáy, không bao giờ kẹt vĩnh viễn:
 *  - Hàng dài ≥ PROXY_HANG_CHO_TOI_DA (mặc định 120) ⇒ từ chối NGAY; chờ quá PROXY_CHO_TOI_DA_MS (mặc định 60 s) ⇒ rời
 *    hàng. Cả hai là lỗi "CHƯA GỬI" (cờ chuaGui + ngatMachProxy): bên gọi không thử lại ngay, không tính proxy hỏng, hộp
 *    thư hoãn 2' không ăn lượt thử, lượt quét hộp thư thôi nhặt push qua proxy khi hàng đang đầy (proxyDangQuaTai).
 *  - Lời gọi giữ chỗ quá PROXY_TREO_TOI_DA_MS (mặc định 45 s = hẹn giờ 30 s của lời gọi + dư) ⇒ coi là TREO: trả chỗ cho
 *    người sau, bên gọi nhận lỗi "không rõ đã tới sàn chưa" (KHÔNG có cờ chưa gửi — lệnh có thể đã đi) — lời gọi treo
 *    về sau có xong cũng bị bỏ qua. Treo bao nhiêu cũng chỉ mất một chỗ trong 45 s, không mất cả bản máy cả ngày. */
const MAC_DINH_DONG_THOI = 6
const soEnv = (ten: string, macDinh: number, toiThieu: number) => Math.max(toiThieu, parseInt(process.env[ten] || '', 10) || macDinh)
const toiDaDongThoi = () => soEnv('PROXY_DONG_THOI_TOI_DA', MAC_DINH_DONG_THOI, 1)
const hangChoToiDa = () => soEnv('PROXY_HANG_CHO_TOI_DA', 120, 1)
const choToiDaMs = () => soEnv('PROXY_CHO_TOI_DA_MS', 60_000, 10)
const treoToiDaMs = () => soEnv('PROXY_TREO_TOI_DA_MS', 45_000, 10)

interface NguoiCho { giai: () => void; tuChoi: (e: Error) => void; tu: number; hen?: ReturnType<typeof setTimeout> }
let dangGoi = 0
const hangCho: NguoiCho[] = []
let daGoi = 0
let daPhaiCho = 0
let choLauNhatMs = 0
let lanBaoHangCho = 0
let tuChoiDay = 0
let tuChoiLau = 0
let soLanTreo = 0
let lanQuaTaiCuoi = 0
let lanBaoQuaTai = 0

function loiQuaTai(lyDo: string): Error {
    lanQuaTaiCuoi = Date.now()
    if (lanQuaTaiCuoi - lanBaoQuaTai > 60_000) {
        lanBaoQuaTai = lanQuaTaiCuoi
        console.warn(`[Proxy] QUÁ TẢI — ${lyDo}; đã từ chối ${tuChoiDay} (hàng đầy) + ${tuChoiLau} (chờ lâu), treo ${soLanTreo} — lệnh chưa gửi, bên gọi thử lại sau`)
    }
    return Object.assign(new Error(`${DAU_QUA_TAI} (${lyDo}) — lệnh chưa gửi, thử lại sau.`), { chuaGui: true, ngatMachProxy: true, quaTaiProxy: true })
}

/** Hàng chờ của bản này đang (hoặc vừa ≤ 60 s) quá tải ⇒ việc nền KHÔNG gấp (lượt quét hộp thư) đừng đẩy thêm lời gọi. */
export function proxyDangQuaTai(bayGio = Date.now()): boolean {
    return hangCho.length >= Math.max(1, Math.floor(hangChoToiDa() / 2)) || (lanQuaTaiCuoi > 0 && bayGio - lanQuaTaiCuoi < 60_000)
}

/** Trả một chỗ: trao thẳng cho người chờ còn hạn; người đã chờ quá hạn (hẹn giờ chưa kịp chạy vì CPU bị bóp) ⇒ từ chối. */
function traCho(): void {
    if (dangGoi > toiDaDongThoi()) { dangGoi--; return }   // trần vừa bị hạ ⇒ thu chỗ lại
    while (hangCho.length) {
        const nguoi = hangCho.shift()!
        if (nguoi.hen) clearTimeout(nguoi.hen)
        if (Date.now() - nguoi.tu > choToiDaMs()) {
            tuChoiLau++
            nguoi.tuChoi(loiQuaTai(`chờ quá ${Math.round(choToiDaMs() / 1000)}s`))
            continue
        }
        nguoi.giai()   // giữ nguyên dangGoi cho người được trao
        return
    }
    dangGoi--
}

/** Chạy một lời gọi proxy khi tới lượt. `viec` phải gồm cả việc đọc hết thân phản hồi. */
export async function goiQuaProxy<T>(viec: () => Promise<T>): Promise<T> {
    if (dangGoi < toiDaDongThoi()) {
        dangGoi++
    } else {
        if (hangCho.length >= hangChoToiDa()) {
            tuChoiDay++
            throw loiQuaTai(`hàng chờ đã ${hangCho.length} lời gọi, đang gọi ${dangGoi}/${toiDaDongThoi()}`)
        }
        const tu = Date.now()
        daPhaiCho++
        await new Promise<void>((giai, tuChoi) => {
            const nguoi: NguoiCho = { giai, tuChoi, tu }
            nguoi.hen = setTimeout(() => {
                const i = hangCho.indexOf(nguoi)
                if (i < 0) return
                hangCho.splice(i, 1)
                tuChoiLau++
                tuChoi(loiQuaTai(`chờ quá ${Math.round(choToiDaMs() / 1000)}s`))
            }, choToiDaMs())
            hangCho.push(nguoi)
            if (hangCho.length >= 20 && tu - lanBaoHangCho > 60_000) {
                lanBaoHangCho = tu
                console.warn(`[Proxy] hàng chờ ${hangCho.length} lời gọi (đang gọi ${dangGoi}/${toiDaDongThoi()}) — đợt dồn, gọi Tino từ từ cho khỏi bị chặn`)
            }
        })
        choLauNhatMs = Math.max(choLauNhatMs, Date.now() - tu)
        // Được trao chỗ: người trả chỗ giữ nguyên dangGoi cho mình (xem traCho).
    }
    let henTreo: ReturnType<typeof setTimeout> | undefined
    try {
        if (proxyCircuitOpen()) throw proxyCircuitError()
        daGoi++
        return await Promise.race([
            viec(),
            new Promise<never>((_, tuChoi) => {
                henTreo = setTimeout(() => {
                    soLanTreo++
                    console.warn(`[Proxy] lời gọi giữ chỗ quá ${Math.round(treoToiDaMs() / 1000)}s — coi là TREO, trả chỗ (lần thứ ${soLanTreo})`)
                    tuChoi(new Error(`Lời gọi proxy treo quá ${Math.round(treoToiDaMs() / 1000)}s — bỏ, không rõ đã tới sàn chưa`))
                }, treoToiDaMs())
            }),
        ])
    } finally {
        if (henTreo) clearTimeout(henTreo)
        traCho()
    }
}

/** Đọc HẾT thân rồi dựng lại Response y hệt (byte nguyên vẹn, giữ status/headers) — để kết nối tới Tino
 *  rảnh ngay trong lúc còn giữ chỗ, và hẹn giờ của lời gọi phủ cả phần thân. */
export async function docHetPhanHoi(res: Response): Promise<Response> {
    return dungPhanHoi(await res.arrayBuffer(), res)
}

/** `than` = thân đã đọc hết của `res`. */
export function dungPhanHoi(than: ArrayBuffer, res: Response): Response {
    const khongThan = res.status === 204 || res.status === 205 || res.status === 304
    return new Response(khongThan ? null : than, { status: res.status, statusText: res.statusText, headers: res.headers })
}

export function thongKeHangChoProxy() {
    return {
        toiDa: toiDaDongThoi(), dangGoi, dangCho: hangCho.length, daGoi, daPhaiCho, choLauNhatMs,
        hangChoToiDa: hangChoToiDa(), choToiDaMs: choToiDaMs(), treoToiDaMs: treoToiDaMs(), tuChoiDay, tuChoiLau, soLanTreo,
    }
}
