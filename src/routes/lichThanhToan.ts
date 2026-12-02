// ─────────────────────────────────────────────────────────────────────────────
//  /api/lich-thanh-toan — LỊCH THANH TOÁN CHO NHÀ CUNG CẤP (02/12/2026). Luật dựng lịch + mã: lib/lichThanhToanNcc.ts.
//
//  CÔNG KHAI (không đăng nhập):
//    POST /xem  { maNcc, maBiMat } — NCC gõ ở kengi.vn/lich-thanh-toan (chủ shop: "nó sẽ nhập mã NCC và mã bí mật để
//               xem"). Sai mã NCC / sai mã bí mật / đã thu hồi / NCC hay nhóm đã xoá / cửa hàng ngừng ⇒ CÙNG MỘT câu 404
//               (không cho dò cái nào đúng). Sai mã bí mật đủ lượt ⇒ mã NCC đó tạm khoá, 429 kèm giờ mở.
//    POST /xem  { ma, xemTruoc? } — mã chia sẻ <Store.id>.<bí mật 144 bit> sau dấu # (bản đầu): "Mở thử" của chủ shop
//               (`xemTruoc` ⇒ không đếm vào lượt xem của NCC) và liên kết lỡ gửi trước khi có mã NCC.
//    Hai tầng giới hạn lượt theo IP (mọi lượt + lượt hỏng) đứng trước cả hai lối.
//  CHỦ SHOP (đăng nhập). Bật / đổi / thu hồi / lấy mã đòi `suppliers.edit` — đưa dữ liệu ra NGOÀI cửa hàng là việc
//  của người được sửa NCC, không phải ai xem được hạn thanh toán cũng chia sẻ được:
//    GET  /lien-ket                      — trạng thái mọi NCC + mọi nhóm (KHÔNG kèm mã) cho trang Hạn thanh toán
//    GET  /lien-ket/:supplierId          — mã NCC + mã bí mật + bản xem trước ĐÚNG như NCC thấy (cùng docLichThanhToan);
//                                          ?soNgayQuaKhu= 'mac-dinh' | 'tat-ca' | N — cửa sổ của bản xem trước
//    POST /lien-ket/:supplierId          — bật { soNgayQuaKhu? }: chưa có / đã thu hồi ⇒ mã MỚI; đang mở ⇒ trả lại mã cũ
//                                          (bấm hai lần không đẻ hai bộ mã)
//    POST /lien-ket/:supplierId/doi-ma   — đổi mã: mã NCC + mã bí mật + liên kết cũ chết ngay, xoá khoá / bộ đếm sai
//    POST /lien-ket/:supplierId/thu-hoi  — tắt
//    POST /lien-ket/:supplierId/so-ngay  — { soNgayQuaKhu: N | null } đổi cửa sổ "phiếu nhập N ngày qua", GIỮ mã
//    …/lien-ket-nhom/:groupId[/doi-ma|/thu-hoi|/so-ngay] — y hệt cho MỘT mã chung cả nhóm NCC (SupplierGroup) — chủ shop
//                                          02/12: "giờ muốn gửi cho nhóm nhà cung cấp và chỉ gửi lại trong vòng bao nhiêu
//                                          ngày trong quá khứ thôi"
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Request, Response } from 'express'
import rateLimit from 'express-rate-limit'
import { registryPrisma, getStorePrisma } from '../lib/prisma'
import { authMiddleware, AuthRequest } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { moTaLoi } from '../lib/gomLoi'
import {
    docLichThanhToan, docLichNhom, tachMaChiaSe, ghepMaChiaSe, taoBiMat, bangLienKetChuaCo, cotLienKetChuaCo, lienKetChuaMigrate,
    taoMaNcc, taoMaBiMat, chuanMaNcc, chuanMaBiMat, theCuaHang, thuMaBiMat, chuanSoNgayQuaKhu, SO_NGAY_QUA_KHU_MAC_DINH,
    SO_NGAY_QUA_KHU_TOI_DA, TuyChonDocLich,
} from '../lib/lichThanhToanNcc'

const router = Router()

const KHONG_CON = 'Liên kết không đúng hoặc đã hết hiệu lực. Vui lòng liên hệ cửa hàng để nhận liên kết mới.'
const SAI_MA = 'Mã NCC hoặc mã bí mật không đúng. Kiểm tra lại tin nhắn cửa hàng gửi, hoặc liên hệ cửa hàng để nhận mã mới.'
const CHUA_SAN_SANG = 'Tính năng lịch thanh toán đang được cập nhật cho cửa hàng này — thử lại sau ít phút.'
const SO_NGAY_SAI = `Số ngày không hợp lệ — chọn từ 1 đến ${SO_NGAY_QUA_KHU_TOI_DA} ngày, hoặc "tất cả".`

const gioiHan = (phut: number, max: number, loi: string, chiDemLoi = false) => rateLimit({
    windowMs: phut * 60_000, max, standardHeaders: true, legacyHeaders: false,
    skipSuccessfulRequests: chiDemLoi,
    message: { success: false, error: loi },
})
const gioiHanXem = gioiHan(10, 60, 'Bạn tải trang quá nhiều lần — vui lòng thử lại sau 10 phút.')
/* Đếm riêng lượt HỎNG theo IP (sai mã, bị khoá). Mỗi mã NCC còn bộ khoá riêng trên CSDL (thuMaBiMat) — tầng này chặn
 * một máy gõ cửa hàng loạt mã NCC khác nhau. */
const gioiHanSai = gioiHan(15, 20, 'Bạn nhập sai mã quá nhiều lần — vui lòng thử lại sau 15 phút.', true)

/** "10:15 ngày 02/12" giờ VN — câu khoá cho NCC đọc. */
function gioPhutVN(d: Date): string {
    const t = new Date(d.getTime() + 7 * 3_600_000)
    const p = (n: number) => String(n).padStart(2, '0')
    return `${p(t.getUTCHours())}:${p(t.getUTCMinutes())} ngày ${p(t.getUTCDate())}/${p(t.getUTCMonth() + 1)}`
}

/** Đối tượng của một dòng liên kết: MỘT NCC (supplierId) hoặc cả NHÓM NCC (groupId) — đúng một trong hai. */
type Dich = { loai: 'ncc'; id: string } | { loai: 'nhom'; id: string }
const khoaDich = (d: Dich) => (d.loai === 'ncc' ? { supplierId: d.id } : { groupId: d.id })
const KHONG_THAY: Record<Dich['loai'], string> = { ncc: 'Không tìm thấy nhà cung cấp', nhom: 'Không tìm thấy nhóm nhà cung cấp' }
const ID_SAI: Record<Dich['loai'], string> = { ncc: 'Mã NCC không hợp lệ', nhom: 'Mã nhóm NCC không hợp lệ' }

/** Lịch của đối tượng — lịch một NCC hay lịch chung cả nhóm. null = đối tượng không còn. */
const docLichDich = (prisma: any, d: Dich, tuy: TuyChonDocLich) =>
    d.loai === 'nhom' ? docLichNhom(prisma, d.id, new Date(), tuy) : docLichThanhToan(prisma, d.id, new Date(), tuy)

/** Dòng liên kết ⇒ đối tượng. Dòng hỏng (không mang cả hai) ⇒ null ⇒ câu 404 chung. */
const dichCuaDong = (lk: any): Dich | null =>
    lk?.groupId ? { loai: 'nhom', id: String(lk.groupId) } : lk?.supplierId ? { loai: 'ncc', id: String(lk.supplierId) } : null

/** Gửi lịch của dòng liên kết `lk` theo cửa sổ của dòng. NCC / nhóm đã xoá ⇒ false (người gọi trả câu 404 chung). */
async function guiLich(res: Response, tenDangKy: string, prisma: any, lk: any, demLuot: boolean): Promise<boolean> {
    const d = dichCuaDong(lk)
    if (!d) return false
    const lich: any = await docLichDich(prisma, d, { soNgayQuaKhu: lk.soNgayQuaKhu ?? null })
    if (!lich) return false
    /* Số phiếu cũ hơn cửa sổ là việc của chủ shop (chọn N là chọn cho NCC xem tới đâu) — không đưa ra trang NCC. */
    const choNcc: any = { ...lich }
    delete choNcc.ngoaiKy
    /* Tên + SĐT cửa hàng để NCC biết ai đang nợ mình và gọi ai. Đọc hỏng thì lùi về tên đăng ký — KHÔNG phải số liệu
     * nợ, thiếu nó trang vẫn đúng. */
    let cai: any = null
    try {
        cai = await prisma.storeSettings.findFirst({ select: { name: true, phone: true } })
    } catch (e) {
        console.error('[lich-thanh-toan/xem] không đọc được tên cửa hàng — dùng tên đăng ký:', moTaLoi(e))
    }
    if (demLuot) {
        try {
            await prisma.lienKetLichNcc.update({ where: { id: lk.id }, data: { soLanXem: { increment: 1 }, xemLanCuoi: new Date() } })
        } catch (e) {
            console.error('[lich-thanh-toan/xem] không ghi được lượt xem:', moTaLoi(e))
        }
    }
    res.json({
        success: true,
        data: {
            cuaHang: { ten: (cai?.name || '').trim() || tenDangKy, soDienThoai: (cai?.phone || '').trim() || null },
            ...choNcc,
            capNhatLuc: new Date().toISOString(),
        },
    })
    return true
}

/** Tìm dòng liên kết đang mở theo mã NCC: thẻ 2 ký tự đầu ⇒ (các) cửa hàng mang thẻ đó ⇒ tra trong từng cửa hàng. */
async function timTheoMaNcc(maNcc: string): Promise<{ tenDangKy: string; prisma: any; lk: any } | null> {
    const the = maNcc.slice(0, 2)
    // Tên biến RIÊNG (không `ds`): check:cotma gán tên biến theo model trong cả tệp — trùng `ds` của GET /lien-ket là báo oan
    const cacCuaHang: any[] = await registryPrisma.store.findMany({ where: { status: 'active' }, select: { id: true, name: true, schema: true } })
    for (const st of cacCuaHang) {
        if (!st.schema || st.schema === 'pending' || theCuaHang(st.id) !== the) continue
        const prisma: any = getStorePrisma(st.schema)
        let lk: any = null
        try {
            lk = await prisma.lienKetLichNcc.findUnique({ where: { maNcc } })
        } catch (e) {
            if (lienKetChuaMigrate(e)) continue   // chưa có bảng / cột ⇒ cửa hàng này chưa từng phát mã NCC nào
            throw e
        }
        if (lk && !lk.thuHoiLuc) return { tenDangKy: st.name, prisma, lk }
    }
    return null
}

async function xemBangMaNcc(req: Request, res: Response) {
    const sai = () => { res.status(404).json({ success: false, error: SAI_MA }) }
    const maNcc = chuanMaNcc(req.body?.maNcc)
    const maBiMat = chuanMaBiMat(req.body?.maBiMat)
    if (!maNcc || !maBiMat) return sai()
    const tim = await timTheoMaNcc(maNcc)
    if (!tim) return sai()
    const kq = await thuMaBiMat(tim.prisma, tim.lk, maBiMat)
    if (!kq.ok) {
        if (!kq.khoaDen) return sai()
        res.status(429).json({
            success: false,
            error: `Nhập sai mã bí mật nhiều lần — mã NCC này tạm khoá đến ${gioPhutVN(kq.khoaDen)} (giờ Việt Nam). Cần xem gấp, vui lòng liên hệ cửa hàng.`,
            khoaDen: kq.khoaDen.toISOString(),
        })
        return
    }
    if (!(await guiLich(res, tim.tenDangKy, tim.prisma, tim.lk, true))) sai()
}

async function xemBangLienKet(req: Request, res: Response) {
    const khongCon = () => { res.status(404).json({ success: false, error: KHONG_CON }) }
    const tach = tachMaChiaSe(req.body?.ma)
    if (!tach) return khongCon()
    const store: any = await registryPrisma.store.findUnique({
        where: { id: tach.storeId }, select: { id: true, name: true, schema: true, status: true },
    })
    if (!store || store.status !== 'active' || !store.schema || store.schema === 'pending') return khongCon()
    const prisma: any = getStorePrisma(store.schema)
    let lk: any = null
    try {
        lk = await prisma.lienKetLichNcc.findUnique({ where: { biMat: tach.biMat } })
    } catch (e) {
        // Cửa hàng chưa có bảng ⇒ chưa từng có liên kết nào ⇒ đúng là "không còn hiệu lực"
        if (bangLienKetChuaCo(e)) return khongCon()
        if (cotLienKetChuaCo(e)) { res.status(503).json({ success: false, error: CHUA_SAN_SANG }); return }
        throw e
    }
    if (!lk || lk.thuHoiLuc) return khongCon()
    if (!(await guiLich(res, store.name, prisma, lk, !req.body?.xemTruoc))) khongCon()
}

router.post('/xem', gioiHanXem, gioiHanSai, async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store')
    res.set('X-Robots-Tag', 'noindex, nofollow')
    try {
        const b = req.body || {}
        if (b.maNcc !== undefined || b.maBiMat !== undefined) await xemBangMaNcc(req, res)
        else await xemBangLienKet(req, res)
    } catch (err) {
        console.error('[lich-thanh-toan/xem]', moTaLoi(err))
        res.status(500).json({ success: false, error: 'Chưa tải được lịch thanh toán — vui lòng thử lại sau ít phút.' })
    }
})

// ─── Phần chủ shop ─────────────────────────────────────────────────────────────

const quyenChiaSe = requirePermission('suppliers.edit')

/** Cửa hàng của phiên — CHỈ khi registry nói schema của cửa hàng đó đúng là schema phiên đang dùng. Lệch (phiên cũ,
 *  cửa hàng đổi schema) ⇒ null: mã ghép / thẻ tính từ id ấy sẽ mở ra dữ liệu chỗ khác, thà không phát. */
async function cuaHangPhien(req: AuthRequest): Promise<{ id: string; name: string } | null> {
    const storeId = req.user?.storeId
    const schema = req.user?.branchSchema || req.user?.storeSchema
    if (!storeId || !schema) return null
    const st: any = await registryPrisma.store.findUnique({ where: { id: storeId }, select: { id: true, name: true, schema: true } })
    return st && st.schema === schema ? { id: st.id, name: st.name } : null
}

async function tenNguoi(req: AuthRequest): Promise<string | null> {
    try {
        const u = await (req.storePrisma as any).user.findUnique({ where: { id: req.user!.userId }, select: { name: true } })
        return (u?.name || '').trim() || req.user?.email || null
    } catch {
        return req.user?.email || null
    }
}

function raLienKet(lk: any, storeId: string | null) {
    if (!lk) return null
    const dangMo = !lk.thuHoiLuc
    const coMa = dangMo && !!storeId
    const khoaDen = lk.khoaDen && new Date(lk.khoaDen).getTime() > Date.now() ? lk.khoaDen : null
    return {
        dangMo,
        ma: coMa ? ghepMaChiaSe(storeId as string, lk.biMat) : null,
        maNcc: coMa && lk.maNcc ? lk.maNcc : null,
        maBiMat: coMa && lk.maBiMat ? lk.maBiMat : null,
        moLuc: lk.moLuc, nguoiMo: lk.nguoiMo || null,
        thuHoiLuc: lk.thuHoiLuc || null, nguoiThuHoi: lk.nguoiThuHoi || null,
        soLanXem: lk.soLanXem || 0, xemLanCuoi: lk.xemLanCuoi || null,
        tongLanSai: lk.tongLanSai || 0, saiLanCuoi: lk.saiLanCuoi || null, khoaDen,
        soNgayQuaKhu: lk.soNgayQuaKhu ?? null,
    }
}

async function ghiNhatKy(req: AuthRequest, action: string, d: Dich, chiTiet: Record<string, unknown>) {
    try {
        await (req.storePrisma as any).auditLog.create({
            data: {
                userId: req.user?.userId || null, userName: await tenNguoi(req),
                action, entity: d.loai === 'nhom' ? 'SupplierGroup' : 'Supplier', entityId: d.id,
                details: JSON.stringify(chiTiet), ipAddress: req.ip || null,
            },
        })
    } catch (e) {
        console.error(`[lich-thanh-toan] không ghi được nhật ký ${action}:`, moTaLoi(e))
    }
}

const idHopLe = (s: unknown): s is string => typeof s === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(s)

function traLoi(res: Response, tag: string, e: any) {
    if (lienKetChuaMigrate(e)) { res.status(503).json({ success: false, error: CHUA_SAN_SANG }); return }
    console.error(`[lich-thanh-toan] ${tag}:`, moTaLoi(e))
    res.status(500).json({ success: false, error: 'Internal server error' })
}

/** Dòng bật TRƯỚC khi có mã NCC (bản đầu chỉ có liên kết) ⇒ cấp mã NCC + mã bí mật, GIỮ liên kết cũ. Điều kiện
 *  maNcc = null ⇒ hai lượt cùng lúc không ghi đè mã của nhau (lượt sau đọc lại mã lượt trước đã cấp). */
async function boSungMa(prisma: any, lk: any, storeId: string) {
    if (!lk || lk.thuHoiLuc || (lk.maNcc && lk.maBiMat)) return lk
    for (let lan = 0; lan < 3; lan++) {
        try {
            await prisma.lienKetLichNcc.updateMany({ where: { id: lk.id, maNcc: null }, data: { maNcc: taoMaNcc(storeId), maBiMat: taoMaBiMat() } })
            return (await prisma.lienKetLichNcc.findUnique({ where: { id: lk.id } })) || lk
        } catch (e: any) {
            if (e?.code !== 'P2002') throw e   // trùng mã NCC với dòng khác (gần như không thể) ⇒ ra mã khác
        }
    }
    return lk
}

/** Ghi bộ mã mới lên dòng của đối tượng (tạo dòng nếu chưa có). Hai lượt bấm cùng lúc ⇒ khoá duy nhất supplierId /
 *  groupId chặn dòng thứ hai (P2002) ⇒ trả lại dòng đã có. Trùng mã NCC / bí mật với dòng khác ⇒ ra mã khác, thử lại.
 *  `soNgay` undefined ⇒ GIỮ cửa sổ của dòng (đổi mã không đổi thứ NCC được xem); dòng mới không có ⇒ mọi phiếu. */
async function phatMaMoi(req: AuthRequest, d: Dich, cu: any, storeId: string, soNgay?: number | null) {
    const prisma: any = req.storePrisma
    const nguoiMo = await tenNguoi(req)
    const boMa = () => ({
        biMat: taoBiMat(), maNcc: taoMaNcc(storeId), maBiMat: taoMaBiMat(), moLuc: new Date(), nguoiMo,
        thuHoiLuc: null, nguoiThuHoi: null, soLanXem: 0, xemLanCuoi: null,
        soLanSai: 0, soLanKhoa: 0, khoaDen: null, tongLanSai: 0, saiLanCuoi: null,
        ...(soNgay !== undefined ? { soNgayQuaKhu: soNgay } : {}),
    })
    for (let lan = 0; ; lan++) {
        try {
            if (cu) return await prisma.lienKetLichNcc.update({ where: { id: cu.id }, data: boMa() })
            return await prisma.lienKetLichNcc.create({ data: { ...khoaDich(d), ...boMa() } })
        } catch (e: any) {
            if (e?.code !== 'P2002' || lan >= 2) throw e
            if (!cu) {
                const da = await prisma.lienKetLichNcc.findUnique({ where: khoaDich(d) })
                if (da) return da
            }
        }
    }
}

/** NCC / nhóm còn trong sổ không (trước khi phát mã cho nó). */
async function coDoiTuong(prisma: any, d: Dich): Promise<boolean> {
    const x = d.loai === 'nhom'
        ? await prisma.supplierGroup.findUnique({ where: { id: d.id }, select: { id: true } })
        : await prisma.supplier.findUnique({ where: { id: d.id }, select: { id: true } })
    return !!x
}

/**
 * Cửa sổ của bản xem trước (`?soNgayQuaKhu=`): 'mac-dinh' (hộp thoại mới) ⇒ dòng đang mở: cửa sổ của dòng; chưa có / đã
 * thu hồi: SO_NGAY_QUA_KHU_MAC_DINH (cấp mã MỚI chọn sẵn 30 ngày); 'tat-ca' ⇒ mọi phiếu; số ⇒ số đó; KHÔNG gửi (hộp thoại
 * bản cũ còn trong bộ đệm trình duyệt) ⇒ cửa sổ của dòng, chưa có dòng ⇒ mọi phiếu — đúng thứ bản cũ sẽ cấp.
 * Sai dạng ⇒ undefined (400).
 */
function soNgayXemTruoc(q: unknown, lk: any): number | null | undefined {
    if (q === undefined) return lk ? (lk.soNgayQuaKhu ?? null) : null
    if (q === 'mac-dinh') return lk && !lk.thuHoiLuc ? (lk.soNgayQuaKhu ?? null) : SO_NGAY_QUA_KHU_MAC_DINH
    return chuanSoNgayQuaKhu(q)
}

/** Số ngày trong thân yêu cầu: không gửi ⇒ undefined (giữ / mặc định), gửi sai ⇒ 'sai'. */
function soNgayTrongThan(req: AuthRequest): number | null | undefined | 'sai' {
    if (req.body?.soNgayQuaKhu === undefined) return undefined
    const n = chuanSoNgayQuaKhu(req.body.soNgayQuaKhu)
    return n === undefined ? 'sai' : n
}

async function layLienKet(req: AuthRequest, res: Response, d: Dich) {
    if (!idHopLe(d.id)) { res.status(400).json({ success: false, error: ID_SAI[d.loai] }); return }
    const prisma: any = req.storePrisma
    let lk: any = null
    let chuaSanSang = false
    try {
        lk = await prisma.lienKetLichNcc.findUnique({ where: khoaDich(d) })
    } catch (e) {
        if (!lienKetChuaMigrate(e)) throw e
        chuaSanSang = true
    }
    const soNgay = soNgayXemTruoc(req.query?.soNgayQuaKhu, lk)
    if (soNgay === undefined) { res.status(400).json({ success: false, error: SO_NGAY_SAI }); return }
    const xemTruoc = await docLichDich(prisma, d, { soNgayQuaKhu: soNgay, demNgoaiKy: true })
    if (!xemTruoc) { res.status(404).json({ success: false, error: KHONG_THAY[d.loai] }); return }
    const phien = await cuaHangPhien(req)
    if (lk && !lk.thuHoiLuc && phien) lk = await boSungMa(prisma, lk, phien.id)
    /* Tên cửa hàng cho câu nhắn gửi NCC — như trang NCC thấy (Cài đặt cửa hàng, lùi về tên đăng ký). */
    let ten: string | null = null
    try {
        const cai = await prisma.storeSettings.findFirst({ select: { name: true } })
        ten = (cai?.name || '').trim() || null
    } catch { /* chỉ là câu nhắn */ }
    res.json({ success: true, data: { lienKet: raLienKet(lk, phien?.id ?? null), xemTruoc, soNgayQuaKhu: soNgay, chuaSanSang, cuaHang: { ten: ten || phien?.name || null } } })
}

async function batLienKet(req: AuthRequest, res: Response, d: Dich) {
    if (!idHopLe(d.id)) { res.status(400).json({ success: false, error: ID_SAI[d.loai] }); return }
    const soNgay = soNgayTrongThan(req)
    if (soNgay === 'sai') { res.status(400).json({ success: false, error: SO_NGAY_SAI }); return }
    const prisma: any = req.storePrisma
    const phien = await cuaHangPhien(req)
    if (!phien) { res.status(409).json({ success: false, error: 'Phiên đăng nhập không gắn đúng cửa hàng — đăng nhập lại rồi thử lại.' }); return }
    if (!(await coDoiTuong(prisma, d))) { res.status(404).json({ success: false, error: KHONG_THAY[d.loai] }); return }
    const cu = await prisma.lienKetLichNcc.findUnique({ where: khoaDich(d) })
    if (cu && !cu.thuHoiLuc) {
        // Đang mở ⇒ trả lại mã cũ, KHÔNG đổi cửa sổ ở đây (đổi qua /so-ngay — chủ shop thấy rõ mình đổi gì)
        res.json({ success: true, data: { lienKet: raLienKet(await boSungMa(prisma, cu, phien.id), phien.id), moi: false } })
        return
    }
    const lk = await boSungMa(prisma, await phatMaMoi(req, d, cu, phien.id, soNgay), phien.id)
    await ghiNhatKy(req, 'lich_ncc_bat', d, { batLai: !!cu, soNgayQuaKhu: lk?.soNgayQuaKhu ?? null })
    res.json({ success: true, data: { lienKet: raLienKet(lk, phien.id), moi: true } })
}

async function doiMaLienKet(req: AuthRequest, res: Response, d: Dich) {
    if (!idHopLe(d.id)) { res.status(400).json({ success: false, error: ID_SAI[d.loai] }); return }
    const prisma: any = req.storePrisma
    const phien = await cuaHangPhien(req)
    if (!phien) { res.status(409).json({ success: false, error: 'Phiên đăng nhập không gắn đúng cửa hàng — đăng nhập lại rồi thử lại.' }); return }
    const cu = await prisma.lienKetLichNcc.findUnique({ where: khoaDich(d) })
    if (!cu || cu.thuHoiLuc) { res.status(409).json({ success: false, error: 'Lịch đang tắt — bấm «Cấp mã» để cấp mã mới.' }); return }
    const lk = await phatMaMoi(req, d, cu, phien.id)
    await ghiNhatKy(req, 'lich_ncc_doi_ma', d, { soLanXemMaCu: cu.soLanXem || 0, soLanSaiMaCu: cu.tongLanSai || 0 })
    res.json({ success: true, data: { lienKet: raLienKet(lk, phien.id) } })
}

async function thuHoiLienKet(req: AuthRequest, res: Response, d: Dich) {
    if (!idHopLe(d.id)) { res.status(400).json({ success: false, error: ID_SAI[d.loai] }); return }
    const prisma: any = req.storePrisma
    const cu = await prisma.lienKetLichNcc.findUnique({ where: khoaDich(d) })
    if (!cu || cu.thuHoiLuc) { res.json({ success: true, data: { lienKet: raLienKet(cu, null), daTatTuTruoc: true } }); return }
    const lk = await prisma.lienKetLichNcc.update({
        where: { id: cu.id }, data: { thuHoiLuc: new Date(), nguoiThuHoi: await tenNguoi(req) },
    })
    await ghiNhatKy(req, 'lich_ncc_thu_hoi', d, { soLanXem: cu.soLanXem || 0 })
    res.json({ success: true, data: { lienKet: raLienKet(lk, null) } })
}

/** Đổi cửa sổ "phiếu nhập N ngày qua" của dòng đang mở — GIỮ mã (NCC không phải nhận mã mới). */
async function doiSoNgayLienKet(req: AuthRequest, res: Response, d: Dich) {
    if (!idHopLe(d.id)) { res.status(400).json({ success: false, error: ID_SAI[d.loai] }); return }
    const soNgay = soNgayTrongThan(req)
    if (soNgay === undefined || soNgay === 'sai') { res.status(400).json({ success: false, error: SO_NGAY_SAI }); return }
    const prisma: any = req.storePrisma
    const cu = await prisma.lienKetLichNcc.findUnique({ where: khoaDich(d) })
    if (!cu || cu.thuHoiLuc) { res.status(409).json({ success: false, error: 'Lịch đang tắt — chọn số ngày rồi bấm «Cấp mã».' }); return }
    const lk = await prisma.lienKetLichNcc.update({ where: { id: cu.id }, data: { soNgayQuaKhu: soNgay } })
    await ghiNhatKy(req, 'lich_ncc_so_ngay', d, { truoc: cu.soNgayQuaKhu ?? null, sau: soNgay })
    const phien = await cuaHangPhien(req)
    res.json({ success: true, data: { lienKet: raLienKet(lk, phien?.id ?? null) } })
}

/** Trạng thái liên kết mọi NCC + mọi nhóm (không kèm mã) — để trang Hạn thanh toán gắn nhãn "đã gửi lịch · NCC xem N lần". */
router.get('/lien-ket', authMiddleware, requirePermission('payment_due.view', 'import.view', 'suppliers.edit'), async (req: AuthRequest, res: Response) => {
    try {
        let ds: any[] = []
        try {
            ds = await (req.storePrisma as any).lienKetLichNcc.findMany({
                select: { supplierId: true, groupId: true, thuHoiLuc: true, moLuc: true, soLanXem: true, xemLanCuoi: true, soNgayQuaKhu: true },
                take: 5000,
            })
        } catch (e) {
            if (lienKetChuaMigrate(e)) { res.json({ success: true, data: [], nhom: [], chuaSanSang: true }); return }
            throw e
        }
        const raTrangThai = (x: any) => ({ dangMo: !x.thuHoiLuc, moLuc: x.moLuc, soLanXem: x.soLanXem || 0, xemLanCuoi: x.xemLanCuoi || null, soNgayQuaKhu: x.soNgayQuaKhu ?? null })
        res.json({
            success: true,
            data: ds.filter(x => x.supplierId).map(x => ({ supplierId: x.supplierId, ...raTrangThai(x) })),
            nhom: ds.filter(x => x.groupId).map(x => ({ groupId: x.groupId, ...raTrangThai(x) })),
        })
    } catch (e) { traLoi(res, 'GET /lien-ket', e) }
})

/* Route theo đối tượng — MỘT NCC (/lien-ket/:supplierId…) và cả NHÓM (/lien-ket-nhom/:groupId…) dùng chung handler.
 * Tham số đường dẫn ép chuỗi: dạng mảng (Express 5) ra chuỗi có dấu phẩy ⇒ idHopLe loại ⇒ 400. */
type XuLy = (req: AuthRequest, res: Response, d: Dich) => Promise<void>
const theoNcc = (tag: string, f: XuLy) => async (req: AuthRequest, res: Response) => {
    try { await f(req, res, { loai: 'ncc', id: String(req.params.supplierId ?? '') }) } catch (e) { traLoi(res, tag, e) }
}
const theoNhom = (tag: string, f: XuLy) => async (req: AuthRequest, res: Response) => {
    try { await f(req, res, { loai: 'nhom', id: String(req.params.groupId ?? '') }) } catch (e) { traLoi(res, tag, e) }
}

router.get('/lien-ket/:supplierId', authMiddleware, quyenChiaSe, theoNcc('GET /lien-ket/:id', layLienKet))
router.post('/lien-ket/:supplierId', authMiddleware, quyenChiaSe, theoNcc('POST /lien-ket/:id', batLienKet))
router.post('/lien-ket/:supplierId/doi-ma', authMiddleware, quyenChiaSe, theoNcc('POST /lien-ket/:id/doi-ma', doiMaLienKet))
router.post('/lien-ket/:supplierId/thu-hoi', authMiddleware, quyenChiaSe, theoNcc('POST /lien-ket/:id/thu-hoi', thuHoiLienKet))
router.post('/lien-ket/:supplierId/so-ngay', authMiddleware, quyenChiaSe, theoNcc('POST /lien-ket/:id/so-ngay', doiSoNgayLienKet))

router.get('/lien-ket-nhom/:groupId', authMiddleware, quyenChiaSe, theoNhom('GET /lien-ket-nhom/:id', layLienKet))
router.post('/lien-ket-nhom/:groupId', authMiddleware, quyenChiaSe, theoNhom('POST /lien-ket-nhom/:id', batLienKet))
router.post('/lien-ket-nhom/:groupId/doi-ma', authMiddleware, quyenChiaSe, theoNhom('POST /lien-ket-nhom/:id/doi-ma', doiMaLienKet))
router.post('/lien-ket-nhom/:groupId/thu-hoi', authMiddleware, quyenChiaSe, theoNhom('POST /lien-ket-nhom/:id/thu-hoi', thuHoiLienKet))
router.post('/lien-ket-nhom/:groupId/so-ngay', authMiddleware, quyenChiaSe, theoNhom('POST /lien-ket-nhom/:id/so-ngay', doiSoNgayLienKet))

export default router
