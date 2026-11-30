import { dayKey, seed } from "./calendar.mjs";

export function openStorage(factory = indexedDB) {
  return new Promise((resolve, reject) => {
    const request = factory.open("hibi-techou", 3);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) {
        const documents = request.result.createObjectStore("documents");
        documents.put(seed(dayKey()), "planner");
      }
      if (oldVersion < 2) request.result.createObjectStore("google");
      if (oldVersion < 3) request.result.createObjectStore("googleOutbox");
    };
    request.onsuccess = () => {
      const database = request.result;
      if (blocked) { database.close(); return; }
      database.onversionchange = () => database.close();
      resolve(database);
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => {
      blocked = true;
      reject(new Error("手帖を開いている他の画面を閉じてください。"));
    };
  });
}

export function readPlanner(database) {
  return new Promise((resolve, reject) => {
    const request = database.transaction("documents").objectStore("documents").get("planner");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export function updatePlanner(database, mutate) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("documents", "readwrite");
    const store = transaction.objectStore("documents");
    const request = store.get("planner");
    let planner;
    let failure;
    request.onsuccess = () => {
      try {
        planner = request.result;
        mutate(planner);
        store.put(planner, "planner");
      } catch (error) {
        failure = error;
        transaction.abort();
      }
    };
    transaction.oncomplete = () => resolve(planner);
    transaction.onabort = () => reject(failure || transaction.error || new Error("保存できませんでした。"));
  });
}

export function googleStore(database) {
  const read = (table, key) => new Promise((resolve, reject) => {
    const request = database.transaction(table).objectStore(table).get(key);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return {
    read: (key) => read("google", key),
    outbox: async (key) => (await read("googleOutbox", key)) ?? [],
    updateOutbox(key, change) {
      return new Promise((resolve, reject) => {
        const transaction = database.transaction("googleOutbox", "readwrite");
        const store = transaction.objectStore("googleOutbox");
        const request = store.get(key);
        let result;
        let failure;
        request.onsuccess = () => {
          try {
            result = change(request.result ?? []);
            if (result.length) store.put(result, key);
            else store.delete(key);
          } catch (error) {
            failure = error;
            transaction.abort();
          }
        };
        transaction.oncomplete = () => resolve(result);
        transaction.onabort = () => reject(failure || transaction.error || new Error("変更を端末に保存できませんでした。"));
      });
    },
    put(key, value) {
      return changeGoogleStore(database, (store) => store.put(value, key));
    },
    clear(clientId) {
      return changeGoogleStore(database, (store) => {
        store.clear();
        if (clientId) store.put(clientId, "client");
      });
    },
  };
}

function changeGoogleStore(database, change) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction("google", "readwrite");
    change(transaction.objectStore("google"));
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error || new Error("Googleの取得データを保存できませんでした。"));
  });
}
