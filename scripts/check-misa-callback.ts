/* Kiểm MISA BÁO KẾT QUẢ VỀ KENGI (lib/misaCallback.ts, ghiKetQua ở services/misaPush.ts) — 18/12/2026.
 *   npx tsx scripts/check-misa-callback.ts
 * Prisma giả, hộp thư giả, không DB, không mạng. Mọi mã trong tệp này là mã BỊA. */
import crypto from 'crypto'
import { chuKyKhop, timNoiNhan, xuLyCallbackMisa, nhanCallbackMisa, _quenUngDung, URL_NHAN_KET_QUA, type DbUngDung } from '../src/lib/misaCallback'
import { ghiKetQua, trangThaiTheoKetQua, KET_QUA_MISA } from '../src/services/misaPush'

let loi = 0, dem = 0
const dung = (t: string, ok: boolean, x?: any) => { dem++; if (!ok) loi++; console.info(`${ok ? '✓' : '✗'} ${t}${!ok && x !== undefined ? ' — ' + JSON.stringify(x) : ''}`) }

// Bắt log để soi: không được lộ mã ứng dụng / mã công ty
const daIn: string[] = []
for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: any[]) => { daIn.push(a.map(String).join(' ')) }

const APP_MOI = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb', APP_CU = 'cccccccc-1111-4222-8333-dddddddddddd', APP_LA = 'eeeeeeee-1111-4222-8333-ffffffffffff'
const MA_CONG_TY = 'MA-CONG-TY-KHONG-DUOC-IN-RA'
const khongLo = () => ![APP_MOI, APP_CU, APP_LA, MA_CONG_TY].some(m => daIn.some(l => l.includes(m)))
const ID = (n: number) => `11111111-2222-5333-8444-${String(n).padStart(12, '0')}`
const ky = (data: string, khoa: string) => crypto.createHmac('sha256', khoa).update(data, 'utf8').digest('hex')
const goi = (dong: any, khoa = APP_MOI, them: any = {}) => {
    const data = typeof dong === 'string' ? dong : JSON.stringify(dong)
    return { success: true, app_id: khoa, error_code: '', error_message: '', signature: ky(data, khoa), data_type: 1, org_company_code: MA_CONG_TY, data, ...them }
}
const dongKq = (n: number, ok: boolean, them: any = {}) => ({
    org_refid: ID(n).toUpperCase(), success: ok, error_code: ok ? null : 'InvalidParam', error_message: ok ? '' : 'Mã hàng không có', session_id: ID(999), voucher_type: 13, ...them,
})

/** Sổ MisaPushItem giả của một cửa hàng */
function soGia(ds: Array<[number, string]>) {
    const so = ds.map(([n, trangThai]) => ({ id: `i${n}`, orgRefid: ID(n), refNo: `HD${n}`, loai: 'banhang', trangThai, loi: null as string | null, ketQuaLuc: null as Date | null }))
    let hong = false
    return {
        so, dat: (h: boolean) => { hong = h },
        lay: (n: number) => so.find(x => x.id === `i${n}`)!,
        sp: {
            misaPushItem: {
                findMany: async ({ where }: any) => { if (hong) throw new Error('Too many database connections'); return so.filter(x => where.orgRefid.in.includes(x.orgRefid)).map(x => ({ ...x })) },
                update: async ({ where, data }: any) => Object.assign(so.find(x => x.id === where.id)!, data),
            },
        },
    }
}

/** Client registry giả: cửa hàng → [clientId, appId] */
function dbGia(cauHinh: Record<string, [string | null, string | null]>) {
    const ch = { soLanDoc: 0, hong: false, cauHinh }
    const db: DbUngDung = {
        store: { findMany: async () => Object.keys(ch.cauHinh).map(s => ({ schema: s, code: s.toUpperCase() })) },
        $queryRawUnsafe: async (sql: string): Promise<any> => {
            if (ch.hong) throw new Error("Can't reach database server")
            if (/pg_catalog/.test(sql)) { ch.soLanDoc++; return Object.keys(ch.cauHinh).map(s => ({ s })) }
            return Object.keys(ch.cauHinh).filter(s => sql.includes(`"${s}"."MisaConfig"`)).map((s, i) => ({ thu_tu: i, clientId: ch.cauHinh[s][0], appId: ch.cauHinh[s][1] }))
        },
    }
    return { ch, db }
}

const tin = (body: any, tuoiMs = 10 * 60_000) => ({ id: '1', platform: 'misa' as const, body, signature: body.signature, pushUrl: '', nhanLuc: new Date(Date.now() - tuoiMs), soLanThu: 1 })

async function main() {
    // ── Chữ ký: hai số dưới tính bằng Python (hmac), không phải bằng chính mã đang kiểm ──
    const DATA = '[{"org_refid":"11111111-2222-5333-8444-555555555555","success":false,"error_code":"InvalidParam","error_message":"Khách hàng «Thử» chưa có mã"}]'
    dung('chữ ký khớp số tính độc lập (có dấu tiếng Việt)', chuKyKhop(DATA, APP_MOI, 'd423dbbe24b7a4f0c3d68b7fb7be22abb99bf427b25639cd2b6d2940d34f90be'))
    dung('không có dữ liệu ⇒ ký chuỗi rỗng', chuKyKhop('', APP_MOI, '544a636ced7e6df2aaade1f0e7e03948aa8984ff50a6cb6241df63fa775db93b'))
    dung('sai khoá / sửa một ký tự / chữ ký rác ⇒ không khớp', !chuKyKhop(DATA, APP_LA, ky(DATA, APP_MOI)) && !chuKyKhop(DATA + ' ', APP_MOI, ky(DATA, APP_MOI)) && !chuKyKhop(DATA, APP_MOI, 'zz') && !chuKyKhop(DATA, APP_MOI, ''))

    // ── Bảng trạng thái ──
    const ok = dongKq(1, true), hong = dongKq(1, false), daCo = dongKq(1, false, { error_code: 'IsCreatedVoucher', error_message: 'Đã sinh chứng từ kế toán' })
    dung('được ⇒ misa_ok, xoá câu lỗi cũ', JSON.stringify(trangThaiTheoKetQua('misa_bao_loi', ok)) === JSON.stringify({ trangThai: 'misa_ok', loi: null }))
    dung('hỏng ⇒ misa_bao_loi kèm nguyên văn lý do', JSON.stringify(trangThaiTheoKetQua('da_gui', hong)) === JSON.stringify({ trangThai: 'misa_bao_loi', loi: 'Mã hàng không có' }))
    dung('«đã sinh chứng từ» ⇒ misa_ok (kẻo lượt tự đẩy gửi lại mãi), vẫn ghi chú nội dung mới không được cập nhật',
        trangThaiTheoKetQua('da_gui', daCo)?.trangThai === 'misa_ok' && /không cập nhật/.test(String(trangThaiTheoKetQua('da_gui', daCo)?.loi)))
    dung('đã vào sổ rồi thì lỗi tới sau không hạ xuống', trangThaiTheoKetQua('misa_ok', hong) === null)
    dung('phiếu người dùng đã bỏ: kết quả muộn không lật lại', trangThaiTheoKetQua('da_xoa', ok) === null && trangThaiTheoKetQua('da_xoa', hong) === null)
    dung('lệnh xoá: được / không tìm thấy ⇒ giữ nguyên; đã thành chứng từ ⇒ trả về misa_ok',
        trangThaiTheoKetQua('da_xoa', ok, KET_QUA_MISA.xoa) === null && trangThaiTheoKetQua('da_gui', ok, KET_QUA_MISA.xoa) === null
        && trangThaiTheoKetQua('da_xoa', dongKq(1, false, { error_code: 'VoucherNotFound' }), KET_QUA_MISA.xoa) === null
        && trangThaiTheoKetQua('da_xoa', daCo, KET_QUA_MISA.xoa)?.trangThai === 'misa_ok')

    // ── Ghi sổ ──
    const s0 = soGia([[1, 'da_gui'], [2, 'da_gui'], [3, 'da_gui']])
    const k0 = await ghiKetQua(s0.sp, [dongKq(1, true), dongKq(2, false), dongKq(77, true), daCo, ok].map((x, i) => (i === 3 ? { ...x, org_refid: ID(3) } : i === 4 ? { ...x, org_refid: ID(3) } : x)))
    dung('khớp theo org_refid dù MISA viết HOA; dòng lạ giữ chỗ với khop = null; một phiếu hai dòng thì theo dòng sau',
        s0.lay(1).trangThai === 'misa_ok' && s0.lay(2).trangThai === 'misa_bao_loi' && s0.lay(2).loi === 'Mã hàng không có' && !!s0.lay(1).ketQuaLuc
        && s0.lay(3).trangThai === 'misa_ok' && s0.lay(3).loi === null && k0.dong.length === 5 && k0.dong[2].khop === null && k0.thanhCong === 3 && k0.baoLoi === 1, { so: s0.so, k0 })

    // ── Nhận ra cửa hàng bằng khoá ──
    _quenUngDung()
    const g = dbGia({ s_a: [null, APP_CU], s_b: [APP_MOI, APP_CU], s_c: [APP_MOI, null], s_d: [null, null] })
    const b1 = goi([dongKq(1, true)])
    dung('khoá cổng mới ⇒ đúng các cửa hàng đang khai nó; khoá cổng cũ cũng nhận',
        (await timNoiNhan(b1.data, b1.signature, g.db)).map(x => x.schema).join() === 's_b,s_c' && (await timNoiNhan(b1.data, ky(b1.data, APP_CU), g.db)).map(x => x.schema).join() === 's_a,s_b')
    const T0 = Date.now()
    await timNoiNhan('x', ky('x', APP_LA), g.db, T0 + 1000); await timNoiNhan('x', ky('x', APP_LA), g.db, T0 + 2000)
    const docLucDau = g.ch.soLanDoc
    g.ch.cauHinh.s_d = [APP_LA, null]
    const vuaDoi = await timNoiNhan('x', ky('x', APP_LA), g.db, T0 + 10_000), sauDoi = await timNoiNhan('x', ky('x', APP_LA), g.db, T0 + 40_000)
    dung('chữ ký sai gọi dồn ⇒ không đọc CSDL lại; vừa khai Client ID mới ⇒ sau 30 giây là nhận ra', docLucDau === 1 && vuaDoi.length === 0 && sauDoi.map(x => x.schema).join() === 's_d' && g.ch.soLanDoc === 2, { docLucDau, sau: g.ch.soLanDoc })

    // ── Bộ xử lý ──
    _quenUngDung()
    const B = soGia([[1, 'da_gui'], [2, 'da_gui']]), C = soGia([[3, 'da_gui']]), A = soGia([[4, 'da_gui']])
    const g2 = dbGia({ s_a: [null, APP_CU], s_b: [APP_MOI, null], s_c: [APP_MOI, null] })
    const moDaGoi: string[] = []
    const pt: any = { db: g2.db, moCuaHang: (s: string) => { moDaGoi.push(s); return ({ s_a: A, s_b: B, s_c: C } as any)[s].sp }, nhan: async () => { throw new Error('không được gọi ở đây') } }
    const r1 = await xuLyCallbackMisa(tin(goi([dongKq(1, true), dongKq(2, false), dongKq(3, true), dongKq(4, true)])), pt)
    dung('một ứng dụng dùng chung hai cửa hàng ⇒ mỗi phiếu vào đúng sổ của nó; cửa hàng khai ứng dụng KHÁC không bị đụng',
        B.lay(1).trangThai === 'misa_ok' && B.lay(2).trangThai === 'misa_bao_loi' && C.lay(3).trangThai === 'misa_ok' && A.lay(4).trangThai === 'da_gui' && moDaGoi.join() === 's_b,s_c', { B: B.so, C: C.so, A: A.so, moDaGoi })
    dung('ghi chú hộp thư nói đủ: được mấy, lỗi mấy, phiếu nào, vì sao', r1.loai === 'xong' && /4 dòng, 2 được, 1 lỗi, 1 không có trong sổ \(1 MISA báo được\)/.test(String((r1 as any).ghiChu)) && /HD2: Mã hàng không có/.test(String((r1 as any).ghiChu)), r1)

    const rSom = await xuLyCallbackMisa(tin(goi([dongKq(1, true), dongKq(50, true)]), 3_000), pt)
    const rMuon = await xuLyCallbackMisa(tin(goi([dongKq(50, false)]), 3 * 60_000), pt)
    dung('phiếu chưa có trong sổ: mới báo ⇒ hẹn xem lại (Kengi có thể chưa kịp ghi sổ); quá 2 phút ⇒ kết luận, giữ lý do MISA nêu',
        rSom.loai === 'hoan' && rMuon.loai === 'xong' && /InvalidParam Mã hàng không có/.test(String((rMuon as any).ghiChu)), { rSom, rMuon })

    const rCa = await xuLyCallbackMisa(tin(goi('', APP_MOI, { success: false, error_code: 'DBAmisNotConnectDBAC', error_message: 'Chưa kết nối dữ liệu kế toán', data: null })), pt)
    dung('cả lần gửi hỏng, không có dòng nào ⇒ vẫn ghi lại lý do', rCa.loai === 'xong' && /DBAmisNotConnectDBAC Chưa kết nối/.test(String((rCa as any).ghiChu)), rCa)

    const rLa = await xuLyCallbackMisa(tin(goi([dongKq(1, false)], APP_LA)), pt)
    const rRac = await xuLyCallbackMisa(tin(goi('khong phai json')), pt)
    const rKhac = await xuLyCallbackMisa(tin(goi([dongKq(1, false)], APP_MOI, { data_type: 5 })), pt)
    dung('ứng dụng lạ ⇒ bỏ; data hỏng ⇒ bỏ; loại kết quả không dùng ⇒ không đụng sổ', rLa.loai === 'bo' && rRac.loai === 'bo' && rKhac.loai === 'xong' && B.lay(1).trangThai === 'misa_ok', { rLa, rRac, rKhac })

    B.dat(true)
    const nem = await xuLyCallbackMisa(tin(goi([dongKq(1, true)])), pt).then(() => 'khong-nem', () => 'nem')
    B.dat(false)
    dung('CSDL hỏng lúc ghi ⇒ NÉM để hộp thư làm lại, không coi là xong', nem === 'nem')

    // ── Cửa nhận: trả lời gì cho MISA ──
    const cua = async (body: any, ptCua: any) => { let ra: any = null; await nhanCallbackMisa({ body, rawBody: Buffer.from('x'), kieu: 'application/json' }, (ma, than) => { ra = { ma, than } }, ptCua); return ra }
    const vaoThu: any[] = []
    const ptCua = { ...pt, nhan: async (p: any, d200: () => void) => { vaoThu.push(p); d200() } }
    dung('log của bộ xử lý không lộ mã ứng dụng, mã công ty', daIn.length > 5 && khongLo(), daIn.length)
    const t1 = await cua(goi([dongKq(1, true)]), ptCua)
    dung('chữ ký đúng ⇒ vào hộp thư loại misa, trả đúng khuôn Success=true của tài liệu', vaoThu.length === 1 && vaoThu[0].platform === 'misa' && t1.ma === 200 && JSON.stringify(t1.than) === '{"Success":true,"ErrorMessage":""}', t1)
    const t2 = await cua({ ...goi([dongKq(1, true)]), signature: 'a'.repeat(64) }, ptCua), t3 = await cua(goi([dongKq(1, true)], APP_LA), ptCua)
    dung('chữ ký sai, hay tự ký bằng app_id tự bịa ⇒ Signature invalid, KHÔNG vào hộp thư', vaoThu.length === 1 && [t2, t3].every(t => t.ma === 200 && t.than.Success === false && t.than.ErrorCode === 'InvalidParam'), { t2, t3 })
    const t4 = await cua(undefined, ptCua), t5 = await cua({}, ptCua)
    dung('gọi thử thân trống ⇒ trả lời còn sống, không ghi gì', vaoThu.length === 1 && [t4, t5].every(t => t.ma === 200 && t.than.Success === true))
    const t8 = await cua(JSON.stringify(goi([dongKq(2, true)])), ptCua), t9 = await cua('a=1&b=2', ptCua)
    dung('MISA khai sai loại nội dung (thân tới dạng chữ) ⇒ vẫn đọc ra và nhận; chữ không phải JSON ⇒ nói thẳng, KHÔNG trả "đã nhận"',
        vaoThu.length === 2 && vaoThu[1].body.data_type === 1 && t8.than.Success === true && t9.than.Success === false && t9.than.ErrorCode === 'InvalidParam', { t8, t9 })
    daIn.length = 0
    await cua({ ['dong1\ndong2 ' + 'x'.repeat(5000)]: 1 }, ptCua)
    dung('tên trường do người gọi đặt: vào log thì một dòng, cắt ngắn', daIn.length === 1 && !daIn[0].includes('\n') && daIn[0].length < 400, daIn.map(x => x.length))
    _quenUngDung(); g2.ch.hong = true
    const t6 = await cua(goi([dongKq(1, true)]), ptCua)
    g2.ch.hong = false
    dung('không đọc được cấu hình ⇒ 503 cho MISA gọi lại, KHÔNG nói chữ ký sai', t6.ma === 503 && t6.than.Success === false && t6.than.ErrorCode === 'Exception', t6)
    const t7 = await cua(goi([dongKq(1, true)]), { ...pt, nhan: async (_p: any, _a: any, d503: () => void) => d503() })
    dung('hộp thư không ghi được ⇒ 503', t7.ma === 503)

    dung('log của cửa nhận cũng không lộ', daIn.length > 1 && khongLo(), daIn.length)
    dung('địa chỉ khai với MISA trỏ thẳng máy chủ API', URL_NHAN_KET_QUA === 'https://api.kengi.vn/api/webhooks/misa')

    console.info(`\n${dem - loi}/${dem} ca đạt`)
    process.exit(loi ? 1 : 0)
}
main().catch(e => { console.info('✗ ca kiểm chết giữa chừng:', e?.stack || e); process.exit(1) })
