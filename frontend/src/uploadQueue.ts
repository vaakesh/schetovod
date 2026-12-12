import type { InvoiceUpload } from "./types";

export const MAX_SLOTS = 10;
const MAX_PHOTOS = 10;
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const MAX_SLOT_BYTES = 95 * 1024 * 1024;
const PHOTO_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

export interface Transfer {
  owner: string;
  id: string;
  version: number;
  files: File[];
  start: boolean;
}

export interface Slot extends InvoiceUpload {
  busy?: boolean;
  transfer?: Transfer;
  backedUp?: boolean;
}

interface State {
  slots: Slot[];
  error: string | null;
  loading: boolean;
}

interface Actions {
  list: () => Promise<InvoiceUpload[]>;
  save: (transfer: Transfer) => Promise<InvoiceUpload>;
  start: (id: string, version: number) => Promise<InvoiceUpload>;
  remove: (id: string, version: number, photo?: string) => Promise<void>;
  remember: (transfer: Transfer) => Promise<unknown>;
  forget: (transfer: Transfer) => Promise<unknown>;
  pending: (owner: string) => Promise<Transfer[]>;
}

function empty(id: string): Slot {
  return {
    id, version: 0, photos: [], status: "filling", retries: 0,
    retry_at: null, error: null, invoice_id: null, summary: null,
  };
}

function problem(reason: unknown): string {
  return reason instanceof Error ? reason.message : "Не удалось обновить загрузку";
}

function validate(files: File[], present: number): string | null {
  if (files.length === 0) return "Не выбрано ни одного фото";
  if (files.length + present > MAX_PHOTOS) return `В накладной может быть до ${MAX_PHOTOS} фото`;
  if (files.reduce((size, file) => size + file.size, 0) > MAX_SLOT_BYTES) {
    return "Размер фото одной накладной превышает 95 МБ";
  }
  for (const file of files) {
    if (!PHOTO_TYPES.includes(file.type)) return `${file.name}: нужен формат JPEG, PNG, WebP или GIF`;
    if (file.size > MAX_PHOTO_BYTES) return `${file.name}: файл больше 20 МБ`;
  }
  return null;
}

export function inProgress(slot: Slot): boolean {
  return slot.busy === true || slot.status === "processing" || slot.status === "queued";
}

export function hasRoom(slots: Slot[]): boolean {
  return slots.filter((slot) => slot.status !== "done" && slot.status !== "failed").length < MAX_SLOTS;
}

// the server owns recognition, only unacknowledged photo transfers need local state
export class UploadQueue {
  private state: State = { slots: [], error: null, loading: true };
  private listeners = new Set<() => void>();
  private revision = 0;
  private owner: string;
  private actions: Actions;

  constructor(owner: string, actions: Actions) {
    this.owner = owner;
    this.actions = actions;
  }

  getSnapshot = () => this.state;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private update(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    this.revision++;
    this.listeners.forEach((listener) => listener());
  }

  private replace(slot: Slot | null, id: string) {
    const slots = [...this.state.slots];
    const index = slots.findIndex((item) => item.id === id);
    if (index >= 0) slots.splice(index, 1, ...(slot ? [slot] : []));
    else if (slot) slots.push(slot);
    this.update({ slots });
  }

  private forget(transfer: Transfer) {
    void this.actions.forget(transfer).catch(() => undefined);
  }

  refresh = async () => {
    const revision = ++this.revision;
    try {
      const [remote, transfers] = await Promise.all([
        this.actions.list(),
        this.state.loading ? this.actions.pending(this.owner).catch(() => []) : [],
      ]);
      // ignore a poll started before a change, including the first StrictMode mount
      if (revision !== this.revision || this.listeners.size === 0) return;
      const slots: Slot[] = [...remote];
      for (const local of this.state.slots) {
        if (!local.busy && !local.transfer) continue;
        const index = slots.findIndex((item) => item.id === local.id);
        if (!local.busy && local.transfer && index >= 0 && slots[index]!.version > local.version) {
          this.forget(local.transfer);
        } else if (index >= 0) {
          slots[index] = local;
        } else {
          slots.push(local);
        }
      }
      this.update({ slots, loading: false, error: null });
      for (const transfer of transfers) {
        const saved = slots.find((item) => item.id === transfer.id);
        if (saved?.busy) continue;
        if ((saved?.version ?? 0) !== transfer.version) {
          this.forget(transfer);
        } else {
          void this.send(saved ?? empty(transfer.id), transfer, true);
        }
      }
    } catch (reason) {
      if (revision === this.revision) this.update({ error: problem(reason) });
    }
  };

  addFiles = (id: string | null, files: File[], start = false) => {
    const previous = this.state.slots.find((item) => item.id === id);
    if (id !== null && (!previous || inProgress(previous) || previous.transfer)) {
      return { error: "Загрузка уже изменилась. Проверьте карточку" };
    }
    if (!previous && !hasRoom(this.state.slots)) {
      return { error: `Не больше ${MAX_SLOTS} накладных за раз` };
    }
    const error = validate(files, previous?.photos.length ?? 0);
    if (error) return { error };
    const slot = previous ?? empty(crypto.randomUUID());
    void this.send(slot, { owner: this.owner, id: slot.id, version: slot.version, files, start });
    return { id: slot.id, error: null };
  };

  private async send(slot: Slot, transfer: Transfer, backedUp = false) {
    const sending = { ...slot, transfer, busy: true, error: null, backedUp };
    this.replace(sending, slot.id);
    if (!backedUp) {
      // private browsing or quota limits must not prevent a direct upload
      backedUp = await this.actions.remember(transfer).then(() => true, () => false);
      this.replace({ ...sending, backedUp }, slot.id);
    }
    try {
      const uploaded = await this.actions.save(transfer);
      this.forget(transfer);
      this.replace(uploaded, slot.id);
    } catch (reason) {
      this.replace({
        ...slot, transfer, backedUp, status: "failed", busy: false, error: problem(reason),
      }, slot.id);
      // a lost response may still have committed this version
      void this.refresh();
    }
  }

  private async enqueue(slot: Slot) {
    this.replace({ ...slot, busy: true }, slot.id);
    try {
      this.replace(await this.actions.start(slot.id, slot.version), slot.id);
    } catch (reason) {
      this.replace(slot, slot.id);
      this.update({ error: problem(reason) });
      void this.refresh();
    }
  }

  start = () => {
    for (const slot of this.state.slots) {
      if (slot.status === "filling" && !slot.busy) void this.enqueue(slot);
    }
  };

  retry = (id: string) => {
    const slot = this.state.slots.find((item) => item.id === id);
    if (!slot || slot.busy || slot.status !== "failed") return;
    if (slot.transfer) void this.send(slot, slot.transfer, slot.backedUp);
    else void this.enqueue(slot);
  };

  remove = async (id: string, photo?: string) => {
    const slot = this.state.slots.find((item) => item.id === id);
    if (!slot || inProgress(slot)) return;
    if (slot.transfer) {
      this.forget(slot.transfer);
      // discard only the unsent addition, keep any previously saved pages
      this.replace(null, id);
      void this.refresh();
      return;
    }
    this.replace({ ...slot, busy: true }, id);
    try {
      await this.actions.remove(id, slot.version, photo);
      const photos = slot.photos.filter((item) => item !== photo);
      this.replace(photo && photos.length > 0
        ? { ...empty(id), version: slot.version + 1, photos }
        : null, id);
    } catch (reason) {
      this.replace(slot, id);
      this.update({ error: problem(reason) });
      void this.refresh();
    }
  };

  clearDone = () => {
    for (const slot of this.state.slots) {
      if (slot.status === "done") void this.remove(slot.id);
    }
  };
}
