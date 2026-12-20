/**
 * Bộ soát SỬA GIÁ ĐƠN TIKTOK CŨ (lib/suaGiaSanTikTok, POST /admin/sua-gia-san-tiktok) — phần ghi sổ.
 *   npx tsx scripts/check-sua-gia-san-tiktok.ts
 *
 * Bút toán điều chỉnh ADJ-SALE- chỉ có nghĩa khi doanh thu gốc SALE- đang nằm trên sổ. Trước 20/12/2026 lượt sửa giá không hỏi điều đó nên để lại
 * doanh thu điều chỉnh đứng một mình: trên phiếu đã huỷ, và trên phiếu chưa lên sổ (ghi bù về sau là tính phần chênh hai lần).
 * Kho giả trả ĐÚNG cột được `select` (quên đọc `status` là bộ này đỏ). Dữ liệu hoàn toàn giả. Không CSDL, không mạng.
 */
import { suaGiaSanTikTok } from '../src/lib/suaGiaSanTikTok'

let dat = 0, hong = 0
const J = JSON.stringify
const ca = (ten: string, dk: boolean, thucTe?: unknown) => {
    if (dk) { dat++; console.log(`  ✓ ${ten}`) }
    else { hong++; console.log(`  ✗ ${ten}${thucTe !== undefined ? ` — thực tế: ${J(thucTe)?.slice(0, 900)}` : ''}`) }
}

type Dong = Record<string, any>
const hop = (d: Dong, w: Dong = {}): boolean => Object.entries(w).every(([k, v]) => {
    if (v === null || typeof v !== 'object') return (d[k] ?? null) === v
    if ('in' in v) return v.in.includes(d[k])
    if ('notIn' in v) return !v.notIn.includes(d[k])
    throw new Error(`kho giả: điều kiện lạ ${J(v)}`)
})
const chon = (d: Dong, sel?: Dong): Dong => !sel ? structuredClone(d) : Object.fromEntries(Object.entries(sel).map(([k, s]) => {
    if (!(k in d)) throw new Error(`kho giả: select cột lạ «${k}»`)
    return [k, s === true ? d[k] : d[k].map((x: Dong) => chon(x, s.select))]
}))

const phieuSo = (m: string) => `ONLINE-TIK-${m}`
const but = (khoa: string, tien: number, ngay = '2026-08-20'): Dong =>
    ({ reference: khoa, date: ngay, debitAccount: '131-TIKTOK', creditAccount: '511', amount: tien })

/** Mỗi đơn: đang lưu 100.000đ (2 cái × 50.000đ), sàn trả giá trước giảm giá sàn là 120.000đ ⇒ phần ghi thiếu 20.000đ. */
function taoKho(ds: { ma: string; phieu?: string | null; so?: Dong[] }[], docSoHong = false) {
    const ghi: string[] = []
    const b: Record<string, Dong[]> = {
        onlineOrder: ds.map(({ ma }) => ({
            id: `d-${ma}`, channelId: 'g1', giaSanSuaLuc: null, status: 'COMPLETED', orderNumber: `TIK-${ma}`, externalOrderId: ma, createdAt: ma,
            subtotal: 100000, total: 100000, discount: 0, shippingFee: 0, platformFee: 0, netRevenue: 0,
            items: [{ id: `dd-${ma}`, externalItemId: `x-${ma}`, sku: 'VIT', quantity: 2, unitPrice: 50000, discount: 0, lineTotal: 100000 }],
        })),
        transaction: ds.filter(d => d.phieu !== null).map(({ ma, phieu }) => ({
            id: `t-${ma}`, receiptNumber: phieuSo(ma), status: phieu ?? 'completed', subtotal: 100000, total: 100000, amountReceived: 100000, branchId: null,
            createdAt: new Date('2026-08-20T03:00:00Z'), transactionDate: new Date('2026-08-20T03:00:00Z'),
            items: [{ id: `td-${ma}`, lineTotal: 100000, quantity: 2 }], payments: [{ id: `tt-${ma}`, amount: 100000 }],
        })),
        journalEntry: ds.flatMap(d => d.so ?? []),
        syncLog: [],
    }
    const tim = (bang: string, id: string) => {
        const con = bang === 'onlineOrderItem' ? b.onlineOrder!.flatMap(o => o.items) : bang === 'transactionItem' ? b.transaction!.flatMap(t => t.items) : bang === 'payment' ? b.transaction!.flatMap(t => t.payments) : b[bang]!
        return con.find((x: Dong) => x.id === id)!
    }
    const sp: any = new Proxy({}, {
        get: (_t, bang: string) => ({
            count: async (o: Dong) => bang === 'eInvoice' ? 0 : b[bang]!.filter(d => hop(d, o.where)).length,
            findMany: async (o: Dong) => {
                if (bang === 'journalEntry' && docSoHong) throw new Error('mất kết nối')
                return b[bang]!.filter(d => hop(d, o.where)).slice(o.skip ?? 0, (o.skip ?? 0) + (o.take ?? 1e9)).map(d => chon(d, o.select))
            },
            findFirst: async (o: Dong) => { if (bang === 'periodLock') return null; const d = b[bang]!.find(x => hop(x, o.where)); return d ? chon(d, o.select) : null },
            update: async (o: Dong) => { ghi.push(`${bang}.update`); return Object.assign(tim(bang, o.where.id), o.data) },
            create: async (o: Dong) => {
                ghi.push(`${bang}.create`)
                if (o.data.reference && b[bang]!.some(d => d.reference === o.data.reference)) throw Object.assign(new Error('trùng khoá'), { code: 'P2002' })
                b[bang]!.push(o.data); return o.data
            },
        }),
    })
    const san = { getOrderDetail: async (ma: string) => ({ subtotal: 120000, items: [{ externalItemId: `x-${ma}`, sku: 'VIT', quantity: 2, unitPrice: 60000, discount: 0, lineTotal: 120000 }] }) }
    const chay = (apply: boolean, ghiSo = true) =>
        suaGiaSanTikTok(sp, san, { take: 50, apply, keCaHoaDon: false, ghiSo, boQua: 0, channelId: 'g1', hanChot: Date.now() + 60_000 })
    return { b, ghi, chay, dieuChinh: () => b.journalEntry!.filter(j => String(j.reference).startsWith('ADJ-')) }
}
const SALE = (m: string) => but(`SALE-${phieuSo(m)}`, 100000, '2026-08-19')
/** Doanh thu 511 của một phiếu trên sổ. */
const dt511 = (ds: Dong[], m: string) => ds.filter(j => String(j.reference).endsWith(phieuSo(m))).reduce((s, j) => s + (j.creditAccount === '511' ? j.amount : 0) - (j.debitAccount === '511' ? j.amount : 0), 0)

async function main() {
    console.log('\n▶ Sửa giá đơn TikTok cũ — chỉ điều chỉnh doanh thu đang có trên sổ\n')
    {
        const k = taoKho([{ ma: 'A', so: [SALE('A')] }]), r = await k.chay(true), j = k.dieuChinh()[0]
        ca('1. phiếu đã lên sổ ⇒ một ADJ-SALE- đúng phần ghi thiếu, cùng ngày bút toán gốc; doanh thu trên sổ = doanh thu trên phiếu',
            r.daGhiButToan === 1 && r.chuaLenSo === 0 && j?.reference === `ADJ-SALE-${phieuSo('A')}` && j?.amount === 20000 && j?.date === '2026-08-19' && k.b.transaction![0]!.subtotal === 120000 && dt511(k.b.journalEntry!, 'A') === 120000, { r, j })
        const giua = J(k.b.journalEntry), lai = await k.chay(true)
        ca('2. chạy lại ⇒ không xét lại đơn cũ, không ghi thêm', lai.quet === 0 && J(k.b.journalEntry) === giua, lai)
    }
    {
        const k = taoKho([{ ma: 'B' }]), r = await k.chay(true)
        ca('3. phiếu CHƯA lên sổ ⇒ sửa chứng từ nhưng không ghi bút toán điều chỉnh, đếm riêng', r.suaDuoc === 1 && r.chuaLenSo === 1 && r.daGhiButToan === 0 && !k.dieuChinh().length && k.b.transaction![0]!.subtotal === 120000, r)
        k.b.journalEntry!.push(but(`SALE-${phieuSo('B')}`, k.b.transaction![0]!.subtotal))   // ghi bù về sau lấy subtotal trên phiếu (autoJournal)
        ca('4. … ghi bù về sau ra đúng doanh thu trên phiếu, không tính phần chênh hai lần', dt511(k.b.journalEntry!, 'B') === 120000, dt511(k.b.journalEntry!, 'B'))
    }
    for (const phieu of ['voided', 'returned']) {
        const k = taoKho([{ ma: 'C', phieu }]), truoc = J([k.b.transaction, k.b.journalEntry]), r = await k.chay(true)
        ca(`5. phiếu bán ${phieu} mà đơn vẫn COMPLETED (khách trả hàng sau khi đơn hoàn tất) ⇒ không đụng phiếu, không đụng sổ, chỉ đánh dấu đã xét`,
            r.phieuDaHuy === 1 && r.suaDuoc === 0 && J([k.b.transaction, k.b.journalEntry]) === truoc && k.b.onlineOrder![0]!.giaSanSuaLuc instanceof Date && k.b.onlineOrder![0]!.subtotal === 100000, r)
    }
    for (const kieu of ['REV-', 'VOID-']) {
        const k = taoKho([{ ma: 'D', so: [SALE('D'), { ...SALE('D'), reference: `${kieu}SALE-${phieuSo('D')}`, debitAccount: '511', creditAccount: '131-TIKTOK' }] }]), r = await k.chay(true)
        ca(`6. doanh thu gốc đã bị đảo (${kieu}) ⇒ không ghi thêm doanh thu`, r.daGhiButToan === 0 && r.chuaLenSo === 1 && dt511(k.b.journalEntry!, 'D') === 0, r)
    }
    {
        const k = taoKho([{ ma: 'E', so: [SALE('E')] }], true), truoc = J(k.b), r = await k.chay(true)
        ca('7. không đọc được sổ ⇒ chưa sửa gì, báo lỗi, đơn còn nguyên cho lượt sau', r.loiGhi === 1 && /không đọc được sổ/.test(r.loiMau[0] || '') && r.suaDuoc === 0 && r.conCho === 1 && J(k.b) === truoc && !k.ghi.length, r)
    }
    {
        const k = taoKho([{ ma: 'A', so: [SALE('A')] }, { ma: 'B' }, { ma: 'C', phieu: 'voided' }, { ma: 'G', phieu: null }]), r = await k.chay(false)
        ca('8. chạy thử: đếm đủ từng loại, không ghi gì', J([r.quet, r.suaDuoc, r.chuaLenSo, r.phieuDaHuy, r.coPhieuBan, r.conCho]) === J([4, 3, 1, 1, 2, 4]) && !k.ghi.length, r)
    }
    {
        const k = taoKho([{ ma: 'A', so: [SALE('A')] }]), r = await k.chay(true, false)
        ca('9. ghiSo = 0 ⇒ chỉ sửa chứng từ', r.suaDuoc === 1 && r.chuaLenSo === 0 && !k.dieuChinh().length && k.b.transaction![0]!.subtotal === 120000, r)
    }

    console.log(`\n${dat}/${dat + hong} ca đạt`)
    if (hong) process.exit(1)
}
main().catch(e => { console.error(e); process.exit(1) })
