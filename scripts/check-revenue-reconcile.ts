/**
 * Kiểm chứng ĐỐI CHIẾU BA CHIỀU: sổ sách ↔ hoá đơn ↔ dòng tiền.
 *
 * Chạy:  npx tsx scripts/check-revenue-reconcile.ts
 *
 * Module này nói những câu rất nặng: "còn X đồng doanh thu chưa có hoá đơn",
 * "Y đồng vào tài khoản chưa giải trình được". Nói sai một lần là người dùng
 * mất niềm tin vào cả phần thuế và sẽ tắt luôn cảnh báo thật ở lần sau.
 *
 * Nên trọng tâm bộ test là các ca PHẢI IM LẶNG:
 *  - chưa nhập sao kê ngân hàng → không được suy ra "giấu doanh thu",
 *  - hoá đơn trả hàng/điều chỉnh → không được cộng dồn thành "xuất hoá đơn khống",
 *  - hoá đơn đã huỷ → không được tính vào doanh thu đã xuất,
 *  - đọc hỏng bảng → không được quy thành "không có".
 */

import { doiChieuBaChieu, NGUONG_TIEN_MAT } from '../src/lib/revenueReconcile'

import { phieuTraGia, themHangTra } from './gia-hang-tra'

let dat = 0, hong = 0
function ok(ten: string, dk: boolean, thucTe?: any) {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${JSON.stringify(thucTe)}` : ''}`) }
}

const KY = {
    from: '2026-07-01',
    to: '2026-07-31',
    start: new Date('2026-07-01T00:00:00+07:00'),
    end: new Date('2026-08-01T00:00:00+07:00'),
    nhan: 'tháng 7/2026',
}

interface Kho {
    transactions?: any[]
    onlineOrders?: any[]
    invoices?: any[]
    bank?: any[]
    payments?: any[]
    journal?: any[]
    expenses?: any[]
    phieuTra?: any[]
    loaiHinh?: string
}

/** Khớp `status` cho cả hai dạng: chuỗi trần và { in: [...] }.
 *  Prisma giả phải theo ĐÚNG hình dạng truy vấn thật, nếu không nó sẽ "đạt" cho
 *  một truy vấn mà production không chạy nổi — hoặc ngược lại, kêu hỏng khi mã
 *  nguồn vừa được sửa cho đúng. */
const khopTrangThai = (giaTri: any, dieuKien: any) => {
    if (dieuKien === undefined) return true
    if (dieuKien && Array.isArray(dieuKien.in)) return dieuKien.in.includes(giaTri)
    return giaTri === dieuKien
}

/** Trả đúng những cột được chọn, như Prisma thật: mã nguồn đọc cột quên select thì ca thử phải đỏ. */
const chonCot = (ds: any[], select?: Record<string, any>) =>
    select ? ds.map(r => Object.fromEntries(Object.keys(select).filter(c => select[c]).map(c => [c, r[c]]))) : ds
/** Hai điều kiện riêng của phép đọc phiếu Shopee MII (lib/chenhHoaDonMii). */
const khopPhieu = (t: any, w: any) =>
    (!w?.id?.in || w.id.in.includes(t.id)) && (!w?.receiptNumber?.startsWith || String(t.receiptNumber ?? '').startsWith(w.receiptNumber.startsWith))

function fakePrisma(k: Kho, loi?: Record<string, boolean>) {
    const trongNgay = (v: any, w: any) => {
        if (!w) return true
        const t = new Date(v).getTime()
        if (w.gte !== undefined && t < new Date(w.gte).getTime()) return false
        if (w.lt !== undefined && !(t < new Date(w.lt).getTime())) return false
        if (w.lte !== undefined && t > new Date(w.lte).getTime()) return false
        return true
    }
    const trongChuoi = (v: string, w: any) => {
        if (!w) return true
        if (w.gte !== undefined && v < w.gte) return false
        if (w.lte !== undefined && v > w.lte) return false
        return true
    }
    const no = (ten: string) => { if (loi?.[ten]) throw new Error(`The table \`${ten}\` does not exist`) }

    return themHangTra({
        storeSettings: { findFirst: async () => { no('storeSettings'); return { businessType: k.loaiHinh ?? 'company' } } },
        transaction: {
            findMany: async ({ where, select }: any) => {
                no('transaction')
                if (where?.receiptNumber?.startsWith) no('transaction.mii')
                /* Lib lọc theo NGÀY BÁN bằng dạng OR:
                 *   [{ transactionDate: range }, { transactionDate: null, createdAt: range }]
                 * Prisma giả phải theo đúng hình dạng đó — nếu chỉ nhìn
                 * `where.createdAt` thì nó là undefined, bộ lọc ngày biến mất và
                 * mọi ca test đều "đạt" mà không kiểm gì. */
                const khopNgay = (t: any) => {
                    const or = where?.OR
                    if (!Array.isArray(or)) return trongNgay(t.createdAt, where?.createdAt)
                    return or.some((dk: any) => dk.transactionDate === null
                        ? (t.transactionDate ?? null) === null && trongNgay(t.createdAt, dk.createdAt)
                        : t.transactionDate != null && trongNgay(t.transactionDate, dk.transactionDate))
                }
                return chonCot((k.transactions || []).filter(t =>
                    khopNgay(t) && khopTrangThai(t.status, where?.status) && khopPhieu(t, where)), select)
            },
        },
        onlineOrder: {
            findMany: async ({ where }: any) => {
                no('onlineOrder')
                return (k.onlineOrders || []).filter(o =>
                    trongNgay(o.createdAt, where?.createdAt) &&
                    (!where?.status?.in || where.status.in.includes(o.status)))
            },
        },
        eInvoice: {
            findMany: async ({ where, select }: any) => {
                no('eInvoice')
                return chonCot((k.invoices || []).filter(h => trongChuoi(String(h.invoiceDate || ''), where?.invoiceDate)), select)
            },
            /* Tờ hoá đơn bán ra SỚM NHẤT của cả cửa hàng, không giới hạn kỳ —
             * dùng để biết cửa hàng bắt đầu phát hành trong phần mềm từ bao giờ. */
            findFirst: async () => {
                no('eInvoice')
                const ds = (k.invoices || [])
                    .filter(h => h.invoiceType !== 'PURCHASE'
                        && !['DRAFT', 'ERROR'].includes(String(h.status || '').toUpperCase()))
                    .sort((a, b) => String(a.invoiceDate).localeCompare(String(b.invoiceDate)))
                return ds[0] ?? null
            },
        },
        bankTransaction: {
            findMany: async ({ where }: any) => {
                no('bankTransaction')
                return (k.bank || []).filter(b =>
                    trongNgay(b.date, where?.date) && (!where?.type?.in || where.type.in.includes(b.type)))
            },
        },
        payment: {
            findMany: async ({ where }: any) => {
                no('payment')
                return (k.payments || []).filter(p =>
                    (!where?.transactionId?.in || where.transactionId.in.includes(p.transactionId)) &&
                    (!where?.type?.in || where.type.in.includes(p.type)))
            },
        },
        journalEntry: {
            findMany: async ({ where }: any) => {
                no('journalEntry')
                return (k.journal || []).filter(e =>
                    trongChuoi(String(e.date || ''), where?.date) &&
                    (!where?.referenceType || e.referenceType === where.referenceType))
            },
        },
        expense: {
            findMany: async ({ where }: any) => {
                no('expense')
                return (k.expenses || []).filter(e =>
                    trongNgay(e.date, where?.date) &&
                    (!where?.status || e.status === where.status) &&
                    (where?.amount?.gte === undefined || e.amount >= where.amount.gte) &&
                    (where?.bankAccountId !== null || e.bankAccountId == null))
            },
        },
    }, { phieuTra: k.phieuTra, phieuBan: k.transactions, hoaDon: k.invoices, hong: loi?.returnOrder })
}

const gd = (n: number, tien: number, ngay = '2026-07-10', them: any = {}) => ({
    id: 'T' + n, receiptNumber: 'HD' + n, total: tien,
    createdAt: new Date(`${ngay}T10:00:00+07:00`), status: 'completed',
    vatInvoiceNumber: null, vatStatus: 'none', channel: 'direct', ...them,
})

const hd = (so: string, tien: number, them: any = {}) => ({
    id: 'E' + so, invoiceNumber: so, invoiceDate: '2026-07-10', invoiceType: 'SALE',
    status: 'SIGNED', totalBeforeVat: Math.round(tien / 1.08), vatAmount: tien - Math.round(tien / 1.08),
    totalAmount: tien, transactionId: null, ...them,
})

async function main() {
    console.log('\n▶ Sổ khớp hoá đơn — KHÔNG được báo động\n')

    const sach = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000), gd(2, 500_000)],
        invoices: [hd('001', 1_000_000, { transactionId: 'T1' }), hd('002', 500_000, { transactionId: 'T2' })],
    }), KY)
    ok('sổ và hoá đơn bằng nhau → không có lệch', sach.lech.chuaXuatHoaDon === 0 && sach.lech.hoaDonVuotSo === 0, sach.lech)
    ok('không dựng rủi ro "chưa xuất hoá đơn"', !sach.ruiRo.some(r => r.ma === 'chua-xuat-hoa-don'))
    ok('không dựng rủi ro "hoá đơn vượt sổ"', !sach.ruiRo.some(r => r.ma === 'hoa-don-vuot-so'))
    ok('tỷ lệ xuất hoá đơn đạt 100%', sach.lech.tyLeXuatHoaDon === 100, sach.lech.tyLeXuatHoaDon)

    /* ĐƠN GHI NỢ PHẢI ĐƯỢC TÍNH VÀO SỔ.
     *
     * Đơn bán chịu mang status 'partial'. Nó vẫn là bán thật, vẫn trừ kho, vẫn
     * được xuất hoá đơn. Bỏ nó ra khỏi sổ thì hoá đơn của chính nó trở thành
     * "hoá đơn vượt sổ" — chiều lệch NẶNG NHẤT, tức là phần mềm tố cửa hàng xuất
     * hoá đơn khống trong khi họ bán chịu bình thường.
     *
     * Đã xảy ra thật ngày 14/08/2026: một cửa hàng bị báo lệch ảo 677 triệu. */
    const ghiNo = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000), gd(2, 3_000_000, '2026-07-11', { status: 'partial' })],
        invoices: [hd('001', 1_000_000, { transactionId: 'T1' }), hd('002', 3_000_000, { transactionId: 'T2' })],
    }), KY)
    ok('đơn ghi nợ (partial) được tính vào sổ', ghiNo.soSach.tong === 4_000_000, ghiNo.soSach.tong)
    ok('… nên KHÔNG bị tố "hoá đơn vượt sổ"',
        ghiNo.lech.hoaDonVuotSo === 0 && !ghiNo.ruiRo.some(r => r.ma === 'hoa-don-vuot-so'), ghiNo.lech)

    /* Đơn ĐÃ TRẢ / đã huỷ thì ngược lại: không được tính vào sổ. */
    const daHuy = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000), gd(2, 9_000_000, '2026-07-11', { status: 'cancelled' })],
        invoices: [hd('001', 1_000_000, { transactionId: 'T1' })],
    }), KY)
    ok('đơn huỷ KHÔNG được tính vào sổ', daHuy.soSach.tong === 1_000_000, daHuy.soSach.tong)

    console.log('\n▶ Bán mà chưa xuất hoá đơn — PHẢI báo\n')

    const thieuHd = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000), gd(2, 1_000_000), gd(3, 1_000_000)],
        invoices: [hd('001', 1_000_000, { transactionId: 'T1' })],
    }), KY)
    ok('bắt đúng phần thiếu 2 triệu', thieuHd.lech.chuaXuatHoaDon === 2_000_000, thieuHd.lech)
    const rThieu = thieuHd.ruiRo.find(r => r.ma === 'chua-xuat-hoa-don')
    ok('có dựng rủi ro', !!rThieu)
    ok('… dẫn đúng căn cứ pháp lý', !!rThieu && /Điều 90|123\/2020/.test(rThieu.canCu), rThieu?.canCu)
    ok('… ước truy thu tính từ số thật, không bịa',
        !!rThieu?.uocTruyThu && rThieu.uocTruyThu > 0 && rThieu.uocTruyThu < 2_000_000, rThieu?.uocTruyThu)
    ok('… và liệt kê được chứng từ nào còn thiếu',
        thieuHd.chungTuChuaCoHoaDon.length === 2, thieuHd.chungTuChuaCoHoaDon.map(c => c.ma))

    /* Mức phổ thông 8% hết hạn 31/12/2026, từ 01/01/2027 là 10%. 2 triệu đã gồm thuế: 8% ⇒ 148.148đ, 10% ⇒ 181.818đ. */
    const uocCua = async (ngay: string[], tu: string, den: string, them: any = {}, loi?: any) => {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 1_000_000, ngay[0]), ...ngay.map((n, i) => gd(i + 2, 2_000_000 / ngay.length, n))],
            invoices: [hd('001', 1_000_000, { transactionId: 'T1', invoiceDate: ngay[0] })], ...them,
        }, loi), { from: tu, to: den, start: new Date(`${tu}T00:00:00+07:00`), end: new Date(new Date(`${den}T00:00:00+07:00`).getTime() + 86400_000), nhan: 'kỳ thử' })
        return { uoc: r.ruiRo.find(x => x.ma === 'chua-xuat-hoa-don')?.uocTruyThu, thieu: r.thieu }
    }
    const u26 = await uocCua(['2026-12-31'], '2026-12-01', '2026-12-31'), u27 = await uocCua(['2027-01-01'], '2027-01-01', '2027-01-31')
    ok('… bán tới 31/12/2026 ước theo 8%', u26.uoc === 148_148, u26)
    ok('… bán từ 01/01/2027 ước theo 10%', u27.uoc === 181_818, u27)
    const uVat = await uocCua(['2026-12-31', '2027-01-01'], '2026-12-15', '2027-01-15')
    ok('… kỳ vắt qua năm mới ⇒ ngày nào theo mức ngày đó (74.074 + 90.909)', uVat.uoc === 164_983, uVat)
    const uHo = await uocCua(['2027-01-01'], '2027-01-01', '2027-01-31', { loaiHinh: 'individual' })
    ok('… hộ kinh doanh ước 1% doanh thu, không tính theo 8% hay 10%', uHo.uoc === 20_000, uHo)
    const uHong = await uocCua(['2027-01-01'], '2027-01-01', '2027-01-31', {}, { storeSettings: true })
    ok('… không đọc được loại hình ⇒ nói ra ở mục thiếu', uHong.thieu.some(t => t.startsWith('storeSettings')), uHong)

    console.log('\n▶ Hoá đơn huỷ / trả hàng — KHÔNG được tính thành xuất khống\n')

    const traHang = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000)],
        invoices: [
            hd('001', 1_000_000, { transactionId: 'T1' }),
            hd('002', 300_000, { invoiceType: 'RETURN' }),      // trả hàng → ghi ÂM
            hd('003', 5_000_000, { status: 'CANCELLED' }),      // đã huỷ → bỏ hẳn
        ],
    }), KY)
    ok('hoá đơn huỷ không được cộng vào doanh thu đã xuất',
        traHang.hoaDon.tongCoThue === 700_000, traHang.hoaDon.tongCoThue)
    ok('… và được đếm riêng ở mục huỷ', traHang.hoaDon.soHuy === 1)
    ok('hoá đơn trả hàng ghi âm, đếm riêng', traHang.hoaDon.soDieuChinh === 1)
    ok('KHÔNG kết luận "hoá đơn vượt sổ" dù có hoá đơn 5 triệu bị huỷ',
        !traHang.ruiRo.some(r => r.ma === 'hoa-don-vuot-so'), traHang.ruiRo.map(r => r.ma))

    console.log('\n▶ Khách trả hàng, hoá đơn điều chỉnh cùng kỳ và khác kỳ (31/12/2026)\n')
    {
        const luc = (ngay: string) => new Date(`${ngay}T10:00:00+07:00`)
        const im = (r: any) => !r.ruiRo.some((x: any) => ['hoa-don-vuot-so', 'chua-xuat-hoa-don'].includes(x.ma)) && r.lech.chuaXuatHoaDon === 0 && r.lech.hoaDonVuotSo === 0
        const nhac = (r: any) => r.ruiRo.find((x: any) => x.ma === 'tra-hang-chua-dieu-chinh-hoa-don')
        const t1 = gd(1, 1_080_000, '2026-07-10', { tax: 80_000 }), t2 = gd(2, 500_000), t0 = gd(0, 1_080_000, '2026-06-20', { tax: 80_000 })
        const tra = (ma: string, t: any, ngay: string, tien = 324_000) => phieuTraGia(ma, t, luc(ngay), tien)
        const to = (so: string, ngay: string, t: any, ma: string | null) => hd(so, 324_000, { invoiceType: 'ADJUSTMENT', invoiceDate: ngay, transactionId: t.id, adjustReturnCode: ma, totalBeforeVat: -300_000, vatAmount: -24_000, totalAmount: -324_000 })
        const hdBan = [hd('001', 1_080_000, { transactionId: 'T1' }), hd('002', 500_000, { transactionId: 'T2' })]
        const xem = (k: any, loi?: any) => doiChieuBaChieu(fakePrisma(k, loi), KY)

        const cungKy = await xem({ transactions: [t1, t2], invoices: [...hdBan, to('003', '2026-07-25', t1, 'RT-1')], phieuTra: [tra('RT-1', t1, '2026-07-20')] })
        ok('trả và điều chỉnh trong tháng ⇒ sổ và hoá đơn cùng giảm 324.000, không báo gì', im(cungKy) && !nhac(cungKy) && cungKy.soSach.tong === 1_256_000 && cungKy.soSach.taiQuay === 1_256_000 && cungKy.soSach.hangTra === 324_000 && cungKy.hoaDon.tongCoThue === 1_256_000, [cungKy.soSach, cungKy.lech])
        const thangTra = await xem({ transactions: [t1, t2], invoices: [...hdBan, to('003', '2026-08-03', t1, 'RT-1')], phieuTra: [tra('RT-1', t1, '2026-07-20')] })
        ok('tờ điều chỉnh lập tháng sau ⇒ tháng khách trả KHÔNG bị nói hoá đơn vượt sổ', im(thangTra) && !nhac(thangTra), [thangTra.lech, thangTra.ruiRo.map((x: any) => x.ma)])
        const thangLapTo = await xem({ transactions: [t0, t1, t2], invoices: [hd('000', 1_080_000, { transactionId: 'T0', invoiceDate: '2026-06-20' }), ...hdBan, to('003', '2026-07-02', t0, 'RT-0')], phieuTra: [tra('RT-0', t0, '2026-06-28')] })
        ok('… và tháng lập tờ KHÔNG bị nói còn bán chưa xuất hoá đơn', im(thangLapTo) && !nhac(thangLapTo), [thangLapTo.lech, thangLapTo.ruiRo.map((x: any) => x.ma)])
        const cho = await xem({ transactions: [t1, t2], invoices: hdBan, phieuTra: [tra('RT-1', t1, '2026-07-20')] })
        ok('chưa lập tờ điều chỉnh ⇒ nhắc đúng 324.000, vẫn không nói hoá đơn vượt sổ', im(cho) && nhac(cho)?.soTien === 324_000 && nhac(cho)?.muc === 'vua', [cho.lech, cho.ruiRo.map((x: any) => x.ma)])
        const banTruoc = await xem({ transactions: [t0, t1, t2], invoices: hdBan, phieuTra: [tra('RT-0', t0, '2026-07-05')] })
        ok('khách trả hàng của đơn tháng trước không có hoá đơn ⇒ im', im(banTruoc) && !nhac(banTruoc) && banTruoc.soSach.tong === 1_256_000, [banTruoc.soSach, banTruoc.lech])
        const khongHd = await xem({ transactions: [t1, t2], invoices: [hdBan[1]], phieuTra: [tra('RT-1', t1, '2026-07-20')] })
        ok('đơn không có hoá đơn, khách trả một phần ⇒ còn thiếu hoá đơn cho đúng phần khách giữ (756.000)', khongHd.lech.chuaXuatHoaDon === 756_000 && khongHd.chungTuChuaCoHoaDon.length === 1 && khongHd.chungTuChuaCoHoaDon[0]?.tien === 756_000, [khongHd.lech, khongHd.chungTuChuaCoHoaDon])
        const traHet = await xem({ transactions: [{ ...t1, status: 'returned' }, t2], invoices: [hdBan[1]], phieuTra: [tra('RT-1', t1, '2026-07-20', 1_080_000)] })
        ok('đơn không hoá đơn, khách trả hết trong tháng ⇒ không đòi hoá đơn', im(traHet) && traHet.chungTuChuaCoHoaDon.length === 0 && traHet.soSach.tong === 500_000, [traHet.soSach, traHet.lech])
        const vanLech = await xem({ transactions: [t1, t2, gd(3, 900_000)], invoices: [...hdBan, to('003', '2026-08-03', t1, 'RT-1')], phieuTra: [tra('RT-1', t1, '2026-07-20')] })
        ok('có hàng trả mà vẫn bán 900.000 không hoá đơn ⇒ vẫn báo đúng 900.000', vanLech.lech.chuaXuatHoaDon === 900_000, vanLech.lech)
        const hongTra = await xem({ transactions: [t1, t2], invoices: hdBan }, { returnOrder: true })
        ok('không đọc được phiếu trả ⇒ ghi vào mục thiếu, vẫn ra kết quả', hongTra.thieu.length > 0 && hongTra.soSach.tong === 1_580_000, hongTra.thieu)
    }

    console.log('\n▶ Hoá đơn nhiều hơn sổ — PHẢI báo, và đây là chiều nặng hơn\n')

    const vuot = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000)],
        invoices: [hd('001', 1_000_000, { transactionId: 'T1' }), hd('002', 4_000_000)],
    }), KY)
    const rVuot = vuot.ruiRo.find(r => r.ma === 'hoa-don-vuot-so')
    ok('bắt được chiều hoá đơn vượt sổ', !!rVuot && vuot.lech.hoaDonVuotSo === 4_000_000, vuot.lech)
    ok('xếp mức CAO', rVuot?.muc === 'cao', rVuot?.muc)

    /* Lệch vài đồng do làm tròn thì im — báo động vì tiền lẻ là cách nhanh nhất
     * để người dùng bỏ qua mọi cảnh báo về sau. */
    const leTien = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000)],
        invoices: [hd('001', 1_000_500, { transactionId: 'T1' })],
    }), KY)
    ok('lệch 500đ do làm tròn → KHÔNG báo động',
        !leTien.ruiRo.some(r => r.ma === 'hoa-don-vuot-so'), leTien.ruiRo.map(r => r.ma))

    console.log('\n▶ Dòng tiền — chưa nhập sao kê thì TUYỆT ĐỐI không suy diễn\n')

    const khongSaoKe = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 50_000_000)],
    }), KY)
    ok('không có giao dịch ngân hàng → không kết luận dòng tiền', !khongSaoKe.dongTien.duocKetLuan)
    ok('… và nói rõ đây KHÔNG phải dấu hiệu sai phạm',
        /KHÔNG phải dấu hiệu/.test(khongSaoKe.dongTien.lyDo || ''), khongSaoKe.dongTien.lyDo)
    ok('… không dựng rủi ro tiền vào chưa giải trình',
        !khongSaoKe.ruiRo.some(r => r.ma === 'tien-vao-chua-giai-trinh'))

    /* Tiền sàn quyết toán về là tiền vào ngân hàng HỢP LỆ. Nếu lib không trừ
     * phần này ra, mỗi lần Shopee/TikTok quyết toán là một lần báo động giả. */
    const coTienSan = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 10_000_000)],
        payments: [{ transactionId: 'T1', type: 'transfer', amount: 10_000_000 }],
        bank: [
            { id: 'B1', amount: 10_000_000, date: new Date('2026-07-10T10:00:00+07:00'), type: 'credit', description: 'khach CK' },
            { id: 'B2', amount: 30_000_000, date: new Date('2026-07-15T10:00:00+07:00'), type: 'credit', description: 'Shopee quyet toan' },
        ],
        journal: [{ date: '2026-07-15', referenceType: 'platform-settlement', amount: 30_000_000 }],
    }), KY)
    ok('tiền sàn quyết toán được coi là đã giải thích',
        coTienSan.dongTien.chuaGiaiThich === 0, coTienSan.dongTien)
    ok('… nên KHÔNG báo động giả', !coTienSan.ruiRo.some(r => r.ma === 'tien-vao-chua-giai-trinh'))

    const tienLa = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 10_000_000)],
        payments: [{ transactionId: 'T1', type: 'transfer', amount: 10_000_000 }],
        bank: [
            { id: 'B1', amount: 10_000_000, date: new Date('2026-07-10T10:00:00+07:00'), type: 'credit', description: 'khach CK' },
            { id: 'B2', amount: 90_000_000, date: new Date('2026-07-20T10:00:00+07:00'), type: 'credit', description: 'khong ro' },
        ],
    }), KY)
    const rTien = tienLa.ruiRo.find(r => r.ma === 'tien-vao-chua-giai-trinh')
    ok('tiền vào lạ → có báo', !!rTien && tienLa.dongTien.chuaGiaiThich === 90_000_000, tienLa.dongTien)
    ok('… nêu khả năng hợp lệ (vay, chuyển nội bộ) chứ không kết tội',
        !!rTien && /vay|chuyển nội bộ|hoàn/.test(rTien.vaSao), rTien?.vaSao)

    console.log(`\n▶ Chi tiền mặt từ ${NGUONG_TIEN_MAT / 1e6} triệu — mất khấu trừ\n`)

    const chiTienMat = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000)],
        expenses: [
            { id: 'C1', date: new Date('2026-07-05T10:00:00+07:00'), amount: 8_000_000, vatAmount: 640_000, supplierName: 'NCC A', invoiceNo: '000123', status: 'active', bankAccountId: null, description: 'mua hang' },
            { id: 'C2', date: new Date('2026-07-06T10:00:00+07:00'), amount: 9_000_000, vatAmount: 0, supplierName: 'NCC B', invoiceNo: '', status: 'active', bankAccountId: null, description: 'chi vat khong hoa don' },
        ],
    }), KY)
    ok('bắt khoản 8 triệu trả tiền mặt có hoá đơn', chiTienMat.chiTienMatLon.danhSach.length === 1, chiTienMat.chiTienMatLon.danhSach.map(c => c.id))
    ok('… tính đúng thuế GTGT bị mất', chiTienMat.chiTienMatLon.tongVatMat === 640_000, chiTienMat.chiTienMatLon.tongVatMat)
    ok('KHÔNG cảnh báo khoản không có hoá đơn (vốn đã không khấu trừ)',
        !chiTienMat.chiTienMatLon.danhSach.some(c => c.id === 'C2'))
    const rChi = chiTienMat.ruiRo.find(r => r.ma === 'chi-tien-mat-vuot-nguong')
    ok('… dẫn đúng luật GTGT 48/2024', !!rChi && /48\/2024/.test(rChi.canCu), rChi?.canCu)
    ok('… và nói rõ phần mềm SUY RA từ việc phiếu chi không gắn tài khoản',
        chiTienMat.ghiChu.some(g => /gắn tài khoản/.test(g)), chiTienMat.ghiChu)

    console.log('\n▶ Hoá đơn phát hành HỎNG — phải nói ra, không được im lặng bỏ qua\n')

    /* Tờ ERROR bị loại khỏi phần "đã xuất" là đúng (chưa có số, chưa gửi cơ quan
     * thuế), nhưng loại IM LẶNG thì cửa hàng thấy tỷ lệ phủ tụt mà không hiểu vì
     * sao rồi đi tìm nhầm chỗ. Thực tế 14/08/2026: một cửa hàng có 115 tờ hỏng,
     * trong đó 66 tờ THẬT RA đã phát hành thành công. */
    const coLoi = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 10_000_000)],
        invoices: [
            hd('001', 6_000_000, { transactionId: 'T1' }),
            hd('', 3_000_000, { status: 'ERROR' }),
            hd('', 1_000_000, { status: 'ERROR' }),
        ],
    }), KY)
    ok('đếm riêng số tờ hỏng', coLoi.hoaDon.soLoi === 2, coLoi.hoaDon.soLoi)
    ok('… và tổng tiền của chúng', coLoi.hoaDon.tienLoi === 4_000_000, coLoi.hoaDon.tienLoi)
    ok('KHÔNG cộng tờ hỏng vào phần đã xuất', coLoi.hoaDon.tongCoThue === 6_000_000, coLoi.hoaDon.tongCoThue)
    const rLoi = coLoi.ruiRo.find(r => r.ma === 'hoa-don-phat-hanh-loi')
    ok('có dựng cảnh báo riêng cho tờ hỏng', !!rLoi)
    ok('… nói rõ tỷ lệ phủ đang THẤP HƠN thực tế',
        coLoi.ghiChu.some(g => /THẤP HƠN thực tế/.test(g)), coLoi.ghiChu)
    ok('… và chỉ đúng cách xử lý tờ trùng khoá (ghi bù, không xuất lại)',
        !!rLoi && /ghi bù/.test(rLoi.canLam), rLoi?.canLam)
    ok('tờ hỏng KHÔNG bị gộp chung vào "chưa xuất hoá đơn" — hai việc chữa khác nhau',
        coLoi.ruiRo.filter(r => r.ma === 'hoa-don-phat-hanh-loi').length === 1)

    const sachKhongLoi = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000)],
        invoices: [hd('001', 1_000_000, { transactionId: 'T1' })],
    }), KY)
    ok('không có tờ hỏng → KHÔNG dựng cảnh báo thừa',
        !sachKhongLoi.ruiRo.some(r => r.ma === 'hoa-don-phat-hanh-loi') && sachKhongLoi.hoaDon.soLoi === 0)

    console.log('\n▶ Đọc hỏng bảng — KHÔNG được quy thành "cửa hàng không có"\n')

    const hongHd = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 100_000_000)],
        invoices: [hd('001', 100_000_000, { transactionId: 'T1' })],
    }, { eInvoice: true }), KY)
    ok('đọc hỏng bảng hoá đơn → không sập', !!hongHd.ky)
    ok('… ghi vào mục thiếu', hongHd.thieu.some(t => /eInvoice/.test(t)), hongHd.thieu)
    ok('… KHÔNG tố "còn 100 triệu chưa xuất hoá đơn"',
        !hongHd.ruiRo.some(r => r.ma === 'chua-xuat-hoa-don'), hongHd.ruiRo.map(r => r.ma))
    ok('… và ghi chú cảnh báo số đang để trống, không phải bằng 0',
        hongHd.ghiChu.some(g => /KHÔNG được hiểu là bằng không/.test(g)), hongHd.ghiChu)

    console.log('\n▶ Đơn sàn đẩy về quầy — không được đếm hai lần\n')

    /* Đơn sàn đồng bộ về sinh phiếu bán mang mã 'ONLINE-<mã đơn>' — đó là sợi
     * dây nối đích danh giữa hai nguồn. */
    const trungDon = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 5_000_000, '2026-07-10', { channel: 'online', receiptNumber: 'ONLINE-SPX1' })],
        onlineOrders: [{ id: 'O1', orderNumber: 'SPX1', total: 5_000_000, createdAt: new Date('2026-07-10T10:00:00+07:00'), status: 'delivered', platform: 'shopee' }],
    }), KY)
    ok('doanh thu sổ chỉ đếm một lần', trungDon.soSach.tong === 5_000_000, trungDon.soSach)
    ok('… và nói rõ đã gộp về một lần', trungDon.ghiChu.some(g => /MỘT lần/.test(g)), trungDon.ghiChu)

    /* CA GÂY SỰ CỐ THẬT (KENGISTORE, tháng 7/2026).
     *
     * Phiếu bán mang kênh 'online' nhưng đơn sàn tương ứng KHÔNG nằm trong tập
     * đang đếm (khác trạng thái, hoặc ngày tạo ngoài kỳ). Bản cũ trừ thẳng mọi
     * phiếu kênh 'online' nên 5 tỷ doanh thu biến mất, rồi kết luận NGƯỢC hoàn
     * toàn: báo "hoá đơn vượt sổ" trong khi thật ra còn cả đống doanh thu chưa
     * xuất hoá đơn. Doanh thu không được phép rơi mất chỉ vì gắn cờ kênh. */
    const sanKhongKhop = await doiChieuBaChieu(fakePrisma({
        transactions: [
            gd(1, 3_000_000_000, '2026-07-10', { channel: 'online', receiptNumber: 'ONLINE-A1' }),
            gd(2, 2_000_000_000, '2026-07-11', { channel: 'online', receiptNumber: 'ONLINE-A2' }),
        ],
        // Đơn sàn ở trạng thái không được đếm → không nối được với phiếu nào
        onlineOrders: [{ id: 'O9', orderNumber: 'B9', total: 1_000, createdAt: new Date('2026-07-10T10:00:00+07:00'), status: 'shipping', platform: 'shopee' }],
        invoices: [hd('001', 700_000_000, { transactionId: 'T1' })],
    }), KY)
    ok('phiếu kênh online không nối được đơn sàn → VẪN tính đủ vào sổ',
        sanKhongKhop.soSach.tong === 5_000_000_000, sanKhongKhop.soSach)
    ok('… nên kết luận đúng chiều: còn doanh thu CHƯA xuất hoá đơn',
        sanKhongKhop.lech.chuaXuatHoaDon === 4_300_000_000 && sanKhongKhop.lech.hoaDonVuotSo === 0,
        sanKhongKhop.lech)
    ok('… và KHÔNG tố ngược "hoá đơn vượt sổ"',
        !sanKhongKhop.ruiRo.some(r => r.ma === 'hoa-don-vuot-so'), sanKhongKhop.ruiRo.map(r => r.ma))

    /* Bảng lệch theo ngày phải đếm CÙNG một tập với tổng — hai chỗ đếm khác nhau
     * thì người dùng không biết tin con số nào. */
    const tongTheoNgay = sanKhongKhop.theoNgay.reduce((s, n) => s + n.soSach, 0)
    ok('bảng theo ngày cộng lại đúng bằng tổng sổ',
        tongTheoNgay === sanKhongKhop.soSach.tong, [tongTheoNgay, sanKhongKhop.soSach.tong])

    console.log('\n▶ Chưa dùng hoá đơn điện tử — cảnh báo về DỮ LIỆU, không phải kết tội\n')

    const khongHd = await doiChieuBaChieu(fakePrisma({ transactions: [gd(1, 20_000_000)] }), KY)
    const rKhong = khongHd.ruiRo.find(r => r.ma === 'khong-co-hoa-don-nao')
    ok('có nhắc nhở', !!rKhong)
    ok('… nói rõ đây là cảnh báo về dữ liệu', !!rKhong && /DỮ LIỆU/.test(rKhong.vaSao), rKhong?.vaSao)
    ok('… KHÔNG đồng thời tố "chưa xuất hoá đơn" bằng số rỗng',
        !khongHd.ruiRo.some(r => r.ma === 'chua-xuat-hoa-don'), khongHd.ruiRo.map(r => r.ma))

    console.log('\n▶ Lệch theo ngày — để truy về đúng ngày\n')

    const theoNgay = await doiChieuBaChieu(fakePrisma({
        transactions: [gd(1, 1_000_000, '2026-07-05'), gd(2, 2_000_000, '2026-07-06')],
        invoices: [hd('001', 1_000_000, { invoiceDate: '2026-07-05', transactionId: 'T1' })],
    }), KY)
    ok('có bảng lệch theo ngày', theoNgay.theoNgay.length === 2)
    ok('ngày 06 lệch đúng 2 triệu',
        theoNgay.theoNgay.find(n => n.ngay === '2026-07-06')?.lech === 2_000_000,
        theoNgay.theoNgay)
    ok('ngày 05 không lệch', theoNgay.theoNgay.find(n => n.ngay === '2026-07-05')?.lech === 0)

    console.log('\n▶ Cắt kỳ theo NGÀY BÁN — so cùng một thước đo với hoá đơn\n')
    /* Vế hoá đơn cắt theo `invoiceDate` (ngày nghiệp vụ thật). Vế sổ mà cắt theo
     * `createdAt` là so hai thước đo khác nhau. Với cửa hàng nhập lịch sử từ
     * phần mềm cũ, lệch không phải vài phần trăm mà là toàn bộ. */
    {
        // Bán tháng 7, nhưng mãi tháng 8 mới nhập vào phần mềm → vẫn thuộc kỳ 7
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 100_000_000, '2026-08-20', {
                transactionDate: new Date('2026-07-10T10:00:00+07:00'),
            })],
            invoices: [hd('A1', 100_000_000, { transactionId: 'T1' })],
        }), KY)
        ok('đơn bán tháng 7 nhập sổ tháng 8 vẫn được tính vào kỳ tháng 7',
            r.soSach.tong === 100_000_000, r.soSach)
        ok('… nên không sinh lệch ảo với hoá đơn cùng kỳ',
            Math.abs(r.lech.chuaXuatHoaDon) < 1000 && Math.abs(r.lech.hoaDonVuotSo) < 1000, r.lech)
    }
    {
        // Ngược lại: nhập sổ trong tháng 7 nhưng ngày bán là tháng 6 → KHÔNG thuộc kỳ 7
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(2, 80_000_000, '2026-07-05', {
                transactionDate: new Date('2026-06-15T10:00:00+07:00'),
            })],
            invoices: [],
        }), KY)
        ok('đơn bán tháng 6 nhập sổ tháng 7 KHÔNG bị tính vào kỳ tháng 7',
            r.soSach.tong === 0, r.soSach)
    }
    {
        // Cửa hàng bán tại chỗ (transactionDate trống) giữ nguyên hành vi cũ
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(3, 50_000_000, '2026-07-12')],
            invoices: [],
        }), KY)
        ok('không có ngày bán riêng thì vẫn dùng ngày ghi sổ như cũ',
            r.soSach.tong === 50_000_000, r.soSach)
    }
    {
        // Bảng theo ngày phải xếp đơn vào NGÀY BÁN, không phải ngày nhập sổ
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(4, 60_000_000, '2026-08-20', {
                transactionDate: new Date('2026-07-03T10:00:00+07:00'),
            })],
            invoices: [hd('A2', 60_000_000, { invoiceDate: '2026-07-03', transactionId: 'T4' })],
        }), KY)
        const n3 = r.theoNgay.find(n => n.ngay === '2026-07-03')
        ok('bảng theo ngày xếp đơn vào đúng ngày bán', !!n3 && n3.soSach === 60_000_000, r.theoNgay)
        ok('… và khớp hoá đơn cùng ngày, không lệch', !!n3 && n3.lech === 0, n3)
    }

    console.log('\n▶ Kỳ nằm trước tờ hoá đơn điện tử đầu tiên\n')
    /* Sửa cắt kỳ theo ngày bán làm lộ ra hệ quả: cửa hàng chuyển phần mềm giữa
     * chừng có doanh thu ở các kỳ cũ mà không có tờ hoá đơn nào trong hệ thống —
     * hồi đó họ phát hành qua chỗ khác. Nếu không chặn, chính bản sửa lại đẻ ra
     * cáo buộc mới. Đo thật: KENGISTORE có hoá đơn sớm nhất tháng 7/2026 trong
     * khi bán từ 21/03 — riêng tháng 3–6 sẽ thành hơn 4 tỷ "chưa xuất hoá đơn". */
    {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(9, 200_000_000, '2026-07-10')],
            // Hoá đơn sớm nhất nằm ở tháng 9, tức SAU kỳ đang soát (tháng 7)
            invoices: [hd('Z1', 5_000_000, { invoiceDate: '2026-09-02' })],
        }), KY)
        const cu = r.ruiRo.find(x => x.ma === 'chua-xuat-hoa-don')
        const moi = r.ruiRo.find(x => x.ma === 'chua-co-lich-su-hoa-don')
        ok('kỳ trước tờ hoá đơn đầu tiên → KHÔNG kết luận "chưa xuất hoá đơn"', !cu, cu?.tieuDe)
        ok('… mà nói đúng việc: chưa có lịch sử hoá đơn, mức vừa',
            !!moi && moi.muc === 'vua', moi?.muc)
        ok('… nêu ngày tờ hoá đơn sớm nhất để đối chiếu được',
            !!moi && /2026-09-02/.test(moi.vaSao), moi?.vaSao?.slice(0, 120))
        ok('… nói rõ rất có thể đã phát hành qua hệ thống khác',
            !!moi && /hệ thống khác/.test(moi.vaSao))
        ok('… KHÔNG gắn số truy thu cho việc chưa biết',
            !!moi && moi.uocTruyThu === undefined, moi?.uocTruyThu)
    }
    {
        /* Hoá đơn DRAFT/ERROR chưa có số và chưa gửi cơ quan thuế nên KHÔNG
         * chứng minh được cửa hàng đã bắt đầu phát hành. Đo thật trên
         * KENGISTORE: 4 tờ đầu (27–28/07) đều ERROR, phát hành thật từ 29/07. */
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(11, 200_000_000, '2026-07-10')],
            invoices: [
                hd('E1', 110_000, { invoiceDate: '2026-07-05', status: 'ERROR' }),
                hd('Z3', 5_000_000, { invoiceDate: '2026-09-02' }),
            ],
        }), KY)
        ok('tờ ERROR không được coi là mốc bắt đầu phát hành',
            !r.ruiRo.some(x => x.ma === 'chua-xuat-hoa-don')
            && r.ruiRo.some(x => x.ma === 'chua-co-lich-su-hoa-don'),
            r.ruiRo.map(x => x.ma))
    }
    {
        // Kỳ NẰM SAU tờ hoá đơn đầu tiên thì vẫn kết luận như cũ — không nới nhầm
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(10, 200_000_000, '2026-07-10')],
            invoices: [hd('Z2', 5_000_000, { invoiceDate: '2026-07-02' })],
        }), KY)
        ok('kỳ đã có lịch sử hoá đơn thì vẫn kêu "chưa xuất hoá đơn"',
            r.ruiRo.some(x => x.ma === 'chua-xuat-hoa-don'), r.ruiRo.map(x => x.ma))
        ok('… và không kèm cảnh báo "chưa có lịch sử hoá đơn"',
            !r.ruiRo.some(x => x.ma === 'chua-co-lich-su-hoa-don'))
    }

    /* Đơn Shopee MII: hoá đơn lập cho người mua cuối (giá họ trả), phiếu trong sổ ghi tiền S-Retail trả ⇒ hoá đơn luôn cao hơn sổ. */
    console.log('\n▶ Đơn Shopee MII — hoá đơn ghi giá người mua trả, sổ ghi tiền S-Retail trả\n')
    const mii = (n: number, tien: number, them: any = {}) => gd(n, tien, '2026-07-10', { receiptNumber: 'ONLINE-MII-TEST' + n, channel: 'online', ...them })
    {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 1_000_000), mii(2, 600_000)],
            invoices: [hd('M1', 1_000_000, { transactionId: 'T1' }), hd('M2', 900_000, { transactionId: 'T2' })],
        }), KY)
        ok('MII đã xuất đủ ⇒ không kêu «hoá đơn vượt sổ», lệch 0, tỷ lệ 100%',
            r.lech.hoaDonVuotSo === 0 && r.lech.chuaXuatHoaDon === 0 && r.lech.tyLeXuatHoaDon === 100 && !r.ruiRo.some(x => /hoa-don/.test(x.ma)),
            { lech: r.lech, ruiRo: r.ruiRo.map(x => x.ma) })
        ok('… tổng hoá đơn đã phát hành vẫn là số THẬT trên hoá đơn, phần chênh nêu riêng',
            r.hoaDon.tongCoThue === 1_900_000 && r.hoaDon.chenhMii === 300_000, r.hoaDon)
        ok('… và có câu nói rõ phần chênh 300.000đ', r.ghiChu.some(g => /Shopee MII/.test(g) && g.includes('300.000')), r.ghiChu)
        ok('… bảng theo ngày cũng không báo lệch', r.theoNgay.every(n => n.lech === 0), r.theoNgay)
    }
    {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 400_000), mii(2, 600_000)],
            invoices: [hd('M2', 900_000, { transactionId: 'T2' })],
        }), KY)
        ok('phần chênh MII KHÔNG được lấp mất 400.000đ bán thật chưa có hoá đơn',
            r.lech.chuaXuatHoaDon === 400_000 && r.ruiRo.some(x => x.ma === 'chua-xuat-hoa-don'), { lech: r.lech, ruiRo: r.ruiRo.map(x => x.ma) })
        const cau = r.ruiRo.find(x => x.ma === 'chua-xuat-hoa-don')?.vaSao || ''
        ok('… câu giải thích cộng trừ được: 1.000.000 − 600.000 = 400.000, có nói là theo giá trên sổ',
            cau.includes('1.000.000đ') && cau.includes('600.000đ') && /Shopee MII tính theo giá trên sổ/.test(cau), cau)
    }
    {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 1_000_000), mii(2, 600_000)],
            invoices: [hd('M1', 1_000_000, { transactionId: 'T1' }), hd('M2', 400_000, { transactionId: 'T2' })],
        }), KY)
        ok('hoá đơn MII THẤP hơn phiếu 200.000đ ⇒ vẫn báo thiếu, không san bằng', r.lech.chuaXuatHoaDon === 200_000 && r.hoaDon.chenhMii === 0, r.lech)
    }
    {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 1_000_000), mii(2, 600_000)],
            invoices: [hd('M1', 5_000_000, { transactionId: 'T1' }), hd('M2', 900_000, { transactionId: 'T2' })],
        }), KY)
        ok('phiếu thường có hoá đơn cao hơn 4 triệu ⇒ vẫn kêu «hoá đơn vượt sổ» đúng 4 triệu',
            r.lech.hoaDonVuotSo === 4_000_000 && r.ruiRo.some(x => x.ma === 'hoa-don-vuot-so'), r.lech)
    }
    {
        const r = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 1_000_000), mii(2, 600_000)],
            invoices: [
                hd('M1', 1_000_000, { transactionId: 'T1' }), hd('M2', 900_000, { transactionId: 'T2' }),
                hd('M3', 900_000, { transactionId: 'T2', invoiceType: 'RETURN' }),
                hd('M4', 900_000, { transactionId: 'T2', status: 'CANCELLED' }),
            ],
        }), KY)
        ok('tờ trả lại của đơn MII đi theo giá của tờ bán ⇒ bán rồi trả hết thì phần chênh về 0',
            r.hoaDon.chenhMii === 0 && r.hoaDon.tongCoThue === 1_000_000 && r.lech.chuaXuatHoaDon === 600_000, { hd: r.hoaDon, lech: r.lech })
        const motPhan = await doiChieuBaChieu(fakePrisma({
            transactions: [mii(2, 600_000)],
            invoices: [hd('M2', 900_000, { transactionId: 'T2' }), hd('M3', 450_000, { transactionId: 'T2', invoiceType: 'RETURN' })],
        }), KY)
        ok('… trả một nửa ⇒ phần chênh còn một nửa (150.000đ)', motPhan.hoaDon.chenhMii === 150_000, motPhan.hoaDon)
        const le = await doiChieuBaChieu(fakePrisma({
            transactions: [gd(1, 1_000_000), mii(2, 600_000)],
            invoices: [hd('M1', 1_000_000, { transactionId: 'T1' }), hd('M3', 900_000, { transactionId: 'T2', invoiceType: 'RETURN' })],
        }), KY)
        ok('… tờ bán nằm ở kỳ trước ⇒ tờ trả lại tự tính theo phiếu của nó (−900.000 thành −600.000 trên sổ)', le.hoaDon.chenhMii === -300_000, le.hoaDon)
    }
    {
        const k = { transactions: [gd(1, 1_000_000), mii(2, 0)], invoices: [hd('M1', 1_000_000, { transactionId: 'T1' }), hd('M2', 900_000, { transactionId: 'T2' })] }
        const r = await doiChieuBaChieu(fakePrisma(k), KY)
        ok('phiếu MII 0đ là phiếu hỏng ⇒ không coi là chênh giá, vẫn kêu', r.lech.hoaDonVuotSo === 900_000, r.lech)
        const hongDoc = await doiChieuBaChieu(fakePrisma({ ...k, transactions: [gd(1, 1_000_000), mii(2, 600_000)] }, { 'transaction.mii': true }), KY)
        ok('đọc phiếu MII hỏng ⇒ ghi vào danh sách chưa đọc được (cron tháng sẽ im), không lặng lẽ coi là 0',
            hongDoc.thieu.some(t => t.startsWith('transaction.mii')) && hongDoc.ghiChu.some(g => /chưa đọc được/.test(g)), hongDoc.thieu)
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}

main().catch(e => { console.error(e); process.exit(1) })
