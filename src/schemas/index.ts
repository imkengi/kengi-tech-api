import { z } from 'zod'
import { SO_PHIEU_MAY } from '../lib/banNgoaiTuyen'
import { MA_LUOT_BAN } from '../lib/luotBan'

// ─── Products ────────────────────────────────────────────────────────────────
export const CreateProductSchema = z.object({
    name: z.string().min(1, 'Tên sản phẩm không được để trống').max(255),
    /* ĐƠN VỊ GHI TRÊN HOÁ ĐƠN (lớp thứ ba của hệ đơn vị: kho / sàn / hoá đơn).
     * ProductForm.tsx:267 CÓ gửi trường này và có ô nhập, nhưng zod thiếu nên nó bị CẮT
     * ⇒ gõ xong không lưu, trả 200 OK. Cùng bệnh với contactName/notes của NCC (21/08). */
    invoiceUnit: z.string().max(50).optional().nullable(),
    sku: z.string().min(1, 'SKU không được để trống').max(100),
    barcode: z.string().max(100).optional().nullable(),
    /* Trần 2.000 cũ chặn (400) Lưu cả form với mã có mô tả dài — mô tả kéo từ sàn / trang Ảnh & mô tả SP
     * (Lazada tới 25.000) — dù người dùng chỉ sửa giá (10/12/2026). Cột là text, không giới hạn. */
    description: z.string().max(50_000).optional().nullable(),
    categoryId: z.string().optional().nullable(),
    brandId: z.string().optional().nullable(),
    supplierId: z.string().optional().nullable(),
    costPrice: z.number().min(0, 'Giá vốn không được âm'),
    sellingPrice: z.number().min(0, 'Giá bán không được âm'),
    wholesalePrice: z.number().min(0).optional().nullable(),
    taxInclusive: z.boolean().optional().default(true),
    vatRate: z.number().optional().nullable(),
    promoPrice: z.number().optional().nullable(),
    promoStart: z.string().optional().nullable(),
    promoEnd: z.string().optional().nullable(),
    stock: z.number().int().min(0).default(0),
    minStock: z.number().int().min(0).optional(),
    maxStock: z.number().int().min(0).optional(),
    baseUnit: z.string().max(50).optional().nullable(),
    unit: z.string().max(50).optional().nullable(),
    trackSerial: z.boolean().optional(),
    weight: z.number().min(0).optional().nullable(),
    productType: z.enum(['goods', 'service']).default('goods'),
    status: z.enum(['active', 'inactive', 'draft']).default('active'),
    tags: z.array(z.string()).optional().default([]),
    images: z.array(z.object({
        id: z.string().optional(),
        url: z.string(),
        isPrimary: z.boolean().optional(),
    })).optional(),
    unitConversions: z.array(z.object({
        id: z.string().optional(),
        fromUnit: z.string(),
        toUnit: z.string(),
        conversionRate: z.number(),
    })).optional(),
}).passthrough()

/* Sửa: `stock` không còn đổi qua PUT /products/:id (routes/products.ts — khác tồn hiện tại ⇒ 409), nên không
 * đòi số nguyên ≥ 0 nữa: form cũ gửi lại nguyên tồn đang ÂM / tồn quy đổi lẻ của mã gộp ⇒ trước đây 400, không
 * lưu được cả việc đổi giá (10/12/2026). */
export const UpdateProductSchema = CreateProductSchema.partial().extend({
    stock: z.number().optional().nullable(),
})

// ─── Transactions ─────────────────────────────────────────────────────────────
export const CreateTransactionSchema = z.object({
    customerId: z.string().optional().nullable(),
    customerName: z.string().max(200).optional().nullable(),
    customerPhone: z.string().max(50).optional().nullable(),
    items: z.array(z.object({
        productId: z.string().min(1),
        productName: z.string().min(1),
        sku: z.string().optional(),
        quantity: z.number().int().min(1),
        unitPrice: z.number().min(0),
        discount: z.number().min(0).default(0),
        discountType: z.enum(['fixed', 'percent']).optional().default('fixed'),
        lineTotal: z.number().min(0),
        selectedUnit: z.string().optional().nullable(),
        isBundle: z.boolean().optional(),
        bundleId: z.string().optional(),
    })).min(1, 'Đơn hàng phải có ít nhất 1 sản phẩm'),
    payments: z.array(z.object({
        type: z.enum(['cash', 'card', 'transfer', 'ewallet', 'credit']),
        amount: z.number().min(0),
        reference: z.string().optional().nullable(),
    })).min(1, 'Phương thức thanh toán không hợp lệ'),
    subtotal: z.number().min(0),
    discount: z.number().min(0).default(0),
    discountType: z.enum(['fixed', 'percent']).optional().default('fixed'),
    tax: z.number().min(0).default(0),
    total: z.number().min(0),
    amountReceived: z.number().min(0).optional().nullable(),
    change: z.number().min(0).optional().nullable(),
    debtAmount: z.number().min(0).optional().nullable(),
    notes: z.string().max(500).optional().nullable(),
    // Whitelist status khi tạo — KHÔNG cho client tự set 'voided'/'returned'
    // (phải đi qua các endpoint void/return để hoàn kho + hoàn nợ đúng).
    status: z.enum(['completed', 'partial', 'pending']).default('completed'),
    revisionOfId: z.string().optional().nullable(),
    // Cập nhật phiếu: số đã thu + trạng thái của phiếu gốc mà máy bán đang nhìn thấy (28/12/2026). Phiếu gốc trong sổ đã khác ⇒ 409
    // PHIEU_GOC_DA_DOI, không ghi gì. Không gửi ⇒ không so.
    phieuGocThay: z.object({ daThu: z.number(), trangThai: z.string() }).optional().nullable(),
    // Cập nhật phiếu: phí giao nằm trong phiếu gốc và phiếu mới. Gửi ⇒ đơn giao còn mở theo sang thì đổi phí giao, thu hộ theo phiếu mới
    // (lib/theoPhieuSua.ts). Không gửi ⇒ để nguyên hai số đó.
    phiGiao: z.object({ cu: z.number().min(0), moi: z.number().min(0) }).optional().nullable(),
    // Nhân viên được tính doanh số (khác người bấm máy). THIẾU dòng này thì validate() CẮT IM LẶNG trường web/PC
    // gửi lên ⇒ từ 15/08/2026 mọi phiếu đều ghi công cho người bấm máy. Route tự tra lại id trong DB (nhân viên
    // còn làm của cửa hàng) — không tin tên client gửi. Bộ soát: scripts/check-txdata-zod.ts.
    salespersonId: z.string().max(100).optional().nullable(),
    appliedPromotionIds: z.array(z.string()).optional(),
    // Optional target warehouse for the per-warehouse stock decrement. When omitted
    // the branch's default warehouse is used (see routes/transactions.ts).
    warehouseId: z.string().optional().nullable(),
    // Mã lượt bán do quầy đặt: gửi lại cùng mã thì máy chủ trả phiếu đã ghi, không lập phiếu thứ hai (01/01/2027, xem lib/luotBan.ts)
    maLuotBan: z.string().regex(MA_LUOT_BAN, 'Mã lượt bán không đúng khuôn').optional().nullable(),
})

/* Phiếu bán lập trên máy lúc mất mạng, gửi lên sau (POST /api/transactions/ngoai-tuyen — xem lib/banNgoaiTuyen.ts). Chỉ ở đây
 * client mới được đặt số phiếu và giờ bán; POST /api/transactions vẫn để zod cắt hai trường đó. */
export const BanNgoaiTuyenSchema = CreateTransactionSchema.omit({ maLuotBan: true }).extend({
    receiptNumber: z.string().regex(SO_PHIEU_MAY, 'Số phiếu của máy không đúng khuôn HDM<ngày>-<giờ>-<máy>'),
    transactionDate: z.string().datetime({ offset: true, message: 'Giờ bán phải là giờ ISO' }),
    // người bán và chi nhánh lúc bán: người khác gửi thay thì phiếu vẫn đứng tên người bán, không rơi vào ca của người gửi
    nguoiBan: z.string().max(100).optional(),
    chiNhanh: z.string().max(100).optional(),
})

/* Phiếu bán lúc mất mạng bị bỏ ngay trên máy, chưa hề vào sổ (POST /api/transactions/ngoai-tuyen/bo). */
export const BoPhieuMaySchema = z.object({
    receiptNumber: z.string().regex(SO_PHIEU_MAY, 'Số phiếu của máy không đúng khuôn HDM<ngày>-<giờ>-<máy>'),
    luc: z.string().datetime({ offset: true }),
    boLuc: z.string().datetime({ offset: true }),
    tong: z.number().min(0),
    nguoiBan: z.string().max(200),
    nguoiBo: z.string().max(200),
    vaoGio: z.boolean(),
    hang: z.array(z.object({ ten: z.string().max(500), soLuong: z.number() })).max(500),
})

// ─── Customers ────────────────────────────────────────────────────────────────
export const CreateCustomerSchema = z.object({
    name: z.string().min(1, 'Tên khách hàng không được để trống').max(200),
    /* 50 ký tự (trước 20): dữ liệu đổ từ phần mềm cũ có ô SĐT ghi HAI số «0912 345 678 / 0987 654 321» — trần 20
     * làm MỌI lần sửa khách đó (kể cả chỉ đổi địa chỉ) bị từ chối, vì giao diện gửi lại nguyên ô SĐT. */
    phone: z.string().max(50, 'Số điện thoại quá dài (tối đa 50 ký tự)').optional().nullable(),
    email: z.string().email('Email không hợp lệ').optional().nullable().or(z.literal('')),
    address: z.string().max(500).optional().nullable(),
    groupId: z.string().optional().nullable(),
    taxCode: z.string().max(20).optional().nullable(),
    // THÔNG TIN XUẤT HOÁ ĐƠN (09/10/2026) — '' = xoá trường đó
    invoiceType: z.enum(['personal', 'company']).optional().nullable().or(z.literal('')),
    invoiceCompanyName: z.string().max(300).optional().nullable(),
    invoiceBuyerName: z.string().max(300).optional().nullable(),
    invoiceAddress: z.string().max(500).optional().nullable(),
    invoiceEmail: z.string().email('Email nhận hoá đơn không hợp lệ').optional().nullable().or(z.literal('')),
    invoicePhone: z.string().max(30).optional().nullable(),
    invoiceIdNo: z.string().max(20).optional().nullable(),
    // 19/10/2026 — khách LUÔN lấy hoá đơn (phiếu tự bật "Lấy HĐ", đẩy MISA theo MST); false = tuỳ lúc (/hoadon)
    luonLayHoaDon: z.boolean().optional(),
    note: z.string().max(1000).optional().nullable(),
    notes: z.string().max(2000).optional().nullable(),
    birthday: z.string().optional().nullable(),
    gender: z.enum(['male', 'female', 'other']).optional().nullable(),
    code: z.string().optional().nullable(),
    /* CÔNG NỢ KHÁCH — CHO PHÉP ÂM, cùng lý do với `payable` của NCC: âm = khách đã
     * trả dư, mình đang giữ tiền của họ. HUTI đang có 1 khách như vậy (−1.760.001)
     * và trước bản vá này thì hồ sơ đó không sửa được bất cứ trường nào. */
    debt: z.number().default(0),
    loyaltyPoints: z.number().int().min(0).default(0),
}).passthrough()

export const UpdateCustomerSchema = CreateCustomerSchema.partial()

// ─── Employees ────────────────────────────────────────────────────────────────
export const CreateEmployeeSchema = z.object({
    name: z.string().min(1, 'Tên nhân viên không được để trống').max(200),
    email: z.string().email('Email không hợp lệ').optional().nullable().or(z.literal('')),
    /* TÊN ĐĂNG NHẬP ngắn (04/09/2026). PHẢI khai ở đây: middleware validate gán
     * `req.body = result.data`, mà zod CẮT SẠCH trường không khai — thiếu dòng này
     * thì route nhận username = undefined và im lặng bỏ qua, không lỗi gì cả.
     * Luật chi tiết nằm ở `chuanTenDangNhap` trong routes/employees.ts. */
    username: z.string().max(32).optional().nullable().or(z.literal('')),
    phone: z.string().max(20).optional().nullable(),
    /* Vai trò CŨ (01/12/2026): app Android ≤ 1.0.58 có nút "Sales" (sales) và "Giao hàng" (delivery) — hai từ ngoài
     * bộ vai trò ⇒ lưu nhân viên từ app báo 400. Quy về từ chuẩn trước khi soát: sales → staff (nhân viên bán hàng),
     * delivery / shipper → driver, repairs → warranty. Vai trò 'sales' không có trong ROLE_PERMISSIONS ⇒ người mang
     * nó bị khoá sạch quyền, nên quy về staff là sửa luôn chỗ đó. */
    role: z.preprocess(
        (v) => (typeof v === 'string' ? ({ sales: 'staff', delivery: 'driver', shipper: 'driver', repairs: 'warranty' } as Record<string, string>)[v.trim().toLowerCase()] ?? v : v),
        z.enum(['admin', 'manager', 'staff', 'cashier', 'warehouse', 'driver', 'accountant', 'warranty']),
    ).optional(),
    department: z.string().max(100).optional().nullable(),
    position: z.string().max(100).optional().nullable(),
    salary: z.number().min(0).optional().nullable(),
    startDate: z.string().optional().nullable(),
    status: z.enum(['active', 'inactive']).default('active'),
    address: z.string().max(500).optional().nullable(),
    note: z.string().max(1000).optional().nullable(),
    password: z.string().optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
    branchId: z.string().optional().nullable(),
}).passthrough()

export const UpdateEmployeeSchema = CreateEmployeeSchema.partial()

// ─── Brands ──────────────────────────────────────────────────────────────────
export const CreateBrandSchema = z.object({
    name: z.string().min(1, 'Tên thương hiệu không được để trống').max(200),
    description: z.string().max(1000).optional().nullable(),
})

export const UpdateBrandSchema = CreateBrandSchema.partial()

// ─── Suppliers ────────────────────────────────────────────────────────────────
export const CreateSupplierSchema = z.object({
    name: z.string().min(1, 'Tên nhà cung cấp không được để trống').max(200),
    code: z.string().max(50).optional().nullable(),
    phone: z.string().max(20).optional().nullable(),
    email: z.string().email().optional().nullable().or(z.literal('')),
    address: z.string().max(500).optional().nullable(),
    taxCode: z.string().max(20).optional().nullable(),
    /* TÊN CỘT THẬT LÀ `contactName`/`notes`, KHÔNG phải `contactPerson`/`note`.
     * Zod THAY HẲN req.body bằng data đã lọc (validate.ts dòng 18) nên khoá lạ bị CẮT.
     * Khai sai tên = nhận thứ không ai gửi, cắt thứ mọi nơi gửi ⇒ route destructure ra
     * `undefined`, Prisma hiểu là "đừng đổi trường này" rồi LẶNG LẼ bỏ qua.
     * Đó là "sửa NCC xong không lưu" (21/08). Đo: web 4 file + Android 27 file dùng
     * `contactName`, KHÔNG file nào dùng `contactPerson`.
     * Giữ tên cũ làm đường lùi cho client cũ; route chỉ đọc tên đúng. */
    contactName: z.string().max(200).optional().nullable(),
    contactPerson: z.string().max(200).optional().nullable(),
    paymentTerms: z.string().max(200).optional().nullable(),
    // Số ngày được nợ, 0 = trả ngay. Không gửi mà có nhãn thì server tự suy từ nhãn.
    paymentTermDays: z.number().int().min(0).max(365).optional().nullable(),
    // Kiểu điều khoản đầy đủ (18/08/2026): net | dom | eom + tham số
    paymentTermType: z.enum(['net', 'dom', 'eom']).optional().nullable(),
    paymentTermDom: z.number().int().min(1).max(31).optional().nullable(),
    paymentTermMonthOffset: z.number().int().min(0).max(12).optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
    note: z.string().max(1000).optional().nullable(),
    /* CÔNG NỢ ĐẦU KỲ — CHO PHÉP ÂM (sửa 23/08/2026).
     * Âm = mình đã TRẢ DƯ cho nhà cung cấp, tức họ đang nợ lại mình. Đó là tình
     * huống kế toán có thật, và dữ liệu ĐANG CÓ: 12/54 NCC của HUTI đang âm
     * (Sunhouse −60.670.621, HLA THUẬT HY −60.585.000, Casper −33.481.481…).
     * `min(0)` cũ tạo ra cái bẫy độc: bản ghi HỢP LỆ trong DB nhưng KHÔNG SỬA
     * ĐƯỢC qua API — biểu mẫu gửi lại nguyên `payable` đang có, Zod chặn 400, nên
     * đổi tên hay số điện thoại cũng không lưu nổi. Đúng lỗi "sửa NCC xong không
     * lưu" mà chủ shop báo. */
    payable: z.number().optional().default(0),
    /* TÀI KHOẢN NHẬN TIỀN CỦA NCC — dựng mã VietQR ở trang Hạn thanh toán.
     * PHẢI khai ở đây: Zod thay hẳn req.body bằng data đã lọc, khoá lạ bị CẮT,
     * nên thiếu ba dòng này là biểu mẫu gửi lên mà route nhận `undefined` rồi
     * Prisma lặng lẽ bỏ qua — đúng lỗi "sửa NCC xong không lưu" đã cắn 21/08. */
    bankBin: z.string().max(20).optional().nullable(),
    bankAccountNo: z.string().max(50).optional().nullable(),
    bankAccountName: z.string().max(200).optional().nullable(),
    /* Nhóm NCC dùng chung tài khoản nhận tiền; null = đứng riêng */
    groupId: z.string().optional().nullable(),
    status: z.enum(['active', 'inactive']).default('active'),
})

export const UpdateSupplierSchema = CreateSupplierSchema.partial()

// ─── Categories ───────────────────────────────────────────────────────────────
export const CreateCategorySchema = z.object({
    name: z.string().min(1, 'Tên danh mục không được để trống').max(200),
    description: z.string().max(1000).optional().nullable(),
    // Màu nhóm (03/12/2026) — thiếu dòng này thì validate() cắt mất `color` ⇒ chọn màu ở trang Danh mục không bao giờ lưu
    color: z.string().max(30).optional().nullable(),
    parentId: z.string().optional().nullable(),
    image: z.string().url().optional().nullable(),
    displayOrder: z.number().int().min(0).optional(),
})

export const UpdateCategorySchema = CreateCategorySchema.partial()

// ─── Repairs ──────────────────────────────────────────────────────────────────
export const CreateRepairSchema = z.object({
    productName: z.string().min(1, 'Tên thiết bị không được để trống').max(200),
    customerName: z.string().max(200).optional().nullable(),
    customerPhone: z.string().max(50).optional().nullable(),
    issue: z.string().min(1, 'Mô tả sự cố không được để trống').max(1000),
    /* IMEI / số máy. KHÔNG ép đúng 15 số: điện thoại thì 15, nhưng phiếu này còn
     * nhận nồi cơm, bàn là, máy xay — mã máy của chúng dài ngắn khác nhau. Chỉ chặn
     * rác quá dài. */
    imei: z.string().max(64).optional().nullable(),
    cost: z.number().min(0).optional().nullable(),
    estimatedDate: z.string().optional().nullable(),
    notes: z.string().max(5000).optional().nullable(),
    status: z.string().default('pending'),
    // Nguồn hàng quyết định phiếu có đụng tồn kho chính hay không —
    // xem đầu routes/repairs.ts
    source: z.enum(['customer', 'internal']).default('customer'),
    productId: z.string().optional().nullable(),
    quantity: z.number().int().min(1).max(9999).optional(),
    // Nối khách theo id (auto-gắn ở POS không lệ thuộc gõ tên trùng khớp)
    customerId: z.string().optional().nullable(),
    // Link sang hoá đơn bán đã thu tiền phiếu này — POS gửi lúc chuyển 'returned'
    transactionId: z.string().optional().nullable(),
    soldReceiptNumber: z.string().max(50).optional().nullable(),
    // Gửi NCC: NCC nhận hàng + mã lô (nhiều phiếu chung một lần gửi) — ghép lại từ prod 21/08
    supplierId: z.string().optional().nullable(),
    supplierName: z.string().max(200).optional().nullable(),
    supplierBatchCode: z.string().max(50).optional().nullable(),
    // true = đưa vào rổ chờ gửi NCC; false = rút khỏi rổ
    queuedForSupplier: z.boolean().optional(),
})

export const UpdateRepairSchema = CreateRepairSchema.partial()

// ─── Warranties ───────────────────────────────────────────────────────────────
export const CreateWarrantySchema = z.object({
    productName: z.string().min(1, 'Tên sản phẩm không được để trống').max(200),
    customerName: z.string().min(1, 'Tên khách hàng không được để trống').max(200),
    customerPhone: z.string().max(50).optional().nullable(),
    serialNumber: z.string().max(100).optional().nullable(),
    startDate: z.string().min(1, 'Ngày bắt đầu bảo hành không được để trống'),
    endDate: z.string().min(1, 'Ngày kết thúc bảo hành không được để trống'),
    notes: z.string().max(1000).optional().nullable(),
    productId: z.string().optional().nullable(),
    status: z.enum(['active', 'expired', 'claimed', 'void']).default('active'),
})

export const UpdateWarrantySchema = CreateWarrantySchema.partial()

// ─── Quotations ───────────────────────────────────────────────────────────────
// 02/12/2026: máy chủ TỰ TÍNH tiền (lib/baoGia.ts) — total/totalAmount người gửi chỉ dùng khi không có gì khác.
// App Android gửi `items: null` khi bỏ trống và `total` có thể ÂM (giảm > tạm tính) ⇒ không chặn hai chỗ đó.
const DongBaoGiaSchema = z.object({
    productId: z.string().max(100).optional().nullable(),
    productName: z.string().max(500).optional().nullable(),
    name: z.string().max(500).optional().nullable(),
    sku: z.string().max(100).optional().nullable(),
    unit: z.string().max(50).optional().nullable(),
    quantity: z.number().min(0).max(1e9).optional().nullable(),
    qty: z.number().min(0).max(1e9).optional().nullable(),
    unitPrice: z.number().min(0).max(1e13).optional().nullable(),
    price: z.number().min(0).max(1e13).optional().nullable(),
    discount: z.number().min(0).max(1e13).optional().nullable(),
    note: z.string().max(500).optional().nullable(),
})

export const CreateQuotationSchema = z.object({
    customerName: z.string().max(200).optional().nullable(),
    customerPhone: z.string().max(50).optional().nullable(),
    customerEmail: z.string().max(200).optional().nullable(),
    customerId: z.string().max(100).optional().nullable(),
    customerAddress: z.string().max(500).optional().nullable(),
    customerCompany: z.string().max(300).optional().nullable(),
    customerTaxId: z.string().max(50).optional().nullable(),
    items: z.union([
        z.string().max(200_000),        // JSON (web) hoặc chữ tự do (app Android)
        z.array(DongBaoGiaSchema).max(500),
    ]).optional().nullable(),
    subtotal: z.number().min(0).max(1e13).optional().nullable(),
    discount: z.number().min(0).max(1e13).optional().nullable(),
    discountPercent: z.number().min(0).max(100).optional().nullable(),
    taxRate: z.number().min(0).max(100).optional().nullable(),
    total: z.number().optional().nullable(),
    totalAmount: z.number().optional().nullable(),
    validUntil: z.string().max(40).optional().nullable(),
    notes: z.string().max(2000).optional().nullable(),
    status: z.enum(['draft', 'sent', 'viewed', 'accepted', 'rejected', 'expired']).optional(),
    rejectReason: z.string().max(500).optional().nullable(),
    code: z.string().max(50).optional(),
})

export const UpdateQuotationSchema = CreateQuotationSchema.partial()

// ─── Bundles ──────────────────────────────────────────────────────────────────
export const CreateBundleSchema = z.object({
    name: z.string().min(1, 'Tên combo không được để trống').max(200),
    category: z.string().max(200).optional().nullable(),
    items: z.array(z.object({
        productId: z.string().optional(),
        name: z.string().optional(),
        originalPrice: z.number().min(0).optional(),
        sku: z.string().optional().nullable(),
        quantity: z.number().int().min(1).default(1),
    })).min(1, 'Combo phải có ít nhất 1 sản phẩm'),
    originalTotal: z.number().min(0).default(0),
    bundlePrice: z.number().min(0, 'Giá combo không được âm'),
    price: z.number().min(0).optional(), // alias for bundlePrice
    discount: z.number().min(0).default(0),
    active: z.boolean().default(true),
    validUntil: z.string().optional().nullable(),
    maxUsage: z.number().int().min(0).optional().nullable(),
}).passthrough()

export const UpdateBundleSchema = CreateBundleSchema.partial()

// ─── Schedule ─────────────────────────────────────────────────────────────────
/* Lịch ca (01/12/2026): route /api/schedule KHÔNG còn qua validate() — bản zod cũ đòi employeeId/shiftType/note
 * trong khi route đọc userId/shift/notes ⇒ validate() cắt sạch trường route cần, web và Android không lưu được ca
 * nào. Luật đọc thân thật nằm ở lib/lichCa.ts (docThanLichCa); khuôn dưới chỉ để tài liệu — nhận CẢ HAI bộ tên. */
export const CreateScheduleSchema = z.object({
    userId: z.string().max(100).optional().nullable(),
    employeeId: z.string().max(100).optional().nullable(),
    userName: z.string().max(200).optional().nullable(),
    employeeName: z.string().max(200).optional().nullable(),
    date: z.string().min(1, 'Ngày không được để trống'),
    shift: z.enum(['morning', 'afternoon', 'evening', 'night', 'off', 'full', 'custom']).optional().nullable(),
    shiftType: z.enum(['morning', 'afternoon', 'evening', 'night', 'off', 'full', 'custom']).optional().nullable(),
    notes: z.string().max(500).optional().nullable(),
    note: z.string().max(500).optional().nullable(),
    status: z.enum(['scheduled', 'confirmed', 'absent', 'late']).optional().nullable(),
}).passthrough()

export const UpdateScheduleSchema = CreateScheduleSchema.partial()

// ─── Expenses ─────────────────────────────────────────────────────────────────
export const CreateExpenseSchema = z.object({
    description: z.string().min(1, 'Mô tả không được để trống').max(500),
    amount: z.number().positive('Số tiền phải lớn hơn 0'),
    category: z.string().max(100).default('other'),
    paidBy: z.string().max(200).default('Admin'),
    recurring: z.boolean().default(false),
    date: z.string().optional().nullable(),
    bankAccountId: z.string().optional().nullable(),
})

export const UpdateExpenseSchema = CreateExpenseSchema.partial()

export const CreatePromotionSchema = z.object({
    name: z.string().min(1, 'Tên chương trình không được để trống').max(200),
    code: z.string().max(50).optional().nullable(),
    description: z.string().max(5000).optional().nullable(),
    type: z.enum(['percentage', 'fixed', 'bogo', 'freebie']).default('percentage'),
    value: z.number().min(0).default(0),
    minOrderValue: z.number().min(0).default(0),
    maxDiscount: z.number().min(0).optional().nullable(),
    startDate: z.string().min(1, 'Ngày bắt đầu không được để trống'),
    endDate: z.string().min(1, 'Ngày kết thúc không được để trống'),
    status: z.enum(['active', 'scheduled', 'paused', 'expired']).default('active'),
    categoryIds: z.array(z.string()).optional().nullable(),
    productIds: z.array(z.string()).optional().nullable(),
    applicableTo: z.enum(['all', 'category', 'product']).default('all'),
    usageLimit: z.number().int().min(0).optional().nullable(),
})

export const UpdatePromotionSchema = CreatePromotionSchema.partial()

// ─── Price Lists ──────────────────────────────────────────────────────────────
export const CreatePriceListSchema = z.object({
    name: z.string().min(1, 'Tên bảng giá không được để trống').max(200),
    description: z.string().max(500).optional().nullable(),
    currency: z.string().max(10).default('VND'),
    isDefault: z.boolean().default(false),
    active: z.boolean().default(true),
})

export const UpdatePriceListSchema = CreatePriceListSchema.partial()

export const CreatePriceRuleSchema = z.object({
    name: z.string().min(1, 'Tên quy tắc không được để trống').max(200),
    type: z.enum(['markup', 'discount', 'fixed', 'override']).default('discount'),
    value: z.number().min(0),
    scope: z.enum(['all', 'category', 'product']).default('all'),
    scopeIds: z.array(z.string()).optional().nullable(),
    appliesTo: z.enum(['sellingPrice', 'costPrice']).default('sellingPrice'),
    priority: z.number().int().min(1).default(1),
    startDate: z.string().optional().nullable(),
    endDate: z.string().optional().nullable(),
    active: z.boolean().default(true),
    customerGroup: z.string().max(100).optional().nullable(),
    minQty: z.number().int().min(0).optional().nullable(),
    note: z.string().max(500).optional().nullable(),
})

export const UpdatePriceRuleSchema = CreatePriceRuleSchema.partial()

// ─── Loyalty ──────────────────────────────────────────────────────────────────
export const CreateLoyaltyMemberSchema = z.object({
    name: z.string().min(1, 'Tên thành viên không được để trống').max(200),
    phone: z.string().max(20).optional().nullable(),
    customerId: z.string().optional().nullable(),
    tier: z.enum(['bronze', 'silver', 'gold', 'diamond']).default('bronze'),
})

export const UpdateLoyaltyMemberSchema = CreateLoyaltyMemberSchema.partial()

export const LoyaltyPointsSchema = z.object({
    action: z.enum(['earn', 'redeem', 'bonus', 'expire']),
    amount: z.number().positive('Số điểm phải lớn hơn 0'),
    description: z.string().max(500).optional().nullable(),
})

// ─── Returns ──────────────────────────────────────────────────────────────────
export const CreateReturnSchema = z.object({
    code: z.string().max(50).optional().nullable(),
    originalInvoice: z.string().min(1, 'Hóa đơn gốc không được để trống').max(200),
    transactionId: z.string().optional().nullable(),
    originalTransactionId: z.string().optional().nullable(),
    customerName: z.string().min(1, 'Tên khách hàng không được để trống').max(200),
    customerPhone: z.string().max(50).optional().nullable(),
    reason: z.string().min(1, 'Lý do trả hàng không được để trống').max(500),
    refundMethod: z.string().max(50).optional().nullable(),
    staffName: z.string().max(200).optional().nullable(),
    items: z.array(z.object({
        productId: z.string().optional().nullable(),
        productName: z.string().min(1),
        sku: z.string().optional().nullable(),
        quantity: z.number().int().min(1),
        unitPrice: z.number().min(0),
        condition: z.string().optional().nullable(),
        returnReason: z.string().optional().nullable(),
    })).min(1, 'Phải có ít nhất 1 sản phẩm'),
    totalRefund: z.number().min(0).default(0),
    notes: z.string().max(1000).optional().nullable(),
    /** Món «Hư hỏng» / «Lỗi» vào kho hư hỏng ngay lúc lập phiếu (lib/hangHuKhachTra) */
    hangHuVaoKho: z.boolean().optional().nullable(),
})

// 02/12/2026: thêm `status` — thiếu nó thì validate() gọt mất trường, Duyệt / Từ chối báo thành công mà không đổi gì
export const UpdateReturnSchema = CreateReturnSchema.partial().extend({
    status: z.enum(['pending', 'approved', 'processing', 'rejected', 'refunded', 'exchanged', 'completed', 'cancelled']).optional(),
})


// ─── Warehouses ───────────────────────────────────────────────────────────────
export const WAREHOUSE_TYPES = ['main', 'damaged', 'warranty', 'mobile', 'other'] as const

export const CreateWarehouseSchema = z.object({
    name: z.string().min(1, 'Tên kho không được để trống').max(200),
    code: z.string().max(50).optional().nullable(),
    type: z.enum(WAREHOUSE_TYPES).default('other'),
    branchId: z.string().optional().nullable(),
    description: z.string().max(1000).optional().nullable(),
    isActive: z.boolean().default(true),
})

export const UpdateWarehouseSchema = CreateWarehouseSchema.partial()

export const StockTransferItemSchema = z.object({
    productId: z.string().min(1, 'productId là bắt buộc'),
    quantity: z.number().int().min(1, 'Số lượng phải lớn hơn 0'),
    notes: z.string().max(500).optional().nullable(),
})

export const CreateStockTransferSchema = z.object({
    fromWarehouseId: z.string().optional().nullable(),
    toWarehouseId: z.string().optional().nullable(),
    reason: z.string().max(100).optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
    items: z.array(StockTransferItemSchema).min(1, 'Phải có ít nhất 1 sản phẩm'),
}).refine(
    (data) => data.fromWarehouseId || data.toWarehouseId,
    { message: 'Phải chọn kho nguồn hoặc kho đích', path: ['fromWarehouseId'] },
).refine(
    (data) => data.fromWarehouseId !== data.toWarehouseId || (!data.fromWarehouseId && !data.toWarehouseId),
    { message: 'Kho nguồn và kho đích không được trùng nhau', path: ['toWarehouseId'] },
)

// ─── Sales Trips (Bán hàng lưu động trên xe) ──────────────────────────────────
// LƯU Ý: app Android (kotlinx.serialization) ghi null TƯỜNG MINH cho field bỏ
// trống — optional() KHÔNG nhận null nên các field số optional ở nhóm sales-trip
// phải kèm .nullable(), không thì nút Chất hàng/Ghi bán/Kiểm hàng 400 câm.
const SalesTripItemInputSchema = z.object({
    productId: z.string().min(1, 'productId là bắt buộc'),
    quantity: z.number().int().min(1, 'Số lượng phải lớn hơn 0'),
    unitPrice: z.number().min(0).optional().nullable(),
    notes: z.string().max(500).optional().nullable(),
})

export const CreateSalesTripSchema = z.object({
    vehicleId: z.string().min(1, 'Vui lòng chọn xe cho chuyến bán hàng'),
    plannedDate: z.string().optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
    items: z.array(SalesTripItemInputSchema).optional().default([]),
    driverId: z.string().optional().nullable(),
    driverName: z.string().max(200).optional().nullable(),
})

export const LoadSalesTripSchema = z.object({
    items: z.array(SalesTripItemInputSchema).min(1, 'Cần ít nhất 1 sản phẩm để chất lên xe'),
})

export const UnloadSalesTripSchema = z.object({
    items: z.array(z.object({
        productId: z.string().min(1),
        quantity: z.number().int().min(1, 'Số lượng phải lớn hơn 0'),
    })).min(1, 'Cần ít nhất 1 sản phẩm để dỡ khỏi xe'),
    notes: z.string().max(1000).optional().nullable(),
})

export const ReconcileSalesTripSchema = z.object({
    items: z.array(z.object({
        productId: z.string().min(1),
        // Either send the explicit returned total...
        actualReturnedQty: z.number().int().min(0).optional().nullable(),
        // ...or send the split (good + damaged still on vehicle); backend sums them.
        actualQuantity: z.number().int().min(0).optional().nullable(),
        damagedQuantity: z.number().int().min(0).optional().nullable(),
        notes: z.string().max(500).optional().nullable(),
    })).optional().default([]),
    // Tiền mặt tài xế nộp — cột SalesTrip.actualCash (+ cashCountedAt/By, 02/12/2026). Không gửi ⇒ giữ số đã đếm trước.
    actualCash: z.number().min(0).optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
})

export const CloseSalesTripSchema = z.object({
    notes: z.string().max(1000).optional().nullable(),
})

export const CancelSalesTripSchema = z.object({
    reason: z.string().max(500).optional().nullable(),
})

export const PauseSalesTripSchema = z.object({
    notes: z.string().max(1000).optional().nullable(),
})

export const ResumeSalesTripSchema = z.object({
    notes: z.string().max(1000).optional().nullable(),
})

// ─── Announcements ────────────────────────────────────────────────────────────
export const CreateAnnouncementSchema = z.object({
    title: z.string().min(1, 'Tiêu đề không được để trống').max(300),
    content: z.string().min(1, 'Nội dung không được để trống').max(5000),
    priority: z.enum(['info', 'warning', 'urgent']).default('info'),
    author: z.string().max(200).optional().nullable(),
    pinned: z.boolean().default(false),
})

export const UpdateAnnouncementSchema = CreateAnnouncementSchema.partial()
