/**
 * Mảnh SQL lọc chi nhánh cho báo cáo (06/12/2026) — tách riêng để lib/queries, lib/phiSanGiuLai… dùng được mà không kéo
 * express / middleware vào. Luật phạm vi ở lib/phamViBaoCao.
 */

/** id chi nhánh chính của cửa hàng — dòng không gắn chi nhánh tính cho nó. Truy vấn con KHÔNG phụ thuộc dòng ngoài (chạy 1 lần). */
export const SQL_ID_CHI_NHANH_CHINH = `(SELECT b.id FROM "Branch" b WHERE b."isMainBranch" = true ORDER BY b."createdAt" ASC LIMIT 1)`

/**
 * Câu SQL lọc chi nhánh: tham số `thamSo` NULL = cả cửa hàng; = id chi nhánh ⇒ dòng của chi nhánh đó, dòng KHÔNG gắn chi
 * nhánh tính cho chi nhánh CHÍNH (đơn sàn, KiotViet, dữ liệu trước khi mở chi nhánh). Chi nhánh phụ ⇒ y hệt `"branchId" = $n`
 * cũ (dòng null đổi thành id chi nhánh chính ≠ id phụ).
 */
export function sqlChiNhanh(cot: string, thamSo: string): string {
    return `(${thamSo}::text IS NULL OR COALESCE(${cot}, ${SQL_ID_CHI_NHANH_CHINH}) = ${thamSo})`
}

/**
 * TỒN HIỆN TẠI CỦA MỘT CHI NHÁNH theo từng mã, cùng định nghĩa lib/daChiNhanh (thẻ kho, tồn đẩy lên sàn):
 *   - chi nhánh chính: Product.stock − hàng DƯƠNG đang ở kho bán được (type 'main') của các chi nhánh phụ — trừ thay vì đọc
 *     thẳng kho chi nhánh chính vì dữ liệu cũ có mã chưa từng có dòng kho (xem tonOChiNhanhPhu);
 *   - chi nhánh phụ: hàng ở kho bán được của nó.
 * Trả `noi` (LEFT JOIN, gắn ngay sau FROM "Product" <p>) và `ton` (biểu thức số). Không chọn chi nhánh ⇒ Product.stock, không
 * nối gì. `thamSo` là chỗ giữ id chi nhánh trong câu ($n), người gọi tự truyền giá trị.
 * Kiểm: scripts/check-pham-vi-bao-cao.ts.
 */
export function sqlTonChiNhanh(pv: { id: string | null; laChinh: boolean }, thamSo: string, p = 'p'): { noi: string; ton: string } {
    if (!pv.id) return { noi: '', ton: `${p}.stock` }
    if (pv.laChinh) {
        return {
            noi: `LEFT JOIN (
                    SELECT ws."productId", SUM(ws.quantity) AS qty
                    FROM "WarehouseStock" ws JOIN "Warehouse" w ON w.id = ws."warehouseId"
                    WHERE ws.quantity > 0 AND w.type = 'main' AND w."branchId" IS NOT NULL AND w."branchId" <> ${thamSo}
                    GROUP BY ws."productId"
                ) tcn ON tcn."productId" = ${p}.id`,
            ton: `(${p}.stock - COALESCE(tcn.qty, 0))`,
        }
    }
    return {
        noi: `LEFT JOIN (
                    SELECT ws."productId", SUM(ws.quantity) AS qty
                    FROM "WarehouseStock" ws JOIN "Warehouse" w ON w.id = ws."warehouseId"
                    WHERE w.type = 'main' AND w."branchId" = ${thamSo}
                    GROUP BY ws."productId"
                ) tcn ON tcn."productId" = ${p}.id`,
        ton: `COALESCE(tcn.qty, 0)`,
    }
}
