/**
 * Điền «NCC đề xuất số lượng» tab tồn kho dự kiến của tệp Shopee MII — lệnh /tonkho trong nhóm Zalo (16/12/2026).
 * Lõi thuần + luật ở lib/tonKhoMii.ts. Ở đây: tải tệp (Drive, quyền Drive của cửa hàng — y lượt đọc đơn MII), đọc hàng +
 * ánh xạ tay cửa hàng bán, đọc tồn ở KHO GIỮ TỒN (CHỈ ĐỌC), rồi ghi ô bằng Google Sheets API cùng quyền Drive đó.
 *
 * KHÔNG ghi gì vào CSDL Kengi (khoá API chỉ-đọc được gọi tuyến này — check-ton-kho-mii soát bằng prisma giả: ghi là nổ).
 * Trước khi ghi ĐỌC LẠI cột mã của khối qua Sheets: tệp vừa bị chèn/xoá dòng thì dừng, không ghi nhầm dòng.
 */
import * as M from '../lib/miiShopee'
import * as T from '../lib/tonKhoMii'
import { taiTepMii, LoiTepMii, type TepMii } from './miiShopee'

type SP = any

export class LoiTonMii extends Error {
    constructor(message: string, public ma: string, public chiTiet: string | null = null) { super(message) }
}

export interface SheetsMii {
    /** tên các tab theo thứ tự */
    dsTab(token: string, maTep: string, ai: string): Promise<string[]>
    /** giá trị THÔ (UNFORMATTED_VALUE) của từng vùng, mỗi vùng là mảng dòng */
    docVung(token: string, maTep: string, vung: string[], ai: string): Promise<unknown[][][]>
    /** ghi số (RAW) vào từng ô; trả số ô Google báo đã ghi */
    ghiO(token: string, maTep: string, o: { vung: string; giaTri: number }[], ai: string): Promise<number>
}

export interface PhuThuocTonMii {
    taiTep: (sp: SP, maTep: string) => Promise<TepMii>
    layToken: (sp: SP) => Promise<{ token: string; email?: string | null }>
    /** prisma CHỈ ĐỌC của cửa hàng mã `ma` (đang hoạt động); không có ⇒ null */
    moKhoTon: (ma: string) => Promise<SP | null>
    sheets: SheetsMii
}

const COT_HANG = { id: true, sku: true, name: true, bundleId: true, mergedIntoId: true, mergedRate: true, productType: true, stock: true } as const

export async function dienTonKhoMii(sp: SP, maCuaHang: string, o: { chayThu?: boolean; bayGio?: Date } = {}, phu: PhuThuocTonMii = PHU_THUOC_THAT): Promise<T.KetQuaDien> {
    const bayGio = o.bayGio || new Date()
    const chayThu = !!o.chayThu
    try {
        const kenh = await sp.onlineChannel.findFirst({
            where: { platform: M.NEN_TANG_MII }, orderBy: { createdAt: 'asc' },
            select: { id: true, shopId: true, shopUrl: true },
        })
        if (!kenh) throw new LoiTonMii('cửa hàng chưa nối tệp Shopee MII', 'chua-noi')
        const maTep = kenh.shopId || M.maTepTuLink(kenh.shopUrl)
        if (!maTep) throw new LoiTonMii('kênh Shopee MII chưa có link tệp Google Sheet', 'thieu-link')

        const tep = await phu.taiTep(sp, maTep)
        const tab = T.timTabTon(tep.bang)
        if (!tab) throw new LoiTonMii(`không thấy tab có đủ cột ${T.BAT_BUOC_TON.map(c => `«${c}»`).join(', ')}`, 'thieu-tab')
        const khoi = T.khoiMoiNhat(tab)
        if (!khoi) throw new LoiTonMii(`tab «${tab.ten}» chưa có dòng hàng nào`, 'tab-rong')
        if (khoi.dong.length > T.TOI_DA_DONG_KHOI) {
            throw new LoiTonMii(`khối mới nhất dài ${khoi.dong.length} dòng (quá ${T.TOI_DA_DONG_KHOI}) — có thể bảng mất cột «${T.COT_TON.giaiDoan}», không ghi đè cả bảng`, 'khoi-qua-dai')
        }
        const t1 = M.timBang(tep.bang, M.BAT_BUOC_SP)
        const tab1 = t1 ? M.docBangSanPham(t1).sp : []

        const hangBan: any[] = await sp.product.findMany({ select: COT_HANG })
        const anhXa: any[] = await sp.skuMapping.findMany({
            where: { platform: M.NEN_TANG_MII }, select: { platformSku: true, productId: true, bundleId: true, conversionRate: true },
        })
        const tay = new Map<string, M.AnhXaMii>(anhXa.map(a => [String(a.platformSku).trim(), {
            modelId: String(a.platformSku).trim(), productId: a.productId || null, bundleId: a.bundleId || null, heSo: Number(a.conversionRate) || 1,
        }]))
        const maBan = String(maCuaHang || '').trim().toUpperCase()
        const maTon = T.khoGiuTon(maBan)
        const cungKho = !maTon || maTon === maBan
        let hangTon = hangBan
        if (!cungKho) {
            const spTon = await phu.moKhoTon(maTon)
            if (!spTon) throw new LoiTonMii(`không mở được kho giữ tồn ${maTon}`, 'kho-ton')
            hangTon = await spTon.product.findMany({ select: COT_HANG })
        }
        const khoBan = new M.ChiMucKho(hangBan)
        const ke = T.lapKeHoachTon(khoi, tab1, {
            khoBan, tay,
            khoTon: cungKho ? khoBan : new M.ChiMucKho(hangTon),
            tonTheoId: new Map(hangTon.map(h => [h.id, Number(h.stock)])),
            cungKho,
        })

        if (chayThu) {
            const ghi = T.oCanGhi(ke.dong, new Map(khoi.dong.map(r => [r.soDong, r.deXuatCu])))
            return T.ketQua(ke, { chayThu: true, doi: ghi.length, bayGio })
        }

        const quyen = await phu.layToken(sp)
        const ai = quyen.email ? `tài khoản ${quyen.email}` : 'tài khoản máy chủ'
        // Tên tab qua Sheets: bản tải về (xlsx) cắt tên tab quá 31 ký tự ⇒ khớp đúng tên, không thì cùng vị trí + cùng phần đầu
        const tabs = await phu.sheets.dsTab(quyen.token, maTep, ai)
        const viTri = tep.bang.findIndex(b => b.ten === tab.ten)
        const tenTab = tabs.find(t => t === tab.ten) ?? (viTri >= 0 && tabs[viTri]?.startsWith(tab.ten) ? tabs[viTri] : undefined)
        if (!tenTab) throw new LoiTonMii(`Google Sheets không có tab «${tab.ten}» — tệp vừa đổi tên tab?`, 'lech-tab')

        const [cotMaMoi, cotDeXuatMoi] = await phu.sheets.docVung(quyen.token, maTep, [
            T.vungCot(tenTab, khoi.cotMa, khoi.tu, khoi.den),
            T.vungCot(tenTab, khoi.cotDeXuat, khoi.tu, khoi.den),
        ], ai)
        const lech = T.lechMa(khoi, cotMaMoi)
        if (lech.length) {
            throw new LoiTonMii(`tệp vừa bị sửa (dòng ${lech.slice(0, 5).join(', ')}${lech.length > 5 ? '…' : ''} đổi mã phân loại) — chưa ghi gì, gõ lại /tonkho`, 'tep-vua-doi')
        }
        const hienTai = new Map(khoi.dong.map(r => [r.soDong, cotDeXuatMoi?.[r.soDong - khoi.tu]?.[0] ?? null]))
        const ghi = T.oCanGhi(ke.dong, hienTai)
        if (ghi.length) {
            const daGhi = await phu.sheets.ghiO(quyen.token, maTep, ghi.map(g => ({ vung: T.vungO(tenTab, khoi.cotDeXuat, g.soDong), giaTri: g.giaTri })), ai)
            if (daGhi !== ghi.length) console.warn(`[ton-kho-mii] Google báo ghi ${daGhi}/${ghi.length} ô`)
        }
        return T.ketQua(ke, { chayThu: false, doi: ghi.length, bayGio })
    } catch (e: any) {
        if (e instanceof LoiTonMii) return T.ketQuaLoi(e.message, e.ma, e.chiTiet)
        if (e instanceof LoiTepMii) return T.ketQuaLoi(e.message, e.ma)
        throw e
    }
}

// ─── Google Sheets API (REST, cùng quyền Drive của cửa hàng: scope drive ghi được bảng tính) ─────────────────────

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets'

/** Lỗi Google ⇒ câu tiếng Việt cho nhóm; lời GỐC của Google để ở `chiTiet` (log / dữ liệu trả về, không đưa vào nhóm). */
export async function loiSheets(r: Response, ai: string, viec: string): Promise<LoiTonMii> {
    let goc = ''
    let ly = ''
    try {
        const j: any = await r.json()
        goc = String(j?.error?.message || '')
        ly = [j?.error?.status, ...(Array.isArray(j?.error?.details) ? j.error.details.map((d: any) => d?.reason) : []), j?.error?.errors?.[0]?.reason]
            .filter(Boolean).join(' ')
    } catch { /* thân không phải JSON — vẫn còn mã HTTP */ }
    const chiTiet = `Google ${r.status}${goc ? `: ${goc}` : ''}${ly ? ` [${ly}]` : ''}`
    if (r.status === 403 && /SERVICE_DISABLED|accessNotConfigured|has not been used|is disabled/i.test(`${goc} ${ly}`)) {
        return new LoiTonMii('Google Sheets API chưa được bật cho Kengi — báo kỹ thuật bật rồi gõ lại /tonkho', 'sheets-chua-bat', chiTiet)
    }
    if (r.status === 403) return new LoiTonMii(`${ai} chưa có quyền SỬA tệp — nhờ người gửi tệp cấp quyền Người chỉnh sửa`, 'khong-quyen-sua', chiTiet)
    if (r.status === 401) return new LoiTonMii('quyền Google Drive của cửa hàng đã hết hạn — kết nối lại Google Drive trong Cài đặt', 'het-quyen', chiTiet)
    if (r.status === 404) return new LoiTonMii(`${ai} không thấy tệp qua Google Sheets`, 'chua-chia-se', chiTiet)
    if (r.status === 429) return new LoiTonMii('Google đang giới hạn lượt gọi — thử lại sau ít phút', 'gioi-han', chiTiet)
    return new LoiTonMii(`không ${viec} được (Google ${r.status})`, 'loi-google', chiTiet)
}

export const SHEETS_THAT: SheetsMii = {
    async dsTab(token, maTep, ai) {
        const r = await fetch(`${SHEETS}/${encodeURIComponent(maTep)}?fields=sheets.properties.title,sheets.properties.index`, {
            headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
        })
        if (!r.ok) throw await loiSheets(r, ai, 'đọc danh sách tab')
        const j: any = await r.json()
        return (Array.isArray(j?.sheets) ? j.sheets : [])
            .map((s: any) => s?.properties)
            .sort((a: any, b: any) => (a?.index ?? 0) - (b?.index ?? 0))
            .map((p: any) => String(p?.title ?? ''))
    },
    async docVung(token, maTep, vung, ai) {
        // URLSearchParams mã hoá dấu cách thành «+» ⇒ đổi sang %20 cho tên tab có dấu cách (dấu «+» thật đã thành %2B)
        const q = new URLSearchParams({ valueRenderOption: 'UNFORMATTED_VALUE', majorDimension: 'ROWS' })
        for (const v of vung) q.append('ranges', v)
        const r = await fetch(`${SHEETS}/${encodeURIComponent(maTep)}/values:batchGet?${String(q).replace(/\+/g, '%20')}`, {
            headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000),
        })
        if (!r.ok) throw await loiSheets(r, ai, 'đọc lại ô')
        const j: any = await r.json()
        const ds: any[] = Array.isArray(j?.valueRanges) ? j.valueRanges : []
        return vung.map((_, i) => (Array.isArray(ds[i]?.values) ? ds[i].values : []))
    },
    async ghiO(token, maTep, o, ai) {
        const r = await fetch(`${SHEETS}/${encodeURIComponent(maTep)}/values:batchUpdate`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ valueInputOption: 'RAW', data: o.map(x => ({ range: x.vung, majorDimension: 'ROWS', values: [[x.giaTri]] })) }),
            signal: AbortSignal.timeout(30_000),
        })
        if (!r.ok) throw await loiSheets(r, ai, 'ghi ô')
        const j: any = await r.json()
        return Number(j?.totalUpdatedCells) || 0
    },
}

export const PHU_THUOC_THAT: PhuThuocTonMii = {
    taiTep: taiTepMii,
    layToken: async (sp) => {
        const { layTokenGhiDrive } = await import('../lib/driveOAuth')
        const q = await layTokenGhiDrive(sp)
        return { token: q.token, email: q.email || null }
    },
    moKhoTon: async (ma) => {
        const { registryPrisma, getStorePrisma } = await import('../lib/prisma')
        const st = await registryPrisma.store.findFirst({
            where: { code: { equals: ma, mode: 'insensitive' } }, select: { schema: true, status: true },
        })
        if (!st?.schema || (st.status && st.status !== 'active')) return null
        return getStorePrisma(st.schema)
    },
    sheets: SHEETS_THAT,
}
