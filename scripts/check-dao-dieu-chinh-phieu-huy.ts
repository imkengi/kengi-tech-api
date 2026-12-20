/**
 * Bộ soát «ĐẢO DOANH THU ĐIỀU CHỈNH CÒN SÓT TRÊN PHIẾU ĐƠN SÀN ĐÃ HUỶ» (20/12/2026) — services/daoDieuChinhPhieuHuy +
 * POST /admin/dao-dieu-chinh-phieu-huy.   npx tsx scripts/check-dao-dieu-chinh-phieu-huy.ts
 *
 * Lệnh này ghi vào SỔ CŨ, nên bộ này canh:
 *  CHỈ ĐẢO ĐÚNG CHỖ SÓT: phiếu còn sống, đã đảo rồi, phiếu không phải đơn sàn ⇒ không nhắc tới; doanh thu gốc chưa đảo, đã giảm bằng phiếu trả,
 *  trong kỳ khoá sổ, tài khoản lạ ⇒ để nguyên kèm lý do.
 *  CON SỐ ĐÃ DUYỆT khác thực tế ⇒ không ghi. Ghi TRỌN hoặc KHÔNG GHI GÌ. Chạy lại không ghi lần hai.
 *  CHỈ THÊM bút toán đảo: bút toán gốc và phiếu giữ nguyên từng chữ. Nguồn nào đọc hỏng ⇒ dừng, không đoán.
 * Kho giả chạy theo `where` + `select` như Prisma, một kết nối (gọi `sp` lúc giao dịch đang mở ⇒ ném). Dữ liệu hoàn toàn giả.
 */
import fs from 'fs'
import path from 'path'
import { daoDieuChinhPhieuHuy, xemDieuChinhPhieuHuy } from '../src/services/daoDieuChinhPhieuHuy'
import { ngayVN } from '../src/lib/vnTime'

let dat = 0, hong = 0
const J = JSON.stringify
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${J(thucTe)?.slice(0, 900)}` : ''}`) }
}

// ─── Kho giả ─────────────────────────────────────────────────────────────────────
type Dong = Record<string, any>
type Bang = { transaction: Dong[]; journalEntry: Dong[]; returnOrder: Dong[]; periodLock: Dong[] }

const hop = (d: Dong, w: Dong = {}): boolean => Object.entries(w).every(([k, v]) => {
    if (!(k in d)) throw new Error(`kho giả: where dùng cột lạ «${k}»`)
    if (v === null || typeof v !== 'object') return d[k] === v
    if ('in' in v) return v.in.includes(d[k])
    if ('startsWith' in v) return String(d[k]).startsWith(v.startsWith)
    throw new Error(`kho giả: điều kiện lạ ${J(v)}`)
})
const chon = (d: Dong, sel?: Dong): Dong => !sel ? { ...d } : Object.fromEntries(Object.keys(sel).map(k => {
    if (!(k in d)) throw new Error(`kho giả: select cột lạ «${k}»`)
    return [k, d[k]]
}))

/** `hongO(bảng, việc)` trả lỗi ⇒ câu đó ném. */
function taoKho(b: Bang, hongO: (bang: string, viec: string) => Error | null = () => null) {
    let dangMo = false
    const khach = (laGD: boolean): any => new Proxy({}, {
        get: (_t, ten: string) => {
            if (ten === '$transaction') {
                return async (f: (tx: any) => Promise<any>) => {
                    const luu = structuredClone(b)
                    dangMo = true
                    try { return await f(khach(true)) } catch (e) { Object.assign(b, luu); throw e } finally { dangMo = false }
                }
            }
            if (!(ten in b)) throw new Error(`kho giả: chạm bảng ngoài danh sách «${ten}»`)
            const viec = (v: string, lam: (o: Dong) => any) => async (o: Dong) => {
                if (dangMo && !laGD) throw new Error(`gọi sp.${ten}.${v} lúc giao dịch đang mở`)
                const e = hongO(ten, v)
                if (e) throw e
                return lam(o)
            }
            const ds = b[ten as keyof Bang]
            return {
                findMany: viec('findMany', o => {
                    const ra = ds.filter(d => hop(d, o.where)).map(d => chon(d, o.select))
                    return o.orderBy?.reference ? ra.sort((x, y) => x.reference < y.reference ? -1 : 1) : ra
                }),
                findFirst: viec('findFirst', o => { const d = ds.find(x => hop(x, o.where)); return d ? chon(d, o.select) : null }),
                createMany: viec('createMany', o => {
                    if (!laGD) throw new Error('ghi ngoài giao dịch')
                    for (const d of o.data) {
                        if (ds.some(x => x.reference === d.reference)) throw Object.assign(new Error('trùng khoá reference'), { code: 'P2002' })
                        ds.push(d)
                    }
                    return { count: o.data.length }
                }),
            }
        },
    })
    return khach(false)
}

// ─── Dữ liệu ─────────────────────────────────────────────────────────────────────
const ma = (m: string) => `TIK-${m}`, phieu = (m: string) => `ONLINE-TIK-${m}`
const but = (khoa: string, no: string, co: string, tien: number, ngay = '2026-08-20'): Dong => ({
    id: `b-${khoa}`, reference: khoa, date: ngay, description: khoa, debitAccount: no, debitAccountName: `Tên ${no}`, creditAccount: co, creditAccountName: `Tên ${co}`,
    amount: tien, referenceType: 'sale', notes: 'ghi chú gốc', branchId: 'cn-1', createdBy: 'ai-do',
})
const dieuChinh = (m: string, tien: number, ngay?: string) => but(`ADJ-SALE-${phieu(m)}`, '131-TIKTOK', '511', tien, ngay)
const goc = (m: string, tien: number) => but(`SALE-${phieu(m)}`, '131-TIKTOK', '511', tien)
const dao = (b: Dong, kieu = 'REV-') => but(`${kieu}${b.reference}`, b.creditAccount, b.debitAccount, b.amount, '2026-09-11')
const tx = (m: string, status: string): Dong => ({ id: `t-${m}`, receiptNumber: phieu(m), status, notes: null })

/** A, B: đã đảo doanh thu gốc. C, D: chưa từng có doanh thu gốc. Còn lại: không được đụng và không được nhắc tới. */
function duLieu(): Bang {
    return {
        transaction: [
            tx('A', 'voided'), tx('B', 'returned'), tx('C', 'voided'), tx('D', 'voided'),
            tx('SONG', 'completed'), tx('REV', 'voided'), tx('VOID', 'voided'), { id: 't-hd', receiptNumber: 'HD000777', status: 'voided', notes: null },
        ],
        journalEntry: [
            dieuChinh('D', 1250), dieuChinh('A', 7000), goc('A', 90000), dao(goc('A', 90000)),
            dieuChinh('B', 3000.4), goc('B', 50000), dao(goc('B', 50000), 'VOID-'), dieuChinh('C', 20000),
            goc('SONG', 70000), dieuChinh('SONG', 999999),
            dieuChinh('REV', 888888), dao(dieuChinh('REV', 888888)), dieuChinh('VOID', 777777), dao(dieuChinh('VOID', 777777), 'VOID-'),
            but('ADJ-SALE-HD000777', '131', '511', 666666), but('ADJ-COGS-ONLINE-TIK-A', '632', '156', 555555),
        ],
        returnOrder: [{ code: 'RTN-TT-D', originalInvoice: 'D' }],   // phiếu trả của D CHƯA vào sổ (không có RET-)
        periodLock: [],
    }
}
const DUNG = { soPhieu: 4, tongTien: 31250 }
const cuoi = (ds: { soPhieu: string }[]) => ds.map(x => x.soPhieu.replace('ONLINE-TIK-', ''))

async function main() {
    console.log('\n▶ Đảo doanh thu điều chỉnh còn sót trên phiếu đơn sàn đã huỷ\n')
    {
        const b = duLieu(), truoc = structuredClone(b), sp = taoKho(b)
        const xem = await xemDieuChinhPhieuHuy(sp)
        ca('1. chạy thử: đúng 4 phiếu đã huỷ còn sót, chia hai nhóm, tổng làm tròn đồng; không ghi gì', J(xem) === J({
            ngayGhi: ngayVN(), ...DUNG,
            daDaoDoanhThuGoc: { soPhieu: 2, soTien: 10000 }, khongCoDoanhThuGoc: { soPhieu: 2, soTien: 21250 },
            phieu: [
                { soPhieu: phieu('A'), ngay: '2026-08-20', soTien: 7000, coDoanhThuGoc: true }, { soPhieu: phieu('B'), ngay: '2026-08-20', soTien: 3000.4, coDoanhThuGoc: true },
                { soPhieu: phieu('C'), ngay: '2026-08-20', soTien: 20000, coDoanhThuGoc: false }, { soPhieu: phieu('D'), ngay: '2026-08-20', soTien: 1250, coDoanhThuGoc: false },
            ],
            boQua: [],
        }) && J(b) === J(truoc), xem)

        for (const [ten, o] of [['số phiếu', { ...DUNG, soPhieu: 3 }], ['số tiền', { ...DUNG, tongTien: 31251 }]] as const) {
            const r: any = await daoDieuChinhPhieuHuy(sp, o)
            ca(`2. ${ten} khác con số đã duyệt ⇒ không ghi, nói con số hiện tại`, /4 phiếu, 31\.250đ/.test(r.loi) && /chưa ghi gì/.test(r.loi) && J(b) === J(truoc), r)
        }

        const r: any = await daoDieuChinhPhieuHuy(sp, DUNG)
        ca('3. ghi đúng con số đã duyệt, trả về cùng danh sách với bản chạy thử', J(r) === J(xem), r)
        const them = b.journalEntry.slice(truoc.journalEntry.length)
        ca('4. mỗi phiếu một bút toán đảo: đổi chỗ Nợ/Có, cùng số tiền, ngày hôm nay giờ VN, giữ loại và chi nhánh', J(them) === J([['A', 7000], ['B', 3000.4], ['C', 20000], ['D', 1250]].map(([m, t]) => ({
            date: ngayVN(), description: `Đảo bút toán: đơn sàn ${ma(String(m))} đã huỷ — phần doanh thu điều chỉnh còn sót trên sổ`,
            debitAccount: '511', debitAccountName: 'Tên 511', creditAccount: '131-TIKTOK', creditAccountName: 'Tên 131-TIKTOK',
            amount: t, reference: `REV-ADJ-SALE-${phieu(String(m))}`, referenceType: 'sale', branchId: 'cn-1', createdBy: null,
        }))), them)
        ca('5. bút toán gốc, phiếu bán, phiếu trả giữ nguyên từng chữ', J({ ...b, journalEntry: b.journalEntry.slice(0, truoc.journalEntry.length) }) === J(truoc))
        const du = (m: string, tk: string) => b.journalEntry.filter(x => x.reference.endsWith(`SALE-${phieu(m)}`)).reduce((s, x) => s + (x.debitAccount === tk ? x.amount : 0) - (x.creditAccount === tk ? x.amount : 0), 0)
        ca('6. sau khi ghi: 511 và phải thu sàn của cả 4 phiếu về 0; phiếu còn sống không đổi',
            ['A', 'B', 'C', 'D'].every(m => Math.abs(du(m, '511')) < 1e-6 && Math.abs(du(m, '131-TIKTOK')) < 1e-6) && du('SONG', '511') === -1069999, ['A', 'B', 'C', 'D', 'SONG'].map(m => du(m, '511')))

        const giua = J(b), lai = await xemDieuChinhPhieuHuy(sp), ghiLai: any = await daoDieuChinhPhieuHuy(sp, DUNG)
        ca('7. chạy lại: không còn phiếu nào; gửi lại đúng lệnh cũ ⇒ không ghi lần hai', lai.soPhieu === 0 && !lai.boQua.length && /0 phiếu/.test(ghiLai.loi) && J(b) === giua, { lai, ghiLai })
    }
    {
        const b = duLieu()
        b.transaction = ['A', 'E', 'H1', 'H2', 'H3', 'L'].map(m => tx(m, 'voided'))
        b.journalEntry = [
            dieuChinh('A', 7000), goc('E', 90000), dieuChinh('E', 100), dieuChinh('H1', 200), dieuChinh('H2', 300), dieuChinh('H3', 400), { ...dieuChinh('L', 500), creditAccount: '711' },
            ...['RTN-TT-1', 'RTN-TT-2', 'TH-3'].map(c => but(`RET-${c}`, '5212', '131-TIKTOK', 1)),
        ]
        b.returnOrder = [{ code: 'RTN-TT-1', originalInvoice: 'H1' }, { code: 'RTN-TT-2', originalInvoice: ma('H2') }, { code: 'TH-3', originalInvoice: phieu('H3') }]
        const r = await xemDieuChinhPhieuHuy(taoKho(b)), ly = Object.fromEntries(r.boQua.map(x => [x.soPhieu.replace('ONLINE-TIK-', ''), x.lyDo]))
        ca('8. để nguyên kèm lý do: doanh thu gốc cũng chưa đảo', J(cuoi(r.phieu)) === J(['A']) && r.tongTien === 7000 && /doanh thu gốc của phiếu cũng chưa đảo/.test(ly.E), r)
        ca('9. … đã giảm bằng bút toán trả hàng RET- (phiếu trả ghi mã trần, mã đơn hay số phiếu đều nhận ra)', ['H1', 'H2', 'H3'].every(m => /RET-/.test(ly[m])), ly)
        ca('10. … bút toán điều chỉnh không ghi vào 511', /711/.test(ly.L) && r.boQua.length === 5 && r.boQua.reduce((s, x) => s + x.soTien, 0) === 1500, r.boQua)
    }
    {
        const b = duLieu()
        b.journalEntry.find(x => x.reference === `ADJ-SALE-${phieu('A')}`)!.date = '2026-09-06'
        b.journalEntry.find(x => x.reference === `ADJ-SALE-${phieu('B')}`)!.date = '2026-08-31'
        b.journalEntry.find(x => x.reference === `ADJ-SALE-${phieu('C')}`)!.date = 'Wed Aug 26'
        const moKhoa = await xemDieuChinhPhieuHuy(taoKho(b))
        b.periodLock = [{ isActive: true, lockDate: '2026-08-31' }]
        const sp = taoKho(b), r = await xemDieuChinhPhieuHuy(sp)
        ca('11. kỳ đã khoá sổ ⇒ để nguyên và báo; chỉ phiếu sau ngày khoá được đảo', moKhoa.soPhieu === 4 && J(cuoi(r.phieu)) === J(['A']) && J(cuoi(r.boQua)) === J(['B', 'C', 'D']) && r.boQua.every(x => /kỳ đã khoá sổ \(tới 2026-08-31\)/.test(x.lyDo)), r)
        const ghi: any = await daoDieuChinhPhieuHuy(sp, DUNG), truoc = b.journalEntry.length
        ca('12. khoá sổ sau lúc chủ shop gật ⇒ con số đổi ⇒ không ghi', /1 phiếu, 7\.000đ/.test(ghi.loi) && b.journalEntry.length === truoc, ghi)
    }
    for (const [ten, hongO] of [
        ['khoá sổ', (t: string) => t === 'periodLock'], ['bút toán', (t: string) => t === 'journalEntry'], ['phiếu bán', (t: string) => t === 'transaction'], ['phiếu trả', (t: string) => t === 'returnOrder'],
    ] as [string, (t: string) => boolean][]) {
        const b = duLieu(), truoc = J(b), sp = taoKho(b, t => hongO(t) ? new Error('mất kết nối') : null)
        const nem = [await xemDieuChinhPhieuHuy(sp).then(() => '', e => String(e.message)), await daoDieuChinhPhieuHuy(sp, DUNG).then(() => '', e => String(e.message))]
        ca(`13. không đọc được ${ten} ⇒ dừng cả bản chạy thử lẫn lượt ghi, không ghi gì`, nem.every(m => /mất kết nối/.test(m)) && J(b) === truoc, nem)
    }
    {
        const b = duLieu(), truoc = J(b)
        const r: any = await daoDieuChinhPhieuHuy(taoKho(b, (t, v) => v === 'createMany' ? Object.assign(new Error('trùng'), { code: 'P2002' }) : null), DUNG)
        ca('14. đường khác vừa đảo một phiếu trong danh sách ⇒ không ghi phiếu nào, bảo chạy thử lại', /chạy thử lại/.test(r.loi) && J(b) === truoc, r)
        const dut = await daoDieuChinhPhieuHuy(taoKho(b, (t, v) => v === 'createMany' ? new Error('đứt giữa chừng') : null), DUNG).then(() => '', e => String(e.message))
        ca('15. đứt kết nối lúc ghi ⇒ báo lỗi, sổ như cũ', /đứt giữa chừng/.test(dut) && J(b) === truoc, dut)
    }
    {
        const ad = fs.readFileSync(path.join(__dirname, '..', 'src/routes/admin.ts'), 'utf8').replace(/\r\n/g, '\n')
        const dau = ad.indexOf("router.post('/dao-dieu-chinh-phieu-huy'"), doan = ad.slice(dau, ad.indexOf('\nrouter.', dau + 10))
        const xem = doan.indexOf("if (b.apply !== true) { res.json({ success: true, cheDo: 'CHẠY THỬ', data: await D.xemDieuChinhPhieuHuy(sp) }); return }")
        const chan = doan.indexOf('!Number.isSafeInteger(b.soPhieu) || b.soPhieu < 1 || !Number.isSafeInteger(b.tongTien)'), ghi = doan.indexOf('D.daoDieuChinhPhieuHuy(')
        ca('16. đường gọi: mặc định chạy thử; ghi phải kèm soPhieu + tongTien; lệch ⇒ 409', dau > 0 && xem > 0 && chan > xem && ghi > chan && /if \('loi' in kq\) \{ res\.status\(409\)/.test(doan.slice(ghi)), { dau, xem, chan, ghi })
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
