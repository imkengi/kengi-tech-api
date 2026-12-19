/**
 * LỊCH MỘT LƯỢT NỀN MỖI ĐÊM, CHỊU ĐƯỢC LƯỢT KẸT (18/12/2026) — dùng cho lượt tự xuất HĐĐT 20:30 (cron/einvoiceQueue.ts).
 *
 * Vì sao có tệp này: bản cũ giữ một cờ `running` không có hạn. Lượt dừng giữa chừng mà KHÔNG BAO GIỜ kết thúc (một promise không
 * xong) thì cờ còn nguyên; tối hôm sau cùng máy đó tới giờ ⇒ đánh dấu «đêm nay đã chạy» rồi thoát vì `running`, KHÔNG một dòng
 * log. Giữa 12/2026 đã mất trọn một đêm hoá đơn kiểu này; soi lại log còn thấy một lượt kẹt nữa, lần đó máy bị thay trước giờ
 * chạy kế nên không ai biết.
 *
 * Luật:
 *  1. Lượt đang chạy ghi bước đang làm và lần cuối có tiến triển (TheoDoiLuot). Nhịp nào gặp lượt đang chạy cũng GHI LOG bước đó.
 *  2. Không tiến triển quá `ketMs`, hoặc cả lượt quá `toiDaMs` ⇒ log cảnh báo kèm bước đang kẹt rồi GỠ. Lượt cũ có tỉnh lại thì
 *     thấy `daGo` mà tự dừng, và không được đụng trạng thái của lượt mới.
 *  3. Chỉ đánh dấu «đêm nay đã chạy» khi lượt THẬT SỰ bắt đầu; tới giờ mà lượt trước còn chạy thì nhịp sau xét lại.
 *  4. Cửa hàng chưa xong (lỗi, kẹt, dừng sớm) được chạy lại NGAY TRONG ĐÊM — riêng cửa hàng đó, giãn dần, có trần số lần. Lượt
 *     chạy lại nhận sổ `hongDemNay` (việc đã hỏng ở lượt trước trong đêm) để bỏ qua chúng: vài phiếu hỏng riêng nằm đầu hàng
 *     không được làm lượt nào cũng dừng ở đó, phiếu sau không bao giờ tới lượt.
 *
 * Lịch này sống trong MỘT tiến trình: hai máy Cloud Run cùng lúc vẫn có thể cùng chạy (đường xuất chống trùng theo Fkey).
 * Không đọc CSDL, đồng hồ truyền vào được: scripts/check-luot-dem-ket.ts lái bằng đồng hồ giả.
 */
import { coHan } from './coHan'
import { moTaLoi } from './gomLoi'
import { ghiViecNen } from './viecNen'

const PHUT = 60_000
/** Lượt không đổi bước lâu chừng này là kẹt. Phải dài hơn mọi hạn bên trong lượt (einvoiceQueue › HAN_LUOT_DEM). */
export const KET_MS = 30 * PHUT
const phut = (ms: number) => Math.round(ms / PHUT)

/** Một phiếu đang làm trong lượt. Phiếu bị bỏ vì quá hạn mà còn chạy ngầm thì `buoc` của nó không ghi đè bước của phiếu sau. */
export interface PhieuDangLam {
    /** Gọi trước mỗi bước chờ. */
    buoc(ten: string): void
    /** Còn được làm tiếp không (phiếu chưa bị bỏ, lượt chưa bị gỡ). */
    conCan(): boolean
    /** Bỏ phiếu: từ đây mọi thứ nó làm ngầm không tính vào lượt. */
    bo(): void
    /** Xong phiếu (hoặc đã bỏ) — lượt chuyển sang «giữa hai phiếu». */
    dong(): void
}

/** Sổ theo dõi MỘT lượt: đang ở cửa hàng nào, phiếu nào, bước nào, từ bao giờ. */
export class TheoDoiLuot {
    cuaHang = ''
    phieu = ''
    buoc = 'bắt đầu'
    readonly batDau: number
    buocTu: number
    /** Lần cuối có tiến triển (đổi bước, hoặc bước dài báo còn tiến). Mọi bước đều có hạn nên lâu hơn hạn dài nhất là KẸT. */
    tienTrienLuc: number
    daXuat = 0
    daHong = 0
    /** Lý do lượt bị gỡ vì kẹt; null = đang hợp lệ. */
    lyDoGo: string | null = null
    /** Cửa hàng chưa xong của lượt — null khi chưa đọc được danh sách. */
    conNo: Map<string, { ch: CuaHangDem; lyDo: string }> | null = null
    private readonly tong = new Map<string, { ms: number; lan: number }>()
    private cuaPhieu: { buoc: string; ms: number }[] = []

    constructor(readonly so: number, readonly ngay: string, readonly dongHo: () => number = Date.now) {
        this.batDau = this.buocTu = this.tienTrienLuc = dongHo()
    }

    get daGo(): boolean { return this.lyDoGo !== null }

    /** Sang bước mới (chốt thời gian bước cũ). */
    sang(buoc: string): void {
        const nay = this.dongHo()
        const ms = Math.max(0, nay - this.buocTu)
        const t = this.tong.get(this.buoc)
        if (t) { t.ms += ms; t.lan++ } else this.tong.set(this.buoc, { ms, lan: 1 })
        this.cuaPhieu.push({ buoc: this.buoc, ms })
        this.buoc = buoc
        this.buocTu = this.tienTrienLuc = nay
    }

    /** Một bước chờ có hạn. Quá hạn ⇒ ném LoiQuaHan mang tên bước. Bước dài mà vẫn tiến thì gọi `nhipTho` (xem coHan › gia hạn). */
    lam<T>(buoc: string, hanMs: number, viec: (nhipTho: () => void) => Promise<T>, o: { anHanMs?: number } = {}): Promise<T> {
        this.sang(buoc)
        return coHan(`bước «${buoc}»`, hanMs, (_tinHieu, giaHan) =>
            viec(() => { if (giaHan()) this.tienTrienLuc = this.dongHo() }), o)
    }

    moCuaHang(ten: string): void {
        this.cuaHang = ten
        this.phieu = ''
        this.sang('mở cửa hàng')
        this.tong.clear()
        this.daXuat = this.daHong = 0
    }

    moPhieu(ma: string): PhieuDangLam {
        let con = true
        this.sang('mở phiếu')
        this.phieu = ma
        this.cuaPhieu = []
        return {
            buoc: ten => { if (con) this.sang(ten) },
            conCan: () => con && !this.daGo,
            bo: () => { con = false },
            dong: () => {
                con = false
                this.sang('giữa hai phiếu')
                this.phieu = ''
            },
        }
    }

    /** Phiếu hiện tại mất thời gian ở đâu, lâu trước, kể cả bước đang đứng — «gọi nhà cung cấp 80s, đọc phiếu 12s». */
    moTaPhieu(): string {
        return [...this.cuaPhieu, { buoc: this.buoc, ms: this.dongHo() - this.buocTu }]
            .filter(b => b.ms >= 1000).sort((a, b) => b.ms - a.ms).slice(0, 5)
            .map(b => `${b.buoc} ${Math.round(b.ms / 1000)}s`).join(', ') || 'mọi bước đều dưới 1 giây'
    }

    /** Thời gian cộng dồn theo bước của cửa hàng hiện tại, lâu trước — để lần sau biết lượt chậm/kẹt ở đâu. */
    tongTheoBuoc(): string {
        return [...this.tong.entries()].filter(([, t]) => t.ms >= 1000).sort((a, b) => b[1].ms - a[1].ms).slice(0, 6)
            .map(([b, t]) => `${b} ${Math.round(t.ms / 1000)}s/${t.lan} lần`).join(', ')
    }

    moTa(): string {
        return `${this.cuaHang || '(chưa tới cửa hàng nào)'}${this.phieu ? ` · phiếu ${this.phieu}` : ''} · bước «${this.buoc}» `
            + `${Math.round((this.dongHo() - this.buocTu) / 1000)}s · đã xuất ${this.daXuat}, hỏng ${this.daHong}`
    }
}

export interface CuaHangDem { schema: string; name: string }

export interface KetQuaCuaHang {
    /** Lý do cửa hàng này chưa xong ⇒ chạy lại trong đêm. */
    chayLai?: string | null
    /** Cửa hàng không có việc (chưa cấu hình…) — chỉ để đếm ở dòng tổng của lượt. */
    ghiChu?: string
}

export interface CauHinhLichDem {
    /** Tiền tố log, vd «[EInvoiceQueue]». */
    ten: string
    docCuaHang(): Promise<CuaHangDem[]>
    /** `hongDemNay`: sổ của cửa hàng trong ĐÚNG đêm đó, còn nguyên giữa các lượt chạy lại, đêm sau là sổ mới. */
    chay(ch: CuaHangDem, luot: TheoDoiLuot, hongDemNay: Set<string>): Promise<KetQuaCuaHang>
    /** Đang trong khung được chạy của đêm (khung không vắt qua 0h UTC). */
    denGio(nay: Date): boolean
    /** Lỗi nghĩa là «cửa hàng này không dùng tính năng» — ghi một dòng rồi thôi, không chạy lại. */
    loiBoQua?(e: unknown): boolean
    /** Hết số lần chạy lại trong đêm mà cửa hàng vẫn chưa xong. */
    khiHetLan?(ch: CuaHangDem, lyDo: string, soLan: number): Promise<void>
    dongHo?: () => number
    hanDocCuaHangMs?: number
    anHanMs?: number
    ketMs?: number
    toiDaMs?: number
    soLanChayLai?: number
    gianChayLaiMs?: number
}

export type KetQuaNhip = 'chua-toi-gio' | 'bat-dau' | 'chay-lai' | 'cho-chay-lai' | 'da-chay' | 'dang-chay'

export function taoLichDem(c: CauHinhLichDem) {
    const dongHo = c.dongHo ?? Date.now
    const ketMs = c.ketMs ?? KET_MS
    const toiDaMs = c.toiDaMs ?? 6 * 60 * PHUT
    const soLanChayLai = c.soLanChayLai ?? 3
    const gianMs = c.gianChayLaiMs ?? 30 * PHUT

    let dangChay: TheoDoiLuot | null = null
    let nhipTruoc = { tienTrienLuc: -1, soNhipIm: 0 }
    let ngayDaChay = ''        // YYYY-MM-DD UTC của lượt đủ gần nhất ĐÃ BẮT ĐẦU
    let soLuot = 0
    let no: { ngay: string; ds: Map<string, { ch: CuaHangDem; lyDo: string }>; tu: number; lan: number } | null = null
    let hongDem = { ngay: '', theo: new Map<string, Set<string>>() }

    function soHongDemNay(ngay: string, schema: string): Set<string> {
        if (hongDem.ngay !== ngay) hongDem = { ngay, theo: new Map() }
        let so = hongDem.theo.get(schema)
        if (!so) hongDem.theo.set(schema, so = new Set())
        return so
    }

    /** Ghi nợ các cửa hàng chưa xong để chạy lại trong đêm. `gian` = 0: đã chờ đủ rồi (lượt kẹt) ⇒ chạy lại ngay nhịp này. */
    function ghiNo(ngay: string, ds: Map<string, { ch: CuaHangDem; lyDo: string }>, gian: number): void {
        if (!ds.size) return
        const lan = (no && no.ngay === ngay ? no.lan : 0) + 1
        const ke = [...ds.values()].map(x => `${x.ch.name} (${x.lyDo})`).join('; ')
        if (lan > soLanChayLai) {
            no = { ngay, ds: new Map(), tu: Infinity, lan }
            console.error(`${c.ten} ⛔ đêm ${ngay}: đã chạy lại ${soLanChayLai} lần vẫn chưa xong — ${ke}. Bỏ tới đêm sau.`)
            for (const { ch, lyDo } of ds.values()) {
                Promise.resolve().then(() => c.khiHetLan?.(ch, lyDo, soLanChayLai)).catch(e => console.warn(`${c.ten} ${ch.name}: báo lượt chưa xong hỏng — ${moTaLoi(e)}`))
            }
            return
        }
        no = { ngay, ds, tu: dongHo() + gian, lan }
        console.warn(`${c.ten} đêm ${ngay}: chưa xong ${ke} — chạy lại lần ${lan}/${soLanChayLai}${gian ? ` sau ${phut(gian)} phút` : ' ngay'}`)
    }

    /** Gỡ lượt kẹt: lượt đó mất hiệu lực, cửa hàng nó chưa làm xong được ghi nợ. */
    function go(luot: TheoDoiLuot, lyDo: string): void {
        luot.lyDoGo = lyDo
        dangChay = null
        if (!luot.conNo) { ngayDaChay = ''; return }     // kẹt trước khi có danh sách cửa hàng ⇒ chạy lại từ đầu
        ghiNo(luot.ngay, new Map(luot.conNo), 0)         // bản SAO: lượt cũ tỉnh lại còn ghi vào danh sách của nó
    }

    async function chayLuot(luot: TheoDoiLuot, chi: CuaHangDem[] | null): Promise<void> {
        let ds: CuaHangDem[]
        try {
            ds = chi ?? await luot.lam('đọc danh sách cửa hàng', c.hanDocCuaHangMs ?? 5 * PHUT, () => c.docCuaHang(), { anHanMs: c.anHanMs })
        } catch (e) {
            /* 27/08/2026 20:39: P1001 (không với tới Cloud SQL — giờ này nhiều cron dồn cùng lúc) làm đọc danh sách ném lỗi ⇒ cả
             * đêm không xuất hoá đơn nào vì «đã chạy» được đánh dấu TRƯỚC. Trả lại cờ để nhịp sau thử lại. */
            console.error(`${c.ten} Fatal:`, moTaLoi(e))
            if (dangChay === luot) { dangChay = null; ngayDaChay = '' }
            return
        }
        const conNo = luot.conNo = new Map(ds.map(ch => [ch.schema, { ch, lyDo: 'chưa tới lượt' }]))
        const ghiChu: string[] = []
        for (const ch of ds) {
            if (luot.daGo) break
            luot.moCuaHang(ch.name)
            conNo.set(ch.schema, { ch, lyDo: 'đang làm dở' })
            try {
                const kq = await c.chay(ch, luot, soHongDemNay(luot.ngay, ch.schema))
                if (kq.ghiChu) ghiChu.push(`${ch.name}: ${kq.ghiChu}`)
                if (kq.chayLai) conNo.set(ch.schema, { ch, lyDo: kq.chayLai })
                else conNo.delete(ch.schema)
            } catch (e) {
                const loi = moTaLoi(e)
                if (c.loiBoQua?.(e)) {
                    conNo.delete(ch.schema)
                    ghiChu.push(`${ch.name}: bỏ qua (${loi.slice(0, 120)})`)
                } else {
                    conNo.set(ch.schema, { ch, lyDo: loi.slice(0, 200) })
                    console.error(`${c.ten} Lỗi store ${ch.name}:`, loi)
                }
            }
        }
        if (luot.daGo) {
            console.warn(`${c.ten} lượt #${luot.so} tỉnh lại sau khi đã bị gỡ (${luot.lyDoGo}) — dừng, để lượt mới làm tiếp`)
            return
        }
        dangChay = null
        console.log(`${c.ten} lượt #${luot.so} (đêm ${luot.ngay}) xong: ${ds.length - conNo.size}/${ds.length} cửa hàng · `
            + `${Math.round((dongHo() - luot.batDau) / 1000)}s${ghiChu.length ? ` | ${ghiChu.join('; ')}` : ''}`)
        if (conNo.size) ghiNo(luot.ngay, conNo, gianMs * ((no && no.ngay === luot.ngay ? no.lan : 0) + 1))
    }

    function batDau(ngay: string, chi: CuaHangDem[] | null): void {
        const luot = new TheoDoiLuot(++soLuot, ngay, dongHo)
        dangChay = luot
        console.log(`${c.ten} lượt #${luot.so} (đêm ${ngay}) bắt đầu${chi ? ` — chạy lại: ${chi.map(x => x.name).join(', ')}` : ''}`)
        ghiViecNen(c.ten, () => chayLuot(luot, chi), { khongCat: true }).catch(e => {
            // chayLuot tự bắt hết; tới được đây là lỗi lập trình — vẫn không được để cờ kẹt lại
            console.error(`${c.ten} Fatal:`, moTaLoi(e))
            if (dangChay === luot) dangChay = null
        })
    }

    /** Một nhịp của lịch (cron gọi mỗi 10 phút). Không ném. */
    function nhip(): KetQuaNhip {
        const nay = dongHo()
        const ngay = new Date(nay).toISOString().slice(0, 10)
        const toiGio = c.denGio(new Date(nay))
        if (dangChay) {
            const im = nay - dangChay.tienTrienLuc, tong = nay - dangChay.batDau
            /* Đòi thêm HAI nhịp liền không tiến: máy không được cấp CPU (Cloud Run) rồi tỉnh thì đồng hồ nhảy một phát qua cả
             * ngưỡng, lượt chưa kịp chạy tiếp mà đã gỡ là gỡ oan. */
            const soNhipIm = nhipTruoc.tienTrienLuc === dangChay.tienTrienLuc ? nhipTruoc.soNhipIm + 1 : 0
            nhipTruoc = { tienTrienLuc: dangChay.tienTrienLuc, soNhipIm }
            const ket = im >= ketMs && soNhipIm >= 2 ? `đứng yên ${phut(im)} phút ở bước «${dangChay.buoc}»`
                : tong >= toiDaMs ? `chạy quá lâu, ${phut(tong)} phút` : null
            if (!ket) {
                console.log(`${c.ten} lượt #${dangChay.so} (đêm ${dangChay.ngay}) đang chạy ${phut(tong)} phút — ${dangChay.moTa()}`
                    + (toiGio && ngayDaChay !== ngay ? ` — ĐÃ TỚI GIỜ lượt đêm ${ngay}, chờ lượt này xong rồi chạy` : ''))
                return 'dang-chay'
            }
            console.warn(`${c.ten} ⚠ lượt #${dangChay.so} (đêm ${dangChay.ngay}) KẸT: ${ket} — ${dangChay.moTa()} — GỠ để lượt sau chạy được`)
            go(dangChay, ket)
        }
        if (!toiGio) return 'chua-toi-gio'
        if (ngayDaChay !== ngay) {
            no = null              // lượt đủ của đêm mới gồm mọi cửa hàng, kể cả cửa hàng đêm trước còn nợ
            ngayDaChay = ngay
            batDau(ngay, null)
            return 'bat-dau'
        }
        if (!no || no.ngay !== ngay || !no.ds.size) return 'da-chay'
        if (dongHo() < no.tu) return 'cho-chay-lai'      // đọc lại đồng hồ: `no.tu` có thể vừa ghi ở ngay trên (gỡ lượt kẹt)
        const ds = [...no.ds.values()].map(x => x.ch)
        no.ds = new Map()          // giữ `lan` để đếm; nợ mới (nếu có) do lượt chạy lại ghi
        batDau(ngay, ds)
        return 'chay-lai'
    }

    return {
        nhip,
        /** Cho bộ soát. */
        luotDangChay: () => dangChay,
    }
}
