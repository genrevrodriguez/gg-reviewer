const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

export function schedulePreview(card, rating, now = Date.now()) {
  const state = card.state || "new";
  const ease = Number.isFinite(card.ease) ? card.ease : 2.5;
  const interval = Number.isFinite(card.intervalDays) ? card.intervalDays : 0;
  let dueAt;
  let nextState;
  let nextEase = ease;
  let nextInterval = interval;

  if (state === "new") {
    if (rating === "again") {
      nextState = "learning"; dueAt = now + MINUTE; nextInterval = 0;
    } else if (rating === "hard") {
      nextState = "learning"; dueAt = now + 6 * MINUTE; nextInterval = 0;
    } else if (rating === "good") {
      nextState = "review"; nextInterval = 1; dueAt = now + DAY;
    } else {
      nextState = "review"; nextInterval = 4; dueAt = now + 4 * DAY; nextEase = ease + 0.15;
    }
  } else if (state === "learning" || state === "relearning") {
    if (rating === "again") {
      nextState = state; dueAt = now + MINUTE; nextInterval = 0;
    } else if (rating === "hard") {
      nextState = state; dueAt = now + 6 * MINUTE; nextInterval = 0;
    } else if (rating === "good") {
      nextState = "review"; nextInterval = Math.max(1, interval); dueAt = now + nextInterval * DAY;
    } else {
      nextState = "review"; nextInterval = Math.max(4, interval * 1.3); dueAt = now + nextInterval * DAY; nextEase = ease + 0.15;
    }
  } else if (rating === "again") {
    nextState = "relearning"; nextInterval = Math.max(1, interval * 0.2); dueAt = now + 10 * MINUTE; nextEase = Math.max(1.3, ease - 0.2);
  } else if (rating === "hard") {
    nextState = "review"; nextInterval = Math.max(1, interval * 1.2); dueAt = now + nextInterval * DAY; nextEase = Math.max(1.3, ease - 0.15);
  } else if (rating === "good") {
    nextState = "review"; nextInterval = Math.max(1, interval * ease); dueAt = now + nextInterval * DAY;
  } else {
    nextState = "review"; nextInterval = Math.max(1, interval * ease * 1.3); dueAt = now + nextInterval * DAY; nextEase = ease + 0.15;
  }
  return { dueAt, state: nextState, ease: Math.min(3.5, nextEase), intervalDays: Number(nextInterval.toFixed(2)) };
}

export function formatInterval(milliseconds) {
  const minutes = Math.max(1, Math.round(milliseconds / MINUTE));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = milliseconds / DAY;
  if (days < 30) return `${Number(days.toFixed(days < 2 ? 1 : 0))}d`;
  return `${Number((days / 30).toFixed(1))}mo`;
}

export function localDayStart(timestamp = Date.now()) {
  const date = new Date(timestamp);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

export function getQueue(cards, reviews, decks, deckId, cram = false, now = Date.now()) {
  const deckById = new Map(decks.map((deck) => [deck.id, deck]));
  const descendantsByDeck = new Map(decks.map((deck) => [deck.id, new Set([deck.id])]));
  for (const deck of decks) {
    let parent = deckById.get(deck.parentId);
    const visited = new Set([deck.id]);
    while (parent && !visited.has(parent.id)) {
      descendantsByDeck.get(parent.id)?.add(deck.id);
      visited.add(parent.id);
      parent = deckById.get(parent.parentId);
    }
  }
  const deckIds = deckId === "all"
    ? new Set(decks.map((deck) => deck.id))
    : new Set(descendantsByDeck.get(deckId) || [deckId]);
  const startOfDay = localDayStart(now);
  const reviewedToday = new Map();
  for (const review of reviews) {
    if (review.reviewedAt < startOfDay) continue;
    const entry = reviewedToday.get(review.deckId) || { new: 0, review: 0 };
    entry[review.kind === "new" ? "new" : "review"] += 1;
    reviewedToday.set(review.deckId, entry);
  }
  const candidates = cards.filter((card) => deckIds.has(card.deckId));
  const countInScope = (counts, scopeId, kind) => {
    let total = 0;
    for (const id of descendantsByDeck.get(scopeId) || [scopeId]) total += counts.get(id)?.[kind] || 0;
    return total;
  };
  const withinDailyLimit = (card, kind, planned) => {
    let deck = deckById.get(card.deckId);
    const visited = new Set();
    while (deck && !visited.has(deck.id)) {
      visited.add(deck.id);
      const alreadyReviewed = countInScope(reviewedToday, deck.id, kind);
      const queued = countInScope(planned, deck.id, kind);
      const limit = deck[kind === "new" ? "dailyNewLimit" : "dailyReviewLimit"] ?? (kind === "new" ? 20 : 200);
      if (alreadyReviewed + queued >= limit) return false;
      deck = deckById.get(deck.parentId);
    }
    return true;
  };
  const plannedReviews = new Map();
  const dueReview = candidates.filter((card) => card.state !== "new" && (cram || card.dueAt <= now))
    .sort((a, b) => a.dueAt - b.dueAt)
    .filter((card) => {
      if (cram) return true;
      if (!withinDailyLimit(card, "review", plannedReviews)) return false;
      const counts = plannedReviews.get(card.deckId) || { new: 0, review: 0 };
      counts.review += 1;
      plannedReviews.set(card.deckId, counts);
      return true;
    });
  const plannedNew = new Map();
  const newCards = candidates.filter((card) => card.state === "new")
    .sort((a, b) => {
      if (a.deckId === b.deckId) {
        const orderA = Number.isFinite(a.position) ? a.position : a.createdAt || 0;
        const orderB = Number.isFinite(b.position) ? b.position : b.createdAt || 0;
        return orderA - orderB || (a.clozeNumber || 0) - (b.clozeNumber || 0);
      }
      return (a.createdAt || 0) - (b.createdAt || 0);
    })
    .filter((card) => {
      if (cram) return true;
      if (!withinDailyLimit(card, "new", plannedNew)) return false;
      const counts = plannedNew.get(card.deckId) || { new: 0, review: 0 };
      counts.new += 1;
      plannedNew.set(card.deckId, counts);
      return true;
    });
  return [...dueReview, ...newCards];
}
