import type {
  AddedProducts,
  Catalog,
  ConfirmedInvoice,
  DraftForm,
  ExpenseForm,
  InvoiceDraft,
  InvoiceList,
  InvoiceSort,
  InvoiceStatus,
  InvoiceUpload,
  BatchKind,
  LedgerBalance,
  LedgerBatchLine,
  LedgerPage,
  LedgerSort,
  LedgerPosted,
  SingleKind,
  LedgerReport,
  Order,
  OrderList,
  PaymentCreate,
  PostedInvoice,
  PriceTag,
  PriceTagFields,
  PriceTagPrintRow,
  PriceTagPreview,
  ProductEdit,
  ProductSummary,
  ProfitReport,
  PurchaseReport,
  PurchasePeriod,
  PurchaseSort,
  PurchaseHistory,
  RevaluationCreate,
  RevaluationLineOut,
  ReversedInvoice,
  ShiftImportResult,
  SupplierEdit,
  SupplierSummary,
  TrafficForecast,
  TrafficReport,
  UserSummary,
} from "./types";
import { apiPath, resolveStore } from "./stores";

interface ValidationError {
  loc: (string | number)[];
  type: string;
}

const FIELD_LABELS: Record<string, string> = {
  invoice_number: "Номер накладной",
  invoice_date: "Дата накладной",
  supplier: "Продавец",
  line_no: "Номер позиции",
  name: "Название",
  inn: "ИНН",
  quantity: "Кол-во",
  entered_amount: "Общая сумма",
  unit: "Ед.",
  vat_percent: "НДС",
  cost_price_total: "Сумма к оплате",
  retail_price: "Розничная цена",
  revalue_quantity: "Осталось старого товара",
  new_price: "Новая цена",
  product_id: "Товар",
  cost_total: "Итог к оплате",
  base_total: "Итог без НДС",
  items: "Строки",
  totals: "Итоги",
  occurred_on: "Дата",
  paid_on: "Дата оплаты",
  amount: "Сумма",
  counted: "Насчитали",
  comment: "Комментарий",
  width_mm: "Размер",
  height_mm: "Размер",
  pack: "Граммовка",
  subtitle: "Подназвание",
  price: "Цена",
  origin: "Производитель / страна",
  origin_name: "Производитель / страна",
};

function problem(type: string): string {
  if (type === "missing" || type === "string_too_short") {
    return "не заполнено";
  }
  if (type === "string_pattern_mismatch") {
    return "неверный формат";
  }
  return "неверное значение";
}

function where(loc: (string | number)[]): string {
  const parts: string[] = [];
  for (let index = 0; index < loc.length; index++) {
    const part = loc[index]!;
    if (part === "body" || part === "totals" || /^[A-Z]/.test(String(part))) {
      continue;
    }
    if (
      (part === "lines" || part === "items" || part === "rows") &&
      typeof loc[index + 1] === "number"
    ) {
      parts.push(`Строка ${(loc[index + 1] as number) + 1}`);
      index++;
      continue;
    }
    if (part === "supplier" && loc.length > index + 1) {
      parts.push("Продавец");
      continue;
    }
    parts.push(FIELD_LABELS[String(part)] ?? String(part));
  }
  return parts.join(" · ");
}

function errorText(status: number, body: unknown): string {
  const detail = (body as { detail?: unknown } | null)?.detail;
  if (typeof detail === "string") {
    return detail;
  }
  // a 422 from FastAPI lists every field that did not pass
  if (Array.isArray(detail)) {
    const lines = (detail as ValidationError[])
      // a union reports a miss for each variant, the reference by id is not what the form sends
      .filter((error) => !error.loc.includes("SupplierRef"))
      .map((error) => `${where(error.loc)}: ${problem(error.type)}`);
    return [...new Set(lines)].join("\n");
  }
  // the limit of nginx answers without a json body
  if (status === 429) {
    return "Слишком много попыток входа, подождите минуту";
  }
  return `Сервер ответил ошибкой ${status}`;
}

function currentApiPath(path: string): string {
  const store = resolveStore(window.location.pathname);
  if (store === null) {
    throw new Error("Адрес магазина не найден");
  }
  return apiPath(store, path);
}

async function send(method: string, path: string, body?: unknown): Promise<Response> {
  // the browser sets the multipart content type with its boundary itself
  const form = body instanceof FormData;
  try {
    return await fetch(currentApiPath(path), {
      method,
      headers: body === undefined || form ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    });
  } catch {
    throw new Error("Сервер недоступен");
  }
}

// a 401 here is an answer about the credentials, not about the session
const NO_REFRESH = ["/auth/login", "/auth/refresh"];

let refreshing: Promise<boolean> | null = null;

// the requests of a page fail together, they share one exchange of the token
function refreshSession(): Promise<boolean> {
  refreshing ??= send("POST", "/auth/refresh")
    .then(async (response) => {
      if (response.ok || response.status === 401) {
        return response.ok;
      }
      // the server is down, the session may be alive
      throw new Error(errorText(response.status, await response.json().catch(() => null)));
    })
    .finally(() => {
      refreshing = null;
    });
  return refreshing;
}

const sessionLost = new Set<() => void>();

export function onSessionLost(listener: () => void): () => void {
  sessionLost.add(listener);
  return () => sessionLost.delete(listener);
}

// an expired access token is refreshed once and the request is repeated
async function authorized(method: string, path: string, body?: unknown): Promise<Response> {
  let response = await send(method, path, body);
  if (response.status === 401 && !NO_REFRESH.includes(path)) {
    if (await refreshSession()) {
      response = await send(method, path, body);
    }
    if (response.status === 401) {
      sessionLost.forEach((listener) => listener());
    }
  }
  return response;
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly detail: unknown, text: string) {
    super(text);
  }
}

export async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await authorized(method, path, body);
  if (response.status === 204) return undefined as T;
  const data: unknown = await response.json().catch(() => {
    if (response.ok) throw new Error("Не удалось прочитать ответ сервера");
    return null;
  });
  if (!response.ok) {
    const detail = (data as { detail?: unknown } | null)?.detail;
    const text = (detail as { message?: unknown } | null)?.message;
    throw new ApiError(
      response.status,
      detail,
      typeof text === "string" ? text : errorText(response.status, data),
    );
  }
  return data as T;
}

// a file built from the body of a POST, a plain link can only GET
async function requestFile(method: string, path: string, body?: unknown): Promise<Blob> {
  const response = await authorized(method, path, body);
  if (!response.ok) {
    const data: unknown = await response.json().catch(() => null);
    throw new Error(errorText(response.status, data));
  }
  return response.blob();
}

export function login(body: { login: string; password: string }): Promise<UserSummary> {
  return request("POST", "/auth/login", body);
}

export function logout(): Promise<void> {
  return request("POST", "/auth/logout");
}

export function getMe(): Promise<UserSummary> {
  return request("GET", "/auth/me");
}

// a plain link can not refresh the token, the request before it does
export async function ensureSession(): Promise<void> {
  await getMe();
}

function query(params: Record<string, string | number | null | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== null && value !== undefined && value !== "") {
      search.set(key, String(value));
    }
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

export function listInvoices(params: {
  status: InvoiceStatus | null;
  // only the confirmed invoices not paid in full
  unpaid: boolean;
  q: string;
  sort: InvoiceSort;
  limit: number;
  offset: number;
}): Promise<InvoiceList> {
  // false is the default, it is left out of the query
  return request("GET", `/invoice${query({ ...params, unpaid: params.unpaid ? "true" : null })}`);
}

export function getPosted(id: number): Promise<PostedInvoice> {
  return request("GET", `/invoice/${id}/confirmed`);
}

export function getLedger(limit: number, offset: number, sort: LedgerSort): Promise<LedgerPage> {
  return request("GET", `/ledger${query({ limit, offset, sort })}`);
}

export function getBalance(on: string | null): Promise<LedgerBalance> {
  return request("GET", `/ledger/balance${query({ on })}`);
}

const LEDGER_PATHS: Record<SingleKind, string> = {
  sale: "/ledger/sale",
  stocktake: "/ledger/stocktake",
  cash_count: "/ledger/cash-count",
};

export function addLedgerBatch(kind: BatchKind, entries: LedgerBatchLine[]): Promise<unknown> {
  return request("POST", "/ledger/batch", { kind, entries });
}

export function getLedgerComments(kind: BatchKind): Promise<string[]> {
  return request("GET", `/ledger/comments${query({ kind })}`);
}

export function addLedgerEntry(kind: SingleKind, body: unknown): Promise<LedgerPosted> {
  return request("POST", LEDGER_PATHS[kind], body);
}

export function importShifts(dateFrom: string, dateTo: string): Promise<ShiftImportResult> {
  return request("POST", "/ledger/import-shifts", { date_from: dateFrom, date_to: dateTo });
}

export function getTrafficReport(dateFrom: string, dateTo: string): Promise<TrafficReport> {
  return request("GET", `/traffic/report${query({ date_from: dateFrom, date_to: dateTo })}`);
}

export function getTrafficForecast(dateFrom: string, dateTo: string): Promise<TrafficForecast> {
  return request("GET", `/traffic/forecast${query({ date_from: dateFrom, date_to: dateTo })}`);
}

export function getProfitReport(): Promise<ProfitReport> {
  return request("GET", "/profit");
}

export function addExpense(body: ExpenseForm): Promise<ProfitReport> {
  return request("POST", "/profit/expenses", body);
}

export function editExpense(id: number, body: ExpenseForm): Promise<ProfitReport> {
  return request("PUT", `/profit/expenses/${id}`, body);
}

export function stopExpense(id: number): Promise<ProfitReport> {
  return request("DELETE", `/profit/expenses/${id}`);
}

export function addRevaluation(body: RevaluationCreate): Promise<LedgerPosted> {
  return request("POST", "/ledger/revaluation", body);
}

export function getRevaluationLines(entryId: number): Promise<RevaluationLineOut[]> {
  return request("GET", `/ledger/${entryId}/revaluation`);
}

export function getReport(dateFrom: string, dateTo: string, sort: LedgerSort): Promise<LedgerReport> {
  return request("GET", `/ledger/report${query({ date_from: dateFrom, date_to: dateTo, sort })}`);
}

// the browser downloads the file by the url and takes the name from the response
export function reportPdfUrl(dateFrom: string, dateTo: string, sort: LedgerSort): string {
  return currentApiPath(`/ledger/report.pdf${query({ date_from: dateFrom, date_to: dateTo, sort })}`);
}

// the confirmed invoices without the retail prices, the browser opens the file to print
export function invoicesPrintUrl(ids: number[]): string {
  const search = new URLSearchParams();
  for (const id of ids) {
    search.append("ids", String(id));
  }
  return currentApiPath(`/invoices/print.pdf?${search.toString()}`);
}

export function addPayment(invoiceId: number, body: PaymentCreate): Promise<PostedInvoice> {
  return request("POST", `/invoice/${invoiceId}/payments`, body);
}

export function deletePayment(invoiceId: number, paymentId: number): Promise<PostedInvoice> {
  return request("DELETE", `/invoice/${invoiceId}/payments/${paymentId}`);
}

export function reverseEntry(id: number): Promise<LedgerPosted> {
  return request("POST", `/ledger/${id}/reverse`);
}

export function searchSuppliers(q: string, limit?: number): Promise<SupplierSummary[]> {
  return request("GET", `/supplier${query({ q: q.trim(), limit })}`);
}

export function searchProducts(supplierId: number, q: string): Promise<ProductSummary[]> {
  return request("GET", `/supplier/${supplierId}/products${query({ q: q.trim() })}`);
}

// tags printed before whose name and subtitle hold every word of the query
export function searchPriceTags(q: string): Promise<PriceTag[]> {
  return request("GET", `/price-tags${query({ q: q.trim() })}`);
}

// the whole base, the page searches and sorts it itself
export function getAllPriceTags(): Promise<PriceTag[]> {
  return request("GET", "/price-tags/all");
}

export function editPriceTag(id: number, body: PriceTagFields): Promise<PriceTag> {
  return request("PUT", `/price-tags/${id}`, body);
}

export async function deletePriceTag(id: number): Promise<void> {
  await request("DELETE", `/price-tags/${id}`);
}

// the sheets to print, the new tags are remembered for the next search
export function printPriceTags(rows: PriceTagPrintRow[]): Promise<Blob> {
  return requestFile("POST", "/price-tags/print.pdf", { rows });
}

export function stocktakePdf(id: number, version: number, lineIds: number[]): Promise<Blob> {
  return requestFile("POST", `/stocktakes/${id}/print.pdf`, { version, line_ids: lineIds });
}

export function previewPriceTag(body: PriceTagFields): Promise<PriceTagPreview> {
  return request("POST", "/price-tags/preview", body);
}

// every supplier with every product, without paging
export function getCatalog(): Promise<Catalog> {
  return request("GET", "/catalog");
}

export function getPurchaseReport(period: PurchasePeriod, sort: PurchaseSort): Promise<PurchaseReport> {
  return request("GET", `/purchases${query({ period, sort })}`);
}

export function getPurchaseOverview(period: PurchasePeriod, supplierId: number | null): Promise<{ spend: string; invoices: number }> {
  return request("GET", `/purchases/overview${query({ period, supplier_id: supplierId })}`);
}

export function getPurchaseHistory(id: number, period: PurchasePeriod): Promise<PurchaseHistory> {
  return request("GET", `/purchases/${id}${query({ period })}`);
}

// the price the user saw goes along, a tag for an older price is rejected
export async function markPriceTag(
  id: number,
  hasPriceTag: boolean,
  retailPrice: string,
): Promise<void> {
  await request("PUT", `/product/${id}/price-tag`, {
    has_price_tag: hasPriceTag,
    retail_price: retailPrice,
  });
}

// null when the price changed without a revaluation
export function editProduct(id: number, body: ProductEdit): Promise<LedgerPosted | null> {
  return request("PUT", `/product/${id}`, body);
}

export function deleteProductAlias(productId: number, aliasId: number): Promise<void> {
  return request("DELETE", `/product/${productId}/aliases/${aliasId}`);
}

// the cart, null while nothing is in it
export function getDraftOrder(): Promise<Order | null> {
  return request("GET", "/order/draft");
}

// the whole quantity, the first product starts the cart
export function setOrderItem(productId: number, quantity: string): Promise<Order> {
  return request("PUT", `/order/draft/items/${productId}`, { quantity });
}

// null when the last line is gone, the cart is deleted with it
export function removeOrderItem(productId: number): Promise<Order | null> {
  return request("DELETE", `/order/draft/items/${productId}`);
}

export async function clearDraftOrder(): Promise<void> {
  await request("DELETE", "/order/draft");
}

export function confirmOrder(): Promise<Order> {
  return request("POST", "/order/draft/confirm");
}

// the confirmed orders, the newest first
export function listOrders(limit: number, offset: number): Promise<OrderList> {
  return request("GET", `/orders${query({ limit, offset })}`);
}

export function getOrder(id: number): Promise<Order> {
  return request("GET", `/order/${id}`);
}

export function editSupplier(id: number, body: SupplierEdit): Promise<SupplierSummary> {
  return request("PUT", `/supplier/${id}`, body);
}

export function receiveInvoice(body: unknown): Promise<InvoiceDraft> {
  return request("POST", "/invoice", body);
}

// an empty draft filled in by hand
export function createBlankInvoice(): Promise<InvoiceDraft> {
  return request("POST", "/invoice/blank");
}

export function listUploads(userId: number): Promise<InvoiceUpload[]> {
  return request("GET", `/invoice-uploads?account=${userId}`);
}

export function savePhotos(
  id: string, version: number, files: File[], start: boolean, userId: number,
): Promise<InvoiceUpload> {
  const body = new FormData();
  for (const file of files) {
    body.append("files", file);
  }
  return request("PUT", `/invoice-uploads/${id}?version=${version}&start=${start}&account=${userId}`, body);
}

export function startUpload(id: string, version: number): Promise<InvoiceUpload> {
  return request("POST", `/invoice-uploads/${id}/start?version=${version}`);
}

export function removeUpload(id: string, version: number, photo?: string): Promise<void> {
  const query = new URLSearchParams({ version: String(version) });
  if (photo) query.set("photo", photo);
  return request("DELETE", `/invoice-uploads/${id}?${query}`);
}

export function thumbnailUrl(id: string, photo: string): string {
  return currentApiPath(`/invoice-uploads/${id}/photos/${encodeURIComponent(photo)}`);
}

export function getDraft(id: number): Promise<InvoiceDraft> {
  return request("GET", `/invoice/${id}`);
}

export function saveForm(id: number, form: DraftForm): Promise<InvoiceDraft> {
  return request("PUT", `/invoice/${id}`, form);
}

export function confirmInvoice(id: number, occurredOn: string): Promise<ConfirmedInvoice> {
  return request("POST", `/invoice/${id}/confirm`, { occurred_on: occurredOn });
}

// cancels the posting, with a copy the lines come back as a draft to fix
export function reverseInvoice(id: number, copyToDraft: boolean): Promise<ReversedInvoice> {
  return request("POST", `/invoice/${id}/reverse`, { copy_to_draft: copyToDraft });
}

export function addInvoiceProducts(id: number): Promise<AddedProducts> {
  return request("POST", `/invoice/${id}/products`);
}

export function declineInvoice(id: number): Promise<null> {
  return request("POST", `/invoice/${id}/decline`);
}
