// ─────────────────────────────────────────────────────────────────────────────
//  NHẬT KÝ ĐÓNG GÓI — /api/packing-logs   (03/09/2026)
//
//  Chủ shop: "nhân viên đóng hàng sẽ lưu lại đóng bao nhiêu đơn ngày hôm đó và
//  coi như hôm làm là chấm công luôn".
//
//    POST /api/packing-logs          ghi 1 đơn vừa đóng xong (+ tự chấm công)
//    POST /api/packing-logs/ghi-bu   ghi lượt trạm giữ lại lúc mất mạng, theo giờ đóng thật (28/12/2026)
//    GET  /api/packing-logs/thong-ke đếm theo nhân viên / theo ngày
//
//  HAI ĐIỀU CỐ Ý:
//
//  1. DANH TÍNH LẤY TỪ TOKEN, không nhận từ máy khách. Nhận `userId` do client
//     gửi thì ai cũng khai được mình đóng trăm đơn — mà con số này dùng để chấm
//     công, tức là dính tới lương.
//
//  2. CHẤM CÔNG LÀ HỆ QUẢ, KHÔNG PHẢI Ô NHẬP. Đóng đơn đầu tiên trong ngày thì
//     tạo bản ghi chấm công (checkIn = lúc đó); mỗi đơn sau chỉ đẩy checkOut ra.
//     Không tạo bản ghi trùng — bảng Attendance là căn cứ tính lương, đẻ hai
//     dòng cho một ngày là tính công đôi.
// ─────────────────────────────────────────────────────────────────────────────

import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId } from '../middleware/auth'
import { requirePermission } from '../middleware/permissionMiddleware'
import { guiLoi } from '../lib/errorResponse'
import { kiemTin } from '../lib/donGoiChoDvvc'
import { docDonSapTre } from '../lib/nhacDonSapTre'
import { gopChamCong, lapDongCong, LECH_DONG_HO_MS } from '../lib/chamCong'
import { khoangNgayVN, ngayVN } from '../lib/lichCa'
import { gioVN } from '../lib/nguonPhieu'

const router = Router()

/** Tên hiện của các nhân viên (tên → tên đăng nhập); ai không có tên thì vắng mặt trong bảng. Đọc hỏng ⇒ bảng rỗng
 *  (người xem thấy tên cũ đã lưu — không chặn việc đóng hàng vì một lượt tra tên). */
async function tenNhanVien(prisma: any, ids: string[]): Promise<Map<string, string>> {
    const m = new Map<string, string>()
    const duy = Array.from(new Set(ids.filter(Boolean)))
    if (!duy.length) return m
    const ds = await prisma.user.findMany({ where: { id: { in: duy } }, select: { id: true, name: true, username: true } }).catch(() => [])
    for (const u of ds) {
        const t = (u.name || '').trim() || (u.username || '').trim()
        if (t) m.set(u.id, t)
    }
    return m
}

/** 00:00 giờ VN của một mốc thời gian — khoá ngày làm việc */
function ngayLamViec(d: Date): Date {
    const vn = new Date(d.getTime() + 7 * 3600_000)
    return new Date(Date.UTC(vn.getUTCFullYear(), vn.getUTCMonth(), vn.getUTCDate()))
}

/** Điều kiện tìm một mã, không kể hoa thường. `equals` + insensitive của Prisma là ILIKE thô: không thoát % _ \ thì mã có gạch dưới khớp
 *  nhầm sang mã khác, báo «đã đóng rồi» cho một đơn chưa đóng. */
const khongKeHoaThuong = (ma: string) => ({ equals: ma.replace(/[\\%_]/g, '\\$&'), mode: 'insensitive' })

/** Ô mã vận đơn của đơn có mã THẬT: mã nào cũng có chữ số, trừ mã GHN toàn chữ cái (G + 7 chữ); nhiều kiện thì cách nhau dấu phẩy. Ghi chữ như
 *  «Tự giao», «TUGIAO», «chưa có», «N/A» thì nhiều đơn dùng chung: lấy làm mã trong nhật ký là đơn thứ hai trong ngày thành đóng trùng, không
 *  được ghi. */
const MOT_VAN_DON = /^(?:(?=.*\d)[A-Z0-9][A-Z0-9._-]{5,}|G[A-Z]{7})$/i
const laMaVanDon = (o: string) => o.split(/, */).every((x) => MOT_VAN_DON.test(x))

/** Câu tra TRƯỚC khi ghi bị hỏng. POST /: vẫn ghi, như chưa tra ra gì; trạm web và app trước 0.8.0 không gửi lại nên trả lỗi là mất hẳn lượt đóng.
 *  /ghi-bu: trạm còn giữ lượt và tự gửi lại ⇒ để lỗi, kẻo một lượt thành hai dòng mang hai mã. Thiếu cột / thiếu bảng (P2022 / P2021) thì gửi lại
 *  cũng vậy ⇒ đường nào cũng ghi. */
const traHong = (bu: boolean) => (e: any): null => {
    if (bu && e?.code !== 'P2022' && e?.code !== 'P2021') throw e
    console.error('[packing-logs] câu tra trước khi ghi bị lỗi, vẫn ghi lượt đóng:', e?.message || e)
    return null
}

/**
 * `luu` = mã để LƯU. Một đơn một mã trong nhật ký (28/12/2026): tem in cả mã vận đơn lẫn mã đơn, quét mã nào cũng lưu MÃ VẬN ĐƠN của đơn — bảng
 * điều khiển đơn online, tin nhắc sắp trễ và bot kiểm gói đều nối nhật ký với đơn qua mã đó. Đúng từng chữ như trong đơn: bảng điều khiển so
 * ĐÚNG hoa thường, mà trạm bật Caps Lock là súng quét gõ ra «spxvn…». Đơn chưa có mã vận đơn ⇒ mã vừa quét; chưa có đơn nào mang mã này (đơn
 * chưa đồng bộ về) ⇒ mã vừa quét, chữ HOA như tem của mọi ĐVVC.
 * `cung` = mọi mã của đơn đó, để nhận ra lượt đã ghi bằng mã khác (dòng cũ, hoặc ghi lúc đơn chưa có mã vận đơn).
 */
async function maDeLuu(prisma: any, ma: string, bu: boolean): Promise<{ luu: string; cung: string[] }> {
    const don = await prisma.onlineOrder.findFirst({
        where: { OR: [{ trackingNumber: khongKeHoaThuong(ma) }, { orderNumber: khongKeHoaThuong(ma) }, { externalOrderId: khongKeHoaThuong(ma) }] },
        select: { trackingNumber: true, orderNumber: true, externalOrderId: true },
        orderBy: { createdAt: 'desc' },
    }).catch(traHong(bu))
    const oVanDon = String(don?.trackingNumber || '').trim()
    const vanDon = laMaVanDon(oVanDon) ? oVanDon : ''
    const cuaDon = [vanDon, don?.orderNumber, don?.externalOrderId].filter(Boolean) as string[]
    return {
        luu: vanDon || cuaDon.find((x) => x.toUpperCase() === ma.toUpperCase()) || ma.toUpperCase(),
        cung: Array.from(new Set([ma, ...cuaDon].map((x) => x.toUpperCase()))),
    }
}

/** Điều kiện tìm lượt đóng của một đơn, theo mọi mã của nó. */
const theoCacMa = (cung: string[]) => cung.map((x) => ({ orderCode: khongKeHoaThuong(x) }))

/** Lượt đóng KHÁC gần nhất của cùng đơn (người khác, hoặc cùng người ở ngày khác). Hai người đóng cùng lúc thì lúc quét chưa ai ghi nên
 *  /kiem-trung không thấy; đây là chỗ báo cuối cùng trước khi kiện thứ hai rời tiệm. Đọc hỏng ⇒ null: lượt đóng đã ghi xong rồi. */
async function lanDongKhac(prisma: any, cung: string[], userId: string, workDate: Date): Promise<{ nguoiDong: string; luc: Date } | null> {
    try {
        const r = await prisma.packingLog.findFirst({
            where: { OR: theoCacMa(cung), NOT: { userId, workDate } },
            select: { userId: true, userName: true, createdAt: true },
            orderBy: { createdAt: 'desc' },
        })
        return r && { nguoiDong: (await tenNhanVien(prisma, [r.userId])).get(r.userId) || r.userName, luc: r.createdAt }
    } catch (e: any) {
        console.error('[packing-logs] không đọc được lượt đóng khác của đơn:', e?.message || e)
        return null
    }
}

const GHI_BU_TOI_DA_NGAY = 7
/** Giờ đóng thật trạm gửi kèm khi ghi bù (mili giây epoch); không nhận được ⇒ câu nói vì sao. */
function docGioDong(luc: unknown, bayGio: Date): Date | string {
    if (typeof luc !== 'number' || !Number.isFinite(luc)) return 'Thiếu giờ đóng hàng (luc, mili giây).'
    if (luc > bayGio.getTime() + LECH_DONG_HO_MS) return 'Giờ đóng hàng ở tương lai. Kiểm tra ngày giờ của máy đóng hàng.'
    if (luc < bayGio.getTime() - GHI_BU_TOI_DA_NGAY * 86400_000) return `Lượt đóng đã quá ${GHI_BU_TOI_DA_NGAY} ngày, không ghi bù được nữa.`
    return new Date(luc)
}

/**
 * POST /       { orderCode }      — ghi một đơn vừa đóng xong.
 * POST /ghi-bu { orderCode, luc } — ghi lượt đóng trạm giữ lại lúc mất mạng (28/12/2026).
 *
 * POST / đóng dấu GIỜ NHẬN, nên lượt giữ qua đêm từng không ghi được nữa: người đóng thiếu đơn, quét lại không báo đã đóng, tin nhắc hạn giao
 * kể là chưa gói. Đường bù ghi vào đúng ngày + giờ của `luc`; danh tính vẫn CHỈ lấy từ token; gửi lại bao nhiêu lần cũng một lượt.
 * `soDonHomNay` luôn là số đơn của HÔM NAY, kể cả khi ghi bù cho hôm trước (trạm hiện «hôm nay N đơn»).
 * `lanKhac` { nguoiDong, luc } CHỈ có khi đơn đã có lượt đóng khác ⇒ trạm báo giữ kiện lại. Có cả khi lượt này đã ghi từ lần gửi trước (trungLap):
 * câu trả lời lần đó có khi mất dọc đường, trạm chưa kịp biết. Đơn chưa ai khác đóng thì không có khoá này.
 */
const ghiLuotDong = (bu: boolean) =>
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma: any = req.storePrisma!
            const maQuet = String(req.body?.orderCode || '').trim()
            if (!maQuet) { res.status(400).json({ success: false, error: 'Thiếu orderCode' }); return }
            const bayGio = new Date()
            const luc = bu ? docGioDong(req.body?.luc, bayGio) : bayGio
            if (typeof luc === 'string') { res.status(400).json({ success: false, code: 'GIO_KHONG_HOP_LE', error: luc }); return }

            const userId = String(req.user?.userId || '')
            if (!userId) { res.status(401).json({ success: false, error: 'Chưa xác thực' }); return }
            /* TÊN lấy từ bảng User (01/12/2026): token KHÔNG mang tên (AuthPayload chỉ có userId/email/role…) nên
             * `req.user.name` luôn rỗng ⇒ mọi dòng đóng gói và chấm công tự động từng ghi tên = EMAIL — trang
             * Chấm công, xuất Excel, app Android đều hiện email thay vì tên nhân viên. */
            const nguoi = await prisma.user.findUnique({ where: { id: userId }, select: { name: true, username: true } }).catch(() => null)
            const userName = String(nguoi?.name?.trim() || nguoi?.username?.trim() || req.user?.email || 'Không rõ')

            const workDate = ngayLamViec(luc)
            const branchId = getBranchId(req) || null

            /* Đóng lại cùng một đơn trong ngày KHÔNG đếm thêm, dù lần này quét mã khác của đơn. Khoá duy nhất của bảng phân biệt hoa
             * thường nên tìm trước; hai lượt gửi đua nhau thì còn khoá đó — nuốt lỗi trùng cho êm. */
            const ma = await maDeLuu(prisma, maQuet, bu)
            let daGhi = !(await prisma.packingLog.findFirst({ where: { userId, workDate, OR: theoCacMa(ma.cung) }, select: { id: true } }).catch(traHong(bu)))
            if (daGhi) {
                try {
                    await prisma.packingLog.create({
                        data: { userId, userName, orderCode: ma.luu, workDate, branchId, createdAt: luc },
                    })
                } catch (e: any) {
                    if (e?.code === 'P2002') daGhi = false
                    else throw e
                }
            }

            /* ─── Chấm công: đơn đầu tiên trong ngày mở công, các đơn sau đẩy giờ ra ───
             * Gộp như POST /attendance: cùng ngày VN một dòng, vào sớm nhất, ra muộn nhất. Lượt ghi bù nhờ vậy ra đúng dòng công như lúc đó có
             * mạng, tới lộn thứ tự hay tới hai lần cũng thế; giờ ghi vào luôn là giờ ĐÓNG, không bao giờ là giờ gửi. */
            let chamCong: 'moi' | 'capNhat' | 'boQua' = 'boQua'
            try {
                const timDong = () => prisma.attendance.findFirst({
                    where: { userId, date: khoangNgayVN(ngayVN(luc)) }, orderBy: { createdAt: 'asc' },
                })
                let daCo = await timDong()
                if (!daCo) {
                    const lap = await lapDongCong(prisma, {
                        userId, userName, branchId,
                        role: String(req.user?.role || '') || null,
                        date: workDate, checkIn: luc, checkOut: luc,
                        status: 'present',
                        note: `Tự chấm công từ việc đóng gói${bu ? ` (trạm gửi bù lúc ${gioVN(bayGio)})` : ''}`,
                    })
                    if (lap) chamCong = 'moi'
                    else daCo = await timDong()
                }
                if (daCo && (!bu || !['absent', 'leave'].includes(daCo.status))) {
                    // ghi bù không đè lên ngày quản lý đã chốt là vắng / nghỉ phép
                    const doi = gopChamCong(daCo, { checkIn: luc, checkOut: luc })
                    if (Object.keys(doi).length) await prisma.attendance.update({ where: { id: daCo.id }, data: doi })
                    chamCong = 'capNhat'
                }
            } catch (e: any) {
                /* Chấm công hỏng KHÔNG được làm hỏng việc ghi đơn — người ta đang
                 * đứng đóng hàng, không thể vì bảng công mà chặn. Nói ra ở log. */
                console.error('[packing-logs] không chấm công được:', e?.message || e)
            }

            const soDonHomNay = await prisma.packingLog.count({
                where: { userId, workDate: ngayLamViec(bayGio) },
            }).catch(() => null)
            const lanKhac = await lanDongKhac(prisma, ma.cung, userId, workDate)

            res.json({
                success: true,
                data: { daGhi, trungLap: !daGhi, soDonHomNay, chamCong, nguoiDong: userName, ...(lanKhac && { lanKhac }) },
            })
        } catch (err: any) {
            guiLoi(res, err, `POST /packing-logs${bu ? '/ghi-bu' : ''} lỗi:`)
        }
    }
router.post('/', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), ghiLuotDong(false))
router.post('/ghi-bu', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), ghiLuotDong(true))

/**
 * KIỂM TRÙNG TRƯỚC KHI QUAY — GET /packing-logs/kiem-trung?orderCode=
 *
 * Chủ shop 07/09/2026: "khi quét kiểm tra nếu trùng đơn thì báo đỏ không cho quét".
 *
 * Khác với khoá duy nhất của bảng — khoá đó là (người, mã, NGÀY) nên chỉ chặn
 * cùng một người đóng lại trong CÙNG ngày. Đóng trùng thật thì thường là NGƯỜI
 * KHÁC hoặc NGÀY KHÁC, và đó mới là thứ tốn tiền: gói thêm một kiện cho đơn đã
 * gửi. Nên ở đây tra trên TOÀN BỘ, không giới hạn người và ngày.
 *
 * Trả về ai đóng và lúc nào — báo "trùng rồi" mà không nói ai đóng thì người đứng
 * máy không biết phải hỏi ai.
 *
 * Không kể hoa thường (28/12/2026): trạm bật Caps Lock quét ra chữ thường.
 *
 * Mã được hỏi chưa có lượt nào thì tra tiếp theo các mã kia của đơn: nhật ký lưu mã vận đơn (maDeLuu), còn app máy tính trước 0.9.0 chỉ hỏi bằng
 * đúng mã vừa quét ⇒ người thứ hai quét lại mã đơn mà không tra ở đây thì không ai báo. Trạm chờ câu trả lời này rồi mới quay: câu tìm đơn đi
 * theo chỉ mục createdAt nên đơn mới về ra ngay, 120.000 đơn vẫn khoảng 1 ms. Tra đơn hỏng ⇒ lỗi (trạm báo «chưa kiểm được»), không nói «chưa ai đóng».
 *
 * CHỈ ĐỌC.
 */
router.get('/kiem-trung', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'),
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma: any = req.storePrisma!
            const orderCode = String(req.query?.orderCode || '').trim()
            if (!orderCode) { res.status(400).json({ success: false, error: 'Thiếu orderCode' }); return }

            const doc = (cung: string[]) => prisma.packingLog.findMany({
                where: { OR: theoCacMa(cung) },
                select: { userId: true, userName: true, createdAt: true, workDate: true },
                orderBy: { createdAt: 'asc' },
                take: 20,
            })
            let luot = await doc([orderCode])
            if (!luot.length) {
                const { cung } = await maDeLuu(prisma, orderCode, true)
                if (cung.length > 1) luot = await doc(cung)
            }
            const ten = await tenNhanVien(prisma, luot.map((r: any) => r.userId))
            const nguoiDong = (r: any) => ten.get(r.userId) || r.userName

            res.json({
                success: true,
                data: {
                    orderCode,
                    trung: luot.length > 0,
                    soLan: luot.length,
                    lanDau: luot[0] ? { nguoiDong: nguoiDong(luot[0]), luc: luot[0].createdAt } : null,
                    lanCuoi: luot.length ? { nguoiDong: nguoiDong(luot[luot.length - 1]), luc: luot[luot.length - 1].createdAt } : null,
                },
            })
        } catch (err: any) {
            guiLoi(res, err, 'GET /packing-logs/kiem-trung lỗi:')
        }
    })

/**
 * KIỂM MÃ VẬN ĐƠN ĐÃ GÓI CHƯA — GET|POST /packing-logs/kiem-goi   (01/12/2026)
 *
 * Chủ shop: "t muốn dùng n8n check xem mvđ gửi vào nhóm trong zalo xem đã gói hay chưa".
 * Luồng: n8n nghe tin nhóm Zalo ⇒ chuyển NGUYÊN tin vào đây ⇒ n8n gửi `data.traLoi` lại vào nhóm khi `data.kiem`.
 * Lõi + lý do từng luật: lib/kiemGoiVanDon.ts.
 *   POST thân: nguyên item của node Zalo trong n8n ({threadId, type, data:{content}}), hoặc {noiDung} / {ma}.
 *   GET  ?noiDung=… hoặc ?ma=A,B — handler như nhau. Khoá API CHỈ ĐỌC gọi được cả POST (lối riêng trong lyDoChanGhi)
 *   ⇒ handler này KHÔNG ĐƯỢC ghi gì (check-kiem-goi-van-don soát).
 *   ?cheDo=check ⇒ chỉ trả lời tin hỏi chuyện gói («check …», «… gói chưa»). Mặc định: mọi tin có mã vận đơn.
 *   Tin CHỈ là tên một ĐVVC («spx», «ghn», «j&t»… — 03/12/2026) ⇒ danh sách đơn của ĐVVC đó đã gói mà ĐVVC chưa lấy
 *   (lib/donGoiChoDvvc), ở cả hai chế độ. `data.dvvc` có số đếm + từng đơn.
 * CHỈ ĐỌC: không ghi gì, không tự gửi Zalo.
 */
async function kiemGoi(req: AuthRequest, res: Response): Promise<void> {
    try {
        const prisma: any = req.storePrisma!
        const than = req.method === 'GET' ? { noiDung: req.query?.noiDung ?? req.query?.ma } : req.body
        const cheDo = String(req.query?.cheDo ?? req.body?.cheDo ?? '') === 'check' ? 'check' : 'tatCa'
        const t0 = Date.now()
        const kq = await kiemTin(prisma, than, { cheDo })
        const dv = kq.dvvc
        // KHÔNG in mã vận đơn / nội dung tin ra log — chỉ số đếm, đủ để soát n8n có gọi tới và kết quả ra sao
        console.log(`[kiem-goi] ${dv
            ? `ĐVVC ${dv.khoa}: ${dv.daGoi} đã gói chờ lấy, ${dv.huyDaGoi} huỷ mà đã gói, ${dv.chuaGoi} chưa gói${dv.chamTran ? ' · CHẠM TRẦN' : ''}`
            : kq.kiem
                ? `${kq.soMa} mã: ${kq.tong.daGoi} đã gói, ${kq.tong.chuaGoi} chưa, ${kq.tong.daLayKhongNhatKy} ĐVVC lấy không nhật ký, ${kq.tong.donHuy} huỷ, ${kq.tong.khongThay} không thấy`
                : `bỏ qua — ${kq.lyDo}`} · ${Date.now() - t0}ms`)
        res.json({ success: true, data: kq })
    } catch (err: any) {
        guiLoi(res, err, 'kiem-goi lỗi:')
    }
}
router.get('/kiem-goi', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), kiemGoi)
router.post('/kiem-goi', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'), kiemGoi)

/**
 * NHẮC ĐƠN SẮP TRỄ HẠN GIAO — GET /packing-logs/sap-tre?gioToi=0   (02/12/2026)
 *
 * n8n theo lịch gọi ⇒ `data.coViec` thì gửi `data.traLoi` vào nhóm Zalo đóng gói. Lõi + số đo: lib/nhacDonSapTre.ts.
 *   Mặc định: đơn có hạn bàn giao ĐVVC trong HÔM NAY (giờ VN) + đơn đã quá hạn ≤ 3 ngày mà ĐVVC chưa lấy.
 *   ?gioToi=N (0–48): lấy thêm đơn có hạn trong N giờ tới (vd lượt tối nhắc trước cho sáng mai).
 * CHỈ ĐỌC (check-nhac-don-sap-tre soát): không ghi gì, không tự gửi Zalo.
 */
router.get('/sap-tre', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'),
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma: any = req.storePrisma!
            const t0 = Date.now()
            const kq = await docDonSapTre(prisma, { gioToi: req.query?.gioToi })
            const t = kq.tong
            // KHÔNG in mã vận đơn / mã đơn ra log — chỉ số đếm
            console.log(`[sap-tre] quá hạn ${t.quaHan} (chưa vđ ${t.quaHanChuaVd}, chưa gói ${t.quaHanChuaGoi}, đã gói ${t.quaHanDaGoi})`
                + ` · sắp tới ${t.sapToi} (chưa vđ ${t.sapToiChuaVd}, chưa gói ${t.sapToiChuaGoi}, đã gói ${t.sapToiDaGoi})`
                + ` · quá hạn cũ ${t.quaHanCu} · TikTok chờ ${t.tiktokChoGui}${kq.chamTran ? ' · CHẠM TRẦN' : ''}`
                + ` · ${kq.coViec ? 'có việc' : 'im'} · ${Date.now() - t0}ms`)
            res.json({ success: true, data: kq })
        } catch (err: any) {
            guiLoi(res, err, 'GET /packing-logs/sap-tre lỗi:')
        }
    })

// ─── GET /thong-ke — đếm theo nhân viên, theo ngày ───────────────────────────
router.get('/thong-ke', authMiddleware, requirePermission('packing.view', 'online_orders.view', 'orders.view'),
    async (req: AuthRequest, res: Response) => {
        try {
            const prisma: any = req.storePrisma!
            const hnay = ngayLamViec(new Date())
            const tu = req.query.from
                ? ngayLamViec(new Date(String(req.query.from)))
                : new Date(hnay.getTime() - 29 * 86400_000)
            const den = req.query.to ? ngayLamViec(new Date(String(req.query.to))) : hnay

            const ds = await prisma.packingLog.findMany({
                where: { workDate: { gte: tu, lte: den } },
                select: { userId: true, userName: true, workDate: true, orderCode: true },
                take: 20000,
            })

            /* Gom ở máy chủ thay vì groupBy: số dòng nhỏ (một tiệm đóng vài trăm
             * đơn/ngày), mà groupBy hai tầng thì phải hai lượt truy vấn — pool
             * prod chỉ 1 kết nối. */
            const theoNguoi = new Map<string, { userId: string; userName: string; tongDon: number; soNgayLam: number; theoNgay: Record<string, number> }>()
            for (const r of ds) {
                const ngay = new Date(r.workDate).toISOString().slice(0, 10)
                let o = theoNguoi.get(r.userId)
                if (!o) {
                    o = { userId: r.userId, userName: r.userName, tongDon: 0, soNgayLam: 0, theoNgay: {} }
                    theoNguoi.set(r.userId, o)
                }
                o.tongDon++
                o.theoNgay[ngay] = (o.theoNgay[ngay] || 0) + 1
                o.userName = r.userName   // giữ tên mới nhất
            }
            for (const o of theoNguoi.values()) o.soNgayLam = Object.keys(o.theoNgay).length
            /* Dòng ghi trước 01/12/2026 mang tên = EMAIL (xem ghi chú ở POST /) ⇒ hiện tên trong danh sách Nhân viên. */
            for (const [id, ten] of await tenNhanVien(prisma, Array.from(theoNguoi.keys()))) {
                const o = theoNguoi.get(id)
                if (o) o.userName = ten
            }

            const nhanVien = Array.from(theoNguoi.values()).sort((a, b) => b.tongDon - a.tongDon)
            res.json({
                success: true,
                data: {
                    tu: tu.toISOString().slice(0, 10),
                    den: den.toISOString().slice(0, 10),
                    tongDon: ds.length,
                    nhanVien,
                    // Chạm trần thì NÓI RÕ, đừng để con số cắt ngầm thành kết luận
                    chamTran: ds.length >= 20000,
                },
            })
        } catch (err: any) {
            guiLoi(res, err, 'GET /packing-logs/thong-ke lỗi:')
        }
    })

export default router
