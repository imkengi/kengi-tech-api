import { Router, Response } from 'express'
import { authMiddleware, AuthRequest, getBranchId, getBranchFilter, canAccessBranch } from '../middleware/auth'
// Đơn giao còn mở — MỘT bộ chung với trang Giao hàng (đổi ở shipping.ts là đổi cả tài xế / tuyến)
import { GIAO_DANG_MO } from './shipping'

const router = Router()

/* Tuyến giao của trang «Tài xế» (làm lại 03/12/2026).
 * - Không đệm danh sách: đệm 300 s nằm trong TỪNG bản máy chủ ⇒ bấm «Đã giao» ở bản này, bản kia trả trạng thái cũ tới 5 phút.
 * - Máy chủ là nguồn sự thật: đổi điểm giao tự đổi trạng thái tuyến (xong hết ⇒ «Đã xong»), tuyến chạy / kết thúc tự đổi
 *   trạng thái tài xế. Trước đây trang web giữ trạng thái trong localStorage từng máy ⇒ mỗi máy một sự thật.
 * - KHÔNG đụng trạng thái XE: tuyến không có cột xe; bản cũ dò xe theo Vehicle.assignedDriverId (mã NGƯỜI DÙNG, chuyến bán
 *   trên xe cũng dùng) so với mã TÀI XẾ ⇒ có lúc trả xe về «sẵn sàng» khi chuyến bán trên xe vẫn đang chạy. */

const STOP_STATUS = new Set(['pending', 'arrived', 'delivered', 'failed'])
// 'cancelled': huỷ tuyến — trước đây cả hai phía có mã cho nó mà máy chủ lại từ chối
const ROUTE_STATUS = new Set(['planned', 'in_progress', 'completed', 'cancelled'])
const TUYEN_MO = ['planned', 'in_progress']
const NGAY = /^\d{4}-\d{2}-\d{2}$/
const KEM_DIEM = { stops: { orderBy: { sequence: 'asc' as const } } }
const KHONG_THAY_TUYEN = 'Không tìm thấy tuyến giao — có thể đã bị xoá'

const chuoi = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
const ddMM = (ymd: string) => (NGAY.test(ymd) ? `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}` : ymd)
/** Chuỗi giờ ⇒ Date; rỗng / hỏng ⇒ null (trước đây chuỗi hỏng làm Prisma ném ⇒ 500) */
const ngayGio = (v: unknown): Date | null => {
    if (!v) return null
    const d = new Date(String(v))
    return isNaN(d.getTime()) ? null : d
}

/** Tài xế bắt đầu chạy tuyến ⇒ «đang chạy tuyến». Chỉ đổi khi đang sẵn sàng ('active' là mặc định của cột = sẵn sàng) —
 *  không đè «tạm nghỉ» / «ngưng hoạt động» người dùng tự đặt. */
async function danhDauDangChay(prisma: any, driverId: string | null | undefined) {
    if (driverId) await prisma.driver.updateMany({ where: { id: driverId, status: { in: ['available', 'active'] } }, data: { status: 'on_route' } })
}

/** Tuyến thôi chạy (xong / huỷ / xoá / đổi tài xế) ⇒ trả tài xế về «sẵn sàng» nếu không còn tuyến đang chạy khác và không
 *  còn đơn giao mở — cùng luật với routes/shipping.ts. updateMany có điều kiện ⇒ không đè trạng thái người dùng tự đặt. */
async function traTaiXe(prisma: any, driverId: string | null | undefined, boQuaTuyenId: string) {
    if (!driverId) return
    const conTuyen = await prisma.deliveryRoute.count({ where: { driverId, status: 'in_progress', id: { not: boQuaTuyenId } } })
    const conDon = conTuyen ? 1 : await prisma.shippingOrder.count({ where: { driverId, status: { in: GIAO_DANG_MO } } })
    if (!conTuyen && !conDon) await prisma.driver.updateMany({ where: { id: driverId, status: 'on_route' }, data: { status: 'available' } })
}

type MocTuyen = { id: string; status: string; driverId: string | null }
/** Trạng thái tuyến trước → sau ⇒ trạng thái tài xế */
async function capNhatTaiXe(prisma: any, truoc: MocTuyen, sau: MocTuyen) {
    const chayTruoc = truoc.status === 'in_progress'
    const chaySau = sau.status === 'in_progress'
    const doiNguoi = truoc.driverId !== sau.driverId
    if (chayTruoc && (!chaySau || doiNguoi)) await traTaiXe(prisma, truoc.driverId, sau.id)
    if (chaySau && (!chayTruoc || doiNguoi)) await danhDauDangChay(prisma, sau.driverId)
}

/** Đổi một điểm giao ⇒ trạng thái tuyến theo: xong hết (đã giao / không giao được) ⇒ «Đã xong»; tuyến «chưa chạy» có điểm
 *  được bấm ⇒ «đang chạy»; tuyến đã xong mà một điểm quay về chờ / đã đến (hoàn tác) ⇒ chạy lại. Tài xế đổi theo tuyến. */
async function tuyenTheoDiem(
    prisma: any,
    tuyen: MocTuyen & { startTime: Date | null },
    trangThaiDiem: string,
): Promise<{ id: string; status: string }> {
    const cacDiem: { status: string }[] = await prisma.deliveryStop.findMany({ where: { routeId: tuyen.id }, select: { status: true } })
    const xongHet = cacDiem.length > 0 && cacDiem.every(s => s.status === 'delivered' || s.status === 'failed')
    let moi: string | null = null
    if (TUYEN_MO.includes(tuyen.status) && xongHet) moi = 'completed'
    else if (tuyen.status === 'planned' && trangThaiDiem !== 'pending') moi = 'in_progress'
    else if (tuyen.status === 'completed' && (trangThaiDiem === 'pending' || trangThaiDiem === 'arrived')) moi = 'in_progress'
    if (!moi) return { id: tuyen.id, status: tuyen.status }
    const d: any = { status: moi }
    if (moi === 'completed') d.endTime = new Date()
    else {
        d.endTime = null
        if (!tuyen.startTime) d.startTime = new Date()
    }
    await prisma.deliveryRoute.update({ where: { id: tuyen.id }, data: d })
    await capNhatTaiXe(prisma, tuyen, { ...tuyen, status: moi })
    return { id: tuyen.id, status: moi }
}

type ToaDo = { customerId: string | null; lat: number | null; lng: number | null }
/** Toạ độ ĐÃ LƯU của khách theo hoá đơn (điểm giao chỉ giữ mã hoá đơn) — 2 truy vấn TUẦN TỰ (pool prod = 1).
 *  Không gọi dịch vụ định vị nào: khách chưa có toạ độ thì để null. */
async function toaDoTheoHoaDon(prisma: any, invoiceIds: string[]): Promise<Map<string, ToaDo>> {
    const kq = new Map<string, ToaDo>()
    if (!invoiceIds.length) return kq
    const hd: { id: string; customerId: string | null }[] = await prisma.transaction.findMany({
        where: { id: { in: invoiceIds } },
        select: { id: true, customerId: true },
    })
    const idKhach = Array.from(new Set(hd.map(h => h.customerId).filter((x): x is string => !!x)))
    const khach: { id: string; latitude: number | null; longitude: number | null }[] = idKhach.length
        ? await prisma.customer.findMany({ where: { id: { in: idKhach } }, select: { id: true, latitude: true, longitude: true } })
        : []
    const theoKhach = new Map(khach.map(k => [k.id, k]))
    for (const h of hd) {
        const k = h.customerId ? theoKhach.get(h.customerId) : undefined
        const co = !!k && k.latitude != null && k.longitude != null
        kq.set(h.id, { customerId: h.customerId, lat: co ? k!.latitude : null, lng: co ? k!.longitude : null })
    }
    return kq
}

/** Gắn customerId + lat/lng vào từng điểm giao. Đọc hỏng ⇒ docDuoc=false để trang nói «không đọc được toạ độ»,
 *  KHÔNG nói «khách chưa có toạ độ». */
async function kemToaDoKhach(prisma: any, tuyen: any[]): Promise<{ data: any[]; docDuoc: boolean }> {
    const idHd = Array.from(new Set(tuyen.flatMap(t => (t.stops || []).map((s: any) => s.invoiceId)).filter(Boolean))) as string[]
    let toaDo = new Map<string, ToaDo>()
    let docDuoc = true
    try {
        toaDo = await toaDoTheoHoaDon(prisma, idHd)
    } catch (e) {
        docDuoc = false
        console.warn('[Tuyến giao] không đọc được toạ độ khách:', e)
    }
    const data = tuyen.map(t => ({
        ...t,
        stops: (t.stops || []).map((s: any) => {
            const td = s.invoiceId ? toaDo.get(s.invoiceId) : undefined
            return { ...s, customerId: td?.customerId ?? null, lat: td?.lat ?? null, lng: td?.lng ?? null }
        }),
    }))
    return { data, docDuoc }
}

type DaXep = {
    invoiceId: string
    invoiceCode: string | null
    routeId: string
    routeName: string
    routeDate: string
    routeStatus: string
    stopStatus: string
    driverName: string | null
}
/** Hoá đơn ĐÃ có chỗ: chờ / đã đến ở tuyến còn mở, hoặc đã giao ở tuyến chưa huỷ. Điểm «không giao được», hay còn chờ
 *  trên tuyến đã kết thúc ⇒ hoá đơn được xếp vào tuyến khác (giao lại). */
async function hoaDonDaXep(prisma: any, invoiceIds: string[]): Promise<DaXep[]> {
    if (!invoiceIds.length) return []
    const diem = await prisma.deliveryStop.findMany({
        where: {
            invoiceId: { in: invoiceIds },
            OR: [
                { status: 'delivered', route: { status: { not: 'cancelled' } } },
                { status: { in: ['pending', 'arrived'] }, route: { status: { in: TUYEN_MO } } },
            ],
        },
        select: {
            invoiceId: true, invoiceCode: true, status: true,
            route: { select: { id: true, name: true, date: true, status: true, driverName: true } },
        },
    })
    return diem.map((d: any) => ({
        invoiceId: d.invoiceId,
        invoiceCode: d.invoiceCode ?? null,
        routeId: d.route.id,
        routeName: d.route.name,
        routeDate: d.route.date,
        routeStatus: d.route.status,
        stopStatus: d.status,
        driverName: d.route.driverName ?? null,
    }))
}

// GET /api/delivery-routes
// ?date=YYYY-MM-DD · ?tuNgay=&denNgay= · ?mo=1 (mọi tuyến CÒN MỞ bất kể ngày) · ?driverId= · ?status= · ?limit=
// Mỗi điểm giao kèm customerId / lat / lng (toạ độ đã lưu của khách). docDuocToaDo=false ⇒ đọc toạ độ hỏng.
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const q: any = req.query
        const where: any = { ...getBranchFilter(req) }
        if (q.driverId) where.driverId = String(q.driverId)
        if (q.date) where.date = String(q.date)
        else {
            const tu = chuoi(q.tuNgay)
            const den = chuoi(q.denNgay)
            if (NGAY.test(tu) || NGAY.test(den)) {
                where.date = { ...(NGAY.test(tu) ? { gte: tu } : {}), ...(NGAY.test(den) ? { lte: den } : {}) }
            }
        }
        if (q.mo === '1') where.status = { in: TUYEN_MO }
        else if (q.status && q.status !== 'all') where.status = String(q.status)
        const gioiHan = Math.min(Math.max(Number(q.limit) || 300, 1), 1000)
        // Lấy dư MỘT dòng để biết chắc còn tuyến chưa trả (bằng đúng giới hạn chưa chắc là còn)
        const docRa = await prisma.deliveryRoute.findMany({
            where,
            orderBy: { createdAt: 'desc' },
            take: gioiHan + 1,
            include: KEM_DIEM,
        })
        const conNua = docRa.length > gioiHan
        const { data, docDuoc } = await kemToaDoKhach(prisma, conNua ? docRa.slice(0, gioiHan) : docRa)
        res.json({ success: true, data, gioiHan, conNua, docDuocToaDo: docDuoc })
    } catch (err) {
        console.error('List delivery routes error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được danh sách tuyến giao' })
    }
})

// POST /api/delivery-routes/kiem-hoa-don — { invoiceIds } ⇒ hoá đơn nào đã nằm trong tuyến + toạ độ khách từng hoá đơn
// (hộp «Tạo tuyến»). POST vì danh sách mã có thể dài hơn giới hạn URL.
router.post('/kiem-hoa-don', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const vao: unknown[] = Array.isArray(req.body?.invoiceIds) ? req.body.invoiceIds : []
        const ids = Array.from(new Set(vao.map(x => chuoi(x)).filter(Boolean))).slice(0, 1000)
        const daXep = await hoaDonDaXep(prisma, ids)
        const toaDo = Object.fromEntries(Array.from((await toaDoTheoHoaDon(prisma, ids)).entries()))
        res.json({ success: true, data: { daXep, toaDo } })
    } catch (err) {
        console.error('Check route invoices error:', err)
        res.status(500).json({ success: false, error: 'Không kiểm được hoá đơn đã xếp tuyến' })
    }
})

// GET /api/delivery-routes/:id
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const tuyen = await prisma.deliveryRoute.findUnique({
            where: { id: String(req.params.id) },
            include: KEM_DIEM,
        })
        if (!tuyen || !canAccessBranch(req, tuyen.branchId)) return res.status(404).json({ success: false, error: KHONG_THAY_TUYEN })
        const { data } = await kemToaDoKhach(prisma, [tuyen])
        res.json({ success: true, data: data[0] })
    } catch (err) {
        console.error('Get delivery route error:', err)
        res.status(500).json({ success: false, error: 'Không đọc được tuyến giao' })
    }
})

// POST /api/delivery-routes
router.post('/', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const branchId = getBranchId(req)
        const { name, date, driverId, status, startTime, endTime, fuelCost, stops } = req.body || {}
        const ten = chuoi(name)
        const ngay = chuoi(date)
        const taiXeId = chuoi(driverId)
        if (!taiXeId) return res.status(400).json({ success: false, error: 'Chưa chọn tài xế cho tuyến' })
        if (!NGAY.test(ngay)) return res.status(400).json({ success: false, error: 'Ngày giao không hợp lệ (cần dạng YYYY-MM-DD)' })
        if (!ten) return res.status(400).json({ success: false, error: 'Thiếu tên tuyến' })
        // Chỉ tài xế THẬT (bảng Driver) — bản cũ nhận cả mã nhân viên rồi PUT /drivers/<mã nhân viên> hỏng 500
        const taiXe = await prisma.driver.findUnique({ where: { id: taiXeId }, select: { id: true, name: true } })
        if (!taiXe) {
            return res.status(400).json({ success: false, error: 'Không tìm thấy tài xế này — thêm nhân viên làm tài xế ở trang Tài xế trước' })
        }
        const trangThai = status === 'in_progress' ? 'in_progress' : 'planned'

        const stopsInput: any[] = Array.isArray(stops) ? stops : []
        // Một hoá đơn chỉ ở MỘT tuyến còn chạy (hoặc đã giao xong) — kiểm ở máy chủ, không tin danh sách của trình duyệt
        const idHd = stopsInput.map(s => chuoi(s?.invoiceId)).filter(Boolean)
        if (new Set(idHd).size !== idHd.length) {
            return res.status(400).json({ success: false, error: 'Một hoá đơn bị chọn hai lần trong cùng tuyến' })
        }
        const trung = await hoaDonDaXep(prisma, idHd)
        if (trung.length) {
            const ke = trung.slice(0, 5)
                .map(t => `${t.invoiceCode || 'HĐ'} (${t.stopStatus === 'delivered' ? 'đã giao ở' : 'đang ở'} «${t.routeName}» ${ddMM(t.routeDate)})`)
                .join(', ')
            return res.status(409).json({
                success: false,
                error: `Hoá đơn đã nằm trong tuyến khác: ${ke}${trung.length > 5 ? ` và ${trung.length - 5} hoá đơn khác` : ''}`,
                trung,
            })
        }

        const data = await prisma.deliveryRoute.create({
            data: {
                name: ten,
                date: ngay,
                driverId: taiXe.id,
                driverName: taiXe.name,
                status: trangThai,
                startTime: ngayGio(startTime) ?? (trangThai === 'in_progress' ? new Date() : null),
                endTime: ngayGio(endTime),
                fuelCost: fuelCost == null ? null : (typeof fuelCost === 'string' ? fuelCost : JSON.stringify(fuelCost)),
                createdBy: req.user?.userId || '',
                branchId: branchId || null,
                stops: {
                    create: stopsInput.map((s, idx) => ({
                        sequence: Number.isFinite(Number(s.sequence)) ? Number(s.sequence) : idx + 1,
                        customerName: String(s.customerName || ''),
                        customerPhone: s.customerPhone || null,
                        address: String(s.address || ''),
                        invoiceCode: s.invoiceCode || null,
                        invoiceId: s.invoiceId || null,
                        productCount: Number(s.productCount) || 0,
                        total: Number(s.total) || 0,
                        status: STOP_STATUS.has(s.status) ? s.status : 'pending',
                        notes: s.notes || null,
                        deliveredAt: ngayGio(s.deliveredAt),
                    })),
                },
            },
            include: KEM_DIEM,
        })
        if (trangThai === 'in_progress') {
            await danhDauDangChay(prisma, taiXe.id).catch((e: unknown) => console.error('Delivery route: không đánh dấu được tài xế:', e))
        }
        res.status(201).json({ success: true, data })
    } catch (err) {
        console.error('Create delivery route error:', err)
        res.status(500).json({ success: false, error: 'Không tạo được tuyến giao' })
    }
})

// PUT /api/delivery-routes/:id
router.put('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { name, status, startTime, endTime, fuelCost, driverId, driverName } = req.body || {}

        const cu = await prisma.deliveryRoute.findUnique({
            where: { id: String(req.params.id) },
            include: { stops: { select: { status: true } } },
        })
        if (!cu || !canAccessBranch(req, cu.branchId)) return res.status(404).json({ success: false, error: KHONG_THAY_TUYEN })

        const d: any = {}
        if (name !== undefined) {
            const t = chuoi(name)
            if (!t) return res.status(400).json({ success: false, error: 'Tên tuyến không được để trống' })
            d.name = t
        }
        if (status !== undefined) {
            if (!ROUTE_STATUS.has(status)) {
                return res.status(400).json({ success: false, error: `Trạng thái tuyến không hợp lệ: ${String(status)}` })
            }
            if (status === 'cancelled' && cu.status !== 'cancelled' && cu.stops.some(s => s.status === 'delivered')) {
                return res.status(409).json({ success: false, error: 'Tuyến đã có điểm giao xong — bấm «Kết thúc tuyến» thay vì huỷ' })
            }
            d.status = status
        }
        if (startTime !== undefined) d.startTime = ngayGio(startTime)
        if (endTime !== undefined) d.endTime = ngayGio(endTime)
        if (fuelCost !== undefined) d.fuelCost = fuelCost == null ? null : (typeof fuelCost === 'string' ? fuelCost : JSON.stringify(fuelCost))
        if (driverId !== undefined) {
            const id = chuoi(driverId)
            const taiXe = id ? await prisma.driver.findUnique({ where: { id }, select: { id: true, name: true } }) : null
            if (!taiXe) return res.status(400).json({ success: false, error: 'Không tìm thấy tài xế này' })
            d.driverId = taiXe.id
            d.driverName = taiXe.name
        } else if (driverName !== undefined) d.driverName = String(driverName ?? '')
        // Mốc giờ tự điền khi đổi trạng thái mà người gửi không ghi
        if (d.status && d.status !== cu.status) {
            if (d.status === 'in_progress' && startTime === undefined && !cu.startTime) d.startTime = new Date()
            if ((d.status === 'completed' || d.status === 'cancelled') && endTime === undefined) d.endTime = new Date()
            if (TUYEN_MO.includes(d.status) && endTime === undefined) d.endTime = null
        }

        const data = await prisma.deliveryRoute.update({
            where: { id: cu.id },
            data: d,
            include: KEM_DIEM,
        })
        // Lỗi ở bước phụ này không được làm hỏng việc đổi tuyến đã ghi
        try {
            await capNhatTaiXe(prisma, cu, data)
        } catch (e) {
            console.error('Delivery route: không cập nhật được trạng thái tài xế:', e)
        }
        res.json({ success: true, data })
    } catch (err) {
        console.error('Update delivery route error:', err)
        res.status(500).json({ success: false, error: 'Không cập nhật được tuyến giao' })
    }
})

// PUT /api/delivery-routes/:id/stops/:stopId — { status?, notes? } ⇒ { data: điểm, route: { id, status } (trạng thái tuyến SAU khi đổi) }
router.put('/:id/stops/:stopId', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const { status, notes, deliveredAt } = req.body || {}
        if (status !== undefined && !STOP_STATUS.has(status)) {
            return res.status(400).json({ success: false, error: `Trạng thái điểm giao không hợp lệ: ${String(status)}` })
        }
        const diem = await prisma.deliveryStop.findUnique({ where: { id: String(req.params.stopId) } })
        if (!diem || diem.routeId !== String(req.params.id)) {
            return res.status(404).json({ success: false, error: 'Không tìm thấy điểm giao trên tuyến này' })
        }
        // DeliveryStop không có branchId — xét theo chi nhánh của tuyến
        const tuyen = await prisma.deliveryRoute.findUnique({
            where: { id: diem.routeId },
            select: { id: true, status: true, branchId: true, driverId: true, startTime: true },
        })
        if (!tuyen || !canAccessBranch(req, tuyen.branchId)) {
            return res.status(404).json({ success: false, error: 'Không tìm thấy điểm giao trên tuyến này' })
        }
        if (tuyen.status === 'cancelled') {
            return res.status(409).json({ success: false, error: 'Tuyến đã huỷ — không cập nhật điểm giao được' })
        }

        const d: any = {}
        if (status !== undefined) {
            d.status = status
            // Giờ giao: đặt lần đầu chuyển «đã giao», XOÁ khi hoàn tác (bản cũ giữ giờ giao trên điểm đã quay về «chờ giao»)
            if (deliveredAt === undefined) {
                d.deliveredAt = status === 'delivered'
                    ? (diem.status === 'delivered' && diem.deliveredAt ? diem.deliveredAt : new Date())
                    : null
            }
        }
        if (notes !== undefined) d.notes = notes == null || notes === '' ? null : String(notes).slice(0, 500)
        if (deliveredAt !== undefined) d.deliveredAt = ngayGio(deliveredAt)

        const data = await prisma.deliveryStop.update({ where: { id: diem.id }, data: d })
        let route: { id: string; status: string } = { id: tuyen.id, status: tuyen.status }
        if (status !== undefined && status !== diem.status) {
            try {
                route = await tuyenTheoDiem(prisma, tuyen, status)
            } catch (e) {
                console.error('Delivery stop: không cập nhật được trạng thái tuyến/tài xế:', e)
            }
        }
        res.json({ success: true, data, route })
    } catch (err) {
        console.error('Update delivery stop error:', err)
        res.status(500).json({ success: false, error: 'Không cập nhật được điểm giao' })
    }
})

// DELETE /api/delivery-routes/:id
router.delete('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
    try {
        const prisma = req.storePrisma!
        const tuyen = await prisma.deliveryRoute.findUnique({
            where: { id: String(req.params.id) },
            select: { id: true, status: true, driverId: true, branchId: true },
        })
        if (!tuyen || !canAccessBranch(req, tuyen.branchId)) return res.status(404).json({ success: false, error: KHONG_THAY_TUYEN })
        await prisma.deliveryRoute.delete({ where: { id: tuyen.id } })
        if (tuyen.status === 'in_progress') {
            await traTaiXe(prisma, tuyen.driverId, tuyen.id).catch((e: unknown) => console.error('Delivery route: không trả được tài xế:', e))
        }
        res.json({ success: true })
    } catch (err) {
        console.error('Delete delivery route error:', err)
        res.status(500).json({ success: false, error: 'Không xoá được tuyến giao' })
    }
})

export default router
