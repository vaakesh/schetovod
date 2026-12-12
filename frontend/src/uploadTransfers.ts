import type { Transfer } from "./uploadQueue";

// only keep the bytes while the browser is waiting for the server to accept them
function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("invoice-transfers", 1);
    open.onupgradeneeded = () => {
      const table = open.result.createObjectStore("files", { keyPath: ["owner", "id", "version"] });
      table.createIndex("owner", "owner");
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

async function transaction<T>(operation: (table: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("files", "readwrite");
      const result = operation(tx.objectStore("files"));
      tx.oncomplete = () => resolve(result.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

export function pendingTransfers(owner: string): Promise<Transfer[]> {
  return transaction((table) => table.index("owner").getAll(owner));
}

export function rememberTransfer(transfer: Transfer): Promise<IDBValidKey> {
  return transaction((table) => table.put(transfer));
}

export function forgetTransfer({ owner, id, version }: Transfer): Promise<undefined> {
  return transaction((table) => table.delete([owner, id, version]));
}
