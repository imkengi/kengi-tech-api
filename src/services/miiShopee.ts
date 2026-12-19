/**
 * SHOPEE MII — lượt đọc Google Sheet của S-Retail và ghi sổ (phần thuần ở lib/miiShopee.ts, đọc phần đó trước).
 *
 * MỘT lượt: tải tệp (Drive API, quyền Drive của cửa hàng) → đọc tab giá + tab đơn → lưu đơn vào Đơn online
 * (platform 'mii') → đơn đã bàn giao ĐVVC thì lên phiếu bán CHỊU cho khách «Shopee (S-Retail)» theo giá nhập + trừ kho
 * → đơn đã ghi mà tệp báo «Đã hủy» thì huỷ phiếu, cộng lại kho, xoá nợ.
 *
 * Ba mức (cờ riêng, không gộp):
 *   · ĐỌC THỬ (`luu:false`): không ghi gì — xem trước trước khi nối kênh, và cho admin đo trên prod.
 *   · LƯU ĐƠN (`luu:true`): đơn + bảng giá vào CSDL để đóng gói / nối hàng; chưa ghi sổ.
 *   · GHI SỔ (`ghiSo:true`, chỉ khi kênh bật «Tự lên phiếu» = OnlineChannel.syncEnabled): lên/huỷ phiếu.
 *
 * Vì sao đọc bằng Drive export (xlsx) chứ không Sheets API: project GCP chỉ bật Drive API (đo 30/11/2026) — bật API mới
 * là đổi cấu hình hệ thống; Drive export cho đúng giá trị ô, đọc bằng thư viện `xlsx` có sẵn.
 *
 * Chống ghi trùng: số phiếu UNIQUE (ONLINE-MII-<mã>) — hai lượt đua nhau thì lượt sau vấp P2002 và CẢ giao dịch CSDL
 * (phiếu + kho + nợ) cuộn lại. Huỷ: giành trạng thái phiếu bằng updateMany có điều kiện — nút «Huỷ phiếu» ở Giao dịch
 * cũng đặt 'voided' nên hai đường không đảo hai lần (bút toán đảo VOID- cùng tiền tố).
 */
import { randomUUID } from 'crypto'
import * as M from '../lib/miiShopee'
import { moTaLoi } from '../lib/gomLoi'
import { giaKhachMonCuaDon } from '../lib/hoaDonMii'
import { SQL_TAO_GIA_KHACH, luuGiaKhachMon } from './giaKhachMii'
import { DAU_DAO_HOAN_TIEN, DAU_CHO_HANG_VE, DAU_DA_CONG_KHO, hangVeTuGhiChu, cheDoKhoTuBien } from '../lib/donHoanTienSan'

type SP = any

// ─── Phụ thuộc (bộ kiểm thay bằng bản giả) ───────────────────────────────────────

export interface PhuThuocMii {
    taiTep: (sp: SP, maTep: string) => Promise<TepMii>
    chinhTon: (client: SP, productId: string, branchId: string | null, delta: number, reason?: string) => Promise<void>
    ghiButToan: (sp: SP, tx: any, opts: { branchId: string | null; userId: string }) => Promise<any>
    daoButToan: (sp: SP, soPhieu: string, opts: { branchId: string | null; userId: string }) => Promise<any>
    khoMe: { tru: (sp: SP, donId: string, maDon: string, dong: { sku: string; soLuong: number; ten: string }[]) => Promise<void>; hoan: (sp: SP, donId: string, maDon: string) => Promise<void> }
    baoDonMoi: (sp: SP, tieuDe: string, noiDung: string) => Promise<void>
    // ── Trả hàng (tab 5, 07/12/2026) ──
    /** Đảo bút toán phiếu theo khuôn đơn sàn hoàn tiền (REV-<ref>): kiện CHƯA về nguyên vẹn thì giữ giá vốn COGS-. */
    daoButToanTra: (sp: SP, maDon: string, soPhieu: string, o: { daoDoanhThu: boolean; daoGiaVon: boolean; viSao: string }) => Promise<number>
    /** Phiếu đã huỷ đang CHỜ hàng về + kiện vừa về nguyên vẹn ⇒ cộng kho + đảo giá vốn (daoPhieuDonHoanTien — tự bỏ qua khi
     *  cửa hàng dùng kho mẹ). null = phiếu không mang dấu chờ, không có gì làm. */
    congKhoCho: (sp: SP, maDon: string) => Promise<{ congKho: number; boQua: string[] } | null>
    /** Ngày khoá sổ mới nhất 'YYYY-MM-DD' (null = không khoá). Không đọc được ⇒ NÉM: không ghi khi chưa biết kỳ có khoá không. */
    docKhoaSo: (sp: SP) => Promise<string | null>
    /** Công tắc chung đảo phiếu đơn sàn hoàn tiền (DAO_PHIEU_HOAN_TIEN) — tắt thì chỉ báo SẼ làm, không ghi */
    choPhepDaoTra: () => boolean
    baoTraHang: (sp: SP, tieuDe: string, noiDung: string) => Promise<void>
}

export interface TaiKhoanDoc { nguon: 'chu-shop' | 'service-account'; email: string | null }
export interface TepMii { ten: string; suaLuc: string | null; taiKhoan: TaiKhoanDoc; bang: M.BangTho[] }

export class LoiTepMii extends Error {
    constructor(message: string, public ma: string) { super(message) }
}

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
const DRIVE = 'https://www.googleapis.com/drive/v3/files'

export async function emailMayChu(): Promise<string | null> {
    try {
        const { google } = require('googleapis') as typeof import('googleapis')
        const c: any = await new google.auth.GoogleAuth({ scopes: ['https://www.googleapis.com/auth/drive'] }).getCredentials()
        return c?.client_email || null
    } catch { return null }
}

/** Tài khoản Google đang đọc tệp của cửa hàng — người gửi phải chia sẻ tệp cho đúng tài khoản này. */
export async function taiKhoanDocTep(sp: SP): Promise<TaiKhoanDoc> {
    const st = await sp.storeSettings.findFirst({ select: { driveOauthToken: true, driveOauthEmail: true } }).catch(() => null)
    return st?.driveOauthToken ? { nguon: 'chu-shop', email: st.driveOauthEmail || null } : { nguon: 'service-account', email: await emailMayChu() }
}

/** Lỗi Google ⇒ câu tiếng Việt + NGUYÊN VĂN lời Google (lỗi bên thứ ba không phải chi tiết nội bộ). */
async function loiGoogle(r: Response, tk: TaiKhoanDoc, viec: string): Promise<LoiTepMii> {
    let goc = ''
    try {
        const j: any = await r.json()
        goc = [j?.error?.message, j?.error?.errors?.[0]?.reason].filter(Boolean).join(' — ')
    } catch { /* thân không phải JSON */ }
    const ai = tk.email ? `tài khoản ${tk.email}` : 'tài khoản máy chủ'
    const nguyenVan = `Google ${r.status}${goc ? `: ${goc}` : ''}`
    if (r.status === 404) return new LoiTepMii(`${ai} không thấy tệp — tệp chưa được chia sẻ cho tài khoản này (${nguyenVan})`, 'chua-chia-se')
    if (r.status === 401) return new LoiTepMii(`quyền Google Drive của cửa hàng đã hết hạn — kết nối lại Google Drive trong Cài đặt (${nguyenVan})`, 'het-quyen')
    if (r.status === 403) return new LoiTepMii(`${ai} không được ${viec} (${nguyenVan}). Nếu tệp chặn tải xuống với người xem, nhờ người gửi cấp quyền Người chỉnh sửa hoặc bỏ chặn tải xuống`, 'bi-chan')
    return new LoiTepMii(`không ${viec} được (${nguyenVan})`, 'loi-google')
}

/** Tải bảng tính bằng quyền Drive của cửa hàng (tài khoản chủ shop đã nối; chưa nối thì tài khoản máy chủ). */
export async function taiTepMii(sp: SP, maTep: string): Promise<TepMii> {
    const { layTokenGhiDrive } = await import('../lib/driveOAuth')
    const q = await layTokenGhiDrive(sp)
    const taiKhoan: TaiKhoanDoc = { nguon: q.nguon, email: q.email || (q.nguon === 'service-account' ? await emailMayChu() : null) }
    const h = { Authorization: `Bearer ${q.token}` }
    const id = encodeURIComponent(maTep)
    const r1 = await fetch(`${DRIVE}/${id}?fields=id,name,mimeType,modifiedTime&supportsAllDrives=true`, { headers: h, signal: AbortSignal.timeout(20_000) })
    if (!r1.ok) throw await loiGoogle(r1, taiKhoan, 'xem tệp')
    const meta: any = await r1.json()
    let url: string
    if (meta.mimeType === 'application/vnd.google-apps.spreadsheet') url = `${DRIVE}/${id}/export?mimeType=${encodeURIComponent(XLSX_MIME)}`
    else if (/spreadsheetml|ms-excel/.test(String(meta.mimeType))) url = `${DRIVE}/${id}?alt=media&supportsAllDrives=true`
    else throw new LoiTepMii(`tệp «${meta.name}» không phải bảng tính (${meta.mimeType})`, 'khong-phai-bang-tinh')
    const r2 = await fetch(url, { headers: h, signal: AbortSignal.timeout(60_000) })
    if (!r2.ok) throw await loiGoogle(r2, taiKhoan, 'tải tệp')
    const buf = Buffer.from(await r2.arrayBuffer())
    const XLSX = await import('xlsx')
    const wb = XLSX.read(buf, { type: 'buffer', cellDates: false, cellFormula: false, cellHTML: false, cellStyles: false })
    const bang: M.BangTho[] = wb.SheetNames.map((ten: string) => {
        const ws = wb.Sheets[ten]
        const ref = ws?.['!ref']
        const dongDau = ref ? XLSX.utils.decode_range(ref).s.r + 1 : 1
        const dong = ws ? XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null, blankrows: true }) as unknown[][] : []
        return { ten, dong, dongDau }
    })
    return { ten: String(meta.name || ''), suaLuc: meta.modifiedTime || null, taiKhoan, bang }
}

export const PHU_THUOC_THAT: PhuThuocMii = {
    taiTep: taiTepMii,
    chinhTon: async (client, productId, branchId, delta, reason) => {
        const { adjustSellableStock } = await import('../lib/warehouseHelper')
        await adjustSellableStock(client, productId, branchId, delta, reason)
    },
    ghiButToan: async (sp, tx, opts) => {
        const { createJournalEntriesForTransaction } = await import('../lib/autoJournal')
        return createJournalEntriesForTransaction(sp, tx, opts)
    },
    daoButToan: async (sp, soPhieu, opts) => {
        const { reverseJournalEntriesForTransaction } = await import('../lib/autoJournal')
        return reverseJournalEntriesForTransaction(sp, soPhieu, opts)
    },
    khoMe: {
        // Kho mẹ (lib/khoMe.ts) — y khuôn đơn sàn thường; cửa hàng không mượn tồn thì moKhoMe trả null, không làm gì.
        tru: async (sp, donId, maDon, dong) => {
            const { moKhoMe, truKhoMe } = await import('../lib/khoMe')
            const khoMe = await moKhoMe(sp)
            if (!khoMe) return
            const kq = await truKhoMe(sp, khoMe, donId, maDon, dong)
            for (const b of kq.boQua) console.warn(`[KhoMe] ${maDon}: ${b}`)
        },
        hoan: async (sp, donId, maDon) => {
            const { moKhoMe, hoanKhoMe } = await import('../lib/khoMe')
            const khoMe = await moKhoMe(sp)
            if (!khoMe) return
            const kq = await hoanKhoMe(sp, khoMe, donId, maDon)
            for (const b of kq.boQua) console.warn(`[KhoMe] ${maDon}: ${b}`)
        },
    },
    baoDonMoi: async (sp, tieuDe, noiDung) => {
        const tin = await sp.notification.create({ data: { type: 'new_order', title: tieuDe, message: noiDung } }).catch(() => null)
        const { sendPushToStore } = await import('../routes/notifications')
        sendPushToStore(sp, tieuDe, noiDung, { id: tin?.id, type: 'new_order', route: 'online-orders' }).catch(() => { })
    },
    daoButToanTra: async (sp, maDon, soPhieu, o) => {
        const { daoButToan } = await import('./daoPhieuDonHoanTien')
        return daoButToan(sp, maDon, soPhieu, { ...o, homNay: new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10) })
    },
    congKhoCho: async (sp, maDon) => {
        const { congKhoKhiHangVeNguyenVen } = await import('./daoPhieuDonHoanTien')
        const r = await congKhoKhiHangVeNguyenVen(sp, maDon)
        return r ? { congKho: r.congKho, boQua: r.boQua } : null
    },
    docKhoaSo: async (sp) => {
        const { docNgayKhoaSo } = await import('./daoPhieuDonHoanTien')
        return docNgayKhoaSo(sp, true)
    },
    choPhepDaoTra: () => cheDoKhoTuBien(process.env.DAO_PHIEU_HOAN_TIEN) !== null,
    baoTraHang: async (sp, tieuDe, noiDung) => {
        const tin = await sp.notification.create({ data: { type: 'return_request', title: tieuDe.slice(0, 200), message: noiDung.slice(0, 500) } }).catch(() => null)
        const { sendPushToStore } = await import('../routes/notifications')
        sendPushToStore(sp, tieuDe, noiDung.slice(0, 300), { id: tin?.id, type: 'return_request', route: 'online-orders' }).catch(() => { })
    },
}

// ─── Bảng tạo lười: MiiSanPham (bảng giá + giá tay) · MiiLuotDoc (nhật ký lượt) ──

const SQL_TAO_SP = `CREATE TABLE IF NOT EXISTS "MiiSanPham" (
    "modelId"     TEXT PRIMARY KEY,
    "itemId"      TEXT,
    "ten"         TEXT NOT NULL DEFAULT '',
    "phanLoai"    TEXT NOT NULL DEFAULT '',
    "giaNhap"     DOUBLE PRECISION,
    "giaChuaVat"  DOUBLE PRECISION,
    "vat"         DOUBLE PRECISION,
    "tinhTrang"   TEXT,
    "loiGia"      TEXT,
    "coTrongBang" BOOLEAN NOT NULL DEFAULT true,
    "giaTay"      DOUBLE PRECISION,
    "giaTayLuc"   TIMESTAMP(3),
    "giaTayBoi"   TEXT,
    "thayLuc"     TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "taoLuc"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
)`
const SQL_TAO_LUOT = `CREATE TABLE IF NOT EXISTS "MiiLuotDoc" (
    "id"        TEXT PRIMARY KEY,
    "channelId" TEXT,
    "batDau"    TIMESTAMP(3) NOT NULL,
    "ketThuc"   TIMESTAMP(3),
    "nguon"     TEXT NOT NULL,
    "ghiSo"     BOOLEAN NOT NULL DEFAULT false,
    "ok"        BOOLEAN NOT NULL,
    "loi"       TEXT,
    "ketQua"    JSONB
)`

/** Tab «5. Trả hàng hoàn tiền» (07/12/2026): MỘT dòng một mã khiếu nại. Bảng để XEM + trạm quay tra mã vận đơn trả — việc
 *  ghi sổ quyết theo sổ thật (phiếu, ghi chú trạm quay), không theo bảng này. `dau` = chữ ký nội dung dòng (đổi mới ghi). */
const SQL_TAO_TRA = `CREATE TABLE IF NOT EXISTS "MiiTraHang" (
    "maKhieuNai"   TEXT PRIMARY KEY,
    "sn"           TEXT NOT NULL,
    "trangThai"    TEXT NOT NULL,
    "trangThaiGoc" TEXT NOT NULL DEFAULT '',
    "phuongAn"     TEXT,
    "phuongAnGoc"  TEXT NOT NULL DEFAULT '',
    "toanBo"       BOOLEAN,
    "toanBoGoc"    TEXT NOT NULL DEFAULT '',
    "soLuong"      INTEGER,
    "ten"          TEXT NOT NULL DEFAULT '',
    "phanLoai"     TEXT NOT NULL DEFAULT '',
    "lyDo"         TEXT,
    "ghiChuKhach"  TEXT,
    "tienHoan"     DOUBLE PRECISION,
    "khieuNaiLuc"  TIMESTAMP(3),
    "hoanTienLuc"  TIMESTAMP(3),
    "dvvcTra"      TEXT,
    "vanDonTra"    TEXT,
    "hangVeLuc"    TIMESTAMP(3),
    "hanPhanHoi"   TIMESTAMP(3),
    "lyDoKhieuNai" TEXT,
    "vanDonGiao"   TEXT,
    "xuLyKhieuNai" TEXT,
    "ghiChu"       TEXT,
    "soDong"       INTEGER,
    "dau"          TEXT NOT NULL DEFAULT '',
    "coTrongTep"   BOOLEAN NOT NULL DEFAULT true,
    "lichSu"       JSONB NOT NULL DEFAULT '[]'::jsonb,
    "thayLuc"      TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "taoLuc"       TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
)`

const DA_TAO = new WeakMap<object, boolean>()
const CO_BANG = new WeakMap<object, { co: boolean; luc: number }>()
const CO_BANG_TRA = new WeakMap<object, { co: boolean; luc: number }>()

/** Chạy lần lượt các câu CREATE … IF NOT EXISTS: [tên bảng / chỉ mục, câu lệnh]. */
export async function taoBangLuoi(sp: SP, ds: readonly (readonly [ten: string, sql: string])[]): Promise<void> {
    for (const [ten, sql] of ds) {
        try {
            await sp.$executeRawUnsafe(sql)
        } catch (e) {
            // hai bản cùng tạo một lúc ⇒ bản thua vấp khoá trùng pg_type: bảng đã có thì thôi
            const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"${ten}"') IS NOT NULL AS co`).catch(() => [])
            if (!r?.[0]?.co) throw e
        }
    }
}

export async function damBaoBangMii(sp: SP): Promise<void> {
    if (DA_TAO.get(sp)) return
    await taoBangLuoi(sp, [
        ['MiiSanPham', SQL_TAO_SP], ['MiiLuotDoc', SQL_TAO_LUOT], ['MiiTraHang', SQL_TAO_TRA], ['MiiGiaKhach', SQL_TAO_GIA_KHACH],
        ['MiiTraHang_sn_idx', `CREATE INDEX IF NOT EXISTS "MiiTraHang_sn_idx" ON "MiiTraHang" ("sn")`],
        ['MiiTraHang_vanDonTra_idx', `CREATE INDEX IF NOT EXISTS "MiiTraHang_vanDonTra_idx" ON "MiiTraHang" ("vanDonTra")`],
    ])
    DA_TAO.set(sp, true)
    CO_BANG.set(sp, { co: true, luc: Date.now() })
    CO_BANG_TRA.set(sp, { co: true, luc: Date.now() })
}

/** Có bảng MiiTraHang chưa (tạo ở lượt LƯU đầu tiên sau bản 07/12/2026 — cửa hàng đã có hai bảng kia vẫn có thể chưa có bảng này). */
export async function coBangTraMii(sp: SP): Promise<boolean> {
    const c = CO_BANG_TRA.get(sp)
    if (c && (c.co || Date.now() - c.luc < 600_000)) return c.co
    const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"MiiTraHang"') IS NOT NULL AS co`).catch(() => [])
    const co = !!r?.[0]?.co
    CO_BANG_TRA.set(sp, { co, luc: Date.now() })
    return co
}

/** Có bảng chưa — dò to_regclass (đọc thẳng bảng chưa có thì Prisma vẫn in "Raw query failed" dù đã bắt lỗi). */
export async function coBangMii(sp: SP): Promise<boolean> {
    const c = CO_BANG.get(sp)
    if (c && (c.co || Date.now() - c.luc < 600_000)) return c.co
    const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"MiiSanPham"') IS NOT NULL AND to_regclass('"MiiLuotDoc"') IS NOT NULL AS co`).catch(() => [])
    const co = !!r?.[0]?.co
    CO_BANG.set(sp, { co, luc: Date.now() })
    return co
}

export interface DongMiiSanPham {
    modelId: string; itemId: string | null; ten: string; phanLoai: string; giaNhap: number | null; giaChuaVat: number | null
    vat: number | null; tinhTrang: string | null; loiGia: string | null; coTrongBang: boolean; giaTay: number | null
    giaTayLuc: Date | null; giaTayBoi: string | null; thayLuc: Date
}

export async function docMiiSanPham(sp: SP): Promise<DongMiiSanPham[]> {
    if (!(await coBangMii(sp))) return []
    return sp.$queryRawUnsafe(`SELECT * FROM "MiiSanPham" ORDER BY "coTrongBang" DESC, "ten", "phanLoai"`)
}

async function luuBangGia(sp: SP, ds: M.SanPhamMii[], chiThayTrongDon: { modelId: string; ten: string; phanLoai: string }[]): Promise<void> {
    if (ds.length) {
        await sp.$executeRawUnsafe(
            `INSERT INTO "MiiSanPham" ("modelId","itemId","ten","phanLoai","giaNhap","giaChuaVat","vat","tinhTrang","loiGia","coTrongBang","thayLuc")
             SELECT m, i, t, p, g, gc, v, tt, lg, true, now()
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::float8[], $6::float8[], $7::float8[], $8::text[], $9::text[])
                  AS x(m, i, t, p, g, gc, v, tt, lg)
             ON CONFLICT ("modelId") DO UPDATE SET "itemId" = EXCLUDED."itemId", "ten" = EXCLUDED."ten", "phanLoai" = EXCLUDED."phanLoai",
                 "giaNhap" = EXCLUDED."giaNhap", "giaChuaVat" = EXCLUDED."giaChuaVat", "vat" = EXCLUDED."vat", "tinhTrang" = EXCLUDED."tinhTrang",
                 "loiGia" = EXCLUDED."loiGia", "coTrongBang" = true, "thayLuc" = now()`,
            ds.map(x => x.modelId), ds.map(x => x.itemId), ds.map(x => x.ten), ds.map(x => x.phanLoai), ds.map(x => x.gia),
            ds.map(x => x.giaChuaVat), ds.map(x => x.vat), ds.map(x => x.tinhTrang), ds.map(x => x.loiGia),
        )
        // mã từng có trong bảng giá mà lượt này không thấy nữa: giữ giá cũ (giá S-Retail đã công bố), chỉ đánh dấu
        await sp.$executeRawUnsafe(`UPDATE "MiiSanPham" SET "coTrongBang" = false WHERE "coTrongBang" AND NOT ("modelId" = ANY($1::text[]))`, ds.map(x => x.modelId))
    }
    if (chiThayTrongDon.length) {
        await sp.$executeRawUnsafe(
            `INSERT INTO "MiiSanPham" ("modelId","ten","phanLoai","coTrongBang")
             SELECT m, t, p, false FROM unnest($1::text[], $2::text[], $3::text[]) AS x(m, t, p)
             ON CONFLICT ("modelId") DO UPDATE SET "thayLuc" = now(),
                 "ten" = CASE WHEN "MiiSanPham"."ten" = '' THEN EXCLUDED."ten" ELSE "MiiSanPham"."ten" END,
                 "phanLoai" = CASE WHEN "MiiSanPham"."phanLoai" = '' THEN EXCLUDED."phanLoai" ELSE "MiiSanPham"."phanLoai" END`,
            chiThayTrongDon.map(x => x.modelId), chiThayTrongDon.map(x => x.ten), chiThayTrongDon.map(x => x.phanLoai),
        )
    }
}

// ─── Kết quả một lượt ────────────────────────────────────────────────────────────

export interface DonGiuLai { sn: string; trangThai: string; lyDo: string[] }
export interface MaChuaNoi { modelId: string; ten: string; phanLoai: string; soDon: number; lyDo: string | null; goiY: M.GoiYHang[] }
export interface MaThieuGia { modelId: string; ten: string; phanLoai: string; soDon: number }

export interface KetQuaLuotMii {
    ok: boolean
    loi: string | null
    maLoi: string | null
    luu: boolean
    ghiSo: boolean
    batDau: string
    ketThuc: string | null
    tep: { ten: string; suaLuc: string | null; taiKhoan: TaiKhoanDoc } | null
    bang: { sanPham: string | null; donHang: string | null; traHang: string | null }
    soSanPham: number
    soDong: number
    soDon: number
    trungYHet: number
    boQua: string[]
    theoTrangThai: Record<string, number>
    /** đơn tạo mới / cập nhật trong Đơn online (0 khi đọc thử) */
    donMoi: number
    capNhat: number
    choGiao: number
    /** đủ điều kiện lên phiếu (đọc thử / chưa bật ghi sổ: SẼ ghi; ghi sổ: đã ghi + ghi hỏng) */
    seGhi: number
    tongSeGhi: number
    daGhi: number
    tongDaGhi: number
    seHuy: number
    daHuy: number
    loiGhi: { sn: string; loi: string }[]
    giuLai: DonGiuLai[]
    chuaNoi: MaChuaNoi[]
    thieuGia: MaThieuGia[]
    /** đơn đã lên phiếu mà dòng hàng trong tệp đổi khác — KHÔNG tự sửa, chủ shop xem */
    lechSauGhi: { sn: string; lyDo: string }[]
    /** đơn đã lên phiếu mà tệp lùi về «Chờ giao hàng» — KHÔNG tự huỷ */
    lui: { sn: string; trangThai: string }[]
    // ── tab «5. Trả hàng hoàn tiền» ──
    /** số mã khiếu nại đọc được */
    soVuTra: number
    theoTrangThaiTra: Record<string, number>
    /** MỘT dòng một đơn có khiếu nại (theo khiếu nại đại diện) */
    traHang: DongTraMii[]
    /** việc ghi sổ đủ điều kiện (đọc thử / chưa bật: SẼ làm) · đã làm */
    seDaoTra: number
    daDaoTra: number
    /** đơn Kengi không tự quyết — chủ shop xem */
    choChuShopTra: number
}

export interface DongTraMii {
    sn: string
    maKhieuNai: string
    /** số khiếu nại của đơn trong tệp (đơn mở lại yêu cầu ⇒ >1) */
    soKhieuNai: number
    trangThai: M.TrangThaiTraMii
    trangThaiGoc: string
    phuongAn: M.PhuongAnTraMii | null
    phuongAnGoc: string
    lyDo: string | null
    vanDonTra: string | null
    /** Mã vận đơn GIAO (chiều đi): lấy «Mã vận đơn giao hàng» ở tab 5; tệp để trống thì lấy mã vận đơn của đơn. Trang xem tìm
     *  video đóng hàng `DON_<mã>` theo mã này, còn video mở kiện hoàn `HOAN_<mã>` thì tìm theo `vanDonTra`. */
    vanDonGiao: string | null
    hangVeLuc: string | null
    /** hạn khiếu nại S-Retail (2 ngày kể từ lúc kiện về kho) */
    hanKhieuNai: string | null
    phieu: M.PhieuTraMii
    /** tiền phiếu bán chịu S-Retail (giá nhập) — để chủ shop đối chiếu email đối soát tuần; null = đơn chưa lên phiếu */
    tienPhieu: number | null
    hangVe: M.BoiCanhTraMii['hangVe']
    viec: M.ViecTraMii
    lyDoViec: string
    /** kết quả khi đã làm: 'da-lam' · 'loi' · 'chua-bat' (chưa bật ghi sổ) */
    ketQua?: 'da-lam' | 'loi' | 'chua-bat'
    loi?: string
}

function ketQuaRong(luu: boolean, ghiSo: boolean): KetQuaLuotMii {
    return {
        ok: false, loi: null, maLoi: null, luu, ghiSo, batDau: new Date().toISOString(), ketThuc: null, tep: null,
        bang: { sanPham: null, donHang: null, traHang: null }, soSanPham: 0, soDong: 0, soDon: 0, trungYHet: 0, boQua: [], theoTrangThai: {},
        donMoi: 0, capNhat: 0, choGiao: 0, seGhi: 0, tongSeGhi: 0, daGhi: 0, tongDaGhi: 0, seHuy: 0, daHuy: 0, loiGhi: [],
        giuLai: [], chuaNoi: [], thieuGia: [], lechSauGhi: [], lui: [],
        soVuTra: 0, theoTrangThaiTra: {}, traHang: [], seDaoTra: 0, daDaoTra: 0, choChuShopTra: 0,
    }
}

// ─── Ngữ cảnh ghi sổ ─────────────────────────────────────────────────────────────

interface BoiCanh { userId: string; khachId: string; bayGio: Date; phu: PhuThuocMii }

/** Khách nhận nợ của kênh: tìm theo mã SRETAIL, chưa có thì tạo (đua nhau tạo ⇒ P2002 ⇒ đọc lại). */
export async function khachMii(sp: SP): Promise<{ id: string; name: string }> {
    const co = await sp.customer.findUnique({ where: { code: M.MA_KHACH_MII }, select: { id: true, name: true } })
    if (co) return co
    try {
        return await sp.customer.create({
            data: {
                code: M.MA_KHACH_MII, name: M.TEN_KHACH_MII, phone: '',
                notes: 'Tạo tự động cho kênh Shopee MII: S-Retail mua hàng theo giá nhập, công nợ đối soát theo tuần.',
            },
            select: { id: true, name: true },
        })
    } catch (e: any) {
        if (e?.code === 'P2002') {
            const lai = await sp.customer.findUnique({ where: { code: M.MA_KHACH_MII }, select: { id: true, name: true } })
            if (lai) return lai
        }
        throw e
    }
}

const laDichVu = (h: M.HangKho | null) => String(h?.productType || 'goods') === 'service'

/** Lên phiếu bán chịu + trừ kho + ghi nợ trong MỘT giao dịch CSDL; bút toán sau commit (thuGhiSo không bao giờ ném). */
export async function ghiSoDonMii(sp: SP, don: M.DonMii, kh: M.KeHoachDon, donId: string, bc: BoiCanh): Promise<{ ok: true } | { ok: false; loi: string }> {
    if (!kh.ghiDuoc) return { ok: false, loi: 'đơn chưa đủ điều kiện ghi sổ' }
    const soPhieu = M.maPhieuMii(don.sn)
    const ngayBan = M.ngayBanMii(don, bc.bayGio)
    const tong = kh.tong
    let phieu: any
    try {
        phieu = await sp.$transaction(async (tx: SP) => {
            const t = await tx.transaction.create({
                data: {
                    receiptNumber: soPhieu,
                    customerId: bc.khachId,
                    customerName: M.TEN_KHACH_MII,
                    subtotal: tong, discount: 0, tax: 0, total: tong,
                    amountReceived: 0, change: 0,
                    // bán CHỊU: S-Retail trả theo kỳ đối soát tuần, chủ shop tự ghi phiếu thu
                    status: 'partial',
                    channel: 'online',
                    createdBy: bc.userId,
                    createdByName: 'Hệ thống',
                    notes: `Đơn Shopee MII ${don.sn} — S-Retail mua theo giá nhập, thu theo đối soát tuần`,
                    // ngày BÀN GIAO ĐVVC: hàng rời kho lúc đó, không phải lúc Kengi đọc tệp
                    transactionDate: ngayBan,
                    createdAt: ngayBan,
                    items: {
                        create: kh.dong.map(d => ({
                            productId: d.hang!.id, productName: d.hang!.name, sku: d.hang!.sku,
                            quantity: d.soLuong!, baseQuantity: d.soLuongKho,
                            unitPrice: d.donGia!, discount: 0, lineTotal: d.thanhTien,
                        })),
                    },
                },
                include: { items: { include: { product: { select: { costPrice: true } } } }, payments: true },
            })
            const gianh = await tx.onlineOrder.updateMany({ where: { id: donId, stockDeducted: false }, data: { stockDeducted: true } })
            if (gianh.count > 0) {
                for (const d of kh.dong) {
                    if (laDichVu(d.hang) || !d.soLuongKho) continue
                    await bc.phu.chinhTon(tx, d.hang!.id, null, -d.soLuongKho, 'Bán hàng online')
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'out', productId: d.hang!.id, productName: d.hang!.name, productSku: d.hang!.sku,
                            quantity: -d.soLuongKho, reason: 'Bán hàng online', note: `Đơn Shopee MII ${don.sn}`,
                            referenceId: soPhieu, referenceType: 'sale', userId: bc.userId, userName: 'Hệ thống', transactionDate: ngayBan,
                        },
                    })
                }
            }
            const k = await tx.customer.update({
                where: { id: bc.khachId },
                data: { totalPurchases: { increment: tong }, totalOrders: { increment: 1 }, lastPurchaseDate: bc.bayGio, debt: { increment: tong } },
            })
            await tx.debtEntry.create({
                data: {
                    customerId: bc.khachId, customerName: k.name, phone: k.phone || null, type: 'debt', amount: tong,
                    description: `Nợ từ HĐ ${soPhieu}`, balance: Math.max(0, k.debt),
                },
            })
            return t
        }, { timeout: 30_000 })
    } catch (e: any) {
        if (e?.code === 'P2002') return { ok: false, loi: 'phiếu đã có — một lượt khác vừa ghi' }
        return { ok: false, loi: moTaLoi(e) }
    }

    const { thuGhiSo } = await import('../lib/ghiSoDongBo')
    await thuGhiSo(`Đơn Shopee MII ${don.sn}`, () => bc.phu.ghiButToan(sp, { ...phieu, createdAt: ngayBan }, { branchId: null, userId: bc.userId }))
    try {
        await bc.phu.khoMe.tru(sp, donId, M.maDonMii(don.sn), kh.dong.filter(d => !laDichVu(d.hang) && d.soLuongKho)
            .map(d => ({ sku: d.hang!.sku, soLuong: d.soLuongKho, ten: d.hang!.name })))
    } catch (e: any) { console.error(`[MII] ${don.sn}: trừ kho mẹ hỏng — ${moTaLoi(e)}`) }
    return { ok: true }
}

/** Y khuôn nút Huỷ phiếu (routes/transactions.ts): giảm thống kê khách, xoá phần nợ CÒN LẠI của phiếu (đã thu bao nhiêu giữ
 *  nguyên). Chạy TRONG giao dịch CSDL của bên gọi, sau khi đã giành trạng thái phiếu. */
async function xoaNoPhieuMii(tx: SP, t: { total: number | null; amountReceived: number | null; customerId: string | null; customerName: string | null }, moTa: string): Promise<void> {
    if (!t.customerId) return
    const capNhat: any = { totalPurchases: { decrement: t.total }, totalOrders: { decrement: 1 } }
    const conNo = Math.max(0, (t.total || 0) - (t.amountReceived || 0))
    let giam = 0
    let k: any = null
    if (conNo > 0) {
        k = await tx.customer.findUnique({ where: { id: t.customerId }, select: { debt: true, name: true, phone: true } })
        giam = Math.min(conNo, Math.max(0, k?.debt ?? 0))
        if (giam > 0) capNhat.debt = { decrement: giam }
    }
    await tx.customer.update({ where: { id: t.customerId }, data: capNhat })
    if (giam > 0) {
        await tx.debtEntry.create({
            data: {
                customerId: t.customerId, customerName: k?.name || t.customerName || M.TEN_KHACH_MII, phone: k?.phone || null,
                type: 'return', amount: giam, description: moTa, balance: Math.max(0, (k?.debt ?? 0) - giam),
            },
        })
    }
}

/** Huỷ phiếu MII: giành trạng thái → cộng lại ĐÚNG số thẻ kho đã xuất → xoá nợ; đảo bút toán sau commit. */
export async function huyDonMii(sp: SP, sn: string, donId: string, bc: Pick<BoiCanh, 'userId' | 'phu'>): Promise<{ daHuy: boolean; lyDo?: string }> {
    const soPhieu = M.maPhieuMii(sn)
    let r: { daHuy: boolean; lyDo?: string }
    try {
        r = await sp.$transaction(async (tx: SP) => {
            const t = await tx.transaction.findUnique({
                where: { receiptNumber: soPhieu },
                select: { id: true, status: true, total: true, amountReceived: true, customerId: true, customerName: true, notes: true },
            })
            if (!t) return { daHuy: false, lyDo: 'không có phiếu' }
            const gianh = await tx.transaction.updateMany({
                where: { id: t.id, status: { notIn: ['voided', 'returned'] } },
                data: { status: 'voided', notes: `${t.notes || ''} — Huỷ tự động: tệp S-Retail báo đơn «Đã hủy»`.slice(0, 2000) },
            })
            if (!gianh.count) return { daHuy: false, lyDo: `phiếu đã ở trạng thái ${t.status}` }

            const nha = await tx.onlineOrder.updateMany({ where: { id: donId, stockDeducted: true }, data: { stockDeducted: false } })
            if (nha.count > 0) {
                const xuat = await tx.inventoryTransaction.findMany({
                    where: { referenceId: soPhieu, type: 'out' },
                    select: { productId: true, productName: true, productSku: true, quantity: true },
                })
                for (const x of xuat) {
                    const sl = -Number(x.quantity) || 0
                    if (sl <= 0) continue
                    await bc.phu.chinhTon(tx, x.productId, null, sl, 'Hoàn kho do hủy/hoàn đơn online')
                    await tx.inventoryTransaction.create({
                        data: {
                            type: 'in', productId: x.productId, productName: x.productName, productSku: x.productSku || '',
                            quantity: sl, reason: 'Hoàn kho do hủy/hoàn đơn online', note: `Đơn Shopee MII ${sn} huỷ`,
                            referenceId: soPhieu, referenceType: 'sale', userId: bc.userId, userName: 'Hệ thống',
                        },
                    })
                }
            }

            await xoaNoPhieuMii(tx, t, `Hủy đơn ${soPhieu} - xóa nợ`)
            return { daHuy: true }
        }, { timeout: 30_000 })
    } catch (e: any) {
        return { daHuy: false, lyDo: moTaLoi(e) }
    }
    if (r.daHuy) {
        const { thuGhiSo } = await import('../lib/ghiSoDongBo')
        await thuGhiSo(`Huỷ đơn Shopee MII ${sn}`, () => bc.phu.daoButToan(sp, soPhieu, { branchId: null, userId: bc.userId }))
        try { await bc.phu.khoMe.hoan(sp, donId, M.maDonMii(sn)) } catch (e: any) { console.error(`[MII] ${sn}: hoàn kho mẹ hỏng — ${moTaLoi(e)}`) }
    }
    return r
}

/** Đơn MII bị một đường KHÁC đặt huỷ (đường đảo chung onlineOrderReversal giao về đây) — cùng một lối huỷ. */
export async function huyDonMiiTheoDon(sp: SP, order: { id: string; orderNumber: string }, userId?: string | null): Promise<boolean> {
    const sn = String(order.orderNumber || '').replace(/^MII-/, '')
    const u = userId || (await sp.user.findFirst({ where: { role: { in: ['admin', 'owner', 'manager'] } }, orderBy: { createdAt: 'asc' }, select: { id: true } }))?.id
    if (!sn || !u) return false
    const r = await huyDonMii(sp, sn, order.id, { userId: u, phu: PHU_THUOC_THAT })
    return r.daHuy
}

// ─── Trả hàng / hoàn tiền (tab 5, 07/12/2026) ────────────────────────────────────

const ngayVNChu = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)

/** Tình trạng phiếu bán MII cho luật trả hàng (lib quyetDinhTraMii). Dấu chung với đơn sàn hoàn tiền (lib/donHoanTienSan). */
export function phieuTraMiiTu(t: { status: string; notes: string | null } | null | undefined): M.PhieuTraMii {
    if (!t) return 'khong-co'
    if (t.status !== 'voided' && t.status !== 'returned') return 'song'
    const ghi = String(t.notes || '')
    if (!ghi.includes(DAU_DAO_HOAN_TIEN)) return 'huy-khac'
    if (ghi.includes(DAU_DA_CONG_KHO)) return 'da-tra'
    return ghi.includes(DAU_CHO_HANG_VE) ? 'cho-hang' : 'huy-khac'
}

/**
 * Đơn MII bị TRẢ: huỷ phiếu + xoá nợ S-Retail + giảm thống kê khách trong MỘT giao dịch CSDL, ghi chú phiếu mang dấu
 * DAU_DAO_HOAN_TIEN + DAU_CHO_HANG_VE — cùng bộ dấu với đơn sàn hoàn tiền nên trạm quay nhận kiện NGUYÊN VẸN thì
 * congKhoKhiHangVeNguyenVen cộng kho + đảo giá vốn (cũng là đường `congKho` ở đây dùng). Sau commit: đảo bút toán doanh
 * thu (REV-SALE-/VAT-/…), GIỮ giá vốn COGS- tới khi hàng vào lại kho.
 * Không đụng phiếu đã huỷ (giành trạng thái có điều kiện ⇒ hai lượt / trạm quay đua nhau chỉ một bên làm).
 */
export async function traHangMii(
    sp: SP, sn: string, o: { congKho: boolean; lyDo: string; maKhieuNai: string }, bc: { phu: PhuThuocMii; bayGio: Date },
): Promise<{ daTra: boolean; congKho: number; boQua: string[]; lyDo?: string }> {
    const soPhieu = M.maPhieuMii(sn)
    const maDon = M.maDonMii(sn)
    let r: { daTra: boolean; lyDo?: string }
    try {
        r = await sp.$transaction(async (tx: SP) => {
            const t = await tx.transaction.findUnique({
                where: { receiptNumber: soPhieu },
                select: { id: true, status: true, total: true, amountReceived: true, customerId: true, customerName: true, notes: true },
            })
            if (!t) return { daTra: false, lyDo: 'không có phiếu' }
            const dau = ` | ${DAU_DAO_HOAN_TIEN} ${ngayVNChu(bc.bayGio)}: S-Retail trả hàng, khiếu nại ${o.maKhieuNai} — ${o.lyDo}`.slice(0, 600)
            const gianh = await tx.transaction.updateMany({
                where: { id: t.id, status: { notIn: ['voided', 'returned'] } },
                // dấu ở CUỐI ghi chú (cắt phần đầu nếu dài) — mất dấu là lượt sau không nhận ra phiếu của đường này
                data: { status: 'voided', notes: `${String(t.notes || '').slice(0, 1200)}${dau} ${DAU_CHO_HANG_VE}` },
            })
            if (!gianh.count) return { daTra: false, lyDo: `phiếu đã ở trạng thái ${t.status}` }
            await xoaNoPhieuMii(tx, t, `Trả hàng đơn ${soPhieu} - xóa nợ`)
            return { daTra: true }
        }, { timeout: 30_000 })
    } catch (e: any) {
        return { daTra: false, congKho: 0, boQua: [], lyDo: moTaLoi(e) }
    }
    if (!r.daTra) return { daTra: false, congKho: 0, boQua: [], lyDo: r.lyDo }
    const { thuGhiSo } = await import('../lib/ghiSoDongBo')
    await thuGhiSo(`Trả hàng Shopee MII ${sn}`, () => bc.phu.daoButToanTra(sp, maDon, soPhieu, { daoDoanhThu: true, daoGiaVon: false, viSao: 'S-Retail trả hàng (Shopee MII)' }))
    const boQua: string[] = []
    let congKho = 0
    if (o.congKho) {
        try {
            const k = await bc.phu.congKhoCho(sp, maDon)
            if (k) { congKho = k.congKho; boQua.push(...k.boQua) }
        } catch (e: any) {
            // phiếu vẫn mang dấu chờ ⇒ lượt sau (cong-kho-cho) làm nốt
            boQua.push(`cộng kho hỏng — ${moTaLoi(e).slice(0, 200)}, lượt sau làm nốt`)
        }
    }
    return { daTra: true, congKho, boQua }
}

interface NguCanhTra { phu: PhuThuocMii; bayGio: Date; khoaSo: () => Promise<string | null> }

/** Làm việc ghi sổ của MỘT đơn theo quyết định — lượt đọc và trạm quay dùng chung. Không bao giờ ném. */
async function lamViecTraMii(
    sp: SP, d: { sn: string; maKhieuNai: string; viec: M.ViecTraMii; lyDo: string; ngayPhieu: string | null }, nc: NguCanhTra,
): Promise<{ ok: true; ghiChu: string } | { ok: false; loi: string }> {
    try {
        if (d.viec === 'cong-kho-cho') {
            const k = await nc.phu.congKhoCho(sp, M.maDonMii(d.sn))
            if (!k) return { ok: true, ghiChu: 'phiếu không còn dấu chờ — đã cộng ở lần khác' }
            return { ok: true, ghiChu: `đã cộng kho ${k.congKho} cái${k.boQua.length ? ` · ${k.boQua.join('; ')}` : ''}` }
        }
        if (d.viec !== 'dao-cong-kho' && d.viec !== 'dao-cho-hang') return { ok: false, loi: 'không có việc ghi sổ' }
        const khoa = await nc.khoaSo()
        if (khoa && d.ngayPhieu && d.ngayPhieu <= khoa) return { ok: false, loi: `phiếu ngày ${d.ngayPhieu} nằm trong kỳ đã khoá sổ (tới ${khoa}) — mở khoá thì lượt sau làm` }
        const r = await traHangMii(sp, d.sn, { congKho: d.viec === 'dao-cong-kho', lyDo: d.lyDo, maKhieuNai: d.maKhieuNai }, nc)
        if (!r.daTra) return { ok: false, loi: r.lyDo || 'không huỷ được phiếu' }
        return {
            ok: true,
            ghiChu: `đã huỷ phiếu, xoá nợ S-Retail${d.viec === 'dao-cong-kho' ? `, cộng kho ${r.congKho} cái` : ', chờ kiện về nguyên vẹn mới cộng kho'}${r.boQua.length ? ` · ${r.boQua.join('; ')}` : ''}`,
        }
    } catch (e: any) {
        return { ok: false, loi: moTaLoi(e).slice(0, 300) }
    }
}

interface XetTraMii { dong: DongTraMii; vu: M.VuTraMii; ngayPhieu: string | null }

/** Gom khiếu nại theo đơn → khiếu nại đại diện → quyết định theo SỔ (phiếu, dòng «[Nhận hàng hoàn]» của trạm quay, số lượng đơn). */
async function xetDonTraMii(sp: SP, ds: M.VuTraMii[]): Promise<XetTraMii[]> {
    const theoDon = new Map<string, M.VuTraMii[]>()
    for (const v of ds) theoDon.set(v.sn, [...(theoDon.get(v.sn) || []), v])
    const sns = [...theoDon.keys()]
    if (!sns.length) return []
    // tên `donSo` (không phải `don`): check:cotma tra model theo TÊN biến gần nhất — `g.don.map(d => d.sn)` của lượt đọc phía sau sẽ bị nhận nhầm là OnlineOrder
    const donSo: any[] = await sp.onlineOrder.findMany({
        where: { orderNumber: { in: sns.map(M.maDonMii) } },
        select: { orderNumber: true, internalNote: true, trackingNumber: true, items: { select: { quantity: true } } },
    })
    const phieu: any[] = await sp.transaction.findMany({
        where: { receiptNumber: { in: sns.map(M.maPhieuMii) } },
        select: { receiptNumber: true, status: true, notes: true, transactionDate: true, total: true },
    })
    const donTheoMa = new Map(donSo.map(d => [d.orderNumber, d]))
    const phieuTheoSo = new Map(phieu.map(t => [t.receiptNumber, t]))
    const ra: XetTraMii[] = []
    for (const [sn, cua] of theoDon) {
        const vu = M.vuDaiDien(cua)!
        const d = donTheoMa.get(M.maDonMii(sn))
        const t = phieuTheoSo.get(M.maPhieuMii(sn))
        const bc: M.BoiCanhTraMii = {
            phieu: phieuTraMiiTu(t),
            // chỉ dòng trạm quay ghi từ lúc vụ bắt đầu — lần quét nhầm cũ hơn vụ không phải kiện trả của vụ (lib: locDongTramTheoVu)
            hangVe: hangVeTuGhiChu([M.locDongTramTheoVu(d?.internalNote, M.mocKienTraMii(vu, t?.transactionDate ? new Date(t.transactionDate) : null))]),
            soLuongDon: (d?.items || []).reduce((s: number, i: any) => s + (Number(i.quantity) || 0), 0),
        }
        const qd = M.quyetDinhTraMii(vu, bc)
        ra.push({
            vu,
            ngayPhieu: t?.transactionDate ? ngayVNChu(new Date(t.transactionDate)) : null,
            dong: {
                sn, maKhieuNai: vu.maKhieuNai, soKhieuNai: cua.length, trangThai: vu.trangThai, trangThaiGoc: vu.trangThaiGoc,
                phuongAn: vu.phuongAn, phuongAnGoc: vu.phuongAnGoc, lyDo: vu.lyDo, vanDonTra: vu.vanDonTra,
                vanDonGiao: vu.vanDonGiao || d?.trackingNumber || null,
                hangVeLuc: vu.hangVeLuc ? vu.hangVeLuc.toISOString() : null,
                hanKhieuNai: M.hanKhieuNaiMii(vu.hangVeLuc)?.toISOString() ?? null,
                phieu: bc.phieu, tienPhieu: t ? Number(t.total) || 0 : null, hangVe: bc.hangVe, viec: qd.viec, lyDoViec: qd.lyDo,
            },
        })
    }
    return ra
}

/** Chữ ký nội dung một khiếu nại — đổi mới ghi lại dòng (không tính số dòng: tệp xếp lại dòng không phải thay đổi). */
const dauVuTra = (v: M.VuTraMii) => JSON.stringify([
    v.sn, v.trangThaiGoc, v.phuongAnGoc, v.toanBoGoc, v.soLuong, v.ten, v.phanLoai, v.lyDo, v.ghiChuKhach, v.tienHoan,
    v.khieuNaiLuc?.toISOString() ?? null, v.hoanTienLuc?.toISOString() ?? null, v.dvvcTra, v.vanDonTra,
    v.hangVeLuc?.toISOString() ?? null, v.hanPhanHoi?.toISOString() ?? null, v.lyDoKhieuNai, v.vanDonGiao, v.xuLyKhieuNai, v.ghiChu,
])

const lucSql = (d: Date | null | undefined) => (d ? d.toISOString().replace('Z', '') : null)

const SQL_GHI_TRA = `INSERT INTO "MiiTraHang" ("maKhieuNai","sn","trangThai","trangThaiGoc","phuongAn","phuongAnGoc","toanBo","toanBoGoc",
        "soLuong","ten","phanLoai","lyDo","ghiChuKhach","tienHoan","khieuNaiLuc","hoanTienLuc","dvvcTra","vanDonTra","hangVeLuc",
        "hanPhanHoi","lyDoKhieuNai","vanDonGiao","xuLyKhieuNai","ghiChu","soDong","dau","coTrongTep","lichSu","thayLuc")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::timestamp,$16::timestamp,$17,$18,$19::timestamp,$20::timestamp,
        $21,$22,$23,$24,$25,$26,true,jsonb_build_array(jsonb_build_object('luc', $27::text, 'trangThai', $4::text)),$28::timestamp)
    ON CONFLICT ("maKhieuNai") DO UPDATE SET "sn" = EXCLUDED."sn", "trangThai" = EXCLUDED."trangThai",
        "lichSu" = CASE WHEN "MiiTraHang"."trangThaiGoc" IS DISTINCT FROM EXCLUDED."trangThaiGoc"
            THEN "MiiTraHang"."lichSu" || jsonb_build_array(jsonb_build_object('luc', $27::text, 'trangThai', EXCLUDED."trangThaiGoc"))
            ELSE "MiiTraHang"."lichSu" END,
        "trangThaiGoc" = EXCLUDED."trangThaiGoc", "phuongAn" = EXCLUDED."phuongAn", "phuongAnGoc" = EXCLUDED."phuongAnGoc",
        "toanBo" = EXCLUDED."toanBo", "toanBoGoc" = EXCLUDED."toanBoGoc", "soLuong" = EXCLUDED."soLuong", "ten" = EXCLUDED."ten",
        "phanLoai" = EXCLUDED."phanLoai", "lyDo" = EXCLUDED."lyDo", "ghiChuKhach" = EXCLUDED."ghiChuKhach", "tienHoan" = EXCLUDED."tienHoan",
        "khieuNaiLuc" = EXCLUDED."khieuNaiLuc", "hoanTienLuc" = EXCLUDED."hoanTienLuc", "dvvcTra" = EXCLUDED."dvvcTra",
        "vanDonTra" = EXCLUDED."vanDonTra", "hangVeLuc" = EXCLUDED."hangVeLuc", "hanPhanHoi" = EXCLUDED."hanPhanHoi",
        "lyDoKhieuNai" = EXCLUDED."lyDoKhieuNai", "vanDonGiao" = EXCLUDED."vanDonGiao", "xuLyKhieuNai" = EXCLUDED."xuLyKhieuNai",
        "ghiChu" = EXCLUDED."ghiChu", "soDong" = EXCLUDED."soDong", "dau" = EXCLUDED."dau", "coTrongTep" = true, "thayLuc" = EXCLUDED."thayLuc"`

/** Lưu khiếu nại (chỉ dòng ĐỔI) + đánh dấu mã không còn trong tệp. Trả khiếu nại MỚI và khiếu nại VỪA sang «kiện đã về». */
async function luuVuTraMii(sp: SP, ds: M.VuTraMii[], bayGio: Date): Promise<{ moi: M.VuTraMii[]; vuaVe: M.VuTraMii[] }> {
    const cu: any[] = ds.length
        ? await sp.$queryRawUnsafe(`SELECT "maKhieuNai","trangThai","dau","coTrongTep" FROM "MiiTraHang" WHERE "maKhieuNai" = ANY($1::text[])`, ds.map(v => v.maKhieuNai))
        : []
    const theoMa = new Map(cu.map(r => [r.maKhieuNai, r]))
    const moi: M.VuTraMii[] = []
    const vuaVe: M.VuTraMii[] = []
    const luc = bayGio.toISOString()
    for (const v of ds) {
        const c = theoMa.get(v.maKhieuNai)
        if (!c) moi.push(v)
        else if (c.trangThai !== 'HANG_DA_VE' && v.trangThai === 'HANG_DA_VE') vuaVe.push(v)
        const dau = dauVuTra(v)
        if (c && c.dau === dau && c.coTrongTep) continue
        await sp.$executeRawUnsafe(SQL_GHI_TRA,
            v.maKhieuNai, v.sn, v.trangThai, v.trangThaiGoc.slice(0, 300), v.phuongAn, v.phuongAnGoc.slice(0, 200), v.toanBo, v.toanBoGoc.slice(0, 200),
            v.soLuong, v.ten.slice(0, 500), v.phanLoai.slice(0, 300), v.lyDo?.slice(0, 500) ?? null, v.ghiChuKhach?.slice(0, 1000) ?? null, v.tienHoan,
            lucSql(v.khieuNaiLuc), lucSql(v.hoanTienLuc), v.dvvcTra?.slice(0, 200) ?? null, v.vanDonTra, lucSql(v.hangVeLuc), lucSql(v.hanPhanHoi),
            v.lyDoKhieuNai?.slice(0, 500) ?? null, v.vanDonGiao, v.xuLyKhieuNai?.slice(0, 300) ?? null, v.ghiChu?.slice(0, 1000) ?? null, v.soDong, dau,
            luc, luc.replace('Z', ''),
        )
    }
    await sp.$executeRawUnsafe(
        `UPDATE "MiiTraHang" SET "coTrongTep" = false, "thayLuc" = now() WHERE "coTrongTep" AND NOT ("maKhieuNai" = ANY($1::text[]))`,
        ds.map(v => v.maKhieuNai),
    )
    return { moi, vuaVe }
}

const gioNgayVN = (d: Date) => {
    const s = new Date(d.getTime() + 7 * 3600_000).toISOString()
    return `${s.slice(11, 16)} ${s.slice(8, 10)}/${s.slice(5, 7)}`
}

/** Báo chủ shop: yêu cầu trả/hoàn MỚI (bỏ yêu cầu khách đã huỷ), kiện trả VỪA về kho, đơn vừa ghi sổ trả hàng. */
async function baoTraHangMii(sp: SP, phu: PhuThuocMii, t: { moi: M.VuTraMii[]; vuaVe: M.VuTraMii[] }, kq: KetQuaLuotMii, bayGio: Date): Promise<void> {
    const moi = t.moi.filter(v => v.trangThai !== 'DA_HUY')
    if (moi.length) {
        const traHang = moi.filter(v => v.phuongAn === 'TRA_HANG').length
        const hoanNgay = moi.filter(v => v.phuongAn === 'HOAN_TIEN').length
        const khac = moi.length - traHang - hoanNgay
        const phan = [
            traHang ? `${traHang} trả hàng & hoàn tiền (kiện sẽ về kho)` : '',
            hoanNgay ? `${hoanNgay} hoàn tiền ngay (khách giữ hàng)` : '',
            khac ? `${khac} phương án khác` : '',
        ].filter(Boolean)
        await phu.baoTraHang(sp, `↩️ ${moi.length} yêu cầu trả hàng/hoàn tiền Shopee MII`, `${phan.join(' · ')}. Xem tab Shopee MII → Trả hàng / Hoàn tiền.`)
    }
    const ve = [...t.vuaVe, ...moi.filter(v => v.trangThai === 'HANG_DA_VE')]
    if (ve.length) {
        const han = ve.map(v => M.hanKhieuNaiMii(v.hangVeLuc)).filter((x): x is Date => !!x).sort((a, b) => a.getTime() - b.getTime())[0]
        const loiHan = !han ? '' : han.getTime() < bayGio.getTime() ? ` (hạn đã qua lúc ${gioNgayVN(han)})` : ` (sớm nhất trước ${gioNgayVN(han)})`
        await phu.baoTraHang(sp, `📦 ${ve.length} kiện trả Shopee MII đã về — kiểm ở trạm quay`,
            `Quét mã vận đơn trả ở trạm quay, quay video mở kiện, chọn tình trạng: nguyên vẹn thì tự nhập lại kho. Hàng hư/sai/thiếu thì khiếu nại S-Retail trong 2 ngày kể từ lúc nhận kiện${loiHan}.`)
    }
    const daLam = kq.traHang.filter(d => d.ketQua === 'da-lam')
    if (daLam.length) {
        await phu.baoTraHang(sp, `🧾 Shopee MII: đã ghi sổ ${daLam.length} đơn trả hàng`, daLam.map(d => `${M.maDonMii(d.sn)}: ${d.lyDoViec}`).join(' · '))
    }
}

/** Dòng bảng → khiếu nại (để trạm quay / trang xem quyết định mà không tải lại tệp). */
const vuTuDong = (r: any): M.VuTraMii => {
    const ngay = (x: any) => (x ? new Date(x) : null)
    return {
        soDong: Number(r.soDong) || 0, maKhieuNai: r.maKhieuNai, sn: r.sn, ngayDat: null, ten: r.ten || '', phanLoai: r.phanLoai || '', donGia: null,
        khieuNaiLuc: ngay(r.khieuNaiLuc), trangThaiGoc: r.trangThaiGoc || '', trangThai: M.trangThaiTraMii(r.trangThaiGoc),
        toanBo: r.toanBo ?? null, toanBoGoc: r.toanBoGoc || '', soLuong: r.soLuong ?? null, phuongAnGoc: r.phuongAnGoc || '',
        phuongAn: M.phuongAnTraMii(r.phuongAnGoc), lyDo: r.lyDo ?? null, ghiChuKhach: r.ghiChuKhach ?? null,
        tienHoan: r.tienHoan == null ? null : Number(r.tienHoan), hoanTienLuc: ngay(r.hoanTienLuc), dvvcTra: r.dvvcTra ?? null,
        vanDonTra: r.vanDonTra ?? null, hangVeLuc: ngay(r.hangVeLuc), hanPhanHoi: ngay(r.hanPhanHoi), lyDoKhieuNai: r.lyDoKhieuNai ?? null,
        vanDonGiao: r.vanDonGiao ?? null, xuLyKhieuNai: r.xuLyKhieuNai ?? null, ghiChu: r.ghiChu ?? null,
    }
}

export interface DongTraMiiXem extends DongTraMii {
    coTrongTep: boolean
    ten: string
    phanLoai: string
    ghiChuKhach: string | null
    khieuNaiLuc: string | null
    hoanTienLuc: string | null
    dvvcTra: string | null
    lichSu: { luc: string; trangThai: string }[]
}

/** Trang Shopee MII: mọi đơn có khiếu nại đã lưu (mới nhất trước), quyết định tính LẠI theo sổ lúc xem. */
export async function docTraHangMii(sp: SP, gioiHan = 200): Promise<DongTraMiiXem[]> {
    if (!(await coBangTraMii(sp))) return []
    const dong: any[] = await sp.$queryRawUnsafe(`SELECT * FROM "MiiTraHang" ORDER BY "khieuNaiLuc" DESC NULLS LAST, "taoLuc" DESC LIMIT $1`, Math.max(1, Math.min(1000, gioiHan)))
    const vu = dong.map(vuTuDong)
    const xet = await xetDonTraMii(sp, vu)
    const theoMa = new Map(dong.map(r => [r.maKhieuNai, r]))
    return xet.map(x => {
        const r = theoMa.get(x.vu.maKhieuNai) || {}
        return {
            ...x.dong, coTrongTep: r.coTrongTep !== false, ten: x.vu.ten, phanLoai: x.vu.phanLoai, ghiChuKhach: x.vu.ghiChuKhach,
            khieuNaiLuc: x.vu.khieuNaiLuc?.toISOString() ?? null, hoanTienLuc: x.vu.hoanTienLuc?.toISOString() ?? null, dvvcTra: x.vu.dvvcTra,
            lichSu: Array.isArray(r.lichSu) ? r.lichSu.slice(-20) : [],
        }
    }).sort((a, b) => String(b.khieuNaiLuc || '').localeCompare(String(a.khieuNaiLuc || '')))
}

/** Trạm quay: mã vận đơn TRẢ trên kiện → mã đơn MII-<sn> (null = không phải kiện trả MII đã biết). */
export async function timDonMiiTheoVanDonTra(sp: SP, ma: string): Promise<string | null> {
    const m = String(ma || '').replace(/\s+/g, '').toUpperCase()
    if (m.length < 5 || !(await coBangTraMii(sp))) return null
    const r: any[] = await sp.$queryRawUnsafe(
        `SELECT "sn" FROM "MiiTraHang" WHERE upper("vanDonTra") = $1 ORDER BY "khieuNaiLuc" DESC NULLS LAST LIMIT 1`, m,
    ).catch(() => [])
    return r?.[0]?.sn ? M.maDonMii(String(r[0].sn)) : null
}

/** Trạm quay: khiếu nại đại diện + quyết định hiện tại của MỘT đơn MII (null = đơn không có khiếu nại đã lưu). */
export async function vuTraMiiCuaDon(sp: SP, maDon: string): Promise<{ dong: DongTraMii; vu: M.VuTraMii; ngayPhieu: string | null } | null> {
    const sn = String(maDon || '').replace(/^MII-/, '')
    if (!sn || !(await coBangTraMii(sp))) return null
    const dong: any[] = await sp.$queryRawUnsafe(`SELECT * FROM "MiiTraHang" WHERE "sn" = $1`, sn).catch(() => [])
    if (!dong.length) return null
    return (await xetDonTraMii(sp, dong.map(vuTuDong)))[0] ?? null
}

/**
 * Trạm quay vừa ghi lần nhận kiện của một đơn MII (routes/onlineOrders.ts nhan-hang-hoan, SAU khi đã ghi dòng «[Nhận hàng
 * hoàn]») ⇒ quyết lại ngay theo khiếu nại đã lưu, khỏi chờ lượt đọc mỗi giờ. Chỉ ghi khi kênh MII bật «Tự lên phiếu» và
 * công tắc đảo phiếu hoàn tiền đang bật — cùng điều kiện với lượt đọc. Không bao giờ ném.
 */
export async function xuLyTraMiiSauTram(sp: SP, maDon: string, phu: PhuThuocMii = PHU_THUOC_THAT): Promise<{ viec: M.ViecTraMii; lyDo: string; daLam: boolean; loi?: string } | null> {
    try {
        const x = await vuTraMiiCuaDon(sp, maDon)
        if (!x) return null
        const { viec, lyDoViec } = x.dong
        if (viec !== 'dao-cong-kho' && viec !== 'dao-cho-hang' && viec !== 'cong-kho-cho') return { viec, lyDo: lyDoViec, daLam: false }
        const kenh = await sp.onlineChannel.findFirst({ where: { platform: M.NEN_TANG_MII, status: 'active' }, select: { syncEnabled: true } })
        if (!kenh?.syncEnabled || !phu.choPhepDaoTra()) return { viec, lyDo: `${lyDoViec} (chưa bật tự ghi sổ — chưa làm)`, daLam: false }
        let khoa: string | null | undefined
        const r = await lamViecTraMii(sp, { sn: x.dong.sn, maKhieuNai: x.dong.maKhieuNai, viec, lyDo: lyDoViec, ngayPhieu: x.ngayPhieu }, {
            phu, bayGio: new Date(), khoaSo: async () => (khoa !== undefined ? khoa : (khoa = await phu.docKhoaSo(sp))),
        })
        if (!r.ok) return { viec, lyDo: lyDoViec, daLam: false, loi: r.loi }
        await phu.baoTraHang(sp, `🧾 Shopee MII: ${M.maDonMii(x.dong.sn)} trả hàng đã ghi sổ`, `Trạm quay nhận kiện — ${r.ghiChu}`).catch(() => { })
        return { viec, lyDo: `${lyDoViec} — ${r.ghiChu}`, daLam: true }
    } catch (e: any) {
        return { viec: 'khong', lyDo: 'không xét được vụ trả', daLam: false, loi: moTaLoi(e).slice(0, 200) }
    }
}

// ─── Một lượt ────────────────────────────────────────────────────────────────────

export interface TuyChonLuotMii {
    /** lưu đơn + bảng giá + nhật ký (false = đọc thử, không ghi gì) */
    luu: boolean
    /** lên / huỷ phiếu (cần luu) */
    ghiSo: boolean
    nguon: 'cron' | 'tay' | 'thu'
    /** đọc thử khi chưa có kênh: mã tệp lấy từ link */
    maTep?: string
    /** bắn thông báo đơn mới (cron bỏ ở lượt ĐẦU TIÊN kẻo cả tuần đơn cũ dội vào) */
    baoDonMoi?: boolean
    bayGio?: Date
    phu?: PhuThuocMii
}

const dauDong = (ds: { modelId: string | null; soLuong: number | null }[]) =>
    ds.map(d => `${d.modelId}×${d.soLuong}`).sort().join(',')

export async function chayLuotMii(sp: SP, kenh: any | null, o: TuyChonLuotMii): Promise<KetQuaLuotMii> {
    const phu = o.phu || PHU_THUOC_THAT
    const bayGio = o.bayGio || new Date()
    const luu = !!o.luu
    const ghiSo = luu && !!o.ghiSo
    const kq = ketQuaRong(luu, ghiSo)
    kq.batDau = bayGio.toISOString()
    try {
        const maTep = o.maTep || kenh?.shopId || M.maTepTuLink(kenh?.shopUrl)
        if (!maTep) throw new LoiTepMii('kênh chưa có link tệp Google Sheet', 'thieu-link')
        const tep = await phu.taiTep(sp, maTep)
        kq.tep = { ten: tep.ten, suaLuc: tep.suaLuc, taiKhoan: tep.taiKhoan }

        const tSp = M.timBang(tep.bang, M.BAT_BUOC_SP)
        const tDon = M.timBang(tep.bang, M.BAT_BUOC_DON)
        kq.bang = { sanPham: tSp?.ten ?? null, donHang: tDon?.ten ?? null, traHang: null }
        if (!tDon) throw new LoiTepMii(`không thấy trang đơn hàng — cần dòng tiêu đề có các cột: ${M.BAT_BUOC_DON.join(', ')}`, 'thieu-tab-don')
        const sp1 = tSp ? M.docBangSanPham(tSp) : { sp: [], boQua: [`không thấy trang bảng giá (cần cột ${M.BAT_BUOC_SP.join(', ')}) — mọi đơn sẽ bị giữ vì thiếu giá`] }
        const dd = M.docDongDon(tDon)
        const g = M.gomDon(dd.dong)
        kq.soSanPham = sp1.sp.length
        kq.soDong = dd.dong.length
        kq.soDon = g.don.length
        kq.trungYHet = g.trungYHet
        kq.boQua = [...sp1.boQua, ...dd.boQua].slice(0, 50)
        for (const d of g.don) kq.theoTrangThai[d.trangThai || 'KHAC'] = (kq.theoTrangThai[d.trangThai || 'KHAC'] || 0) + 1

        // ── Dữ liệu Kengi cần để ghép ──
        const hang: M.HangKho[] = await sp.product.findMany({
            select: { id: true, sku: true, name: true, bundleId: true, mergedIntoId: true, mergedRate: true, productType: true },
        })
        const kho = new M.ChiMucKho(hang)
        const anhXa: any[] = await sp.skuMapping.findMany({ where: { platform: M.NEN_TANG_MII } })
        const tay = new Map<string, M.AnhXaMii>(anhXa.map(a => [String(a.platformSku).trim(), {
            modelId: String(a.platformSku).trim(), productId: a.productId || null, bundleId: a.bundleId || null, heSo: Number(a.conversionRate) || 1,
        }]))
        const daLuuSp = await docMiiSanPham(sp)
        const spLuu = new Map(daLuuSp.map(x => [x.modelId, x]))
        const spTheoMa = new Map(sp1.sp.map(x => [x.modelId, x]))
        const demPhanLoai = new Map<string, number>()
        for (const x of sp1.sp) if (x.itemId) demPhanLoai.set(x.itemId, (demPhanLoai.get(x.itemId) || 0) + 1)

        const sns = g.don.map(d => d.sn)
        const donCu: any[] = sns.length ? await sp.onlineOrder.findMany({ where: { orderNumber: { in: sns.map(M.maDonMii) } }, include: { items: true } }) : []
        const theoSoDon = new Map(donCu.map(d => [d.orderNumber, d]))
        const phieuCu: any[] = sns.length ? await sp.transaction.findMany({ where: { receiptNumber: { in: sns.map(M.maPhieuMii) } }, select: { id: true, receiptNumber: true, status: true } }) : []
        const theoSoPhieu = new Map(phieuCu.map(t => [t.receiptNumber, t]))

        let bc: BoiCanh | null = null
        const boiCanh = async (): Promise<BoiCanh> => {
            if (bc) return bc
            const u = await sp.user.findFirst({ where: { role: { in: ['admin', 'owner', 'manager'] } }, orderBy: { createdAt: 'asc' }, select: { id: true } })
            if (!u) throw new LoiTepMii('cửa hàng không có tài khoản quản lý để đứng tên phiếu', 'thieu-nguoi-dung-ten')
            const k = await khachMii(sp)
            bc = { userId: u.id, khachId: k.id, bayGio, phu }
            return bc
        }

        const chuaNoi = new Map<string, MaChuaNoi & { don: Set<string> }>()
        const thieuGia = new Map<string, MaThieuGia & { don: Set<string> }>()
        const chiTrongDon = new Map<string, { modelId: string; ten: string; phanLoai: string }>()
        const donMoiCho: M.DonMii[] = []

        for (const don of g.don) {
            const cu = theoSoDon.get(M.maDonMii(don.sn))
            const phieu = theoSoPhieu.get(M.maPhieuMii(don.sn))
            const daGhi = !!phieu
            const giaDaLuu = (modelId: string) => cu?.items?.find((i: any) => i.externalItemId === modelId && Number(i.unitPrice) > 0)?.unitPrice ?? null
            const kh = M.lapKeHoachDon(don,
                (modelId) => {
                    const l = spLuu.get(modelId)
                    if (l?.giaTay && l.giaTay > 0) return { gia: l.giaTay, nguon: 'tay' }
                    const s = spTheoMa.get(modelId)
                    const vat = s ? s.vat : (l?.vat ?? null)
                    const luuGia = giaDaLuu(modelId)
                    if (luuGia) return { gia: Number(luuGia), nguon: 'da-luu', vat }
                    if (s?.gia) return { gia: s.gia, nguon: 'bang', vat }
                    if (!s && l?.giaNhap && l.giaNhap > 0) return { gia: l.giaNhap, nguon: 'bang', vat }
                    return { gia: null, nguon: null, vat }
                },
                (d) => {
                    const s = spTheoMa.get(d.modelId!)
                    const l = spLuu.get(d.modelId!)
                    return M.khopHang({
                        modelId: d.modelId!,
                        ten: s?.ten || l?.ten || d.ten,
                        phanLoai: s?.phanLoai || l?.phanLoai || d.phanLoai,
                        motPhanLoai: s?.itemId ? demPhanLoai.get(s.itemId) === 1 : false,
                    }, kho, tay)
                })

            // gom mã chưa nối / thiếu giá (chỉ đơn CHƯA ghi sổ, không huỷ — đơn đã ghi thì dòng đã chốt)
            if (!daGhi && don.trangThai !== 'CANCELLED') {
                for (const d of kh.dong) {
                    if (!d.modelId) continue
                    if (!spTheoMa.has(d.modelId)) chiTrongDon.set(d.modelId, { modelId: d.modelId, ten: d.ten, phanLoai: d.phanLoai })
                    if (!d.hang) {
                        const s = spTheoMa.get(d.modelId)
                        const c = chuaNoi.get(d.modelId) || { modelId: d.modelId, ten: s?.ten || d.ten, phanLoai: s?.phanLoai || d.phanLoai, soDon: 0, lyDo: d.lyDoKhop, goiY: d.goiY, don: new Set<string>() }
                        c.don.add(don.sn); c.soDon = c.don.size
                        chuaNoi.set(d.modelId, c)
                    }
                    if (!d.donGia) {
                        const c = thieuGia.get(d.modelId) || { modelId: d.modelId, ten: d.ten, phanLoai: d.phanLoai, soDon: 0, don: new Set<string>() }
                        c.don.add(don.sn); c.soDon = c.don.size
                        thieuGia.set(d.modelId, c)
                    }
                }
            }
            if (M.choGiaoMii(don.trangThai) && !daGhi) kq.choGiao++

            // ── lưu đơn ──
            let donId: string | null = cu?.id ?? null
            if (luu && don.trangThai) {
                const chung = {
                    status: don.trangThai,
                    externalStatus: don.trangThaiGoc.slice(0, 500),
                    trackingNumber: don.vanDon,
                    shippingCarrier: don.dvvc,
                    shippedAt: don.giaoLuc,
                    deliveredAt: don.giaoNoiDiaLuc,
                    shipByDate: don.hanGiao,
                    note: M.ghiChuDonMii(don) || null,
                    syncedAt: bayGio,
                }
                const dongDon = kh.dong.map(d => ({
                    productId: d.hang?.id ?? null,
                    externalItemId: d.modelId,
                    productName: [d.ten || d.hang?.name || `Mã ${d.modelId}`, d.phanLoai].filter(Boolean).join(' — ').slice(0, 500),
                    sku: d.hang?.sku ?? null,
                    quantity: d.soLuong || 0,
                    unitPrice: d.donGia || 0,
                    discount: 0,
                    lineTotal: d.thanhTien,
                }))
                try {
                    if (!cu) {
                        const moi = await sp.onlineOrder.create({
                            data: {
                                orderNumber: M.maDonMii(don.sn), channelId: kenh?.id ?? null, channelName: kenh?.name ?? M.TEN_KENH_MII,
                                platform: M.NEN_TANG_MII, customerName: M.TEN_NGUOI_MUA_MII, externalOrderId: don.sn,
                                subtotal: kh.tong, total: kh.tong, netRevenue: kh.tong, platformFee: 0, paymentStatus: 'unpaid',
                                createdAt: don.ngayDat || bayGio,
                                ...chung,
                                items: { create: dongDon },
                            },
                            select: { id: true },
                        })
                        donId = moi.id
                        kq.donMoi++
                        // chỉ đơn CHƯA gói mới cần báo đi gói — đơn về đã có mã vận đơn là đã gói (chủ shop 30/11/2026)
                        if (don.trangThai === 'READY_TO_SHIP') donMoiCho.push(don)
                    } else {
                        const doi: any = {}
                        for (const [k, v] of Object.entries(chung)) {
                            if (k === 'syncedAt') continue
                            const a = (cu as any)[k], b = v as any
                            const giong = a instanceof Date || b instanceof Date ? (a ? new Date(a).getTime() : null) === (b ? new Date(b).getTime() : null) : (a ?? null) === (b ?? null)
                            if (!giong) doi[k] = v
                        }
                        // đã lên phiếu: dòng hàng + tiền ĐÃ CHỐT theo phiếu — không sửa theo tệp, chỉ báo nếu lệch
                        if (daGhi) {
                            const a = dauDong((cu.items || []).map((i: any) => ({ modelId: i.externalItemId, soLuong: i.quantity })))
                            const b = dauDong(kh.dong)
                            if (a !== b) kq.lechSauGhi.push({ sn: don.sn, lyDo: `phiếu ghi ${a} — tệp nay ghi ${b}` })
                        } else {
                            const a = JSON.stringify((cu.items || []).map((i: any) => [i.externalItemId, i.quantity, i.productId ?? null, Number(i.unitPrice) || 0]).sort())
                            const b = JSON.stringify(dongDon.map(i => [i.externalItemId, i.quantity, i.productId, i.unitPrice]).sort())
                            if (a !== b || Number(cu.total) !== kh.tong) {
                                doi.items = { deleteMany: {}, create: dongDon }
                                doi.subtotal = kh.tong; doi.total = kh.tong; doi.netRevenue = kh.tong
                            }
                        }
                        if (Object.keys(doi).length) {
                            await sp.onlineOrder.update({ where: { id: cu.id }, data: { ...doi, syncedAt: bayGio } })
                            kq.capNhat++
                        }
                        // «Chờ xác nhận» ⇒ «Chờ giao hàng» (chưa có mã vận đơn): lúc này mới cần đi gói — báo như đơn mới về
                        if (cu.status === 'UNPAID' && don.trangThai === 'READY_TO_SHIP') donMoiCho.push(don)
                    }
                } catch (e: any) {
                    kq.loiGhi.push({ sn: don.sn, loi: `lưu đơn hỏng — ${moTaLoi(e)}` })
                    continue
                }
            }

            // ── ghi sổ / huỷ ──
            if (!daGhi) {
                if (kh.ghiDuoc) {
                    kq.seGhi++; kq.tongSeGhi += kh.tong
                    if (ghiSo && donId) {
                        const r = await ghiSoDonMii(sp, don, kh, donId, await boiCanh())
                        if (r.ok) { kq.daGhi++; kq.tongDaGhi += kh.tong }
                        else kq.loiGhi.push({ sn: don.sn, loi: r.loi })
                    }
                } else if (M.ghiSoDuoc(don.trangThai) || !don.trangThai) {
                    kq.giuLai.push({ sn: don.sn, trangThai: don.trangThaiGoc.slice(0, 80), lyDo: kh.lyDo.slice(0, 8) })
                }
            } else if (don.trangThai === 'CANCELLED' && !['voided', 'returned'].includes(String(phieu.status))) {
                kq.seHuy++
                if (ghiSo && donId) {
                    const r = await huyDonMii(sp, don.sn, donId, await boiCanh())
                    if (r.daHuy) kq.daHuy++
                    else if (r.lyDo && !/^phiếu đã ở trạng thái/.test(r.lyDo)) kq.loiGhi.push({ sn: don.sn, loi: `huỷ phiếu hỏng — ${r.lyDo}` })
                }
            } else if (M.chuaBanGiaoMii(don.trangThai)) {
                kq.lui.push({ sn: don.sn, trangThai: don.trangThaiGoc.slice(0, 80) })
            }
        }

        kq.chuaNoi = [...chuaNoi.values()].map(({ don: _d, ...x }) => x).sort((a, b) => b.soDon - a.soDon)
        kq.thieuGia = [...thieuGia.values()].map(({ don: _d, ...x }) => x).sort((a, b) => b.soDon - a.soDon)

        // ── tab «5. Trả hàng hoàn tiền» (07/12/2026): SAU vòng đơn — phiếu vừa lên ở lượt này cũng được xét ──
        const tTra = M.timBang(tep.bang, M.BAT_BUOC_TRA)
        kq.bang.traHang = tTra?.ten ?? null
        const tra = tTra ? M.docBangTraHang(tTra) : { vu: [] as M.VuTraMii[], boQua: [] as string[] }
        kq.soVuTra = tra.vu.length
        for (const v of tra.vu) kq.theoTrangThaiTra[v.trangThai] = (kq.theoTrangThaiTra[v.trangThai] || 0) + 1
        kq.boQua = [...kq.boQua, ...tra.boQua].slice(0, 50)
        const choPhepTra = phu.choPhepDaoTra()
        let khoaSo: string | null | undefined
        const nc: NguCanhTra = { phu, bayGio, khoaSo: async () => (khoaSo !== undefined ? khoaSo : (khoaSo = await phu.docKhoaSo(sp))) }
        for (const x of await xetDonTraMii(sp, tra.vu)) {
            const d = x.dong
            if (d.viec === 'cho-chu-shop') kq.choChuShopTra++
            if (d.viec === 'dao-cong-kho' || d.viec === 'dao-cho-hang' || d.viec === 'cong-kho-cho') {
                kq.seDaoTra++
                if (!ghiSo || !choPhepTra) d.ketQua = 'chua-bat'
                else {
                    const r = await lamViecTraMii(sp, { sn: d.sn, maKhieuNai: d.maKhieuNai, viec: d.viec, lyDo: d.lyDoViec, ngayPhieu: x.ngayPhieu }, nc)
                    if (r.ok) { kq.daDaoTra++; d.ketQua = 'da-lam'; d.lyDoViec = `${d.lyDoViec} — ${r.ghiChu}`.slice(0, 500) }
                    else { d.ketQua = 'loi'; d.loi = r.loi; kq.loiGhi.push({ sn: d.sn, loi: `trả hàng — ${r.loi}` }) }
                }
            }
            kq.traHang.push(d)
        }

        if (luu) {
            await damBaoBangMii(sp)
            await luuBangGia(sp, sp1.sp, [...chiTrongDon.values()])
            // Tiền khách trả từng món của đơn nhiều món: tệp chỉ giữ ~7 ngày, hoá đơn xuất sau đó vẫn cần (services/giaKhachMii).
            // Hỏng thì đơn đó chưa xuất được hoá đơn — không được kéo đổ cả lượt đọc đơn.
            await luuGiaKhachMon(sp, g.don.map(d => ({ sn: d.sn, mon: giaKhachMonCuaDon(d) })))
                .catch(e => console.warn(`[MII] lưu tiền khách trả từng món hỏng — ${moTaLoi(e)}`))
            // bảng giữ lần đọc cuối khi tab trả hàng biến mất / đổi tên (không đánh dấu cả bảng «không còn trong tệp»)
            const traMoi = tTra ? await luuVuTraMii(sp, tra.vu, bayGio) : { moi: [], vuaVe: [] }
            if (o.baoDonMoi) await baoTraHangMii(sp, phu, traMoi, kq, bayGio).catch(() => { })
            if (o.baoDonMoi && donMoiCho.length) {
                const han = donMoiCho.map(d => d.hanGiao).filter((x): x is Date => !!x).sort((a, b) => a.getTime() - b.getTime())[0]
                const hanVN = han ? new Date(han.getTime() + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : null
                await phu.baoDonMoi(sp, `🛒 ${donMoiCho.length} đơn Shopee MII mới chưa gói`,
                    `Cần đóng gói giao ĐVVC${hanVN ? ` — sớm nhất trước ${hanVN.slice(11)} ngày ${hanVN.slice(8, 10)}/${hanVN.slice(5, 7)}` : ''}`).catch(() => { })
            }
        }
        kq.ok = true
    } catch (e: any) {
        kq.ok = false
        kq.loi = e instanceof LoiTepMii ? e.message : `lỗi khi đọc tệp — ${moTaLoi(e)}`
        kq.maLoi = e instanceof LoiTepMii ? e.ma : 'loi'
    }
    kq.ketThuc = new Date().toISOString()
    if (luu) await ghiNhatKy(sp, kenh?.id ?? null, o.nguon, kq).catch((e: any) => console.error(`[MII] không ghi được nhật ký lượt — ${moTaLoi(e)}`))
    return kq
}

async function ghiNhatKy(sp: SP, channelId: string | null, nguon: string, kq: KetQuaLuotMii): Promise<void> {
    await damBaoBangMii(sp)
    await sp.$executeRawUnsafe(
        `INSERT INTO "MiiLuotDoc" ("id","channelId","batDau","ketThuc","nguon","ghiSo","ok","loi","ketQua") VALUES ($1,$2,$3::timestamp,$4::timestamp,$5,$6,$7,$8,$9::jsonb)`,
        randomUUID(), channelId, kq.batDau.replace('Z', ''), (kq.ketThuc || kq.batDau).replace('Z', ''), nguon, kq.ghiSo, kq.ok, kq.loi,
        JSON.stringify({ ...kq, giuLai: kq.giuLai.slice(0, 100), chuaNoi: kq.chuaNoi.slice(0, 100), thieuGia: kq.thieuGia.slice(0, 100) }),
    )
    await sp.$executeRawUnsafe(`DELETE FROM "MiiLuotDoc" WHERE "batDau" < now() - interval '30 days'`)
}

export async function docNhatKyMii(sp: SP, channelId: string | null, n = 10): Promise<any[]> {
    if (!(await coBangMii(sp))) return []
    return sp.$queryRawUnsafe(
        `SELECT "id","batDau","ketThuc","nguon","ghiSo","ok","loi","ketQua" FROM "MiiLuotDoc" WHERE $1::text IS NULL OR "channelId" = $1 ORDER BY "batDau" DESC LIMIT $2`,
        channelId, Math.max(1, Math.min(50, n)),
    )
}

// ─── Giành lượt + nhịp mỗi giờ ───────────────────────────────────────────────────

/** Giành lượt trên chính hàng kênh (CAS lastSyncAt): nhiều bản Cloud Run / bấm hai lần ⇒ chỉ một lượt chạy. */
export async function gianhLuotMii(sp: SP, kenh: { id: string; lastSyncAt: Date | null }, cachPhut: number, bayGio = new Date()): Promise<boolean> {
    if (kenh.lastSyncAt && bayGio.getTime() - new Date(kenh.lastSyncAt).getTime() < cachPhut * 60_000) return false
    const r = await sp.onlineChannel.updateMany({ where: { id: kenh.id, lastSyncAt: kenh.lastSyncAt ?? null }, data: { lastSyncAt: bayGio } })
    return r.count > 0
}

const SCHEMA_RE = /^[A-Za-z0-9_]+$/

/** Nhịp mỗi giờ (routes/cronTick.ts): mọi cửa hàng có kênh MII đang bật. Tuần tự (pool prod = 1). */
export async function nhipMii(nganSachMs = 45_000): Promise<string> {
    const { registryPrisma, getStorePrisma, giuClient } = await import('../lib/prisma')
    const hetHan = Date.now() + nganSachMs
    let stores: any[]
    try {
        stores = await (registryPrisma as any).store.findMany({ where: { status: 'active', hasOnlineChannels: true }, select: { schema: true, code: true } })
    } catch (e: any) {
        return 'loi: ' + moTaLoi(e).slice(0, 80)
    }
    const ra: string[] = []
    for (const s of stores) {
        const schema = String(s.schema || '')
        if (!SCHEMA_RE.test(schema)) continue
        if (Date.now() > hetHan) { ra.push('het-gio'); break }
        try {
            const co: any[] = await (registryPrisma as any).$queryRawUnsafe(`SELECT to_regclass('"${schema}"."OnlineChannel"') IS NOT NULL AS co`)
            if (!co?.[0]?.co) continue
            const n: any[] = await (registryPrisma as any).$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "${schema}"."OnlineChannel" WHERE platform = $1 AND status = 'active'`, M.NEN_TANG_MII)
            if (!(Number(n?.[0]?.n) > 0)) continue
            const nha = giuClient(schema)
            try {
                const sp = getStorePrisma(schema)
                const kenhs: any[] = await sp.onlineChannel.findMany({ where: { platform: M.NEN_TANG_MII, status: 'active' } })
                for (const k of kenhs) {
                    if (!(await gianhLuotMii(sp, k, 50))) { ra.push(`${s.code}:chua-toi-gio`); continue }
                    const kq = await chayLuotMii(sp, k, { luu: true, ghiSo: !!k.syncEnabled, nguon: 'cron', baoDonMoi: !!k.lastSyncAt })
                    if (!kq.ok) console.warn(`[MII] ${s.code}/${k.name}: ${kq.loi}`)
                    else if (kq.daGhi || kq.daHuy || kq.donMoi || kq.loiGhi.length || kq.daDaoTra) {
                        console.log(`[MII] ${s.code}/${k.name}: ${kq.soDon} đơn · mới ${kq.donMoi} · lên phiếu ${kq.daGhi} (${kq.tongDaGhi}đ) · huỷ ${kq.daHuy} · trả hàng ${kq.daDaoTra}/${kq.seDaoTra} · giữ ${kq.giuLai.length} · lỗi ${kq.loiGhi.length}`)
                    }
                    ra.push(`${s.code}:${kq.ok ? `ok ${kq.daGhi}/${kq.seGhi}` : 'loi ' + (kq.maLoi || '')}`)
                }
                // Bảng đối soát (đơn giá xuất hoá đơn) — hỏng thì nằm ở hàng nguồn của nó, không kéo theo lượt đọc đơn
                if (hetHan - Date.now() > 15_000) {
                    const { nhipDoiSoat } = await import('./doiSoatMii')
                    const ds = await nhipDoiSoat(sp).catch((e: any) => { console.warn(`[MII] ${s.code}: đọc bảng đối soát hỏng — ${moTaLoi(e)}`); return 'doi-soat loi' })
                    if (ds) ra.push(`${s.code}:${ds}`)
                }
            } finally { nha() }
        } catch (e: any) {
            console.error(`[MII] ${s.code}: lỗi — ${moTaLoi(e)}`)
            ra.push(`${s.code}:loi`)
        }
    }
    return ra.join(' ') || 'khong-co-kenh'
}
