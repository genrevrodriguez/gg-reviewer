const DB_NAME = "recall-nclex";
const DB_VERSION = 1;
let dbPromise;

function openDatabase() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (!("indexedDB" in window)) {
      reject(new Error("This browser does not support local IndexedDB storage."));
      return;
    }
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("decks")) db.createObjectStore("decks", { keyPath: "id" });
      if (!db.objectStoreNames.contains("cards")) {
        const cards = db.createObjectStore("cards", { keyPath: "id" });
        cards.createIndex("deckId", "deckId", { unique: false });
        cards.createIndex("dueAt", "dueAt", { unique: false });
        cards.createIndex("state", "state", { unique: false });
        cards.createIndex("tags", "tags", { unique: false, multiEntry: true });
      }
      if (!db.objectStoreNames.contains("reviews")) {
        const reviews = db.createObjectStore("reviews", { keyPath: "id" });
        reviews.createIndex("cardId", "cardId", { unique: false });
        reviews.createIndex("reviewedAt", "reviewedAt", { unique: false });
        reviews.createIndex("deckId", "deckId", { unique: false });
      }
      if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings", { keyPath: "key" });
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error("Unable to open local study storage."));
    };
    request.onblocked = () => reject(new Error("Storage upgrade blocked. Close other Recall tabs and reload."));
  });
  return dbPromise;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error("Local storage request failed."));
  });
}

async function getAll(storeName) {
  const db = await openDatabase();
  const tx = db.transaction(storeName, "readonly");
  return requestResult(tx.objectStore(storeName).getAll());
}

async function put(storeName, value) {
  const db = await openDatabase();
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).put(value);
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve(value);
    tx.onerror = () => reject(tx.error || new Error("Could not save your changes."));
    tx.onabort = () => reject(tx.error || new Error("The save was cancelled."));
  });
}

async function remove(storeName, key) {
  const db = await openDatabase();
  const tx = db.transaction(storeName, "readwrite");
  tx.objectStore(storeName).delete(key);
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error || new Error("Could not delete the item."));
    tx.onabort = () => reject(tx.error || new Error("The delete was cancelled."));
  });
}

export const db = {
  decks: () => getAll("decks"),
  cards: () => getAll("cards"),
  reviews: () => getAll("reviews"),
  settings: async () => {
    const db = await openDatabase();
    const value = await requestResult(db.transaction("settings", "readonly").objectStore("settings").get("app"));
    return value?.value || {};
  },
  saveDeck: (deck) => put("decks", deck),
  saveDecksAndCards: async (decks, cards) => {
    const database = await openDatabase();
    const tx = database.transaction(["decks", "cards"], "readwrite");
    decks.forEach((deck) => tx.objectStore("decks").put(deck));
    cards.forEach((card) => tx.objectStore("cards").put(card));
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not import the Anki deck."));
      tx.onabort = () => reject(tx.error || new Error("The Anki import was cancelled."));
    });
  },
  deleteDeck: (id) => remove("decks", id),
  saveCard: (card) => put("cards", card),
  deleteCard: (id) => remove("cards", id),
  deleteCardAndReviews: async (id) => {
    return db.deleteCardsAndReviews([id]);
  },
  deleteCardsAndReviews: async (ids) => {
    const database = await openDatabase();
    const tx = database.transaction(["cards", "reviews"], "readwrite");
    const cardStore = tx.objectStore("cards");
    const reviewIndex = tx.objectStore("reviews").index("cardId");
    for (const id of ids) {
      cardStore.delete(id);
      const cursorRequest = reviewIndex.openCursor(IDBKeyRange.only(id));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    }
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not delete the card and its review history."));
      tx.onabort = () => reject(tx.error || new Error("The card delete was cancelled."));
    });
  },
  saveCardGroup: async (items, deleteIds = []) => {
    const database = await openDatabase();
    const tx = database.transaction(["cards", "reviews"], "readwrite");
    const cardStore = tx.objectStore("cards");
    const reviewIndex = tx.objectStore("reviews").index("cardId");
    items.forEach((card) => cardStore.put(card));
    for (const id of deleteIds) {
      cardStore.delete(id);
      const cursorRequest = reviewIndex.openCursor(IDBKeyRange.only(id));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor) {
          cursor.delete();
          cursor.continue();
        }
      };
    }
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not save the card group."));
      tx.onabort = () => reject(tx.error || new Error("The card group save was cancelled."));
    });
  },
  moveCardsToDeck: async (ids, deckId, orderedIds = ids) => {
    const database = await openDatabase();
    const tx = database.transaction(["cards", "reviews"], "readwrite");
    const cardStore = tx.objectStore("cards");
    const reviewIndex = tx.objectStore("reviews").index("cardId");
    const movedIds = new Set(ids);
    for (const [position, id] of orderedIds.entries()) {
      const cardRequest = cardStore.get(id);
      cardRequest.onsuccess = () => {
        if (cardRequest.result) cardStore.put({
          ...cardRequest.result,
          ...(movedIds.has(id) ? { deckId } : {}),
          position
        });
      };
    }
    for (const id of ids) {
      const cursorRequest = reviewIndex.openCursor(IDBKeyRange.only(id));
      cursorRequest.onsuccess = () => {
        const cursor = cursorRequest.result;
        if (cursor) {
          cursor.update({ ...cursor.value, deckId });
          cursor.continue();
        }
      };
    }
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not move the card to that deck."));
      tx.onabort = () => reject(tx.error || new Error("Moving the card was cancelled."));
    });
  },
  deleteDecksAndCards: async (deckIds) => {
    const database = await openDatabase();
    const tx = database.transaction(["decks", "cards", "reviews"], "readwrite");
    const cardIndex = tx.objectStore("cards").index("deckId");
    const reviewIndex = tx.objectStore("reviews").index("cardId");
    deckIds.forEach((id) => tx.objectStore("decks").delete(id));
    for (const deckId of deckIds) {
      const cardRequest = cardIndex.openCursor(IDBKeyRange.only(deckId));
      cardRequest.onsuccess = () => {
        const cardCursor = cardRequest.result;
        if (!cardCursor) return;
        const cardId = cardCursor.primaryKey;
        cardCursor.delete();
        const reviewRequest = reviewIndex.openCursor(IDBKeyRange.only(cardId));
        reviewRequest.onsuccess = () => {
          const reviewCursor = reviewRequest.result;
          if (reviewCursor) {
            reviewCursor.delete();
            reviewCursor.continue();
          }
        };
        cardCursor.continue();
      };
    }
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not delete the deck and its cards."));
      tx.onabort = () => reject(tx.error || new Error("Deck deletion was cancelled."));
    });
  },
  saveCardOrder: async (items) => {
    const database = await openDatabase();
    const tx = database.transaction("cards", "readwrite");
    items.forEach((card) => tx.objectStore("cards").put(card));
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not save the card order."));
      tx.onabort = () => reject(tx.error || new Error("Saving the card order was cancelled."));
    });
  },
  saveSettings: (value) => put("settings", { key: "app", value }),
  saveReviewAndCard: async (review, card) => {
    const database = await openDatabase();
    const tx = database.transaction(["reviews", "cards"], "readwrite");
    tx.objectStore("reviews").put(review);
    tx.objectStore("cards").put(card);
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not save review progress."));
      tx.onabort = () => reject(tx.error || new Error("The review was cancelled."));
    });
  },
  replaceAll: async ({ decks, cards, reviews, settings }) => {
    const database = await openDatabase();
    const tx = database.transaction(["decks", "cards", "reviews", "settings"], "readwrite");
    for (const name of ["decks", "cards", "reviews", "settings"]) tx.objectStore(name).clear();
    decks.forEach((value) => tx.objectStore("decks").put(value));
    cards.forEach((value) => tx.objectStore("cards").put(value));
    reviews.forEach((value) => tx.objectStore("reviews").put(value));
    if (settings) tx.objectStore("settings").put({ key: "app", value: settings });
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not restore the backup."));
      tx.onabort = () => reject(tx.error || new Error("Backup restore was cancelled."));
    });
  },
  clearCardsAndReviews: async () => {
    const database = await openDatabase();
    const tx = database.transaction(["cards", "reviews"], "readwrite");
    tx.objectStore("cards").clear();
    tx.objectStore("reviews").clear();
    return new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error || new Error("Could not clear cards."));
      tx.onabort = () => reject(tx.error || new Error("Clear cards was cancelled."));
    });
  }
};
