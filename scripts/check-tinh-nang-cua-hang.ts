/**
 * Bộ soát CÔNG TẮC TÍNH NĂNG THEO CỬA HÀNG (14/12/2026).
 *   npx tsx scripts/check-tinh-nang-cua-hang.ts
 *
 * Chủ shop: «update phần admin đi, có thể chỉnh được cửa hàng nào xài tính năng gì». Lõi: src/lib/tinhNangCuaHang.ts.
 * Bộ này canh những điều mà sai một li là hỏng cả cửa hàng:
 *  · chặn ĐÚNG tiền tố (/api/misa-day bị chặn, /api/misa của quản trị thì không; /api/quotations-x không dính);
 *    không lách được bằng chữ HOA / // / %-mã;
 *  · đường không thuộc danh sách chặn ⇒ KHÔNG đọc gì (mọi request đều đi qua authMiddleware);
 *  · chưa có bảng ⇒ không câu nào đụng bảng (client Prisma in "Raw query failed" kể cả khi đã bắt lỗi);
 *  · đọc hỏng ⇒ CHO QUA, có đệm cũ thì dùng đệm cũ; superadmin không bị chặn;
 *  · không tắt được /dashboard, /dashboard-settings (tắt là vòng lặp chuyển trang);
 *  · ghi TỪNG thay đổi: hai lệnh đổi hai công tắc khác nhau thì giữ cả hai; lệnh hỏng giữa chừng không ghi gì;
 *  · chạy thật authMiddleware + route quản trị (handler thật, client giả).
 * Không DB, không mạng.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'khoa-thu-cua-bo-soat-tinh-nang'

let loi = 0, tong = 0
const dung = (ten: string, ok: boolean, chiTiet?: unknown) => {
    tong++
    if (!ok) loi++
    console.log(`${ok ? '✓' : '✗'} ${ten}${!ok && chiTiet !== undefined ? ' — ' + JSON.stringify(chiTiet) : ''}`)
}

/** CSDL giả có trạng thái cho bảng "public"."StoreTinhNang" — hiểu đúng các câu lib gửi, câu lạ thì ném. */
function taoDbGia(o: { coBang?: boolean; hong?: boolean } = {}) {
    const st = { coBang: !!o.coBang, dong: new Map<string, any>(), hong: !!o.hong }
    const nhatKy: string[] = []
    const kiemBang = () => { if (!st.coBang) throw new Error('relation "public.StoreTinhNang" does not exist (42P01)') }
    const db: any = {
        st, nhatKy,
        async $queryRawUnsafe(sql: string, ...ts: any[]) {
            nhatKy.push(sql)
            if (st.hong) throw new Error('kết nối registry hỏng (giả)')
            if (/to_regclass/.test(sql)) return [{ t: st.coBang ? 'StoreTinhNang' : null }]
            if (/^\s*SELECT/.test(sql) && /WHERE "storeId" = \$1/.test(sql)) {
                kiemBang()
                const r = st.dong.get(ts[0])
                return r ? [{ ...r }] : []
            }
            if (/^\s*SELECT/.test(sql)) { kiemBang(); return [...st.dong.values()].map(r => ({ ...r })) }
            if (/^\s*UPDATE/.test(sql)) {
                kiemBang()
                const r = st.dong.get(ts[0])
                if (!r) return []
                Object.assign(r, { tat: ts[1], bat: ts[2], capNhatLuc: new Date(), capNhatBoi: ts[3] })
                return [{ ...r }]
            }
            throw new Error('câu SELECT lạ: ' + sql.slice(0, 60))
        },
        async $executeRawUnsafe(sql: string, ...ts: any[]) {
            nhatKy.push(sql)
            if (st.hong) throw new Error('kết nối registry hỏng (giả)')
            if (/CREATE TABLE IF NOT EXISTS/.test(sql)) { st.coBang = true; return 0 }
            if (/^\s*INSERT/.test(sql)) {
                kiemBang()
                if (!st.dong.has(ts[0])) { st.dong.set(ts[0], { storeId: ts[0], tat: '[]', bat: '[]', capNhatLuc: new Date(), capNhatBoi: null }); return 1 }
                return 0
            }
            throw new Error('câu lạ: ' + sql.slice(0, 60))
        },
        async $transaction(fn: (tx: any) => Promise<any>) {
            const chup = new Map([...st.dong].map(([k, v]) => [k, { ...v }]))
            try { return await fn(db) } catch (e) { st.dong = chup; throw e }
        },
    }
    return db
}

function resGia() {
    const r: any = { ma: 200, than: undefined as any }
    r.status = (m: number) => { r.ma = m; return r }
    r.json = (b: any) => { r.than = b; return r }
    return r
}

async function main() {
    const tn = await import('../src/lib/tinhNangCuaHang')
    const { chuanHoaKhoa, docDanhSach, kiemTraDoi, apDoi, chuanHoaDuong, tinhNangCuaDuong, lyDoChanTinhNang,
        docTinhNang, doiTinhNang, docTatCaTinhNang, datDemTinhNang, xoaDemTinhNang, LoiCongTac, CHAN_API, LUON_BAT } = tn

    // ── A. Chuẩn hoá khoá ────────────────────────────────────────────────────
    dung('khoá: bỏ ?query + / cuối + chữ hoa', chuanHoaKhoa('/Dashboard-Tax-HKD/?tab=s2a') === '/dashboard-tax-hkd')
    dung('khoá: có tầng con', chuanHoaKhoa('/dashboard-accounting/reconcile') === '/dashboard-accounting/reconcile')
    dung('khoá: rác ⇒ null', [null, 1, 'abc', '/', '/a b', '/a_b', '/' + 'x'.repeat(120)].every(k => chuanHoaKhoa(k) === null))
    dung('docDanhSach: bỏ trùng, bỏ rác, JSON hỏng ⇒ []',
        JSON.stringify(docDanhSach('["/a","/a","rac","/B"]')) === '["/a","/b"]' && docDanhSach('{hỏng').length === 0 && docDanhSach(null).length === 0)

    // ── B. Soát lệnh ─────────────────────────────────────────────────────────
    dung('lệnh rỗng / không phải mảng ⇒ lỗi', !!kiemTraDoi([]) && !!kiemTraDoi('x') && !!kiemTraDoi(undefined))
    dung('khoá sai ⇒ lỗi', !!kiemTraDoi([{ khoa: 'dashboard', che: 'tat' }]))
    dung('che sai ⇒ lỗi', !!kiemTraDoi([{ khoa: '/dashboard-loyalty', che: 'xoa' }]))
    dung('KHÔNG tắt được /dashboard, /dashboard-settings',
        LUON_BAT.every(k => /luôn bật/.test(kiemTraDoi([{ khoa: k, che: 'tat' }]) || '')))
    dung('ép BẬT /dashboard thì được (vô hại)', kiemTraDoi([{ khoa: '/dashboard', che: 'bat' }]) === null)
    dung('một khoá hai lần trong một lệnh ⇒ lỗi', !!kiemTraDoi([{ khoa: '/a', che: 'tat' }, { khoa: '/A/', che: 'bat' }]))
    dung('quá 300 thay đổi ⇒ lỗi', !!kiemTraDoi(Array.from({ length: 301 }, (_, i) => ({ khoa: '/k' + i, che: 'tat' }))))
    dung('lệnh hợp lệ ⇒ null', kiemTraDoi([{ khoa: '/dashboard-loyalty', che: 'tat' }, { khoa: '/pos', che: 'mac-dinh' }]) === null)

    // ── C. Áp thay đổi (hàm thuần) ───────────────────────────────────────────
    const sau = apDoi({ tat: ['/a', '/b'], bat: ['/c'] }, [
        { khoa: '/b', che: 'bat' }, { khoa: '/c', che: 'mac-dinh' }, { khoa: '/d', che: 'tat' }])
    dung('apDoi: chuyển tat→bat, mac-dinh gỡ, thêm mới, có thứ tự',
        JSON.stringify(sau) === JSON.stringify({ tat: ['/a', '/d'], bat: ['/b'] }), sau)

    // ── D. Đường nào bị chặn ─────────────────────────────────────────────────
    const ve = (u: string) => tinhNangCuaDuong(u)?.khoa ?? null
    dung('chặn: /api/quotations và /api/quotations/12?x=1', ve('/api/quotations') === '/dashboard-quotations' && ve('/api/quotations/12?x=1') === '/dashboard-quotations')
    dung('không lách được bằng chữ HOA / // / %-mã',
        ve('/API/Quotations/1') === '/dashboard-quotations' && ve('/api//quotations') === '/dashboard-quotations' && ve('/api/%71uotations') === '/dashboard-quotations')
    dung('tiền tố phải trọn đoạn: /api/quotations-x KHÔNG dính', ve('/api/quotations-x') === null)
    dung('Lịch ca: cả /api/schedule (Android) lẫn /api/schedules (web)', ve('/api/schedule') === '/dashboard-schedule' && ve('/api/schedules/3') === '/dashboard-schedule')
    dung('/api/misa-day bị chặn theo «Đẩy HĐ sang MISA», /api/misa (quản trị) thì KHÔNG',
        ve('/api/misa-day/x') === '/dashboard-misa' && ve('/api/misa') === null && ve('/api/misa/sync') === null)
    dung('API dùng chéo KHÔNG bao giờ bị chặn (payroll, attendance, packing-logs, damaged-warehouse, meinvoice, store-settings, auth, products)',
        ['/api/payroll/periods', '/api/attendance', '/api/packing-logs', '/api/damaged-warehouse', '/api/meinvoice', '/api/store-settings', '/api/auth/me', '/api/products']
            .every(u => ve(u) === null))
    dung('đường chuẩn hoá: %-mã hỏng không ném', chuanHoaDuong('/api/%E0%A4%A') === '/api/%e0%a4%a')
    dung('mọi tính năng chặn API đều KHÔNG nằm trong LUON_BAT và có tiền tố /api/',
        CHAN_API.every(c => !LUON_BAT.includes(c.khoa) && c.tienTo.length > 0 && c.tienTo.every(t => t.startsWith('/api/') && t === t.toLowerCase())))

    // ── E. lyDoChanTinhNang với CSDL giả ─────────────────────────────────────
    xoaDemTinhNang()
    {
        const db = taoDbGia({ coBang: true })
        db.st.dong.set('S1', { storeId: 'S1', tat: '["/dashboard-quotations"]', bat: '[]', capNhatLuc: new Date(), capNhatBoi: 'trang-admin' })
        const kq0 = await lyDoChanTinhNang('S1', 'admin', '/api/products?page=1', db)
        dung('đường thường ⇒ null và KHÔNG đọc CSDL', kq0 === null && db.nhatKy.length === 0, db.nhatKy)
        const kq1 = await lyDoChanTinhNang('S1', 'admin', '/api/quotations', db)
        dung('tính năng đã tắt ⇒ chặn, câu báo nêu tên tính năng', kq1?.khoa === '/dashboard-quotations' && /Báo giá/.test(kq1?.loi || ''), kq1)
        const kq2 = await lyDoChanTinhNang('S1', 'admin', '/api/loyalty', db)
        dung('tính năng khác (chưa tắt) ⇒ cho qua', kq2 === null)
        const soCau = db.nhatKy.length
        await lyDoChanTinhNang('S1', 'admin', '/api/quotations/9', db)
        dung('trong 30 giây đọc lại dùng đệm (không thêm câu nào)', db.nhatKy.length === soCau, db.nhatKy.length - soCau)
        dung('superadmin không bị chặn', (await lyDoChanTinhNang('S1', 'superadmin', '/api/quotations', db)) === null)
        dung('không có storeId ⇒ cho qua', (await lyDoChanTinhNang(undefined, 'admin', '/api/quotations', db)) === null)
    }
    xoaDemTinhNang()
    {
        const db = taoDbGia({ coBang: false })
        const kq = await lyDoChanTinhNang('S2', 'admin', '/api/quotations', db)
        dung('chưa có bảng ⇒ cho qua, KHÔNG câu nào đụng bảng (chỉ to_regclass)',
            kq === null && db.nhatKy.length === 1 && /to_regclass/.test(db.nhatKy[0]), db.nhatKy)
    }
    xoaDemTinhNang()
    {
        const db = taoDbGia({ coBang: true, hong: true })
        const ghiLoi = console.error; let soLoi = 0
        console.error = () => { soLoi++ }
        const kq = await lyDoChanTinhNang('S3', 'admin', '/api/quotations', db)
        console.error = ghiLoi
        dung('đọc hỏng, chưa có đệm ⇒ CHO QUA + có log', kq === null && soLoi === 1, { kq, soLoi })
        let nem = false
        try { await docTinhNang('S3', db) } catch { nem = true }
        dung('docTinhNang đọc hỏng không đệm ⇒ NÉM (store-settings báo tinhNangLoi, không trả rỗng)', nem)
        datDemTinhNang('S3', { tat: ['/dashboard-quotations'], bat: [] }, -1) // đệm đã hết hạn
        const kq2 = await lyDoChanTinhNang('S3', 'admin', '/api/quotations', db)
        dung('đọc hỏng, có đệm cũ ⇒ dùng đệm cũ (vẫn chặn)', kq2?.khoa === '/dashboard-quotations', kq2)
    }

    // ── F. Ghi ───────────────────────────────────────────────────────────────
    xoaDemTinhNang()
    {
        const db = taoDbGia({ coBang: false })
        const d1 = await doiTinhNang('S4', [{ khoa: '/dashboard-loyalty', che: 'tat' }], 'trang-admin', db)
        dung('lần ghi đầu TẠO bảng rồi mới ghi', db.st.coBang && db.nhatKy.some((s: string) => /CREATE TABLE IF NOT EXISTS/.test(s)) && d1.tat.includes('/dashboard-loyalty'))
        await doiTinhNang('S4', [{ khoa: '/dashboard-quotations', che: 'tat' }], 'khoa-quan-tri', db)
        const d3 = await doiTinhNang('S4', [{ khoa: '/dashboard-tax-hkd?tab=s2a', che: 'bat' }], 'trang-admin', db)
        dung('hai lệnh đổi hai công tắc khác nhau ⇒ giữ CẢ HAI (áp từng thay đổi, không ghi đè)',
            JSON.stringify(d3.tat) === '["/dashboard-loyalty","/dashboard-quotations"]' && JSON.stringify(d3.bat) === '["/dashboard-tax-hkd"]', d3)
        dung('ghi xong ⇒ bỏ đệm: lượt đọc kế thấy ngay', (await docTinhNang('S4', db)).tat.length === 2)
        datDemTinhNang('S4', { tat: [], bat: [] }) // đệm cũ cố tình sai
        await doiTinhNang('S4', [{ khoa: '/dashboard-loyalty', che: 'mac-dinh' }], 'trang-admin', db)
        const d4 = await docTinhNang('S4', db)
        dung('mac-dinh gỡ công tắc; đệm sai bị bỏ sau khi ghi', JSON.stringify(d4.tat) === '["/dashboard-quotations"]', d4)
        const truoc = JSON.stringify([...db.st.dong.values()].map((r: any) => [r.tat, r.bat]))
        let laLoiLenh = false
        try { await doiTinhNang('S4', [{ khoa: '/dashboard', che: 'tat' }], 'trang-admin', db) } catch (e) { laLoiLenh = e instanceof LoiCongTac }
        dung('tắt /dashboard ⇒ LoiCongTac (400), không ghi gì',
            laLoiLenh && JSON.stringify([...db.st.dong.values()].map((r: any) => [r.tat, r.bat])) === truoc)
        // Gãy giữa giao dịch (UPDATE hỏng) ⇒ không còn dấu vết
        const db2 = taoDbGia({ coBang: true })
        const goc = db2.$queryRawUnsafe
        db2.$queryRawUnsafe = async (sql: string, ...ts: any[]) => { if (/^\s*UPDATE/.test(sql)) throw new Error('mất kết nối (giả)'); return goc(sql, ...ts) }
        let nem = false
        try { await doiTinhNang('S5', [{ khoa: '/dashboard-ccdc', che: 'tat' }], 'trang-admin', db2) } catch { nem = true }
        dung('UPDATE hỏng giữa giao dịch ⇒ ném và KHÔNG để lại dòng nửa vời', nem && !db2.st.dong.has('S5'))
        const tatCa = await docTatCaTinhNang(db)
        dung('docTatCaTinhNang trả đúng dòng', tatCa.get('S4')?.tat.length === 1 && tatCa.get('S4')?.capNhatBoi === 'trang-admin')
        dung('docTatCaTinhNang chưa có bảng ⇒ rỗng, không đụng bảng', (await docTatCaTinhNang(taoDbGia())).size === 0)
    }

    // ── G. Chạy THẬT authMiddleware ──────────────────────────────────────────
    const jwt = (await import('jsonwebtoken')).default
    const { registryPrisma } = await import('../src/lib/prisma')
    const { authMiddleware } = await import('../src/middleware/auth')
    const cuaHangGia: Record<string, any> = { S1: { id: 'S1', code: 'CH1', status: 'active' }, S2: { id: 'S2', code: 'CH2', status: 'active' } }
    ;(registryPrisma as any).store = {
        findUnique: async ({ where }: any) => cuaHangGia[where?.id] ?? Object.values(cuaHangGia).find(c => c.code === where?.code) ?? null,
        findMany: async () => [
            { id: 'S1', code: 'CH1', name: 'Cửa hàng một', status: 'active', plan: 'full', addOns: '["online"]', extraBranches: 0, createdAt: new Date(0) },
            { id: 'S2', code: 'CH2', name: 'Cửa hàng hai', status: 'active', plan: 'full', addOns: '[]', extraBranches: 0, createdAt: new Date(1) },
        ],
    }
    const dbThat = taoDbGia({ coBang: true })
    ;(registryPrisma as any).$queryRawUnsafe = dbThat.$queryRawUnsafe
    ;(registryPrisma as any).$executeRawUnsafe = dbThat.$executeRawUnsafe
    ;(registryPrisma as any).$transaction = dbThat.$transaction
    if ((registryPrisma as any).$queryRawUnsafe !== dbThat.$queryRawUnsafe) {
        console.error('✗ không thay được client registry bằng bản giả — bộ soát không chạy tiếp được'); process.exit(1)
    }
    const goi = async (vaiTro: string, url: string) => {
        const token = jwt.sign({ userId: 'u1', email: 'a@b.c', role: vaiTro, storeId: 'S1', storeCode: 'CH1', branchSchema: 'branch_gia' },
            process.env.JWT_SECRET as string, { algorithm: 'HS256' })
        const req: any = { headers: { authorization: `Bearer ${token}` }, originalUrl: url, method: 'GET' }
        const res = resGia()
        let quaDuoc = false
        await authMiddleware(req, res, () => { quaDuoc = true })
        return { quaDuoc, res }
    }
    xoaDemTinhNang()
    dbThat.st.dong.set('S1', { storeId: 'S1', tat: '["/dashboard-quotations","/dashboard-loyalty"]', bat: '[]', capNhatLuc: new Date(), capNhatBoi: 'trang-admin' })
    const g1 = await goi('admin', '/api/quotations?page=1')
    dung('authMiddleware: tính năng tắt ⇒ 403 TINH_NANG_TAT, không vào route',
        !g1.quaDuoc && g1.res.ma === 403 && g1.res.than?.code === 'TINH_NANG_TAT' && g1.res.than?.tinhNang === '/dashboard-quotations', g1.res.than)
    const g2 = await goi('cashier', '/api/products')
    dung('authMiddleware: đường thường ⇒ đi tiếp', g2.quaDuoc && g2.res.than === undefined)
    const g3 = await goi('superadmin', '/api/loyalty/stats')
    dung('authMiddleware: superadmin không bị chặn', g3.quaDuoc)
    xoaDemTinhNang()
    dbThat.st.hong = true
    const ghiLoi = console.error; console.error = () => { }
    const g4 = await goi('admin', '/api/quotations')
    console.error = ghiLoi
    dbThat.st.hong = false
    dung('authMiddleware: registry hỏng ⇒ CHO QUA (không khoá cả cửa hàng vì chập chờn)', g4.quaDuoc, g4.res.than)

    // ── H. Route quản trị (handler thật) ─────────────────────────────────────
    const adminTn = (await import('../src/routes/adminTinhNang')).default as any
    const buoc = (method: string, duong: string): Function | undefined =>
        adminTn.stack.find((l: any) => l.route?.path === duong && l.route.methods[method])?.route.stack.slice(-1)[0]?.handle
    const get = buoc('get', '/tinh-nang')!, put = buoc('put', '/stores/:id/tinh-nang')!
    xoaDemTinhNang()
    const r1 = resGia()
    await get({ headers: {} }, r1)
    const ch1 = r1.than?.data?.cuaHang?.find((c: any) => c.code === 'CH1')
    dung('GET /admin/tinh-nang: đủ cửa hàng + công tắc + tiện ích đã đọc thành mảng',
        r1.than?.data?.docDuoc === true && r1.than.data.cuaHang.length === 2 && ch1?.tat.length === 2 && JSON.stringify(ch1?.addOns) === '["online"]'
        && r1.than.data.chanApi.length === CHAN_API.length, r1.than)
    const r2 = resGia()
    await put({ params: { id: 'S2' }, headers: {}, body: { doi: [{ khoa: '/dashboard-settings', che: 'tat' }] } }, r2)
    dung('PUT: tắt Cài đặt ⇒ 400 nói rõ', r2.ma === 400 && /luôn bật/.test(r2.than?.error || ''), r2.than)
    const r3 = resGia()
    const logCu = console.log; console.log = () => { }
    await put({ params: { id: 'S2' }, headers: {}, body: { doi: [{ khoa: '/Dashboard-CCDC', che: 'tat' }] } }, r3)
    console.log = logCu
    dung('PUT hợp lệ ⇒ lưu khoá đã chuẩn hoá, ghi người đổi', r3.ma === 200 && JSON.stringify(r3.than?.data?.tat) === '["/dashboard-ccdc"]' && r3.than?.data?.capNhatBoi === 'trang-admin', r3.than)
    const r4 = resGia()
    ;(registryPrisma as any).store.findUnique = async () => null
    await put({ params: { id: 'KHONG' }, headers: {}, body: { doi: [{ khoa: '/dashboard-ccdc', che: 'tat' }] } }, r4)
    dung('PUT cửa hàng không có ⇒ 404', r4.ma === 404)
    dbThat.st.hong = true
    const r5 = resGia()
    console.error = () => { }
    await get({ headers: {} }, r5)
    console.error = ghiLoi
    dbThat.st.hong = false
    dung('GET khi bảng công tắc đọc hỏng ⇒ vẫn trả cửa hàng nhưng docDuoc:false (trang khoá công tắc, không vờ "chưa tắt gì")',
        r5.than?.data?.docDuoc === false && r5.than.data.cuaHang.length === 2 && !!r5.than.data.loi, r5.than)

    console.log(`\n${tong - loi}/${tong} ca đạt`)
    if (loi) process.exit(1)
    process.exit(0)
}

main().catch(e => { console.error(e); process.exit(1) })
