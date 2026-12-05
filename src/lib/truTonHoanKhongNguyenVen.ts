/**
 * TRỪ LẠI TỒN BÁN ĐƯỢC ĐÃ CỘNG NHẦM CHO HÀNG HOÀN KHÔNG NGUYÊN VẸN (05/12/2026) — LUẬT THUẦN.
 * Dịch vụ: services/truTonHoanKhongNguyenVen.ts. Bộ kiểm: scripts/check-tru-ton-hoan-hong.ts.
 *
 * Bệnh: trước BE f100191 (05/12/2026), vụ trả sàn sang 'refunded' lúc đơn còn trong bảng ⇒ returnSync gọi thẳng
 * reverseOnlineOrderEffects ⇒ cộng tồn bán được NGAY theo dòng hàng (thẻ kho LY_DO_HOAN_KHO, ref ONLINE-<mã>), không xét
 * trạm quay đã ghi hàng về ra sao. Hàng về vỡ / đã dùng / hư vỏ… vẫn nằm trong tồn bán được ⇒ đẩy tồn lên sàn, bán vượt.
 *
 * Sửa: trừ lại ĐÚNG phần đã cộng, một thẻ kho xuất mỗi (đơn, mặt hàng), lý do LY_DO_TRU_LAI_HOAN, cùng ref ONLINE-<mã> với
 * thẻ cộng — thẻ kho của đơn tự cân. KHÔNG đưa vào Kho Hư Hỏng: luật chủ shop 09/10/2026, hàng hoàn không nguyên vẹn chỉ vào
 * kho hư khi khiếu nại THẮNG; lib/hangHoanHu thấy thẻ trừ lại của đơn thì coi món đã ra khỏi tồn bán được (nhập kho hư
 * 'ngoai') nên lúc thắng không trừ tồn bán được lần hai.
 *
 * Phần CÒN PHẢI TRỪ của một mặt hàng = min(Σ thẻ cộng, số món đó trên phiếu trả) − Σ thẻ trừ lại đã có − phần đã trừ tồn bán
 * được lúc vào kho hư (món mang "(trừ tồn bán được)" trên dòng [Vào kho hư hỏng]). Phần cộng VƯỢT số món trên phiếu trả (đường
 * cũ cộng cả đơn) là hàng KHÔNG về — chỉ báo, không trừ ở đây.
 */
import { DAU_VAO_KHO_HU, lanNhanCuoi } from './nhanHangHoan'

/** Bút toán ghi lại giá vốn cho phần đã trừ (Nợ 632 / Có 156) — ref `GVHONG-ONLINE-<mã>`, unique ⇒ chạy lại vô hại.
 *  KHÔNG mở đầu bằng 'COGS-' để DELETE /api/tax/auto-journal (dọn theo tiền tố bút toán tự sinh) không quét nhầm. */
export const TIEN_TO_GIA_VON_HONG = 'GVHONG-'

/** Dòng "[Nhận hàng hoàn] 17:55 10/10/2026 — …" ⇒ mốc giờ VN (trạm quay ghi bằng toLocaleString vi-VN). Không đọc ra ⇒ null. */
export function mocGioVN(s: string | null | undefined): Date | null {
    const t = String(s || '')
    const g = /(\d{1,2}):(\d{2})/.exec(t)
    const n = /(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(t)
    if (!g || !n) return null
    const d = new Date(Date.UTC(Number(n[3]), Number(n[2]) - 1, Number(n[1]), Number(g[1]) - 7, Number(g[2])))
    return Number.isFinite(d.getTime()) ? d : null
}

export interface DongNhanHang { dong: string; luc: string; moc: string | null; tinhTrang: string; nguyenVen: boolean }

/** MỌI lần trạm quay ghi nhận (không chỉ lần cuối) trên các ghi chú — để người duyệt thấy đủ, kể cả quét hai lần. */
export function cacLanNhan(ghiChu: Array<string | null | undefined>): DongNhanHang[] {
    const ra: DongNhanHang[] = []
    for (const n of ghiChu) {
        for (const d of String(n || '').split(/\r?\n/).map(x => x.trim()).filter(x => x.startsWith('[Nhận hàng hoàn]'))) {
            const l = lanNhanCuoi(d)
            if (!l) continue
            ra.push({ dong: d, luc: l.luc, moc: mocGioVN(l.luc)?.toISOString() ?? null, tinhTrang: l.tinhTrang, nguyenVen: l.nguyenVen })
        }
    }
    return ra
}

export interface DocKhoHu {
    /** có dòng [Vào kho hư hỏng] */
    coDong: boolean
    /** còn dấu tạm "(đang chuyển…" — lượt chuyển kho hư gãy giữa chừng */
    dangDo: boolean
    /** mã → số đã TRỪ tồn bán được lúc vào kho hư (món mang "(trừ tồn bán được)") */
    tuKho: Map<string, number>
    /** có món "(trừ tồn bán được)" mà không đọc ra số × mã */
    khongRo: boolean
    dong: string[]
}

/**
 * Đọc dòng lib/hangHoanHu ghi khi đưa hàng hoàn vào Kho Hư Hỏng:
 *   "[Vào kho hư hỏng] 09:15 03/11/2026 — 1×MA-01 (trừ tồn bán được), 2×MA-02 — khiếu nại thắng"
 *   "[Vào kho hư hỏng] 09:15 03/11/2026 — 1×MA-01 → Kho Hư Hỏng ME-01 (kho mẹ) — khiếu nại thắng (TikTok)"
 * Món KHÔNG mang "(trừ tồn bán được)" là nguồn 'ngoai' — tồn bán được của cửa hàng này chưa bị trừ.
 */
export function docKhoHu(ghiChu: Array<string | null | undefined>): DocKhoHu {
    const kq: DocKhoHu = { coDong: false, dangDo: false, tuKho: new Map(), khongRo: false, dong: [] }
    for (const n of ghiChu) {
        for (const d of String(n || '').split(/\r?\n/).map(x => x.trim())) {
            if (!d.startsWith(DAU_VAO_KHO_HU)) continue
            kq.coDong = true
            kq.dong.push(d)
            const than = d.slice(DAU_VAO_KHO_HU.length).trim()
            if (/^\(đang chuyển/.test(than)) { kq.dangDo = true; continue }
            const mon = (than.split(' — ')[1] || '').split(' → ')[0]
            for (const m of mon.split(', ')) {
                const k = /^(\d+)×(.+?)( \(trừ tồn bán được\))?$/.exec(m.trim())
                if (!k) { if (m.includes('trừ tồn bán được')) kq.khongRo = true; continue }
                if (k[3]) kq.tuKho.set(k[2].trim(), (kq.tuKho.get(k[2].trim()) || 0) + Number(k[1]))
            }
        }
    }
    return kq
}

export interface DauVaoDong {
    /** Σ thẻ cộng LY_DO_HOAN_KHO của đơn cho mặt hàng */
    cong: number
    /** Σ |thẻ trừ lại LY_DO_TRU_LAI_HOAN| đã có */
    daTruLai: number
    /** phần đã trừ tồn bán được lúc vào kho hư */
    daTruKhoHu: number
    /** số món này trên (các) phiếu trả; null = món không có trên phiếu trả */
    slTra: number | null
}

/** Phần còn phải trừ của MỘT mặt hàng, và phần cộng vượt số món trên phiếu trả (chỉ báo). */
export function phanConPhaiTru(d: DauVaoDong): { seTru: number; congVuotPhieuTra: number } {
    const cong = Math.max(0, Math.round(d.cong))
    if (d.slTra == null) return { seTru: 0, congVuotPhieuTra: cong }
    const phanHong = Math.min(cong, Math.max(0, Math.round(d.slTra)))
    return {
        seTru: Math.max(0, phanHong - Math.max(0, Math.round(d.daTruLai)) - Math.max(0, Math.round(d.daTruKhoHu))),
        congVuotPhieuTra: Math.max(0, cong - phanHong),
    }
}

export interface DauVaoVu {
    dungKhoMe: boolean
    /** mọi phiếu trả của đơn (cùng sàn) */
    trangThaiTra: string[]
    /** từng ghi chú (phiếu trả + ghi chú nội bộ đơn): lần nhận cuối có nguyên vẹn không (null = chưa có dòng nhận) */
    nguyenVenTheoPhieu: Array<boolean | null>
    khoHu: Pick<DocKhoHu, 'dangDo' | 'khongRo'>
    /** mã phiếu trả đã có thẻ kho theo CHÍNH mã phiếu (nhập lại / huỷ hàng trả / duyệt trả) */
    theTheoPhieuTra: string[]
    /** kiểm kê / điều chỉnh tồn các mặt hàng của vụ SAU lúc cộng */
    chinhSauDo: string[]
    /** dòng còn phần phải trừ mà không trừ được (hàng đã xoá / đã gộp / không có trên phiếu trả) */
    dongBoQua: string[]
    /** Σ phần còn phải trừ của các dòng */
    tongSeTru: number
}

export type HanhDongTru = 'tru' | 'bo-qua' | 'xong'

/** Quyết định cả vụ. Thà bỏ qua để người xem còn hơn trừ sai — mọi nhánh bỏ qua đều nói lý do. */
export function quyetDinhVu(v: DauVaoVu): { hanhDong: HanhDongTru; lyDo: string } {
    const bo = (lyDo: string) => ({ hanhDong: 'bo-qua' as const, lyDo })
    if (v.dungKhoMe) return bo('cửa hàng đang mượn tồn kho mẹ (khoMeMa) — phần cộng lúc hoàn nằm cả ở kho mẹ, xem tay')
    if (!v.trangThaiTra.includes('refunded')) return bo(`vụ trả chưa hoàn tiền (${[...new Set(v.trangThaiTra)].join(', ') || 'không phiếu'}) — ngoài phạm vi đợt này`)
    if (v.khoHu.dangDo) return bo('đang chuyển Kho Hư Hỏng dở (còn dấu "đang chuyển") — xem tay')
    if (v.khoHu.khongRo) return bo('dòng [Vào kho hư hỏng] có món đã trừ tồn bán được mà không đọc ra mã — xem tay')
    const coNhan = v.nguyenVenTheoPhieu.filter(x => x !== null)
    if (coNhan.some(x => x === true) && coNhan.some(x => x === false)) return bo('nhiều phiếu trả, trạm quay ghi tình trạng khác nhau — xem tay')
    if (v.theTheoPhieuTra.length) return bo(`đã có thẻ kho theo mã phiếu trả ${v.theTheoPhieuTra.join(', ')} (nhập lại / huỷ hàng trả tay) — xem tay`)
    if (v.chinhSauDo.length) return bo(`đã kiểm kê / điều chỉnh tồn sau lúc cộng (${v.chinhSauDo.slice(0, 3).join('; ')}) — có thể đã chỉnh rồi, xem tay`)
    if (v.dongBoQua.length) return bo(`${v.dongBoQua.join('; ')} — xem tay`)
    if (v.tongSeTru <= 0) return { hanhDong: 'xong', lyDo: 'không còn phần nào phải trừ (đã trừ lại / đã trừ lúc vào kho hư)' }
    return { hanhDong: 'tru', lyDo: 'hàng về KHÔNG nguyên vẹn mà tồn bán được đã cộng lúc sàn hoàn tiền' }
}

/**
 * Giá vốn ghi lại (Nợ 632 / Có 156) cho phần đã trừ: lấy đúng số đã đảo REV-COGS-ONLINE-<mã> lúc hoàn, chia theo phần đã
 * trừ / phần đã cộng, trọng số = số lượng × giá vốn hiện tại (món giá vốn 0 thì COGS- lúc bán cũng 0 cho món đó); mọi món
 * đều không có giá vốn thì chia theo số lượng. Đơn chưa từng đảo giá vốn (không có REV-COGS-) ⇒ 0: giá vốn vẫn nằm ở 632,
 * không có gì để ghi lại.
 */
export function giaVonGhiLai(o: {
    revCogs: number | null | undefined
    daTru: Array<{ sl: number; giaVon: number | null | undefined }>
    daCong: Array<{ sl: number; giaVon: number | null | undefined }>
}): number {
    const rev = Number(o.revCogs) || 0
    if (rev <= 0) return 0
    const w = (ds: typeof o.daCong, theoGia: boolean) => ds.reduce((s, d) => s + Math.max(0, d.sl) * (theoGia ? Math.max(0, Number(d.giaVon) || 0) : 1), 0)
    const theoGia = w(o.daCong, true) > 0
    const mau = w(o.daCong, theoGia)
    if (mau <= 0) return 0
    const tiLe = Math.min(1, w(o.daTru, theoGia) / mau)
    // Trừ đủ ⇒ ghi lại ĐÚNG số đã đảo (kể cả phần lẻ) để 156/632 về như trước lúc hoàn
    return tiLe >= 1 ? rev : Math.round(rev * tiLe)
}
