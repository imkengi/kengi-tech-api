/**
 * Bộ soát «BẢNG ĐỐI SOÁT S-RETAIL» (19/12/2026) — lib/doiSoatMii + services/doiSoatMii: nơi lấy ĐƠN GIÁ cho hoá đơn đơn Shopee MII.
 *   npx tsx scripts/check-doi-soat-mii.ts
 *
 * Hoá đơn đã lên cơ quan thuế không rút lại được, nên bộ này canh:
 *  ĐỌC ĐÚNG: nhận trang theo tên cột (tên trang đổi thế nào cũng được), số có lẻ / số âm / dấu chấm phẩy, kỳ lấy từ cột.
 *  KHÔNG ĐOÁN: dòng không khớp phép tính, ô không đọc được, hai giá cho một mã, dòng lấy lại tiền ⇒ đơn đó mang lý do, không có giá.
 *  KHÔNG COI HỎNG LÀ TRỐNG: tải hỏng, thiếu cột, không lưu được ⇒ ghi lỗi, giữ nguyên dữ liệu đã lưu.
 * Dữ liệu hoàn toàn giả (repo công khai). Không CSDL, không mạng.
 */
import { docBangDoiSoat, docKy, docSoCoDau, gopDonDoiSoat, khoaKy, sqlTienDoiSoat } from '../src/lib/doiSoatMii'
import { docDoiSoat, docThuDoiSoat, luuLinkDoiSoat, nhipDoiSoat } from '../src/services/doiSoatMii'
import { LoiTepMii } from '../src/services/miiShopee'
import type { BangTho } from '../src/lib/miiShopee'

let dat = 0, hong = 0
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)?.slice(0, 900)}` : ''}`) }
}
const nhom = (t: string) => console.log(`\n── ${t}`)
const bang = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
;(globalThis as any).fetch = async () => { throw new Error('bộ soát chặn mạng') }

// ─── Bảng giả đúng hình bảng thật: vài dòng tiêu đề, dòng tổng, dòng tên cột, rồi dữ liệu ───────
const COT_BAN = ['Tháng', 'Kỳ thanh toán', 'Mã đơn hàng', 'Mã sản phẩm', 'Tên hàng hóa', 'Tên NCC', 'Mã NCC', 'Số lượng', 'Giá bán', 'Phí dịch vụ', 'Khấu trừ thuế', 'Giá trị còn lại']
const COT_DEN = ['Tháng', 'Kỳ thanh toán', 'Mã đơn hàng', 'Mã sản phẩm', 'Tên hàng hóa', 'Tên NCC', 'Mã NCC', 'Số lượng', 'Đơn giá', 'Giá trị đền bù']
const K1 = '01/12/2026-06/12/2026', K2 = '07/12/2026-13/12/2026'
/** Một dòng bán: phí 10%, thuế 1,5% của Giá bán × Số lượng. */
const banHang = (sn: string, ma: string, sl: number, gia: number, o: { ky?: string; phi?: unknown; thue?: unknown; con?: unknown; sl?: unknown; gia?: unknown } = {}) => {
    const phi = gia * sl * 0.1, thue = gia * sl * 0.015
    return [12, o.ky ?? K1, sn, `900_${ma && `4400${ma}`}`, 'Hàng thử', 'NCC THỬ', 'NCC-TEST', o.sl ?? sl, o.gia ?? gia, o.phi ?? phi, o.thue ?? thue, o.con ?? gia * sl - phi - thue]
}
const denBu = (sn: string, ma: string, sl: number, gia: number, ky = K2) => [12, ky, sn, `900_${ma && `4400${ma}`}`, 'Hàng thử', 'NCC THỬ', 'NCC-TEST', sl, gia, sl * gia]
const trang = (ten: string, dong: unknown[][], o: { cot?: string[]; tong?: unknown; dongDau?: number } = {}): BangTho => {
    const cot = o.cot ?? COT_BAN, iTien = cot.length - 1
    const tong = Array(cot.length).fill(null); tong[0] = 'Tổng cộng thành tiền phải thanh toán'
    tong[iTien] = o.tong === undefined ? dong.reduce((s, d) => s + (typeof d[iTien] === 'number' ? d[iTien] as number : 0), 0) : o.tong
    return { ten, dongDau: o.dongDau ?? 1, dong: [['BẢNG KÊ THANH TOÁN'], [], ['Nhà cung cấp THỬ'], tong, cot, ...dong] }
}
const A = 'TESTDS0001', B = 'TESTDS0002', C = 'TESTDS0003', E = 'TESTDS0004'
const cua = (kq: ReturnType<typeof docBangDoiSoat>, sn: string) => gopDonDoiSoat(kq.dong.filter(d => d.sn === sn))

async function chay() {
    nhom('A. Đọc số, đọc kỳ')
    for (const [v, muon] of [
        [1234.56, 1234.56], [-12345, -12345], ['1234,56', 1234.56], ['1234.56', 1234.56], ['123.450', 123450], ['123,450', 123450], ['1.234,56', 1234.56], ['1,234.56', 1234.56],
        ['-12.345', -12345], ['−12.345', -12345], ['(12.345)', -12345], ['123.450 đ', 123450], ['123.450₫', 123450], ['1.234.567', 1234567], ['0', 0], ['-1', -1],
        ['', null], [null, null], [undefined, null], ['abc', null], ['1.23.4', null], ['12.3456', null], ['1.234.56', null], ['1,234,56', null], ['--5', null], [NaN, null], [Infinity, null], ['#REF!', null],
    ] as [unknown, number | null][]) ca(`số ${JSON.stringify(v) ?? 'undefined'} ⇒ ${muon}`, docSoCoDau(v) === muon, docSoCoDau(v))
    ca('kỳ: có hay không có dấu cách quanh gạch', docKy('07/12/2026 - 13/12/2026') === K2 && docKy(K2) === K2)
    ca('kỳ sai khuôn ⇒ null', ['07122026-13122026', '07/12/2026', '', null, 'Tháng 12'].every(v => docKy(v) === null))
    ca('khoá sắp xếp theo ngày cuối kỳ, qua năm vẫn đúng', khoaKy('28/12/2026-03/01/2027') > khoaKy(K2) && khoaKy(K2) > khoaKy(K1))

    nhom('B. Đọc tệp')
    {
        const tep = [
            trang('07122026-13122026', [banHang(A, '11', 1, 123450, { ky: K2 }), banHang(B, '12', 2, 45000, { ky: K2 })]),
            trang('07122026-13122026 Đền bù', [denBu(C, '13', 1, 30000)], { cot: COT_DEN }),
            trang('01122026-06122026', [banHang(E, '14', 1, 60000), banHang(E, '15', 3, 20000)]),
            { ten: 'Xuất hóa đơn', dong: [['Mã đơn hàng', 'Tên công ty'], [A, 'CÔNG TY THỬ']] },
            { ten: 'Ghi chú', dong: [] },
        ] as BangTho[]
        const kq = docBangDoiSoat(tep)
        ca('đọc đủ trang bán + trang đền bù, bỏ trang khác, không cảnh báo', kq.dong.length === 5 && bang(kq.canhBao, []) && bang(kq.trangLa, []), kq)
        ca('kỳ mới nhất đứng trước, tách bán với đền bù', bang(kq.ky.map(k => [k.ky, k.loai, k.soDon, k.soDong, k.tienBan]), [[K2, 'ban', 2, 2, 213450], [K2, 'den-bu', 1, 1, 30000], [K1, 'ban', 1, 2, 120000]]), kq.ky)
        ca('tiền về = cộng cột «Giá trị còn lại», khớp tổng in trên bảng', kq.ky.every(k => k.tongIn !== null && Math.abs(k.tongIn - k.tienVe) <= 1) && kq.ky[0].tienVe === Math.round(213450 * 0.885), kq.ky)
        ca('mã phân loại = phần sau dấu «_», là chuỗi', kq.dong[0].modelId === '440011' && bang(cua(kq, A), { trangThai: 'co-gia', lyDo: null, ky: [K2], mon: [{ modelId: '440011', soLuong: 1, khachTra: 123450 }], tong: 123450 }), cua(kq, A))
        ca('đơn 2 cái ⇒ tiền = giá bán × 2', cua(kq, B)?.tong === 90000 && cua(kq, B)?.mon[0].soLuong === 2, cua(kq, B))
        ca('đơn hai món ⇒ đủ hai món, đúng tiền từng món', bang(cua(kq, E)?.mon, [{ modelId: '440014', soLuong: 1, khachTra: 60000 }, { modelId: '440015', soLuong: 3, khachTra: 60000 }]) && cua(kq, E)?.tong === 120000, cua(kq, E))
        ca('đơn chỉ được đền bù ⇒ không phải hàng bán, không có giá', cua(kq, C)?.trangThai === 'den-bu' && cua(kq, C)?.tong === 0, cua(kq, C))
        ca('đơn không có trong bảng ⇒ null', gopDonDoiSoat([]) === null && cua(kq, 'TESTKHONGCO') === null)
        ca('số dòng báo đúng dòng trên bảng (trang bắt đầu từ dòng 3)', docBangDoiSoat([trang('x', [banHang(A, '1', 1, 1000)], { dongDau: 3 })]).dong[0].soDong === 8)
        const doiCot = trang('tên gì cũng được', [banHang(A, '11', 1, 123450)]); doiCot.dong = doiCot.dong.map(h => h.length === 12 ? [...h].reverse() : h)
        ca('đổi thứ tự cột, đổi tên trang vẫn đọc đúng', cua(docBangDoiSoat([doiCot]), A)?.tong === 123450)
        const chu = docBangDoiSoat([trang('x', [banHang(A, '11', 2, 123450, { sl: '2', gia: '123.450', phi: '24.690,00', thue: '3703,5', con: '218.506,50' })])])
        ca('ô tiền dạng chữ vẫn đọc đúng', chu.dong[0].loi === null && cua(chu, A)?.tong === 246900, chu.dong)
        ca('chữ thường, dấu cách thừa ở mã đơn', docBangDoiSoat([trang('x', [banHang(` ${A.toLowerCase()} `, '11', 1, 1000)])]).dong[0].sn === A)
        ca('không có trang đối soát nào ⇒ không dòng nào', docBangDoiSoat([{ ten: 'Trang khác', dong: [['a', 'b']] }]).dong.length === 0)
    }

    nhom('C. Dòng không chắc ⇒ mang lý do, đơn đó không có giá')
    for (const [ten, d, mau] of [
        ['phép tính không ra giá trị còn lại', banHang(A, '11', 1, 123450, { con: 99999 }), /không ra giá trị còn lại/],
        ['số lượng trống', banHang(A, '11', 1, 123450, { sl: '' }), /số lượng không đọc được/],
        ['số lượng 0', banHang(A, '11', 1, 123450, { sl: 0 }), /số lượng không đọc được/],
        ['số lượng lẻ', banHang(A, '11', 1, 123450, { sl: 1.5 }), /số lượng không đọc được/],
        ['giá bán có lẻ', banHang(A, '11', 1, 123450.5), /không phải số đồng nguyên dương/],
        ['giá bán 0', banHang(A, '11', 1, 0), /không phải số đồng nguyên dương/],
        ['giá bán lỗi công thức', banHang(A, '11', 1, 123450, { gia: '#REF!' }), /giá bán không phải/],
        ['phí lỗi công thức', banHang(A, '11', 1, 123450, { phi: '#N/A' }), /ô tiền không đọc được/],
        ['mã sản phẩm trống', banHang(A, '', 1, 123450), /mã sản phẩm không đọc được/],
    ] as [string, unknown[], RegExp][]) {
        const kq = docBangDoiSoat([trang('x', [d, banHang(B, '12', 1, 45000)])])
        ca(`${ten}: đơn đó «không chắc», đơn khác không ảnh hưởng, có cảnh báo`, mau.test(cua(kq, A)?.lyDo || '') && cua(kq, A)?.trangThai === 'khong-chac' && cua(kq, A)?.tong === 0 && cua(kq, B)?.tong === 45000 && kq.canhBao.some(c => /1 dòng đọc không chắc/.test(c)), [cua(kq, A), kq.canhBao])
    }
    {
        const le = docBangDoiSoat([trang('x', [banHang(A, '11', 1, 123450, { con: 123450 * 0.885 + 0.9 })])])
        ca('lệch dưới 1đ do làm tròn ⇒ vẫn nhận', cua(le, A)?.trangThai === 'co-gia', le.dong)
        const kyHong = docBangDoiSoat([trang('x', [banHang(A, '11', 1, 123450, { ky: 'tuần 1' }), banHang('mã lạ!', '11', 1, 1000), banHang(B, '12', 1, 45000)])])
        ca('dòng không đọc được kỳ / mã đơn ⇒ bỏ dòng đó, có cảnh báo kèm số dòng', kyHong.dong.length === 1 && kyHong.canhBao.filter(c => /bỏ qua dòng này/.test(c)).length === 2 && /dòng 6/.test(kyHong.canhBao[0]), kyHong.canhBao)
        const loc = docBangDoiSoat([trang('x', [banHang(A, '11', 1, 123450)], { tong: 5 })])
        ca('tổng in trên bảng khác tổng các dòng ⇒ chỉ nhắc', loc.canhBao.some(c => /tổng in trên bảng 5đ/.test(c)) && cua(loc, A)?.trangThai === 'co-gia', loc.canhBao)
    }

    nhom('D. Khách trả hàng ở kỳ sau, trang nhân bản, hai giá')
    {
        const kySau = [trang('a', [banHang(A, '11', 1, 123450), banHang(E, '14', 1, 60000), banHang(E, '15', 1, 20000)]), trang('b', [banHang(A, '11', -1, 123450, { ky: K2 }), banHang(E, '15', -1, 20000, { ky: K2 })])]
        const kq = docBangDoiSoat(kySau)
        ca('S-Retail lấy lại hết ⇒ «lấy lại», nói rõ kỳ nào', cua(kq, A)?.trangThai === 'lay-lai' && (cua(kq, A)?.lyDo || '').includes(K2) && cua(kq, A)?.tong === 0, cua(kq, A))
        ca('lấy lại một phần ⇒ để người xem, không tự tính', cua(kq, E)?.trangThai === 'khong-chac' && cua(kq, E)?.tong === 0, cua(kq, E))
        ca('thứ tự trang ngược lại cho cùng kết quả', bang(cua(docBangDoiSoat([...kySau].reverse()), A), cua(kq, A)))
        const nhanBan = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450)]), trang('Bản sao của a', [banHang(A, '11', 1, 123450)])])
        ca('trang bị nhân bản ⇒ cảnh báo; số lượng cộng đôi nên không khớp đơn', nhanBan.canhBao.some(c => /nằm ở 2 trang tính/.test(c)) && cua(nhanBan, A)?.mon[0].soLuong === 2, [nhanBan.canhBao, cua(nhanBan, A)])
        const haiGia = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450), banHang(A, '11', 1, 100000)])])
        ca('một mã hai giá ⇒ không có giá', cua(haiGia, A)?.trangThai === 'khong-chac', cua(haiGia, A))
        const cungGia = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450), banHang(A, '11', 1, 123450)])])
        ca('một mã tách hai dòng cùng giá ⇒ cộng lại', cua(cungGia, A)?.tong === 246900 && cua(cungGia, A)?.mon.length === 1, cua(cungGia, A))
        const vuaBanVuaDen = docBangDoiSoat([trang('a', [banHang(A, '11', 1, 123450)]), trang('b', [denBu(A, '11', 1, 123450)], { cot: COT_DEN })])
        ca('vừa bán vừa đền bù ⇒ không có giá', cua(vuaBanVuaDen, A)?.trangThai === 'khong-chac')
    }

    nhom('E. Trang mang tên một kỳ mà không đọc được')
    {
        const thieuCot = docBangDoiSoat([trang('01122026-06122026', [banHang(A, '11', 1, 123450)]), trang('14122026-20122026', [banHang(B, '12', 1, 45000)], { cot: COT_BAN.map(c => c === 'Giá bán' ? 'Đơn giá bán lẻ' : c) })])
        ca('thiếu cột «Giá bán» ⇒ báo tên trang', bang(thieuCot.trangLa, ['14122026-20122026']), thieuCot.trangLa)
        ca('trang kỳ mới còn trắng ⇒ bỏ qua, không báo', bang(docBangDoiSoat([{ ten: '14122026-20122026', dong: [[], [null, '']] }]).trangLa, []))
        ca('tên trang còn dấu «/» cũng nhận', bang(docBangDoiSoat([{ ten: '14/12/2026 - 20/12/2026', dong: [['a']] }]).trangLa, ['14/12/2026 - 20/12/2026']))
        ca('câu SQL lọc hàng đợi chỉ đọc bảng đã lưu, theo đúng mã đơn đưa vào', /FROM "MiiDoiSoat" d WHERE d\."sn" = BIEU_THUC\)$/.test(sqlTienDoiSoat('BIEU_THUC')))
    }

    nhom('F. Đọc tệp rồi lưu')
    {
        const LINK = 'https://docs.google.com/spreadsheets/d/TEPTHUDOISOAT00000000000000000/edit#gid=0'
        // Kho giả giữ hàng nguồn + các dòng; chỉ hiểu đúng những câu service dùng
        const kho = (o: { hongLuu?: boolean; hongGiaoDich?: boolean } = {}) => {
            const k = { nguon: null as any, dong: new Map<string, any[]>(), tin: [] as any[], lenh: [] as string[] }
            let gio = Date.parse('2026-12-19T03:00:00Z')
            const chayLenh = (sql: string, p: any[]) => {
                if (/^CREATE/.test(sql)) return 0
                if (/^INSERT INTO "MiiNguonDoiSoat"/.test(sql)) {
                    const cung = k.nguon?.maTep === p[0]
                    k.nguon = { dau: {}, canhBao: [], ...k.nguon, maTep: p[0], link: p[1], docLuc: null, loi: null, maLoi: null, ten: cung ? k.nguon.ten : null, docDuocLuc: cung ? k.nguon.docDuocLuc : null }
                    return 1
                }
                if (/SET "docLuc" = now\(\)/.test(sql)) {
                    if (k.nguon.maTep !== p[0] || (k.nguon.docLuc && k.nguon.docLuc > gio - p[1] * 60_000)) return 0
                    k.nguon.docLuc = gio; return 1
                }
                if (/SET "ten" = COALESCE/.test(sql)) {
                    Object.assign(k.nguon, { ten: p[1] ?? k.nguon.ten, docDuocLuc: p[2] ? gio : k.nguon.docDuocLuc, loi: p[3], maLoi: p[4], canhBao: p[5] ? JSON.parse(p[6]) : k.nguon.canhBao, dau: JSON.parse(p[7]) })
                    return 1
                }
                if (/^DELETE FROM "MiiDoiSoat"/.test(sql)) { k.dong.delete(`${p[1]}|${p[0]}`); return 1 }
                if (/^INSERT INTO "MiiDoiSoat"/.test(sql)) { k.dong.set(`${p[1]}|${p[0]}`, p[5].map((sn: string, i: number) => ({ sn, giaBan: p[9][i] }))); return p[5].length }
                throw new Error(`lệnh lạ: ${sql.slice(0, 80)}`)
            }
            const sp: any = {
                $queryRawUnsafe: async (sql: string) => /to_regclass/.test(sql) ? [{ co: !!k.nguon }] : /FROM "MiiNguonDoiSoat"/.test(sql) ? (k.nguon ? [{ ...k.nguon }] : []) : (() => { throw new Error(`đọc lạ: ${sql.slice(0, 80)}`) })(),
                // Prisma: câu lệnh chỉ chạy khi được await; trong $transaction thì cả mảng cùng chạy
                $executeRawUnsafe: (sql: string, ...p: any[]) => ({ then: (ok: any, loi: any) => { try { k.lenh.push(sql.trim().slice(0, 40)); const r = chayLenh(sql.trim(), p); ok(r) } catch (e) { loi(e) } }, sql, p }),
                $transaction: async (ds: any[]) => { if (o.hongGiaoDich) throw new Error('giao dịch hỏng (giả)'); for (const d of ds) { k.lenh.push(`tx ${d.sql.trim().slice(0, 30)}`); chayLenh(d.sql.trim(), d.p) } return ds.map(() => 1) },
                notification: { create: async (a: any) => { k.tin.push(a.data); return a.data } },
            }
            return { k, sp, qua: (phut: number) => { gio += phut * 60_000 } }
        }
        const tep = (bang: BangTho[], ten = 'Bảng đối soát thử') => async () => ({ ten, suaLuc: null, taiKhoan: { nguon: 'chu-shop', email: 'shop@vi-du.test' }, bang }) as any
        const hongTai = (ma: any, loi = 'tệp chưa được chia sẻ') => async () => { throw new LoiTepMii(loi, ma) }
        const ky1 = trang('01122026-06122026', [banHang(A, '11', 1, 123450)]), ky2 = trang('07122026-13122026', [banHang(B, '12', 1, 45000, { ky: K2 })])

        const { k, sp, qua } = kho()
        ca('chưa dán link ⇒ không đọc gì', await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1])) === null && await nhipDoiSoat(sp) === null)
        ca('link không phải Google Sheet ⇒ từ chối, không lưu', await luuLinkDoiSoat(sp, 'https://vi-du.test/abc') === false && k.nguon === null && await docThuDoiSoat(sp, 'abc', tep([ky1])) === null)
        ca('lưu link', await luuLinkDoiSoat(sp, LINK) && k.nguon.maTep === 'TEPTHUDOISOAT00000000000000000')
        const thu = await docThuDoiSoat(sp, LINK, tep([ky1, ky2]))
        ca('đọc thử: ra đủ kỳ mà không lưu gì', thu?.ok === true && thu.ky.length === 2 && k.dong.size === 0 && !('dong' in thu), thu)
        const r1 = await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1, ky2]))
        ca('đọc thật: lưu cả hai kỳ trong một giao dịch', r1?.ok === true && r1.soDong === 2 && k.dong.size === 2 && k.lenh.filter(l => l.startsWith('tx INSERT')).length === 2 && k.nguon.docDuocLuc !== null && k.nguon.loi === null, [r1, k.lenh])
        ca('bấm lại ngay ⇒ không đọc lần hai', await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1])) === null)
        qua(200); k.lenh.length = 0
        await docDoiSoat(sp, { cachPhut: 170 }, tep([ky1, ky2]))
        ca('tệp không đổi ⇒ không ghi lại dòng nào', !k.lenh.some(l => l.startsWith('tx')), k.lenh)
        qua(200); k.lenh.length = 0
        await docDoiSoat(sp, { cachPhut: 170 }, tep([trang('01122026-06122026', [banHang(A, '11', 1, 99000)]), ky2]))
        ca('S-Retail sửa một kỳ ⇒ chỉ thay kỳ đó', k.lenh.filter(l => l.startsWith('tx')).length === 2 && k.dong.get(`ban|${K1}`)?.[0].giaBan === 99000 && k.dong.get(`ban|${K2}`)?.[0].giaBan === 45000, k.lenh)
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170 }, tep([ky2]))
        ca('trang kỳ cũ bị xoá khỏi tệp ⇒ giữ dòng đã lưu', k.dong.get(`ban|${K1}`)?.length === 1)

        const giuNguyen = () => k.dong.size === 2 && k.dong.get(`ban|${K2}`)?.[0].giaBan === 45000
        qua(200); const lucDocDuoc = k.nguon.docDuocLuc
        const r2 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, hongTai('chua-chia-se'))
        ca('tải hỏng ⇒ ghi lỗi, giữ dữ liệu và giờ đọc được gần nhất, báo đúng một tin', r2?.ok === false && r2.maLoi === 'chua-chia-se' && k.nguon.maLoi === 'chua-chia-se' && giuNguyen() && k.nguon.docDuocLuc === lucDocDuoc && k.tin.length === 1 && k.tin[0].type === 'einvoice', [r2, k.nguon, k.tin])
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, hongTai('chua-chia-se'))
        ca('vẫn hỏng ở lượt sau ⇒ không báo thêm', k.tin.length === 1)
        qua(200)
        const r3 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, tep([trang('01122026-06122026', [banHang(A, '11', 1, 50000)]), { ten: '14122026-20122026', dong: [['cột lạ']] }]))
        ca('có kỳ không đọc được ⇒ báo lỗi và KHÔNG lưu kỳ nào của lượt đó', r3?.ok === false && r3.maLoi === 'thieu-cot' && /14122026-20122026/.test(r3.loi || '') && k.dong.get(`ban|${K1}`)?.[0].giaBan === 99000, [r3, [...k.dong]])
        qua(200)
        const r4 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, tep([{ ten: 'Sheet1', dong: [['x']] }], 'Tệp khác'))
        ca('tệp không phải bảng đối soát ⇒ lỗi, không xoá dữ liệu cũ', r4?.maLoi === 'khong-phai-doi-soat' && /Tệp khác/.test(r4.loi || '') && giuNguyen(), r4)
        qua(200)
        const r5 = await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, async () => { throw new Error('ECONNRESET') })
        ca('lỗi mạng ⇒ nằm ở kết quả, không ném', r5?.ok === false && r5.maLoi === 'loi' && /ECONNRESET/.test(r5.loi || ''), r5)
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, tep([ky1, ky2]))
        ca('đọc lại được ⇒ hết lỗi; hỏng lần sau thì lại báo', k.nguon.loi === null && k.nguon.maLoi === null && k.dong.get(`ban|${K1}`)?.[0].giaBan === 123450)
        qua(200)
        await docDoiSoat(sp, { cachPhut: 170, baoHong: true }, hongTai('het-quyen'))
        ca('… báo tin thứ hai', k.tin.length === 2)
        await luuLinkDoiSoat(sp, LINK)
        ca('dán lại đúng link cũ ⇒ đọc lại ngay được, vẫn nhớ lần đọc được trước', k.nguon.docLuc === null && k.nguon.docDuocLuc !== null && (await docDoiSoat(sp, { cachPhut: 1 }, tep([ky1, ky2])))?.ok === true)
        await luuLinkDoiSoat(sp, LINK.replace('TEPTHU', 'TEPKHAC'))
        ca('đổi sang tệp khác ⇒ quên tên và giờ đọc của tệp cũ, giữ các kỳ đã lưu', k.nguon.ten === null && k.nguon.docDuocLuc === null && k.dong.size === 2)
        ca('tệp mới chưa từng đọc được mà hỏng ⇒ không báo tin (người dán link đang xem màn hình)', (await docDoiSoat(sp, { cachPhut: 1, baoHong: true }, hongTai('chua-chia-se')))?.ok === false && k.tin.length === 2)

        const h = kho({ hongGiaoDich: true }); await luuLinkDoiSoat(h.sp, LINK)
        const r6 = await docDoiSoat(h.sp, { cachPhut: 1 }, tep([ky1]))
        ca('lưu hỏng ⇒ báo «không lưu được», không ghi nhận là đã đọc được', r6?.ok === false && /không lưu được/.test(r6.loi || '') && h.k.nguon.docDuocLuc === null && bang(h.k.nguon.dau, {}), [r6, h.k.nguon])
    }
    console.log(`\n${hong ? '✗' : '✓'} ${dat} đạt, ${hong} hỏng`)
    process.exit(hong ? 1 : 0)
}
chay().catch(e => { console.error('✗ bộ soát sập:', e); process.exit(1) })
