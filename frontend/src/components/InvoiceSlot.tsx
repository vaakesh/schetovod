import { useEffect, useState } from "react";

import { thumbnailUrl } from "../api";
import { formatDate, formatMoney, formatText, plural } from "../format";
import { inProgress, type Slot } from "../uploadQueue";
import Icon from "./icons";

const STATUS_LABELS = {
  filling: "Сохранено",
  queued: "В очереди",
  processing: "В работе",
  sending: "Сохраняем",
  done: "Готово",
  failed: "Ошибка",
};

function Thumb({ file, label, onRemove }: {
  file: File | string;
  label: string;
  onRemove: (() => void) | null;
}) {
  const [url, setUrl] = useState<string | null>(null);
  const [broken, setBroken] = useState(false);

  // the address is created here to be released together with the thumbnail
  useEffect(() => {
    if (typeof file === "string") {
      setUrl(file);
      return;
    }
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);

  return (
    <div className="slot-thumb" title={label}>
      {url && !broken ? (
        <img loading="lazy" src={url} alt={label} onError={() => setBroken(true)} />
      ) : (
        <Icon name="photo" />
      )}
      {onRemove && (
        <button
          type="button"
          className="slot-thumb-remove"
          aria-label={`Убрать ${label}`}
          onClick={onRemove}
        >
          <Icon name="close" size={14} />
        </button>
      )}
    </div>
  );
}

function Summary({ draft }: { draft: NonNullable<Slot["summary"]> }) {
  const { lines, invoice_number: number, invoice_date: date, cost_total: total } = draft;
  return (
    <div className="slot-summary">
      <p className="slot-supplier">
        {formatText(draft.supplier)}
      </p>
      <p className="slot-meta">
        {[number && `№${number}`, date && formatDate(date)].filter(Boolean).join(" от ")}
      </p>
      <p className="slot-meta">
        {total !== null && `${formatMoney(total)} ₽ · `}
        {lines} {plural(lines, "строка", "строки", "строк")}
      </p>
    </div>
  );
}

interface Props {
  slot: Slot;
  number: number;
  onPick: () => void;
  onRemoveFile: (file: string) => void;
  onRemove: () => void;
  onRetry: () => void;
  onOpen: (id: number) => void;
}

export default function InvoiceSlot({
  slot,
  number,
  onPick,
  onRemoveFile,
  onRemove,
  onRetry,
  onOpen,
}: Props) {
  const { photos, summary, error, transfer, invoice_id: invoiceId } = slot;
  const status = slot.busy ? "sending" : slot.status;
  const editable = !transfer && (status === "filling" || status === "failed");
  const wait = slot.retry_at ? Math.ceil((Date.parse(slot.retry_at) - Date.now()) / 1000) : 0;

  return (
    <section className={`slot slot-${status}`} aria-label={`Накладная ${number}`}>
      <header className="slot-head">
        <h2 className="slot-title">Накладная {number}</h2>
        <span className="slot-status" aria-live="polite">
          <span className="slot-status-text">{STATUS_LABELS[status]}</span>
          {status === "queued" && <span className="slot-mark slot-mark-queued" />}
          {(status === "sending" || status === "processing") && <span className="spinner slot-spinner" />}
          {status === "done" && (
            <span className="slot-mark slot-mark-done">
              <Icon name="check" size={18} />
            </span>
          )}
          {status === "failed" && (
            <span className="slot-mark slot-mark-failed">
              <Icon name="alert" size={18} />
            </span>
          )}
        </span>
      </header>

      <div className="slot-photos">
        {photos.map((file, index) => (
          <Thumb
            key={file}
            file={thumbnailUrl(slot.id, file)}
            label={`фото ${index + 1}`}
            onRemove={editable ? () => onRemoveFile(file) : null}
          />
        ))}
        {transfer?.files.map((file, index) => (
          <Thumb key={`local-${index}`} file={file} label={file.name} onRemove={null} />
        ))}
        {editable && (
          <button type="button" className="slot-add" aria-label="Добавить фото" onClick={onPick}>
            <Icon name="plus" />
          </button>
        )}
      </div>

      {summary && <Summary draft={summary} />}
      {status === "failed" && (
        <>
          <pre className="slot-error" role="alert">{error}</pre>
          <p className="slot-meta">
            {transfer ? "Фото не отправлены. Повторите отправку." :
              "Фото сохранены. Повторите распознавание или замените снимки."}
          </p>
        </>
      )}
      {status === "processing" && (
        <p className="slot-meta" role="status">
          {wait > 0 ? `Сервис временно недоступен. Автоповтор №${slot.retries} через ${wait} с` :
            slot.retries ? `Повторяем распознавание · Попытка ${slot.retries + 1}` :
              `Распознаём ${photos.length} фото. Страницу можно закрыть.`}
        </p>
      )}

      <footer className="slot-foot">
        {status === "filling" && <span className="slot-meta">{photos.length} фото</span>}
        {invoiceId !== null && !slot.busy && (
          <button
            type="button"
            className="button button-soft"
            aria-label={`Открыть черновик накладной ${number}`}
            onClick={() => onOpen(invoiceId)}
          >
            Открыть
          </button>
        )}
        {status === "failed" && (
          <button
            type="button"
            className="button button-soft"
            onClick={onRetry}
          >
            Повторить
          </button>
        )}
        {!inProgress(slot) && (
          <button type="button" className="button button-ghost slot-remove" onClick={onRemove}>
            {transfer && photos.length ? "Отменить добавление" : "Убрать"}
          </button>
        )}
      </footer>
    </section>
  );
}
