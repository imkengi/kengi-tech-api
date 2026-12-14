/**
 * Bộ soát DUYỆT YÊU CẦU NÂNG CẤP GÓI (14/12/2026) — npx tsx scripts/check-duyet-nang-cap.ts
 *
 * Lỗi thấy 01/11/2026: form Cài đặt cũ gửi yêu cầu với danh sách tiện ích RỖNG, duyệt THAY addOns của cửa hàng ⇒ cửa
 * hàng đang dùng «Bán Online» xin đổi gói là mất luôn menu đơn sàn / chat, không ai hay. Chủ shop chốt 14/12: giữ «thay»
 * nhưng tiện ích nào sắp bị BỎ thì quản trị phải xác nhận đúng danh sách đó. Lõi: src/lib/duyetNangCap.ts.
 * Canh:
 *  A. ca lỗi gốc: bỏ tiện ích mà không xác nhận ⇒ 409 se_bo_tien_ich, KHÔNG đổi gì (gói, tiện ích, trạng thái yêu cầu);
 *  B. xác nhận đúng danh sách ⇒ duyệt; xác nhận danh sách KHÁC (hiện trạng đổi sau khi tải trang) ⇒ vẫn 409;
 *  C. nâng cấp thường (không bỏ gì) không phải xác nhận; tiện ích chỉ-quản-trị không bao giờ bị bỏ / tự thêm;
 *  D. chỉ duyệt yêu cầu đang chờ: bấm hai lần, yêu cầu bị huỷ giữa chừng ⇒ 409, không ghi lần hai;
 *  E. chi nhánh: chỉ tạo PHẦN TĂNG (giữ nguyên luật 03/12);
 *  F. danh sách cho trang admin: yêu cầu đang chờ kèm «sẽ thêm / sẽ bỏ»;
 *  G. route admin.ts nối đúng lõi (đọc nguồn — admin.ts quá nặng để nạp trong bộ soát).
 * Chạy thật hàm duyệt với client giả. Không DB, không mạng.
 */
import fs from 'fs'
import path from 'path'
import { duyetYeuCauNangCap, xemTruocDuyet, type ClientCuaHang, type ClientRegistry } from '../src/lib/duyetNangCap'
import { tienIchSauDuyet } from '../src/lib/tienIchCuaHang'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

type CuaHang = { schema: string; plan: string; addOns: string; extraBranches: number }

/** Registry giả — Store.addOns là CHUỖI JSON như cột thật. */
function taoRegistry(cuaHang: Record<string, CuaHang>) {
    const ghi: any[] = []
    const reg: ClientRegistry & { ghi: any[] } = {
        ghi,
        store: {
            async findUnique({ where }) { const s = cuaHang[where.code]; return s ? { ...s } : null },
            async update({ where, data }) { ghi.push({ code: where.code, ...data }); Object.assign(cuaHang[where.code]!, data); return {} },
        },
    }
    return reg
}

/** Client cửa hàng giả — hiểu đúng hai câu lõi gửi, câu lạ thì ném (lõi đổi câu mà quên bộ soát là đỏ ngay). */
function taoCuaHang(o: { yeuCau: any[]; chiNhanh?: number; huyGiuaChung?: boolean }) {
    const st = {
        yeuCau: new Map<string, any>(o.yeuCau.map(r => [r.id, { ...r }])),
        chiNhanh: o.chiNhanh ?? 1, taoChiNhanh: [] as string[], thongBao: [] as string[], huyGiuaChung: !!o.huyGiuaChung,
    }
    const sp: ClientCuaHang & { st: typeof st } = {
        st,
        async $queryRawUnsafe(sql: string, ...ts: unknown[]) {
            if (/^SELECT \* FROM "UpgradeRequest" WHERE "id" = \$1 AND "status" = 'pending'$/.test(sql.trim())) {
                const r = st.yeuCau.get(String(ts[0]))
                return r && r.status === 'pending' ? [{ ...r }] : []
            }
            throw new Error('câu SELECT lạ: ' + sql.slice(0, 80))
        },
        async $executeRawUnsafe(sql: string, ...ts: unknown[]) {
            if (/^UPDATE "UpgradeRequest" SET "status" = 'approved', "updatedAt" = NOW\(\) WHERE "id" = \$1 AND "status" = 'pending'$/.test(sql.trim())) {
                if (st.huyGiuaChung) { st.yeuCau.delete(String(ts[0])); return 0 }   // cửa hàng huỷ ngay trước câu giành
                const r = st.yeuCau.get(String(ts[0]))
                if (!r || r.status !== 'pending') return 0
                r.status = 'approved'
                return 1
            }
            throw new Error('câu lạ: ' + sql.slice(0, 80))
        },
        branch: {
            async count() { return st.chiNhanh },
            async create({ data }) { st.taoChiNhanh.push(data.code); return data },
        },
        notification: { async create({ data }) { st.thongBao.push(data.message); return data } },
    }
    return sp
}

/** Một lượt duyệt trên cửa hàng 'CH-A' với một yêu cầu 'upg-1' đang chờ. */
async function motLuot(cuaHang: Partial<CuaHang>, yeuCau: Record<string, unknown>, xacNhanBo?: unknown, o: { chiNhanh?: number; huyGiuaChung?: boolean } = {}) {
    const ds: Record<string, CuaHang> = { 'CH-A': { schema: 'store_ch_a', plan: 'retail', addOns: '[]', extraBranches: 0, ...cuaHang } }
    const reg = taoRegistry(ds)
    const sp = taoCuaHang({ yeuCau: [{ id: 'upg-1', status: 'pending', currentPlan: 'retail', requestedPlan: 'full', addOns: '[]', extraBranches: 0, ...yeuCau }], ...o })
    const kq = await duyetYeuCauNangCap({ registry: reg, layClient: () => sp, storeCode: 'CH-A', id: 'upg-1', xacNhanBo })
    return { kq, reg, sp, ch: ds['CH-A']! }
}

async function main() {
    // ─── Hàm thuần ──────────────────────────────────────────────────────────────
    dung('tienIchSauDuyet: yêu cầu rỗng trên cửa hàng có online ⇒ bỏ online',
        bang(tienIchSauDuyet('[]', '["online"]'), { ketQua: [], them: [], bo: ['online'] }), tienIchSauDuyet('[]', '["online"]'))
    dung('tienIchSauDuyet: điền sẵn + tick thêm ⇒ chỉ thêm, không bỏ',
        bang(tienIchSauDuyet('["online","accounting"]', '["online"]'), { ketQua: ['online', 'accounting'], them: ['accounting'], bo: [] }))
    dung('tienIchSauDuyet: Pilot không bao giờ vào them / bo; yêu cầu không tự bật được Pilot',
        bang(tienIchSauDuyet('["online"]', '["online","shopee_pilot"]'), { ketQua: ['online', 'shopee_pilot'], them: [], bo: [] })
        && bang(tienIchSauDuyet('["online","tiktok_pilot"]', '["online"]'), { ketQua: ['online'], them: [], bo: [] }))
    dung('tienIchSauDuyet: trùng lặp gộp một', bang(tienIchSauDuyet(['online', 'online'], ['online', 'online']), { ketQua: ['online'], them: [], bo: [] }))

    // ─── A. Ca lỗi gốc: không xác nhận ⇒ không đổi gì ───────────────────────────
    {
        const { kq, reg, sp, ch } = await motLuot({ plan: 'retail', addOns: '["online"]' }, { addOns: '[]' })
        dung('A1. yêu cầu thiếu «online», không xác nhận ⇒ 409 se_bo_tien_ich, nêu đúng phần bỏ',
            kq.ma === 409 && kq.than.ma === 'se_bo_tien_ich' && bang(kq.than.seBo, ['online']) && /online/.test(String(kq.than.error)), kq)
        dung('A2. … gói, tiện ích, số chi nhánh của cửa hàng KHÔNG đổi', reg.ghi.length === 0 && ch.plan === 'retail' && ch.addOns === '["online"]', { ghi: reg.ghi, ch })
        dung('A3. … yêu cầu vẫn đang chờ (duyệt lại được), không thông báo', sp.st.yeuCau.get('upg-1')?.status === 'pending' && sp.st.thongBao.length === 0)
        const sai = await motLuot({ addOns: '["online"]' }, { addOns: '[]' }, true)
        dung('A4. xacNhanBo: true (không phải danh sách) ⇒ không tính là xác nhận', sai.kq.ma === 409 && sai.reg.ghi.length === 0, sai.kq)
    }

    // ─── B. Xác nhận đúng / sai danh sách ───────────────────────────────────────
    {
        const { kq, reg, sp, ch } = await motLuot({ plan: 'retail', addOns: '["online"]' }, { addOns: '[]' }, ['online'])
        dung('B1. xác nhận đúng phần bỏ ⇒ duyệt, gói mới + tiện ích theo yêu cầu', kq.ma === 200 && ch.plan === 'full' && ch.addOns === '[]' && bang(kq.than.daBo, ['online']), { kq, ch })
        dung('B2. … yêu cầu thành approved, ghi registry đúng một lần, có thông báo', sp.st.yeuCau.get('upg-1')?.status === 'approved' && reg.ghi.length === 1 && sp.st.thongBao.length === 1)
        const khac = await motLuot({ addOns: '["online","accounting"]' }, { addOns: '[]' }, ['online'])
        dung('B3. xác nhận THIẾU (quản trị bật thêm «accounting» sau khi tải trang) ⇒ 409 nêu cả hai, không đổi gì',
            khac.kq.ma === 409 && bang(khac.kq.than.seBo, ['online', 'accounting']) && khac.reg.ghi.length === 0
            && khac.sp.st.yeuCau.get('upg-1')?.status === 'pending', khac.kq)
    }

    // ─── C. Nâng cấp thường + tiện ích chỉ-quản-trị ─────────────────────────────
    {
        const { kq, ch } = await motLuot({ addOns: '["online"]' }, { addOns: '["online","accounting"]' })
        dung('C1. form điền sẵn + tick thêm ⇒ duyệt luôn, không cần xác nhận', kq.ma === 200 && ch.addOns === '["online","accounting"]' && bang(kq.than.daThem, ['accounting']), { kq, ch })
        const pilot = await motLuot({ addOns: '["online","shopee_pilot","lazada_pilot"]' }, { addOns: '["online"]' })
        dung('C2. Pilot đang bật, yêu cầu không có ⇒ không đòi xác nhận, Pilot vẫn bật sau duyệt',
            pilot.kq.ma === 200 && bang(JSON.parse(pilot.ch.addOns), ['online', 'shopee_pilot', 'lazada_pilot']), pilot)
        const tuBat = await motLuot({ addOns: '[]' }, { addOns: '["tiktok_pilot"]' })
        dung('C3. yêu cầu kèm tiktok_pilot ⇒ duyệt nhưng KHÔNG bật Pilot (chỉ quản trị bật)', tuBat.kq.ma === 200 && tuBat.ch.addOns === '[]', tuBat.ch)
    }

    // ─── D. Chỉ duyệt yêu cầu đang chờ ──────────────────────────────────────────
    {
        const ds: Record<string, CuaHang> = { 'CH-A': { schema: 'store_ch_a', plan: 'retail', addOns: '["online"]', extraBranches: 0 } }
        const reg = taoRegistry(ds)
        const sp = taoCuaHang({ yeuCau: [{ id: 'upg-1', status: 'pending', requestedPlan: 'full', addOns: '["online"]', extraBranches: 0 }] })
        const lan1 = await duyetYeuCauNangCap({ registry: reg, layClient: () => sp, storeCode: 'CH-A', id: 'upg-1' })
        const lan2 = await duyetYeuCauNangCap({ registry: reg, layClient: () => sp, storeCode: 'CH-A', id: 'upg-1' })
        dung('D1. bấm Duyệt hai lần ⇒ lần hai 409, registry chỉ ghi một lần', lan1.ma === 200 && lan2.ma === 409 && reg.ghi.length === 1, { lan1, lan2 })
        const huy = await motLuot({ addOns: '["online"]' }, { addOns: '["online"]' }, undefined, { huyGiuaChung: true })
        dung('D2. cửa hàng huỷ yêu cầu ngay trước câu giành ⇒ 409, không ghi registry', huy.kq.ma === 409 && huy.reg.ghi.length === 0, huy.kq)
        const reg2 = taoRegistry({})
        const khongCo = await duyetYeuCauNangCap({ registry: reg2, layClient: () => { throw new Error('không được mở client') }, storeCode: 'KHONG-CO', id: 'x' })
        dung('D3. không thấy cửa hàng ⇒ 404', khongCo.ma === 404, khongCo)
    }

    // ─── E. Chi nhánh: chỉ tạo phần tăng ────────────────────────────────────────
    {
        const tang = await motLuot({ addOns: '["extra_branch"]', extraBranches: 1 }, { addOns: '["extra_branch"]', extraBranches: 3 }, undefined, { chiNhanh: 2 })
        dung('E1. 1 → 3 chi nhánh thêm, đang có 2 chi nhánh ⇒ tạo đúng 2 (CN3, CN4)',
            tang.kq.ma === 200 && bang(tang.sp.st.taoChiNhanh, ['CH-A-CN3', 'CH-A-CN4']) && tang.ch.extraBranches === 3, tang.sp.st.taoChiNhanh)
        const giu = await motLuot({ addOns: '["extra_branch"]', extraBranches: 2 }, { addOns: '["extra_branch"]', extraBranches: 2, requestedPlan: 'wholesale' }, undefined, { chiNhanh: 3 })
        dung('E2. đổi gói, giữ nguyên 2 chi nhánh thêm ⇒ không tạo chi nhánh nào', giu.kq.ma === 200 && giu.sp.st.taoChiNhanh.length === 0 && giu.ch.plan === 'wholesale', giu.sp.st.taoChiNhanh)
        const bo = await motLuot({ addOns: '["extra_branch"]', extraBranches: 2 }, { addOns: '[]', extraBranches: 0 })
        dung('E3. bỏ «chi nhánh thêm» cũng phải xác nhận', bo.kq.ma === 409 && bang(bo.kq.than.seBo, ['extra_branch']) && bo.ch.extraBranches === 2, bo.kq)
    }

    // ─── F. Danh sách cho trang admin ───────────────────────────────────────────
    {
        const cho = xemTruocDuyet({ status: 'pending', addOns: '["accounting"]' }, '["online","shopee_pilot"]')
        dung('F1. yêu cầu đang chờ kèm hiện trạng + sẽ thêm + sẽ BỎ (Pilot không nằm trong sẽ bỏ)',
            bang(cho, { tienIchHienTai: ['online', 'shopee_pilot'], seThem: ['accounting'], seBo: ['online'] }), cho)
        dung('F2. yêu cầu đã duyệt / từ chối ⇒ không gắn gì', bang(xemTruocDuyet({ status: 'approved', addOns: '[]' }, '["online"]'), {})
            && bang(xemTruocDuyet({ status: 'rejected', addOns: '[]' }, '["online"]'), {}))
    }

    // ─── G. Route admin.ts nối đúng lõi (đọc nguồn) ─────────────────────────────
    {
        const adm = fs.readFileSync(path.join(__dirname, '../src/routes/admin.ts'), 'utf8')
        const khoi = (dau: string, cuoi: string) => {
            const a = adm.indexOf(dau), b = a < 0 ? -1 : adm.indexOf(cuoi, a + dau.length)
            return a < 0 || b < 0 ? '' : adm.slice(a, b)
        }
        const duyet = khoi("router.put('/upgrade-requests/:storeCode/:id/approve'", "router.put('/upgrade-requests/:storeCode/:id/reject'")
        const ds = khoi("router.get('/upgrade-requests'", "router.put('/upgrade-requests/:storeCode/:id/approve'")
        dung('G1. route duyệt gọi duyetYeuCauNangCap, chuyển body.xacNhanBo, trả đúng mã của lõi',
            /duyetYeuCauNangCap\(\{/.test(duyet) && /xacNhanBo:\s*req\.body\?\.xacNhanBo/.test(duyet) && /res\.status\(kq\.ma\)\.json\(kq\.than\)/.test(duyet), duyet.slice(0, 200))
        dung('G2. route duyệt KHÔNG tự UPDATE yêu cầu / tự ghi Store (mọi đường qua chốt xác nhận của lõi)',
            duyet.length > 0 && !/UPDATE "UpgradeRequest"/.test(duyet) && !/store\.update/.test(duyet))
        dung('G3. danh sách đọc addOns cửa hàng và gắn xemTruocDuyet',
            /select: \{[^}]*\baddOns: true\b[^}]*\}/.test(ds) && /xemTruocDuyet\(r, store\.addOns\)/.test(ds), ds.slice(0, 200))
    }

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    process.exit(loi ? 1 : 0)
}

main().catch(e => { console.error(e); process.exit(1) })
