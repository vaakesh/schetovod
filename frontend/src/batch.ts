import { useEffect, useState, useSyncExternalStore } from "react";

import { listUploads, removeUpload, savePhotos, startUpload } from "./api";
import type { Store } from "./stores";
import { hasRoom, inProgress, UploadQueue } from "./uploadQueue";
import { forgetTransfer, pendingTransfers, rememberTransfer } from "./uploadTransfers";

export type BatchUpload = ReturnType<typeof useBatchUpload>;

export function useBatchUpload(userId: number, store: Store, visible: boolean) {
  const [queue] = useState(() => new UploadQueue(`${store}/${userId}`, {
    list: () => listUploads(userId),
    save: ({ id, version, files, start }) => savePhotos(id, version, files, start, userId),
    start: startUpload,
    remove: removeUpload,
    pending: pendingTransfers,
    remember: rememberTransfer,
    forget: forgetTransfer,
  }));
  const { slots, loading, error } = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  const running = slots.some(inProgress);
  const polling = running || visible || loading || error !== null;

  useEffect(() => {
    let current = true;
    let timer: number | undefined;
    let active = false;
    async function sync() {
      if (active) return;
      window.clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      active = true;
      await queue.refresh();
      active = false;
      if (current && polling && !document.hidden) {
        timer = window.setTimeout(sync, running ? 2000 : 10000);
      }
    }
    void sync();
    window.addEventListener("online", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      current = false;
      window.clearTimeout(timer);
      window.removeEventListener("online", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [queue, polling, running, visible]);

  const done = slots.filter((slot) => slot.status === "done").length;
  const failed = slots.filter((slot) => slot.status === "failed" && !slot.busy).length;
  const filled = slots.filter((slot) => slot.status === "filling" && !slot.busy).length;
  const transferring = slots.some((slot) => slot.transfer && slot.busy);
  return {
    slots, loading, error, done, failed, filled, running, transferring,
    total: slots.length - filled,
    hasLocalFiles: slots.some((slot) => slot.transfer && !slot.backedUp),
    hasRoom: hasRoom(slots),
    addFiles: queue.addFiles,
    start: queue.start,
    retry: queue.retry,
    remove: queue.remove,
    clearDone: queue.clearDone,
    refresh: queue.refresh,
  };
}
