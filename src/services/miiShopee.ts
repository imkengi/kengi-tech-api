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

type SP = any

// ─── Phụ thuộc (bộ kiểm thay bằng bản giả) ───────────────────────────────────────

export interface PhuThuocMii {
    taiTep: (sp: SP, maTep: string) => Promise<TepMii>
    chinhTon: (client: SP, productId: string, branchId: string | null, delta: number, reason?: string) => Promise<void>
    ghiButToan: (sp: SP, tx: any, opts: { branchId: string | null; userId: string }) => Promise<any>
    daoButToan: (sp: SP, soPhieu: string, opts: { branchId: string | null; userId: string }) => Promise<any>
    khoMe: { tru: (sp: SP, donId: string, maDon: string, dong: { sku: string; soLuong: number; ten: string }[]) => Promise<void>; hoan: (sp: SP, donId: string, maDon: string) => Promise<void> }
    baoDonMoi: (sp: SP, tieuDe: string, noiDung: string) => Promise<void>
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

const DA_TAO = new WeakMap<object, boolean>()
const CO_BANG = new WeakMap<object, { co: boolean; luc: number }>()

export async function damBaoBangMii(sp: SP): Promise<void> {
    if (DA_TAO.get(sp)) return
    for (const [ten, sql] of [['MiiSanPham', SQL_TAO_SP], ['MiiLuotDoc', SQL_TAO_LUOT]] as const) {
        try {
            await sp.$executeRawUnsafe(sql)
        } catch (e) {
            // hai bản cùng tạo một lúc ⇒ bản thua vấp khoá trùng pg_type: bảng đã có thì thôi
            const r: any[] = await sp.$queryRawUnsafe(`SELECT to_regclass('"${ten}"') IS NOT NULL AS co`).catch(() => [])
            if (!r?.[0]?.co) throw e
        }
    }
    DA_TAO.set(sp, true)
    CO_BANG.set(sp, { co: true, luc: Date.now() })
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
    bang: { sanPham: string | null; donHang: string | null }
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
}

function ketQuaRong(luu: boolean, ghiSo: boolean): KetQuaLuotMii {
    return {
        ok: false, loi: null, maLoi: null, luu, ghiSo, batDau: new Date().toISOString(), ketThuc: null, tep: null,
        bang: { sanPham: null, donHang: null }, soSanPham: 0, soDong: 0, soDon: 0, trungYHet: 0, boQua: [], theoTrangThai: {},
        donMoi: 0, capNhat: 0, choGiao: 0, seGhi: 0, tongSeGhi: 0, daGhi: 0, tongDaGhi: 0, seHuy: 0, daHuy: 0, loiGhi: [],
        giuLai: [], chuaNoi: [], thieuGia: [], lechSauGhi: [], lui: [],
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

            // Y khuôn nút Huỷ phiếu (routes/transactions.ts): giảm thống kê khách, xoá phần nợ CÒN LẠI của phiếu (đã thu bao nhiêu giữ nguyên)
            if (t.customerId) {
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
                            type: 'return', amount: giam, description: `Hủy đơn ${soPhieu} - xóa nợ`,
                            balance: Math.max(0, (k?.debt ?? 0) - giam),
                        },
                    })
                }
            }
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
        kq.bang = { sanPham: tSp?.ten ?? null, donHang: tDon?.ten ?? null }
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

        if (luu) {
            await damBaoBangMii(sp)
            await luuBangGia(sp, sp1.sp, [...chiTrongDon.values()])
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
                    else if (kq.daGhi || kq.daHuy || kq.donMoi || kq.loiGhi.length) {
                        console.log(`[MII] ${s.code}/${k.name}: ${kq.soDon} đơn · mới ${kq.donMoi} · lên phiếu ${kq.daGhi} (${kq.tongDaGhi}đ) · huỷ ${kq.daHuy} · giữ ${kq.giuLai.length} · lỗi ${kq.loiGhi.length}`)
                    }
                    ra.push(`${s.code}:${kq.ok ? `ok ${kq.daGhi}/${kq.seGhi}` : 'loi ' + (kq.maLoi || '')}`)
                }
            } finally { nha() }
        } catch (e: any) {
            console.error(`[MII] ${s.code}: lỗi — ${moTaLoi(e)}`)
            ra.push(`${s.code}:loi`)
        }
    }
    return ra.join(' ') || 'khong-co-kenh'
}
