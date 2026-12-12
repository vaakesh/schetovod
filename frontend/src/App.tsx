import { useCallback, useEffect, useRef, useState } from "react";

import {
  createBlankInvoice,
  getDraftOrder,
  logout,
  receiveInvoice,
} from "./api";
import { useBatchUpload, type BatchUpload } from "./batch";
import { useConfirm } from "./components/ConfirmDialog";
import Icon from "./components/icons";
import Sidebar from "./components/Sidebar";
import { UPLOAD_LOADING, type UploadKind } from "./components/UploadMenu";
import { savedLedgerSort, saveLedgerSort } from "./ledger";
import { message } from "./message";
import CatalogPage from "./pages/CatalogPage";
import DraftPage from "./pages/DraftPage";
import InvoicesPage from "./pages/InvoicesPage";
import LedgerPage from "./pages/LedgerPage";
import OrdersPage from "./pages/OrdersPage";
import PostedInvoicePage from "./pages/PostedInvoicePage";
import PriceTagBasePage from "./pages/PriceTagBasePage";
import PriceTagsPage from "./pages/PriceTagsPage";
import ProfitPage from "./pages/ProfitPage";
import PurchasesPage from "./pages/PurchasesPage";
import ReportPage from "./pages/ReportPage";
import StocktakesPage from "./pages/StocktakesPage";
import StocktakePage from "./pages/StocktakePage";
import TrafficPage from "./pages/TrafficPage";
import UploadPage from "./pages/UploadPage";
import { routeAvailable, routeHash, sameRoute, useRoute, useRouteMotion, type Route } from "./router";
import type { Store } from "./stores";
import type { InvoiceDraft, LedgerSort, Order } from "./types";

type Guard = () => Promise<boolean>;

const SIDEBAR_KEY = "sidebar-hidden";

function savedSidebarHidden(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_KEY) === "true";
  } catch {
    return false;
  }
}

function batchStatus({ running, done, failed, total, transferring }: BatchUpload): string {
  if (transferring) return "Сохраняем фото накладных…";
  if (failed > 0) {
    return `Накладных с ошибкой — ${failed} из ${total} · Открыть`;
  }
  if (running) {
    return `Распознаём накладные · Готово ${done} из ${total}`;
  }
  return `Накладные распознаны · Готово ${done} из ${total}`;
}

interface Props {
  userId: number;
  store: Store;
  onSignedOut: () => void;
}

export default function App({ store, userId, onSignedOut }: Props) {
  const route = useRoute(store);
  const ordersEnabled = routeAvailable(store, "orders");
  const motion = useRouteMotion(route);
  const [ask, confirmDialog] = useConfirm();
  const [sidebarHidden, setSidebarHidden] = useState(savedSidebarHidden);
  const [ledgerSort, setLedgerSort] = useState(savedLedgerSort);
  // a page with unsaved edits asks before it is left
  const guard = useRef<Guard | null>(null);
  const [uploaded, setUploaded] = useState<InvoiceDraft | null>(null);
  const [uploading, setUploading] = useState<UploadKind | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // the order being filled, null when it is empty, undefined until it is loaded
  const [cart, setCart] = useState<Order | null | undefined>(undefined);
  const batch = useBatchUpload(userId, store, route.page === "upload");
  const hasLocalUploads = uploading !== null || batch.hasLocalFiles;
  const [direct, setDirect] = useState<string | null>(null);
  // the results of a batch are announced until the upload page is opened
  const [batchUnseen, setBatchUnseen] = useState(false);

  function changeLedgerSort(next: LedgerSort) {
    setLedgerSort(next);
    saveLedgerSort(next);
  }

  useEffect(() => {
    if (route.page === "upload" || batch.total === 0) {
      setBatchUnseen(false);
    } else if (batch.running || batch.failed) {
      setBatchUnseen(true);
    }
  }, [batch.running, batch.failed, batch.total, route.page]);

  // keep the single-photo shortcut without interrupting work on another page
  useEffect(() => {
    if (!direct) return;
    const slot = batch.slots.find((item) => item.id === direct);
    if (route.page !== "invoices" || !slot || slot.status === "failed") {
      setDirect(null);
    } else if (slot.status === "done" && slot.invoice_id !== null) {
      setDirect(null);
      setBatchUnseen(false);
      window.location.hash = routeHash({ page: "draft", id: slot.invoice_id });
    }
  }, [batch.slots, direct, route.page]);

  // server-side recognition does not need an open tab
  useEffect(() => {
    if (!hasLocalUploads) {
      return;
    }
    function onLeave(event: BeforeUnloadEvent) {
      event.preventDefault();
    }
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [hasLocalUploads]);

  // read again on every page, another tab may have changed it
  useEffect(() => {
    if (!ordersEnabled) {
      return;
    }
    let current = true;
    getDraftOrder()
      .then((next) => current && setCart(next))
      // the tab counter is a hint, the orders page shows the error itself
      .catch(() => undefined);
    return () => {
      current = false;
    };
  }, [ordersEnabled, route.page]);

  const setGuard = useCallback((next: Guard | null) => {
    guard.current = next;
  }, []);

  async function leave(): Promise<boolean> {
    if (guard.current && !(await guard.current())) {
      return false;
    }
    guard.current = null;
    return true;
  }

  async function go(next: Route, nextNotice: string | null = null) {
    if (!routeAvailable(store, next.page) || sameRoute(next, route) || !(await leave())) {
      return;
    }
    setNotice(nextNotice);
    setUploadError(null);
    window.location.hash = routeHash(next);
    window.scrollTo({ top: 0, behavior: "instant" });
  }

  async function upload(kind: UploadKind, send: () => Promise<InvoiceDraft>) {
    if (!(await leave())) {
      return;
    }
    setUploadError(null);
    setNotice(null);
    setUploading(kind);
    try {
      const draft = await send();
      setUploaded(draft);
      window.location.hash = routeHash({ page: "draft", id: draft.id });
    } catch (error) {
      setUploadError(message(error));
    } finally {
      setUploading(null);
    }
  }

  function uploadJson(files: File[]) {
    void upload("json", async () => {
      let body: unknown;
      try {
        body = JSON.parse(await files[0]!.text());
      } catch {
        throw new Error("Файл не JSON");
      }
      return receiveInvoice(body);
    });
  }

  function uploadImages(files: File[]) {
    const result = batch.addFiles(null, files, true);
    setUploadError(result.error);
    if (result.id) setDirect(result.id);
  }

  function createBlank() {
    void upload("manual", createBlankInvoice);
  }

  async function signOut() {
    if (!(await leave())) {
      return;
    }
    try {
      await logout();
      onSignedOut();
    } catch (error) {
      setUploadError(message(error));
    }
  }

  function toggleSidebar() {
    const next = !sidebarHidden;
    setSidebarHidden(next);
    try {
      window.localStorage.setItem(SIDEBAR_KEY, String(next));
    } catch {
      // the choice lasts until the page is reloaded
    }
  }

  function page() {
    switch (route.page) {
      case "stocktakes":
        return <StocktakesPage go={go} />;
      case "stocktake":
        return <StocktakePage id={route.id} userId={userId} go={go} ask={ask} />;
      case "draft":
        return (
          <DraftPage
            key={route.id}
            id={route.id}
            initial={uploaded}
            onLoaded={() => setUploaded(null)}
            ask={ask}
            setGuard={setGuard}
            onHome={() => void go({ page: "invoices" })}
            onDeclined={(id) => void go({ page: "invoices" }, `Черновик №${id} отклонён`)}
            onProductsAdded={({ created, skipped }) =>
              void go(
                { page: "invoices" },
                `Добавлено товаров: ${created}, уже были в каталоге: ${skipped}`,
              )
            }
          />
        );
      case "posted":
        return <PostedInvoicePage key={route.id} id={route.id} ask={ask} go={go} />;
      case "catalog":
        return (
          <CatalogPage
            ask={ask}
            go={go}
            cart={cart ?? null}
            onCart={setCart}
            ordersEnabled={ordersEnabled}
          />
        );
      case "price-tags":
        return <PriceTagsPage store={store} ask={ask} go={go} />;
      case "price-tag-base":
        return <PriceTagBasePage store={store} ask={ask} go={go} />;
      case "orders":
        return <OrdersPage ask={ask} go={go} cart={cart} onCart={setCart} />;
      case "ledger":
        return (
          <LedgerPage
            go={go}
            ask={ask}
            shiftImportEnabled={store === "gastronom"}
            sort={ledgerSort}
            onSort={changeLedgerSort}
          />
        );
      case "report":
        return <ReportPage go={go} sort={ledgerSort} onSort={changeLedgerSort} />;
      case "traffic":
        return <TrafficPage />;
      case "profit":
        return <ProfitPage ask={ask} />;
      case "purchases":
        return <PurchasesPage />;
      case "upload":
        return <UploadPage batch={batch} go={go} />;
      case "invoices":
        return (
          <InvoicesPage
            go={go}
            uploadJson={uploadJson}
            uploadImages={uploadImages}
            createBlank={createBlank}
            uploading={uploading}
            notice={notice}
          />
        );
    }
  }

  return (
    <div className={sidebarHidden ? "shell shell-sidebar-hidden" : "shell"}>
      <Sidebar
        store={store}
        route={route}
        cart={cart}
        hidden={sidebarHidden}
        toggle={toggleSidebar}
        uploading={uploading !== null}
        working={hasLocalUploads}
        go={(next) => void go(next)}
        signOut={() => void signOut()}
      />
      <div className="shell-main">
        {/* recognition takes minutes, the user may leave the invoices meanwhile */}
        {uploading && (
          <div className="upload-status" role="status">
            <span className="spinner" />
            {UPLOAD_LOADING[uploading]}
          </div>
        )}
        {batchUnseen && route.page !== "upload" && (
          <button
            type="button"
            className="upload-status upload-status-link"
            aria-live="polite"
            onClick={() => void go({ page: "upload" })}
          >
            {batch.failed ? <Icon name="alert" size={18} /> :
              batch.running ? <span className="spinner" /> : <Icon name="check" size={18} />}
            {batchStatus(batch)}
          </button>
        )}
        {uploadError && (
          <div className="page-alert">
            <div className="alert">
              <pre>{uploadError}</pre>
            </div>
          </div>
        )}
        {/* the key replays the entrance on every page, also between two invoices */}
        <div key={routeHash(route)} className={`route-view route-${motion}`}>
          {page()}
        </div>
      </div>
      {confirmDialog}
    </div>
  );
}
