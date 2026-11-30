import { dayKey, seed } from "./calendar.mjs";

export const managedGoogleKey = (subject) => JSON.stringify(["managed", subject]);

export function openStorage(factory = indexedDB, subject) {
  if (subject !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(subject)) {
    return Promise.reject(new Error("アカウントを確認できません。"));
  }
  return new Promise((resolve, reject) => {
    const request = factory.open(subject === undefined ? "hibi-techou" : "hibi-techou-account-" + subject, 3);
    let blocked = false;
    request.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion === 0) {
        const documents = request.result.createObjectStore("documents");
        const planner = seed(dayKey());
        if (subject !== undefined) planner.events = [];
        documents.put(planner, "planner");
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
    async usesGoogleByDefault() {
      const saved = await read("google", "default-uses-google");
      if (typeof saved === "boolean") return saved;
      // Earlier releases saved defaults only inside each authorized account's profile.
      return new Promise((resolve, reject) => {
        const request = database.transaction("google").objectStore("google").openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor || cursor.value?.destination) resolve(!!cursor);
          else cursor.continue();
        };
        request.onerror = () => reject(request.error);
      });
    },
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
    putDestination(key, profile) {
      return changeGoogleStore(database, (store) => {
        store.put(profile, key);
        store.put(!!profile.destination, "default-uses-google");
      });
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
