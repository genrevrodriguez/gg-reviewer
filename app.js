import { db } from "./db.js";
import { formatInterval, getQueue, schedulePreview } from "./scheduler.js";
import { parseApkg } from "./anki.js";
import { cleanHtml, containsCloze, downloadFile, getClozeNumbers, makeId, parseDelimitedNotes, renderCloze, toCsv } from "./formats.js";

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];
const elements = {
  deckList: $("#deck-list"), deckSummary: $("#deck-summary"), cardList: $("#card-list"),
  studyDeck: $("#study-deck"), studyReady: $("#study-ready-count"), cardDialog: $("#card-dialog"), deckDialog: $("#deck-dialog"),
  toast: $("#toast")
};
let decks = [];
let cards = [];
let reviews = [];
let settings = {};
let queue = [];
let queueIndex = 0;
let currentCard = null;
let answerShown = false;
let studyEditCardId = null;
let toastTimer;
let pointerCardDrag = null;
let occlusionImageData = "";
let occlusionRegions = [];
let drawingOcclusion = null;
const collapsedDeckIds = new Set();

const legacyStarterDeckIds = new Set(["deck-pharm", "deck-med-surg", "deck-priority"]);
const legacyStarterCardKeys = new Set([
  JSON.stringify(["deck-pharm", "A client taking warfarin has an INR of 5.2 and no bleeding. What is the priority nursing action?", "Hold the next dose and notify the prescriber."]),
  JSON.stringify(["deck-pharm", "Before administering digoxin, which assessment is essential?", "Count the apical pulse for one full minute."]),
  JSON.stringify(["deck-med-surg", "A client with COPD is increasingly drowsy after oxygen is increased. What should the nurse do first?", "Assess respiratory status and oxygenation, then promptly escalate care."]),
  JSON.stringify(["deck-med-surg", "A client with suspected stroke arrives in the ED. Which diagnostic test is anticipated first?", "Noncontrast CT of the head."]),
  JSON.stringify(["deck-priority", "Which task is appropriate to delegate to experienced assistive personnel (AP)?", "Ambulate a stable postoperative client whose mobility plan is established."])
]);

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function deckHierarchy() {
  const deckById = new Map(decks.map((deck) => [deck.id, deck]));
  const childrenByParent = new Map(decks.map((deck) => [deck.id, []]));
  const hasParent = (deck) => deck.parentId && deck.parentId !== deck.id && deckById.has(deck.parentId);
  for (const deck of decks) {
    if (hasParent(deck)) childrenByParent.get(deck.parentId).push(deck);
  }
  const flattened = [];
  const visited = new Set();
  const visit = (deck, depth) => {
    if (visited.has(deck.id)) return;
    visited.add(deck.id);
    flattened.push({ deck, depth });
    for (const child of childrenByParent.get(deck.id) || []) visit(child, depth + 1);
  };
  for (const deck of decks) if (!hasParent(deck)) visit(deck, 0);
  for (const deck of decks) visit(deck, 0);
  return { childrenByParent, flattened };
}

function getDeckScopeIds(deckId, hierarchy = deckHierarchy()) {
  const ids = new Set();
  const visit = (id) => {
    if (ids.has(id)) return;
    ids.add(id);
    for (const child of hierarchy.childrenByParent.get(id) || []) visit(child.id);
  };
  visit(deckId);
  return ids;
}

function compareCardOrder(a, b) {
  const positionA = Number.isFinite(a.position) ? a.position : a.createdAt || 0;
  const positionB = Number.isFinite(b.position) ? b.position : b.createdAt || 0;
  return positionA - positionB || (a.clozeNumber || 0) - (b.clozeNumber || 0) || String(a.id).localeCompare(String(b.id));
}

function notify(message) {
  elements.toast.textContent = message;
  elements.toast.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => elements.toast.classList.remove("visible"), 3200);
}

function showError(error) {
  console.error(error);
  notify(error instanceof Error ? error.message : "Something went wrong. Please try again.");
}

async function refreshData() {
  [decks, cards, reviews, settings] = await Promise.all([db.decks(), db.cards(), db.reviews(), db.settings()]);
  renderAll();
}

async function removeLegacyStarterContent() {
  const [storedDecks, storedCards, storedSettings] = await Promise.all([db.decks(), db.cards(), db.settings()]);
  if (storedSettings.legacyStarterContentRemoved) return;
  const removedCardIds = new Set(storedCards
    .filter((card) => (!card.type || card.type === "basic")
      && legacyStarterCardKeys.has(JSON.stringify([card.deckId, card.front, card.back])))
    .map((card) => card.id));
  await db.deleteCardsAndReviews([...removedCardIds]);
  const removableDecks = storedDecks.filter((deck) => legacyStarterDeckIds.has(deck.id)
    && !storedCards.some((card) => card.deckId === deck.id && !removedCardIds.has(card.id))
    && !storedDecks.some((child) => child.parentId === deck.id));
  for (const deck of removableDecks) await db.deleteDeck(deck.id);
  await db.saveSettings({ ...storedSettings, legacyStarterContentRemoved: true });
}

function renderAll() {
  renderDeckOptions();
  renderDecks();
  renderCards();
  renderStats();
  updateStudyReady();
  $("#export-deck").disabled = decks.length === 0;
  $("#export-deck-select").disabled = decks.length === 0;
  $("#import-target-deck").disabled = decks.length === 0;
}

function renderDeckOptions() {
  const hierarchy = deckHierarchy();
  const deckOptions = hierarchy.flattened.map(({ deck, depth }) => `<option value="${escapeHtml(deck.id)}">${"↳ ".repeat(depth)}${escapeHtml(deck.name)}</option>`).join("");
  const preserve = (select) => select.value;
  const filters = [$("#study-deck"), $("#filter-deck"), $("#edit-deck"), $("#export-deck-select"), $("#import-target-deck")];
  for (const select of filters) {
    const old = preserve(select);
    if (select.id === "study-deck") select.innerHTML = `<option value="all">All decks</option>${deckOptions}`;
    else if (select.id === "filter-deck") select.innerHTML = `<option value="">All decks</option>${deckOptions}`;
    else select.innerHTML = deckOptions || `<option value="">Create a deck first</option>`;
    if ([...select.options].some((option) => option.value === old)) select.value = old;
  }
  const editingId = $("#edit-deck-id").value;
  const excludedIds = editingId ? getDeckScopeIds(editingId, hierarchy) : new Set();
  const parentSelect = $("#deck-parent");
  const oldParent = parentSelect.value;
  parentSelect.innerHTML = `<option value="">Top-level deck</option>${hierarchy.flattened
    .filter(({ deck }) => !excludedIds.has(deck.id))
    .map(({ deck, depth }) => `<option value="${escapeHtml(deck.id)}">${"↳ ".repeat(depth)}${escapeHtml(deck.name)}</option>`).join("")}`;
  if ([...parentSelect.options].some((option) => option.value === oldParent)) parentSelect.value = oldParent;
}

function renderDecks() {
  const newCount = cards.filter((card) => card.state === "new").length;
  const dueCount = cards.filter((card) => card.state !== "new" && card.dueAt <= Date.now()).length;
  elements.deckSummary.innerHTML = `<div class="summary-box"><strong>${cards.length}</strong><span>Total cards</span></div><div class="summary-box"><strong>${dueCount}</strong><span>Reviews due</span></div><div class="summary-box"><strong>${newCount}</strong><span>New cards</span></div>`;
  if (!decks.length) {
    elements.deckList.innerHTML = `<div class="empty-state">No decks yet. Create a deck or import one to get started.</div>`;
    return;
  }
  const hierarchy = deckHierarchy();
  const renderNode = (deck, depth, visited) => {
    if (visited.has(deck.id)) return "";
    visited.add(deck.id);
    const children = hierarchy.childrenByParent.get(deck.id) || [];
    const directCards = cards.filter((card) => card.deckId === deck.id).sort(compareCardOrder);
    const scopeIds = getDeckScopeIds(deck.id, hierarchy);
    const scopedCards = cards.filter((card) => scopeIds.has(card.deckId));
    const due = scopedCards.filter((card) => card.state === "new" || card.dueAt <= Date.now());
    const dueNew = due.filter((card) => card.state === "new").length;
    const dueReview = due.length - dueNew;
    const learned = scopedCards.filter((card) => card.state !== "new").length;
    const percentage = scopedCards.length ? Math.round(learned / scopedCards.length * 100) : 0;
    const reviewCount = reviews.filter((review) => scopeIds.has(review.deckId)).length;
    const collapsed = collapsedDeckIds.has(deck.id);
    const childMarkup = children.map((child) => renderNode(child, depth + 1, visited)).join("");
    const hasChildren = children.length > 0;
    const hasContent = hasChildren || directCards.length > 0;
    const cardMarkup = directCards.map((card) => {
      const prompt = String(card.front || "").replace(/\s+/g, " ").trim();
      const cardLabel = prompt.slice(0, 80) || "card";
      const front = card.type === "cloze"
        ? renderCloze(card.front, false, card.clozeNumber)
        : escapeHtml(card.front || (card.type === "image-occlusion" ? "Image occlusion" : ""));
      return `<div class="deck-tree-card" role="listitem" data-tree-card="${escapeHtml(card.id)}">
        <button class="tree-card-grip" type="button" draggable="true" data-drag-card="${escapeHtml(card.id)}" aria-label="Drag to reorder or move ${escapeHtml(cardLabel)}">⠿</button>
        <div class="deck-tree-card-content"><div class="deck-tree-card-meta"><span>${card.type === "cloze" ? `Cloze c${escapeHtml(card.clozeNumber)}` : card.type === "image-occlusion" ? "Image occlusion" : "Basic"}</span><span>${escapeHtml(card.state)}</span></div><div class="deck-tree-card-front">${front}</div>${card.back ? `<div class="deck-tree-card-back">${escapeHtml(card.back)}</div>` : ""}</div>
        <div class="tree-card-actions"><button class="mini-button tree-card-order" type="button" data-order-card="${escapeHtml(card.id)}" data-order-direction="up" aria-label="Move ${escapeHtml(cardLabel)} earlier" title="Move earlier">↑</button><button class="mini-button tree-card-order" type="button" data-order-card="${escapeHtml(card.id)}" data-order-direction="down" aria-label="Move ${escapeHtml(cardLabel)} later" title="Move later">↓</button><button class="mini-button tree-card-move" type="button" data-move-card="${escapeHtml(card.id)}" aria-label="Move ${escapeHtml(cardLabel)} to another deck">Move</button></div>
      </div>`;
    }).join("");
    const contentMarkup = cardMarkup + childMarkup;
    return `<div class="deck-tree-node" role="listitem" data-drop-deck="${escapeHtml(deck.id)}">
      <div class="deck-tree-row" style="--tree-offset:${Math.min(depth * 20, 280)}px">
        ${hasContent ? `<button class="tree-toggle" type="button" data-toggle-deck="${escapeHtml(deck.id)}" aria-label="${collapsed ? "Expand" : "Collapse"} ${escapeHtml(deck.name)}" aria-expanded="${!collapsed}">${collapsed ? "▸" : "▾"}</button>` : '<span class="tree-toggle-spacer"></span>'}
        <div class="deck-tree-info"><div class="deck-tree-title"><h3>${escapeHtml(deck.name)}</h3>${hasChildren ? `<span class="subdeck-count">${children.length} ${children.length === 1 ? "subdeck" : "subdecks"}</span>` : ""}</div>
          <div class="deck-count">${scopedCards.length} cards${hasChildren ? " · including subdecks" : ""} · ${reviewCount} reviews completed</div>
          <div class="deck-progress"><span>${percentage}% learned</span><div class="progress-track"><div class="progress-fill" style="width:${percentage}%"></div></div></div>
          <div class="deck-due"><span class="due-new">${dueNew} new</span><span class="due-review">${dueReview} due</span></div>
        </div>
        <div class="deck-actions"><button class="mini-button subdeck-button" data-add-subdeck="${escapeHtml(deck.id)}" title="Add subdeck" aria-label="Add subdeck under ${escapeHtml(deck.name)}">＋ <span>Subdeck</span></button><button class="mini-button" data-deck-export="${escapeHtml(deck.id)}" title="Export deck" aria-label="Export ${escapeHtml(deck.name)}">↗</button><button class="mini-button" data-deck-edit="${escapeHtml(deck.id)}" title="Deck settings" aria-label="Settings for ${escapeHtml(deck.name)}">⚙</button><button class="mini-button study-deck-button" data-study-deck="${escapeHtml(deck.id)}">Study →</button></div>
      </div>
      ${hasContent ? `<div class="deck-tree-children ${collapsed ? "hidden" : ""}" role="list" aria-label="${escapeHtml(deck.name)} cards and subdecks">${contentMarkup}</div>` : ""}
    </div>`;
  };
  const visited = new Set();
  elements.deckList.innerHTML = hierarchy.flattened
    .filter(({ depth }) => depth === 0)
    .map(({ deck }) => renderNode(deck, 0, visited)).join("");
  for (const deck of decks) {
    if (!visited.has(deck.id)) elements.deckList.insertAdjacentHTML("beforeend", renderNode(deck, 0, visited));
  }
}

function renderCards() {
  const query = $("#card-search").value.trim().toLowerCase();
  const deckFilter = $("#filter-deck").value;
  const deckScope = deckFilter ? getDeckScopeIds(deckFilter) : null;
  const filtered = cards.filter((card) => {
    const deck = decks.find((item) => item.id === card.deckId);
    const text = [card.front, card.back, card.rationale, card.safety, ...(card.tags || []), deck?.name].join(" ").toLowerCase();
    return (!deckScope || deckScope.has(card.deckId)) && (!query || text.includes(query));
  }).sort((a, b) => b.createdAt - a.createdAt);
  $("#card-count").textContent = `${filtered.length} ${filtered.length === 1 ? "card" : "cards"}${query || deckFilter ? " found" : " in your library"}`;
  if (!filtered.length) {
    elements.cardList.innerHTML = `<div class="empty-state">${cards.length ? "No cards match those filters." : "Your library is empty. Add a card or import an Anki text export."}</div>`;
    return;
  }
  const deckNames = new Map(decks.map((deck) => [deck.id, deck.name]));
  elements.cardList.innerHTML = filtered.map((card) => `<article class="library-card"><span class="tag-pill">${escapeHtml(deckNames.get(card.deckId) || "Unknown deck")}</span>${card.type === "cloze" || card.type === "image-occlusion" ? `<span class="tag-pill cloze-type-pill">${card.type === "cloze" ? `Cloze c${escapeHtml(card.clozeNumber)}` : "Image occlusion"}</span>` : ""}<div class="library-card-content"><h3>${card.type === "cloze" ? renderCloze(card.front, false, card.clozeNumber) : escapeHtml(card.front || (card.type === "image-occlusion" ? "Image occlusion" : ""))}</h3><p>${escapeHtml(card.back)}</p></div><span class="muted">${escapeHtml(card.state)}</span><button class="mini-button" data-edit-card="${escapeHtml(card.id)}" aria-label="Edit card">✎</button></article>`).join("");
}

function renderStats() {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const todayCount = reviews.filter((review) => review.reviewedAt >= today.getTime()).length;
  const week = Date.now() - 7 * 86400000;
  const weekCount = reviews.filter((review) => review.reviewedAt >= week).length;
  const mature = cards.filter((card) => card.state === "review" && card.intervalDays >= 21).length;
  $("#stats-grid").innerHTML = `<div class="stat-card"><strong>${todayCount}</strong><span>Reviews today</span></div><div class="stat-card"><strong>${weekCount}</strong><span>Reviews this week</span></div><div class="stat-card"><strong>${cards.length}</strong><span>Cards in library</span></div><div class="stat-card"><strong>${mature}</strong><span>Mature cards · 21+ days</span></div>`;
}

function updateStudyReady() {
  const chosen = $("#study-deck").value || "all";
  const currentQueue = getQueue(cards, reviews, decks, chosen, $("#cram-mode").checked);
  const reviewCount = currentQueue.filter((card) => card.state !== "new").length;
  const newCount = currentQueue.length - reviewCount;
  elements.studyReady.textContent = `${reviewCount} due ${reviewCount === 1 ? "review" : "reviews"} · ${newCount} ${newCount === 1 ? "new card" : "new cards"} available`;
  $("#start-study").disabled = !currentQueue.length;
  $("#start-study").textContent = currentQueue.length ? `Start studying · ${currentQueue.length} cards →` : "Nothing due right now";
}

function shuffleCards(items) {
  for (let index = items.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    [items[index], items[swapIndex]] = [items[swapIndex], items[index]];
  }
}

function setView(name) {
  $$(".tab").forEach((tab) => tab.classList.toggle("active", tab.dataset.view === name));
  $$(".view").forEach((view) => view.classList.toggle("active", view.id === `view-${name}`));
  if (name === "study") updateStudyReady();
}

function showCardEditor(card = null, fromStudy = false) {
  studyEditCardId = fromStudy ? card?.id || null : null;
  $("#card-form").reset();
  $("#edit-card-id").value = card?.id || "";
  $("#card-dialog-title").textContent = card ? "Edit card" : "Create a card";
  $("#delete-card").classList.toggle("hidden", !card);
  $("#edit-type").value = card?.type || "basic";
  const cardGroup = card?.noteId ? cards.filter((item) => item.noteId === card.noteId) : card ? [card] : [];
  occlusionImageData = card?.imageData || "";
  $("#occlusion-hide-all").checked = card?.occlusionMode === "all";
  occlusionRegions = Array.isArray(card?.occlusionRegions)
    ? card.occlusionRegions.map((region, index) => ({ ...region, id: region.id || `${card.id}-${index}`, label: region.label || "" }))
    : cardGroup
      .filter((item) => item.type === "image-occlusion" && item.occlusion)
      .map((item) => ({ id: item.regionId || item.id, ...item.occlusion, label: item.occlusionLabel || "" }));
  if (card?.type === "image-occlusion" && !occlusionRegions.length && card.occlusion) {
    occlusionRegions = [{ id: card.regionId || card.id, ...card.occlusion, label: card.occlusionLabel || "" }];
  }
  if (card) {
    $("#edit-deck").value = card.deckId;
    $("#edit-front").value = card.front;
    $("#edit-back").value = card.back;
    $("#edit-rationale").value = card.rationale || "";
    $("#edit-safety").value = card.safety || "";
    $("#edit-tags").value = (card.tags || []).join(", ");
  }
  updateCardTypeFields();
  renderOcclusionEditor();
  elements.cardDialog.showModal();
}

function updateCardTypeFields() {
  const isCloze = $("#edit-type").value === "cloze";
  const isImageOcclusion = $("#edit-type").value === "image-occlusion";
  $("#edit-front").required = !isImageOcclusion;
  $("#edit-front-label").innerHTML = isImageOcclusion
    ? 'Front / prompt <span class="label-hint">optional</span>'
    : 'Front / prompt <span class="required">*</span>';
  $("#edit-back").required = !isCloze && !isImageOcclusion;
  $("#edit-back-label").innerHTML = isCloze || isImageOcclusion
    ? 'Back / answer <span class="label-hint">optional</span>'
    : 'Back / answer <span class="required">*</span>';
  $("#edit-front").placeholder = isCloze
    ? "Example: The antidote for heparin is {{c1::protamine}}."
    : isImageOcclusion ? "Prompt shown with the image, e.g. Identify the occluded structure." : "What should you recall?";
  $("#edit-back").placeholder = isImageOcclusion ? "Optional shared answer" : "The answer";
  $("#cloze-help").classList.toggle("hidden", !isCloze);
  $("#cloze-tools").classList.toggle("hidden", !isCloze);
  $("#image-occlusion-tools").classList.toggle("hidden", !isImageOcclusion);
}

function percentage(value) {
  return Math.max(0, Math.min(100, Number(value) * 100));
}

function renderOcclusionEditor() {
  const image = $("#image-occlusion-preview");
  const editor = $("#image-occlusion-editor");
  editor.classList.toggle("hidden", !occlusionImageData);
  if (occlusionImageData && image.src !== occlusionImageData) image.src = occlusionImageData;
  $("#image-occlusion-region-layer").innerHTML = occlusionRegions.map((region, index) =>
    `<div class="io-editor-mask" style="left:${percentage(region.x)}%;top:${percentage(region.y)}%;width:${percentage(region.width)}%;height:${percentage(region.height)}%"><span>${index + 1}</span></div>`
  ).join("");
  $("#image-occlusion-regions").innerHTML = occlusionRegions.map((region, index) =>
    `<div class="io-region-row"><span class="io-region-number">${index + 1}</span><label>Answer for box ${index + 1} <span class="label-hint">optional</span><input type="text" data-occlusion-label="${escapeHtml(region.id)}" value="${escapeHtml(region.label)}" placeholder="Optional label"></label><button class="mini-button" type="button" data-remove-occlusion="${escapeHtml(region.id)}" aria-label="Remove box ${index + 1}">×</button></div>`
  ).join("");
  $("#clear-occlusion-regions").classList.toggle("hidden", !occlusionRegions.length);
}

async function prepareOcclusionImage(file) {
  if (!file || !file.type.startsWith("image/")) throw new Error("Choose a supported image file.");
  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("Could not read that image. Choose a PNG, JPEG, or WebP file."));
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("This browser cannot process the selected image.");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL("image/jpeg", 0.84);
}

function occlusionPoint(event) {
  const bounds = $("#image-occlusion-stage").getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (event.clientX - bounds.left) / bounds.width)),
    y: Math.max(0, Math.min(1, (event.clientY - bounds.top) / bounds.height))
  };
}

function updateOcclusionDraft(point) {
  if (!drawingOcclusion) return;
  const left = Math.min(drawingOcclusion.startX, point.x);
  const top = Math.min(drawingOcclusion.startY, point.y);
  const width = Math.abs(point.x - drawingOcclusion.startX);
  const height = Math.abs(point.y - drawingOcclusion.startY);
  const draft = $("#image-occlusion-draft");
  draft.style.left = `${left * 100}%`;
  draft.style.top = `${top * 100}%`;
  draft.style.width = `${width * 100}%`;
  draft.style.height = `${height * 100}%`;
  draft.classList.remove("hidden");
}

function makeClozeFromSelection() {
  const prompt = $("#edit-front");
  const { selectionStart: start, selectionEnd: end } = prompt;
  if (start === end) {
    notify("Select some prompt text first.");
    prompt.focus();
    return;
  }
  const selected = prompt.value.slice(start, end);
  if (containsCloze(selected)) {
    notify("That selection already contains a cloze deletion.");
    prompt.focus();
    return;
  }
  const indices = [...prompt.value.matchAll(/\{\{c(\d+)::/gi)].map((match) => Number(match[1]));
  const nextIndex = indices.length ? Math.max(...indices) + 1 : 1;
  const hint = $("#cloze-hint").value.trim().replace(/\}\}/g, "");
  const replacement = hint
    ? `{{c${nextIndex}::${selected}::${hint}}}`
    : `{{c${nextIndex}::${selected}}}`;
  prompt.setRangeText(replacement, start, end, "select");
  prompt.focus();
}

function showDeckEditor(deck = null) {
  $("#deck-form").reset();
  $("#edit-deck-id").value = deck?.id || "";
  $("#delete-deck").classList.toggle("hidden", !deck);
  renderDeckOptions();
  $("#deck-dialog-title").textContent = deck ? "Deck settings" : "Create a deck";
  $("#deck-name").value = deck?.name || "";
  $("#deck-new-limit").value = deck?.dailyNewLimit ?? 20;
  $("#deck-review-limit").value = deck?.dailyReviewLimit ?? 200;
  $("#deck-parent").value = deck?.parentId || "";
  elements.deckDialog.showModal();
}

async function deleteDeckTree() {
  const deckId = $("#edit-deck-id").value;
  const deck = decks.find((item) => item.id === deckId);
  if (!deck) throw new Error("Choose a deck to delete.");
  const deckIds = getDeckScopeIds(deckId);
  const cardIds = cards.filter((card) => deckIds.has(card.deckId)).map((card) => card.id);
  const cardIdSet = new Set(cardIds);
  const reviewCount = reviews.filter((review) => cardIdSet.has(review.cardId)).length;
  const subdeckCount = deckIds.size - 1;
  if (!confirm(`Delete "${deck.name}" and its ${subdeckCount} subdeck${subdeckCount === 1 ? "" : "s"}, ${cardIds.length} card${cardIds.length === 1 ? "" : "s"}, and ${reviewCount} review record${reviewCount === 1 ? "" : "s"}? This cannot be undone.`)) return;
  await db.deleteDecksAndCards([...deckIds]);
  if (queue.some((card) => deckIds.has(card.deckId))) {
    queue = [];
    queueIndex = 0;
    currentCard = null;
    answerShown = false;
    $("#study-session").classList.add("hidden");
    $("#study-setup").classList.remove("hidden");
  }
  elements.deckDialog.close();
  await refreshData();
  notify(`Deleted "${deck.name}" and its contents.`);
}

function showCardMoveDialog(cardId) {
  const card = cards.find((item) => item.id === cardId);
  if (!card) return;
  const options = deckHierarchy().flattened
    .filter(({ deck }) => deck.id !== card.deckId)
    .map(({ deck, depth }) => `<option value="${escapeHtml(deck.id)}">${"↳ ".repeat(depth)}${escapeHtml(deck.name)}</option>`)
    .join("");
  if (!options) {
    notify("Create another deck before moving this card.");
    return;
  }
  $("#move-card-id").value = cardId;
  $("#move-card-deck").innerHTML = `<option value="">Choose a destination</option>${options}`;
  $("#move-card-dialog").showModal();
}

async function moveCardToDeck(cardId, targetDeckId) {
  const card = cards.find((item) => item.id === cardId);
  if (!card || !decks.some((deck) => deck.id === targetDeckId)) {
    throw new Error("Choose a valid card and destination deck.");
  }
  if (card.deckId === targetDeckId) return;
  const group = card.noteId ? cards.filter((item) => item.noteId === card.noteId) : [card];
  const groupIds = new Set(group.map((item) => item.id));
  const destinationCards = cards.filter((item) => item.deckId === targetDeckId && !groupIds.has(item.id)).sort(compareCardOrder);
  const orderedIds = [...destinationCards, ...group.sort(compareCardOrder)].map((item) => item.id);
  await db.moveCardsToDeck([...groupIds], targetDeckId, orderedIds);
  await refreshData();
  const destination = decks.find((deck) => deck.id === targetDeckId);
  const groupLabel = group[0].type === "image-occlusion" ? "image occlusion cards" : "cloze cards";
  notify(`Moved ${group.length === 1 ? "card" : groupLabel} to ${destination.name}.`);
}

function getReorderBlock(cardId, orderedCards) {
  const card = orderedCards.find((item) => item.id === cardId);
  const blockIds = new Set(card?.noteId
    ? orderedCards.filter((item) => item.noteId === card.noteId).map((item) => item.id)
    : [cardId]);
  const blockStart = orderedCards.findIndex((item) => blockIds.has(item.id));
  return {
    blockIds,
    block: orderedCards.filter((item) => blockIds.has(item.id)),
    remaining: orderedCards.filter((item) => !blockIds.has(item.id)),
    insertionIndex: orderedCards.slice(0, blockStart).filter((item) => !blockIds.has(item.id)).length
  };
}

async function saveReorderedCards(orderedCards) {
  await db.saveCardOrder(orderedCards.map((card, position) => ({ ...card, position })));
  await refreshData();
}

async function reorderCardBefore(cardId, targetCardId, before) {
  const card = cards.find((item) => item.id === cardId);
  const target = cards.find((item) => item.id === targetCardId);
  if (!card || !target || card.id === target.id) return;
  const orderedCards = cards.filter((item) => item.deckId === card.deckId).sort(compareCardOrder);
  const { blockIds, block, remaining } = getReorderBlock(cardId, orderedCards);
  if (card.deckId !== target.deckId) {
    const destination = cards.filter((item) => item.deckId === target.deckId).sort(compareCardOrder);
    if (!destination.some((item) => item.id === targetCardId)) return;
    const targetGroup = getReorderBlock(targetCardId, destination);
    destination.splice(targetGroup.insertionIndex + (before ? 0 : targetGroup.block.length), 0, ...block);
    await db.moveCardsToDeck([...blockIds], target.deckId, destination.map((item) => item.id));
    await refreshData();
    const groupLabel = block[0].type === "image-occlusion" ? "image occlusion cards" : "cloze cards";
    notify(`Moved ${block.length === 1 ? "card" : groupLabel} to the selected position.`);
    return;
  }
  if (blockIds.has(targetCardId)) return;
  if (!remaining.some((item) => item.id === targetCardId)) return;
  const targetGroup = getReorderBlock(targetCardId, remaining);
  remaining.splice(targetGroup.insertionIndex + (before ? 0 : targetGroup.block.length), 0, ...block);
  await saveReorderedCards(remaining);
  notify("Card order updated.");
}

async function reorderCardByStep(cardId, direction) {
  const card = cards.find((item) => item.id === cardId);
  if (!card) return;
  const orderedCards = cards.filter((item) => item.deckId === card.deckId).sort(compareCardOrder);
  const { block, remaining, insertionIndex } = getReorderBlock(cardId, orderedCards);
  const nextIndex = direction === "up" ? insertionIndex - 1 : insertionIndex + 1;
  if (nextIndex < 0 || nextIndex > remaining.length) return;
  remaining.splice(nextIndex, 0, ...block);
  await saveReorderedCards(remaining);
  notify("Card order updated.");
}

function deckNodeAtPoint(x, y) {
  return document.elementFromPoint(x, y)?.closest(".deck-tree-node[data-drop-deck]") || null;
}

function cardNodeAtPoint(x, y) {
  return document.elementFromPoint(x, y)?.closest(".deck-tree-card[data-tree-card]") || null;
}

function setDeckDropTarget(node) {
  document.querySelectorAll(".deck-tree-card.order-drop-before, .deck-tree-card.order-drop-after").forEach((card) => card.classList.remove("order-drop-before", "order-drop-after"));
  document.querySelectorAll(".deck-tree-row.drop-target").forEach((row) => row.classList.remove("drop-target"));
  node?.querySelector(".deck-tree-row")?.classList.add("drop-target");
}

function setCardDropTarget(cardNode, before) {
  document.querySelectorAll(".deck-tree-card.order-drop-before, .deck-tree-card.order-drop-after").forEach((card) => card.classList.remove("order-drop-before", "order-drop-after"));
  document.querySelectorAll(".deck-tree-row.drop-target").forEach((row) => row.classList.remove("drop-target"));
  cardNode?.classList.add(before ? "order-drop-before" : "order-drop-after");
}

function clearDeckDragStyles() {
  document.querySelectorAll(".deck-tree-card.dragging").forEach((row) => row.classList.remove("dragging"));
  document.querySelectorAll(".deck-tree-card.order-drop-before, .deck-tree-card.order-drop-after").forEach((row) => row.classList.remove("order-drop-before", "order-drop-after"));
  document.querySelectorAll(".deck-tree-row.drop-target").forEach((row) => row.classList.remove("drop-target"));
  document.body.classList.remove("deck-card-dragging");
}

function stripCardTypeFields(card) {
  const {
    clozeNumber: _clozeNumber,
    imageData: _imageData,
    noteId: _noteId,
    occlusion: _occlusion,
    occlusionLabel: _occlusionLabel,
    occlusionMode: _occlusionMode,
    occlusionRegions: _occlusionRegions,
    regionId: _regionId,
    sourceOcclusionOrd: _sourceOcclusionOrd,
    ...base
  } = card || {};
  return base;
}

async function saveCard(event) {
  event.preventDefault();
  const id = $("#edit-card-id").value;
  const prior = cards.find((card) => card.id === id);
  const editedFromStudy = studyEditCardId === id;
  const priorGroup = prior?.noteId ? cards.filter((card) => card.noteId === prior.noteId) : prior ? [prior] : [];
  const sourceOcclusionGroup = prior?.sourceOcclusionOrd === undefined
    ? priorGroup
    : priorGroup.filter((item) => item.sourceOcclusionOrd === prior.sourceOcclusionOrd);
  const type = $("#edit-type").value;
  const front = $("#edit-front").value.trim();
  const back = $("#edit-back").value.trim();
  if (type === "cloze" && !containsCloze(front)) {
    notify("Add at least one deletion using {{c1::answer}} syntax.");
    return;
  }
  const fields = {
    deckId: $("#edit-deck").value, front, back,
    rationale: $("#edit-rationale").value.trim(), safety: $("#edit-safety").value.trim(),
    tags: [...new Set($("#edit-tags").value.split(",").map((tag) => tag.trim()).filter(Boolean))]
  };
  if (type === "image-occlusion") {
    if (!occlusionImageData) {
      notify("Choose an image for the occlusion cards.");
      return;
    }
    if (!occlusionRegions.length) {
      notify("Draw at least one box over the image.");
      return;
    }
    const existingOcclusionCards = sourceOcclusionGroup.filter((item) => item.type === "image-occlusion");
    if ($("#occlusion-hide-all").checked && existingOcclusionCards.length > 1) {
      const removedCardCount = existingOcclusionCards.length - 1;
      if (!confirm(`Combine these ${existingOcclusionCards.length} image-occlusion cards into one? This deletes ${removedCardCount} other ${removedCardCount === 1 ? "card" : "cards"} and their review history. The card you are editing keeps its schedule.`)) return;
    }
    const noteId = existingOcclusionCards[0]?.noteId || (prior?.type === "image-occlusion" ? prior.noteId : makeId("note"));
    const byRegion = new Map();
    for (const item of existingOcclusionCards) {
      if (Array.isArray(item.occlusionRegions) && item.occlusionRegions.length) {
        item.occlusionRegions.forEach((region, index) => byRegion.set(region.id, index === 0 ? item : null));
      } else {
        byRegion.set(item.regionId || item.id, item);
      }
    }
    const lastPosition = cards.filter((item) => item.deckId === fields.deckId)
      .reduce((maximum, item) => Math.max(maximum, Number.isFinite(item.position) ? item.position : item.createdAt || 0), 0);
    const createCardState = () => ({ id: makeId("card"), state: "new", ease: 2.5, intervalDays: 0, repetitions: 0, dueAt: 0, createdAt: Date.now() });
    let savedCards;
    if ($("#occlusion-hide-all").checked) {
      const existing = existingOcclusionCards.find((item) => item.id === id) || existingOcclusionCards[0] || (prior?.type === "basic" ? prior : null);
      const firstRegion = occlusionRegions[0];
      const defaults = createCardState();
      savedCards = [{
        ...defaults,
        ...stripCardTypeFields(existing),
        ...fields,
        id: existing?.id || defaults.id,
        position: existing?.position ?? lastPosition + 1,
        back,
        type,
        noteId,
        regionId: firstRegion.id,
        imageData: occlusionImageData,
        occlusionMode: "all",
        occlusionRegions: occlusionRegions.map((region) => ({ ...region, label: region.label.trim() })),
        occlusion: { x: firstRegion.x, y: firstRegion.y, width: firstRegion.width, height: firstRegion.height },
        occlusionLabel: firstRegion.label.trim(),
        ...(prior?.sourceOcclusionOrd === undefined ? {} : { sourceOcclusionOrd: prior.sourceOcclusionOrd })
      }];
    } else {
      savedCards = occlusionRegions.map((region, index) => {
        const existing = byRegion.get(region.id) || (index === 0 && prior?.type === "basic" ? prior : null);
        const label = region.label.trim();
        const defaults = createCardState();
        return {
          ...defaults,
          ...stripCardTypeFields(existing),
          ...fields,
          id: existing?.id || defaults.id,
          position: existing?.position ?? lastPosition + index + 1,
          back: label || back,
          type,
          noteId,
          regionId: region.id,
          imageData: occlusionImageData,
          occlusion: { x: region.x, y: region.y, width: region.width, height: region.height },
          occlusionLabel: label,
          ...(prior?.sourceOcclusionOrd === undefined ? {} : { sourceOcclusionOrd: prior.sourceOcclusionOrd })
        };
      });
    }
    const savedIds = new Set(savedCards.map((item) => item.id));
    const removedIds = sourceOcclusionGroup.filter((item) => !savedIds.has(item.id)).map((item) => item.id);
    await db.saveCardGroup(savedCards, removedIds);
  } else if (type === "cloze") {
    const noteId = prior?.noteId || makeId("note");
    const byNumber = new Map(priorGroup.filter((card) => card.type === "cloze").map((card) => [card.clozeNumber, card]));
    const numbers = getClozeNumbers(front);
    const savedCards = numbers.map((number, index) => {
      const existing = byNumber.get(number) || (prior?.type !== "cloze" && index === 0 ? prior : null);
      const {
        imageData: _imageData,
        occlusion: _occlusion,
        occlusionLabel: _occlusionLabel,
        occlusionMode: _occlusionMode,
        occlusionRegions: _occlusionRegions,
        regionId: _regionId,
        sourceOcclusionOrd: _sourceOcclusionOrd,
        ...existingCard
      } = existing || {};
      return {
        ...(existingCard.id ? existingCard : { ...existingCard, id: makeId("card"), state: "new", ease: 2.5, intervalDays: 0, repetitions: 0, dueAt: 0, createdAt: Date.now() }),
        ...fields, type, noteId, clozeNumber: number
      };
    });
    const savedIds = new Set(savedCards.map((card) => card.id));
    const removedIds = priorGroup.filter((card) => !savedIds.has(card.id)).map((card) => card.id);
    await db.saveCardGroup(savedCards, removedIds);
  } else {
    const existing = priorGroup.find((item) => item.id === id) || priorGroup[0] || prior;
    const {
      noteId: _noteId,
      clozeNumber: _clozeNumber,
      imageData: _imageData,
      occlusion: _occlusion,
      occlusionLabel: _occlusionLabel,
      occlusionMode: _occlusionMode,
      occlusionRegions: _occlusionRegions,
      regionId: _regionId,
      sourceOcclusionOrd: _sourceOcclusionOrd,
      ...basicCard
    } = existing || {};
    const card = {
      ...(basicCard.id ? basicCard : { id: makeId("card"), state: "new", ease: 2.5, intervalDays: 0, repetitions: 0, dueAt: 0, createdAt: Date.now() }),
      ...fields, type: "basic"
    };
    const removedIds = priorGroup.filter((item) => item.id !== card.id).map((item) => item.id);
    await db.saveCardGroup([card], removedIds);
  }
  elements.cardDialog.close();
  await refreshData();
  if (editedFromStudy && prior) {
    studyEditCardId = null;
    refreshStudyAfterCardEdit(prior);
  }
  notify(prior ? "Card updated." : "Card added.");
}

function refreshStudyAfterCardEdit(previousCard) {
  const updatedCard = cards.find((card) => card.id === previousCard.id)
    || (previousCard.noteId ? cards.find((card) => card.noteId === previousCard.noteId) : null);
  const currentCardIds = new Set(cards.map((card) => card.id));
  if (updatedCard) {
    const duplicateIndex = queue.findIndex((card, index) => index > queueIndex && card.id === updatedCard.id);
    if (duplicateIndex >= 0) queue.splice(duplicateIndex, 1);
    queue[queueIndex] = updatedCard;
    currentCard = updatedCard;
  } else {
    queue.splice(queueIndex, 1);
    currentCard = null;
  }
  queue = queue.filter((card, index) => index <= queueIndex || currentCardIds.has(card.id));
  if (!currentCard) {
    if (queueIndex >= queue.length) {
      completeSession();
      return;
    }
    currentCard = queue[queueIndex];
  }
  displayCurrentCard();
}

async function saveDeck(event) {
  event.preventDefault();
  const id = $("#edit-deck-id").value;
  const prior = decks.find((deck) => deck.id === id);
  const name = $("#deck-name").value.trim();
  const parentId = $("#deck-parent").value || null;
  if (parentId && (!decks.some((deck) => deck.id === parentId) || getDeckScopeIds(id).has(parentId))) {
    notify("Choose a parent that is not this deck or one of its subdecks.");
    return;
  }
  if (decks.some((deck) => deck.id !== id && deck.name.toLowerCase() === name.toLowerCase())) {
    notify("A deck with that name already exists."); return;
  }
  await db.saveDeck({
    ...(prior || { id: makeId("deck"), createdAt: Date.now() }),
    name,
    parentId,
    dailyNewLimit: Number($("#deck-new-limit").value),
    dailyReviewLimit: Number($("#deck-review-limit").value)
  });
  elements.deckDialog.close();
  await refreshData();
  notify(prior ? "Deck settings saved." : "Deck created.");
}

function displayCurrentCard() {
  if (!currentCard) return;
  $("#edit-study-card").classList.remove("hidden");
  const deck = decks.find((item) => item.id === currentCard.deckId);
  $("#card-deck").textContent = deck?.name || "Study card";
  const isImageOcclusion = currentCard.type === "image-occlusion";
  $("#flashcard").classList.toggle("image-occlusion-card", isImageOcclusion);
  $("#card-type").classList.toggle("hidden", currentCard.type !== "cloze" && !isImageOcclusion);
  $("#card-type").textContent = isImageOcclusion ? "Image occlusion" : currentCard.type === "cloze" ? "Cloze deletion" : "";
  $("#card-state").textContent = currentCard.state;
  if (currentCard.type === "cloze") $("#card-front").innerHTML = renderCloze(currentCard.front, false, currentCard.clozeNumber);
  else if (isImageOcclusion) $("#card-front").innerHTML = renderOcclusionCard(currentCard, false);
  else $("#card-front").textContent = currentCard.front;
  $("#card-back").textContent = currentCard.back;
  $("#card-back-wrap").classList.toggle("hidden", !currentCard.back);
  $("#card-rationale-wrap").classList.add("hidden");
  $("#card-rationale").textContent = "";
  $("#card-safety-wrap").classList.add("hidden");
  $("#card-safety").innerHTML = "";
  $("#card-tags").innerHTML = "";
  $("#session-position").textContent = `${Math.min(queueIndex + 1, queue.length)} of ${queue.length}`;
  $("#card-answer").classList.add("hidden");
  $("#flip-hint").classList.remove("hidden");
  $("#rating-panel").classList.add("hidden");
  $("#flashcard").setAttribute("aria-label", "Flashcard. Activate to reveal the answer.");
  answerShown = false;
  for (const button of $$(".rating")) {
    const preview = schedulePreview(currentCard, button.dataset.rating);
    button.querySelector(".rating-preview").textContent = formatInterval(preview.dueAt - Date.now());
  }
}

function startSession() {
  queue = getQueue(cards, reviews, decks, $("#study-deck").value || "all", $("#cram-mode").checked);
  if ($("#study-order-random").checked) shuffleCards(queue);
  queueIndex = 0;
  $("#study-setup").classList.add("hidden");
  $("#study-session").classList.remove("hidden");
  $("#session-complete").classList.add("hidden");
  $("#flashcard").classList.remove("hidden");
  if (!queue.length) {
    completeSession();
    return;
  }
  currentCard = queue[queueIndex];
  displayCurrentCard();
}

function flipCard() {
  if (!currentCard || answerShown) return;
  answerShown = true;
  if (currentCard.type === "cloze") $("#card-front").innerHTML = renderCloze(currentCard.front, true, currentCard.clozeNumber);
  if (currentCard.type === "image-occlusion") $("#card-front").innerHTML = renderOcclusionCard(currentCard, true);
  $("#card-answer").classList.remove("hidden");
  $("#flip-hint").classList.add("hidden");
  $("#rating-panel").classList.remove("hidden");
  $("#flashcard").setAttribute("aria-label", "Answer revealed. Rate your recall below.");
}

function renderOcclusionCard(card, reveal) {
  const regions = Array.isArray(card.occlusionRegions) && card.occlusionRegions.length
    ? card.occlusionRegions
    : [{ ...card.occlusion, label: card.occlusionLabel || card.back || "" }];
  const masks = regions.map((region) => {
    const label = card.occlusionMode === "all" ? region.label : region.label || card.back || "";
    return `<div class="io-study-mask ${reveal ? "revealed" : ""}" style="left:${percentage(region.x)}%;top:${percentage(region.y)}%;width:${percentage(region.width)}%;height:${percentage(region.height)}%">${reveal && label ? `<span>${escapeHtml(label)}</span>` : ""}</div>`;
  }).join("");
  return `<div class="io-study-card">${card.front ? `<p>${escapeHtml(card.front)}</p>` : ""}<div class="io-study-image"><img src="${escapeHtml(card.imageData)}" alt="Study diagram">${masks}</div></div>`;
}

function completeSession() {
  currentCard = null;
  $("#edit-study-card").classList.add("hidden");
  $("#flashcard").classList.add("hidden");
  $("#rating-panel").classList.add("hidden");
  $("#session-complete").classList.remove("hidden");
  $("#complete-message").textContent = queue.length ? `You reviewed ${queueIndex} ${queueIndex === 1 ? "card" : "cards"}. Your progress is saved on this device.` : "You’re all caught up. Come back later, or start a cram session.";
}

async function rateCard(rating) {
  if (!currentCard || !answerShown) return;
  const before = currentCard.state;
  const preview = schedulePreview(currentCard, rating);
  const updated = {
    ...currentCard, ...preview,
    repetitions: (currentCard.repetitions || 0) + (rating === "again" ? 0 : 1),
    lastReviewedAt: Date.now()
  };
  const review = {
    id: makeId("review"), cardId: currentCard.id, deckId: currentCard.deckId,
    reviewedAt: Date.now(), rating, kind: before === "new" ? "new" : "review",
    previousState: before, nextState: updated.state, intervalDays: updated.intervalDays
  };
  await db.saveReviewAndCard(review, updated);
  const index = cards.findIndex((card) => card.id === currentCard.id);
  if (index >= 0) cards[index] = updated;
  reviews.push(review);
  queueIndex += 1;
  if (queueIndex >= queue.length) completeSession();
  else {
    currentCard = queue[queueIndex];
    displayCurrentCard();
  }
  renderDecks();
  renderStats();
  updateStudyReady();
}

async function exportDeck(deckId) {
  const deck = decks.find((item) => item.id === deckId);
  if (!deck) throw new Error("Select a deck to export.");
  const deckCards = cards.filter((card) => card.deckId === deckId).sort(compareCardOrder);
  const cardIds = new Set(deckCards.map((card) => card.id));
  const data = { format: "recall-deck", version: 1, exportedAt: new Date().toISOString(), deck, cards: deckCards, reviews: reviews.filter((review) => cardIds.has(review.cardId)) };
  downloadFile(`${deck.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "deck"}.recall.json`, JSON.stringify(data, null, 2), "application/json");
}

async function exportFullBackup() {
  const backup = { format: "recall-backup", version: 1, exportedAt: new Date().toISOString(), decks, cards, reviews, settings };
  downloadFile(`recall-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(backup, null, 2), "application/json");
}

function validOcclusionCard(card) {
  const validRegion = (rect) => rect && ["x", "y", "width", "height"].every((key) => Number.isFinite(rect[key]))
    && rect.x >= 0 && rect.y >= 0 && rect.width > 0 && rect.height > 0
    && rect.x + rect.width <= 1.001 && rect.y + rect.height <= 1.001;
  const regions = Array.isArray(card.occlusionRegions) ? card.occlusionRegions : [card.occlusion];
  return /^data:image\/(?:jpeg|png|webp);base64,/i.test(card.imageData || "")
    && regions.length > 0 && regions.every(validRegion);
}

function validateBackup(data) {
  if (!data || !Array.isArray(data.decks) || !Array.isArray(data.cards) || !Array.isArray(data.reviews)) {
    throw new Error("This file is not a valid Recall backup.");
  }
  if (!data.decks.every((deck) => deck.id && deck.name) || !data.cards.every((card) => {
    if (!card.id || !card.deckId || (card.type !== "image-occlusion" && !card.front)) return false;
    if (card.type === "cloze") return containsCloze(card.front);
    if (card.type === "image-occlusion") return validOcclusionCard(card);
    return (!card.type || card.type === "basic") && Boolean(card.back);
  })) {
    throw new Error("The backup contains a deck or card with missing required fields.");
  }
  const deckIds = new Set(data.decks.map((deck) => deck.id));
  if (!data.decks.every((deck) => !deck.parentId || (deck.parentId !== deck.id && deckIds.has(deck.parentId)))) {
    throw new Error("The backup contains a deck with an invalid parent.");
  }
  for (const deck of data.decks) {
    const path = new Set();
    let current = deck;
    while (current?.parentId) {
      if (path.has(current.id)) throw new Error("The backup contains a circular deck hierarchy.");
      path.add(current.id);
      current = data.decks.find((item) => item.id === current.parentId);
    }
  }
  if (!data.cards.every((card) => deckIds.has(card.deckId))) throw new Error("A card refers to a deck that is missing from this backup.");
  return { decks: data.decks, cards: data.cards, reviews: data.reviews, settings: data.settings || {} };
}

async function restoreBackup(file) {
  const data = JSON.parse(await file.text());
  const payload = validateBackup(data);
  if (!confirm(`Replace all current decks, cards, and review history with the ${payload.cards.length}-card backup? This cannot be undone.`)) return;
  await db.replaceAll(payload);
  await refreshData();
  notify("Backup restored successfully.");
}

async function importDeckFile(file) {
  const data = JSON.parse(await file.text());
  if (!data || data.format !== "recall-deck" || !data.deck?.name || !Array.isArray(data.cards)) throw new Error("This file is not a valid Recall deck export.");
  if (!data.cards.every((card) => card.id && (card.type === "image-occlusion" || card.front) && (
    card.type === "cloze" ? containsCloze(card.front)
      : card.type === "image-occlusion" ? validOcclusionCard(card)
        : (!card.type || card.type === "basic") && Boolean(card.back)
  ))) throw new Error("The deck export contains a card with missing or invalid fields.");
  let deck = decks.find((item) => item.name.toLowerCase() === data.deck.name.toLowerCase());
  if (!deck) {
    const parentId = decks.some((item) => item.id === data.deck.parentId) ? data.deck.parentId : null;
    deck = { ...data.deck, id: makeId("deck"), parentId, createdAt: Date.now() };
    await db.saveDeck(deck);
  }
  const idMap = new Map();
  const noteIdMap = new Map();
  const importedCards = new Map();
  let nextPosition = cards.filter((card) => card.deckId === deck.id)
    .reduce((maximum, card) => Math.max(maximum, Number.isFinite(card.position) ? card.position : card.createdAt || 0), 0) + 1;
  for (const card of data.cards) {
    const newId = makeId("card");
    idMap.set(card.id, newId);
    let noteId = card.noteId;
    if (card.type === "cloze" || card.type === "image-occlusion") {
      if (!noteId || !noteIdMap.has(noteId)) noteIdMap.set(noteId || card.id, makeId("note"));
      noteId = noteIdMap.get(noteId || card.id);
    }
    const importedRegions = card.type === "image-occlusion" && Array.isArray(card.occlusionRegions)
      ? card.occlusionRegions.map((region) => ({ ...region, id: makeId("region") }))
      : null;
    const imported = {
      ...card, id: newId, deckId: deck.id, position: nextPosition++, state: card.state || "new", tags: card.tags || [],
      ...(card.type === "image-occlusion" ? {
        regionId: importedRegions?.[0]?.id || makeId("region"),
        ...(importedRegions ? { occlusionRegions: importedRegions } : {})
      } : {}),
      ...(noteId ? { noteId } : {})
    };
    importedCards.set(card.id, imported);
    await db.saveCard(imported);
  }
  for (const review of data.reviews || []) {
    const cardId = idMap.get(review.cardId);
    if (cardId) await db.saveReviewAndCard({ ...review, id: makeId("review"), cardId, deckId: deck.id }, importedCards.get(review.cardId));
  }
  await refreshData();
  notify(`Imported ${data.cards.length} cards into ${deck.name}.`);
}

async function importTextFile(file) {
  if (/\.apkg$/i.test(file.name)) {
    await importApkgFile(file);
    return;
  }
  if (!decks.length) throw new Error("Create a deck before importing notes.");
  const targetDeckId = $("#import-target-deck").value;
  const targetDeck = decks.find((deck) => deck.id === targetDeckId);
  if (!targetDeck) throw new Error("Choose a deck for the imported notes.");
  const { notes, skipped } = parseDelimitedNotes(await file.text());
  if (!notes.length) throw new Error("No usable notes found. Check the delimited fields. Image-occlusion-only notes need media that a text export does not include.");
  let cardCount = 0;
  for (const note of notes) {
    const shared = { deckId: targetDeckId, ...note, state: "new", ease: 2.5, intervalDays: 0, repetitions: 0, dueAt: 0, createdAt: Date.now() };
    if (note.type === "cloze") {
      const noteId = makeId("note");
      const group = getClozeNumbers(note.front).map((number) => ({ ...shared, id: makeId("card"), noteId, clozeNumber: number }));
      await db.saveCardGroup(group);
      cardCount += group.length;
    } else {
      await db.saveCard({ ...shared, id: makeId("card") });
      cardCount += 1;
    }
  }
  await refreshData();
  const skippedMessage = skipped
    ? ` Skipped ${skipped} rows without importable text; image-occlusion media is not included in text exports.`
    : "";
  notify(`Imported ${notes.length} notes as ${cardCount} cards into ${targetDeck.name}.${skippedMessage}`);
}

async function importApkgFile(file) {
  const parsed = await parseApkg(await file.arrayBuffer());
  const importedDecks = [];
  const deckIdsByPath = new Map();
  const deckPathKey = (path) => path.map((name) => name.toLocaleLowerCase()).join("\x1f");
  const existingById = new Map(decks.map((deck) => [deck.id, deck]));
  const existingByPath = new Map();
  const pathForDeck = (deck, visited = new Set()) => {
    if (!deck || visited.has(deck.id)) return [];
    visited.add(deck.id);
    const parent = existingById.get(deck.parentId);
    return [...pathForDeck(parent, visited), deck.name];
  };
  for (const deck of decks) existingByPath.set(deckPathKey(pathForDeck(deck)), deck);

  const selectedTarget = decks.find((deck) => deck.id === $("#import-target-deck").value);
  const targetPath = selectedTarget ? pathForDeck(selectedTarget) : [];
  const paths = new Map(parsed.decks
    .filter((deck) => deck.path.length)
    .map((deck) => [deckPathKey(deck.path), deck.path]));
  for (const card of parsed.cards) {
    if (card.deckPath.length) paths.set(deckPathKey(card.deckPath), card.deckPath);
  }
  if (parsed.cards.some((card) => !card.deckPath.length)) {
    const defaultPath = selectedTarget ? targetPath : ["Default"];
    if (defaultPath.length) paths.set(deckPathKey(defaultPath), defaultPath);
  }

  for (const path of [...paths.values()].sort((a, b) => a.length - b.length)) {
    const key = deckPathKey(path);
    if (existingByPath.has(key)) {
      deckIdsByPath.set(key, existingByPath.get(key).id);
      continue;
    }
    const parentId = path.length > 1 ? deckIdsByPath.get(deckPathKey(path.slice(0, -1))) : null;
    const deck = {
      id: makeId("deck"),
      name: path[path.length - 1],
      parentId: parentId || null,
      createdAt: Date.now()
    };
    importedDecks.push(deck);
    deckIdsByPath.set(key, deck.id);
  }

  const nextPosition = new Map();
  for (const card of cards) {
    const current = nextPosition.get(card.deckId) || 0;
    nextPosition.set(card.deckId, Math.max(current, Number.isFinite(card.position) ? card.position + 1 : (card.createdAt || 0) + 1));
  }
  const noteIds = new Map();
  const imageDataUrls = new Map();
  const importedCards = [];
  for (const source of parsed.cards) {
    const sourcePath = source.deckPath.length ? source.deckPath : targetPath.length ? targetPath : ["Default"];
    const deckId = deckIdsByPath.get(deckPathKey(sourcePath));
    if (!deckId) throw new Error(`Could not resolve the Anki deck "${sourcePath.join("::")}".`);
    const noteId = noteIds.get(source.noteKey) || makeId("note");
    noteIds.set(source.noteKey, noteId);
    const position = nextPosition.get(deckId) || 0;
    nextPosition.set(deckId, position + 1);
    const common = {
      id: makeId("card"),
      deckId,
      noteId,
      type: source.type,
      front: cleanHtml(source.front),
      back: cleanHtml(source.back),
      rationale: cleanHtml(source.rationale),
      safety: "",
      tags: source.tags,
      state: "new",
      ease: 2.5,
      intervalDays: 0,
      repetitions: 0,
      dueAt: 0,
      createdAt: Date.now(),
      position
    };
    if (source.type === "cloze") {
      if (!containsCloze(common.front)) throw new Error("A cloze note in this Anki package has no usable cloze deletion.");
      importedCards.push({ ...common, clozeNumber: source.clozeNumber });
    } else if (source.type === "image-occlusion") {
      let imageData = imageDataUrls.get(source.imageData);
      if (!imageData) {
        const response = await fetch(source.imageData);
        const imageBlob = await response.blob();
        const imageFile = new File([imageBlob], "anki-image", { type: imageBlob.type });
        imageData = await prepareOcclusionImage(imageFile);
        imageDataUrls.set(source.imageData, imageData);
      }
      const occlusionRegions = source.occlusionRegions.map((region) => ({ ...region, id: makeId("region") }));
      importedCards.push({
        ...common,
        imageData,
        occlusionMode: "all",
        sourceOcclusionOrd: source.occlusionOrd,
        occlusionRegions,
        occlusion: (({ x, y, width, height }) => ({ x, y, width, height }))(occlusionRegions[0]),
        regionId: occlusionRegions[0].id,
        occlusionLabel: ""
      });
    } else {
      importedCards.push(common);
    }
  }

  await db.saveDecksAndCards(importedDecks, importedCards);
  await refreshData();
  const skippedMessage = parsed.skippedNotes ? ` Skipped ${parsed.skippedNotes} notes without usable front/back fields.` : "";
  notify(`Imported ${importedCards.length} cards into ${new Set(importedCards.map((card) => card.deckId)).size} decks.${skippedMessage}`);
}

function registerWorker() {
  if (!("serviceWorker" in navigator) || !/^https?:$/.test(location.protocol)) {
    $("#cache-status").textContent = "Offline caching is available when served over HTTPS or localhost.";
    return;
  }
  navigator.serviceWorker.register("./sw.js").then(async () => {
    const registration = await navigator.serviceWorker.ready;
    $("#cache-status").textContent = `Offline app cache active · ${registration.active ? "ready" : "installing"}.`;
  }).catch((error) => {
    console.error("Service worker registration failed:", error);
    $("#cache-status").textContent = "Offline cache could not be installed. The app still works online.";
  });
}

function attachEvents() {
  $("#connection-status").innerHTML = navigator.onLine
    ? '<span class="status-dot"></span>Online'
    : '<span class="status-dot"></span>Offline ready';
  $$(".tab").forEach((tab) => tab.addEventListener("click", () => setView(tab.dataset.view)));
  $("#theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    settings.theme = next;
    db.saveSettings(settings).catch(showError);
  });
  $("#add-deck").addEventListener("click", () => showDeckEditor());
  $("#add-card").addEventListener("click", () => {
    if (!decks.length) { notify("Create a deck before adding cards."); showDeckEditor(); return; }
    showCardEditor();
  });
  $("#editor-new-deck").addEventListener("click", () => {
    elements.cardDialog.close();
    showDeckEditor();
  });
  $("#card-form").addEventListener("submit", (event) => saveCard(event).catch(showError));
  $("#deck-form").addEventListener("submit", (event) => saveDeck(event).catch(showError));
  $("#delete-deck").addEventListener("click", () => deleteDeckTree().catch(showError));
  $$(".close-dialog").forEach((button) => button.addEventListener("click", () => button.closest("dialog").close()));
  $("#edit-type").addEventListener("change", updateCardTypeFields);
  $("#make-cloze").addEventListener("click", makeClozeFromSelection);
  $("#image-occlusion-file").addEventListener("change", (event) => {
    const file = event.target.files[0];
    if (!file) return;
    prepareOcclusionImage(file).then((imageData) => {
      occlusionImageData = imageData;
      renderOcclusionEditor();
    }).catch(showError).finally(() => { event.target.value = ""; });
  });
  $("#image-occlusion-stage").addEventListener("pointerdown", (event) => {
    if ($("#edit-type").value !== "image-occlusion" || !occlusionImageData || event.button !== 0) return;
    event.preventDefault();
    const point = occlusionPoint(event);
    drawingOcclusion = { pointerId: event.pointerId, startX: point.x, startY: point.y };
    event.currentTarget.setPointerCapture(event.pointerId);
    updateOcclusionDraft(point);
  });
  $("#image-occlusion-stage").addEventListener("pointermove", (event) => {
    if (!drawingOcclusion || drawingOcclusion.pointerId !== event.pointerId) return;
    updateOcclusionDraft(occlusionPoint(event));
  });
  $("#image-occlusion-stage").addEventListener("pointerup", (event) => {
    if (!drawingOcclusion || drawingOcclusion.pointerId !== event.pointerId) return;
    const point = occlusionPoint(event);
    const left = Math.min(drawingOcclusion.startX, point.x);
    const top = Math.min(drawingOcclusion.startY, point.y);
    const width = Math.abs(point.x - drawingOcclusion.startX);
    const height = Math.abs(point.y - drawingOcclusion.startY);
    drawingOcclusion = null;
    $("#image-occlusion-draft").classList.add("hidden");
    if (width < 0.015 || height < 0.015) return;
    occlusionRegions.push({ id: makeId("region"), x: left, y: top, width, height, label: "" });
    renderOcclusionEditor();
  });
  $("#image-occlusion-stage").addEventListener("pointercancel", () => {
    drawingOcclusion = null;
    $("#image-occlusion-draft").classList.add("hidden");
  });
  $("#image-occlusion-regions").addEventListener("input", (event) => {
    const input = event.target.closest("[data-occlusion-label]");
    const region = occlusionRegions.find((item) => item.id === input?.dataset.occlusionLabel);
    if (region) region.label = input.value;
  });
  $("#image-occlusion-regions").addEventListener("click", (event) => {
    const button = event.target.closest("[data-remove-occlusion]");
    if (!button) return;
    occlusionRegions = occlusionRegions.filter((region) => region.id !== button.dataset.removeOcclusion);
    renderOcclusionEditor();
  });
  $("#clear-occlusion-regions").addEventListener("click", () => {
    occlusionRegions = [];
    renderOcclusionEditor();
  });
  $("#move-card-form").addEventListener("submit", (event) => {
    event.preventDefault();
    moveCardToDeck($("#move-card-id").value, $("#move-card-deck").value)
      .then(() => $("#move-card-dialog").close())
      .catch(showError);
  });
  $("#delete-card").addEventListener("click", () => {
    (async () => {
      const id = $("#edit-card-id").value;
      if (!id || !confirm("Delete this card and its review history? Other cards from the same note will also be deleted.")) return;
      const selected = cards.find((card) => card.id === id);
      const deletedFromStudy = studyEditCardId === id;
      const ids = selected?.noteId ? cards.filter((card) => card.noteId === selected.noteId).map((card) => card.id) : [id];
      await db.deleteCardsAndReviews(ids);
      elements.cardDialog.close();
      await refreshData();
      if (deletedFromStudy && selected) {
        studyEditCardId = null;
        refreshStudyAfterCardEdit(selected);
      }
      notify("Card deleted.");
    })().catch(showError);
  });
  $("#card-search").addEventListener("input", renderCards);
  $("#filter-deck").addEventListener("change", renderCards);
  elements.deckList.addEventListener("dragstart", (event) => {
    const handle = event.target.closest("[data-drag-card]");
    if (!handle || !event.dataTransfer) return;
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", handle.dataset.dragCard);
    handle.closest(".deck-tree-card")?.classList.add("dragging");
  });
  elements.deckList.addEventListener("dragend", clearDeckDragStyles);
  elements.deckList.addEventListener("dragover", (event) => {
    const cardNode = event.target.closest(".deck-tree-card[data-tree-card]");
    const node = event.target.closest(".deck-tree-node[data-drop-deck]");
    if ((!cardNode && !node) || !event.dataTransfer) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (cardNode) {
      const bounds = cardNode.getBoundingClientRect();
      setCardDropTarget(cardNode, event.clientY < bounds.top + bounds.height / 2);
    } else {
      setDeckDropTarget(node);
    }
  });
  elements.deckList.addEventListener("drop", (event) => {
    const cardNode = event.target.closest(".deck-tree-card[data-tree-card]");
    const node = event.target.closest(".deck-tree-node[data-drop-deck]");
    const cardId = event.dataTransfer?.getData("text/plain");
    if ((!cardNode && !node) || !cardId) return;
    event.preventDefault();
    clearDeckDragStyles();
    if (cardNode) {
      const bounds = cardNode.getBoundingClientRect();
      reorderCardBefore(cardId, cardNode.dataset.treeCard, event.clientY < bounds.top + bounds.height / 2).catch(showError);
    } else {
      moveCardToDeck(cardId, node.dataset.dropDeck).catch(showError);
    }
  });
  elements.deckList.addEventListener("pointerdown", (event) => {
    const handle = event.target.closest("[data-drag-card]");
    if (!handle || event.pointerType === "mouse" || event.button !== 0) return;
    event.preventDefault();
    pointerCardDrag = {
      cardId: handle.dataset.dragCard, pointerId: event.pointerId,
      startX: event.clientX, startY: event.clientY, active: false, source: handle.closest(".deck-tree-card")
    };
  });
  document.addEventListener("pointermove", (event) => {
    if (!pointerCardDrag || event.pointerId !== pointerCardDrag.pointerId) return;
    const distance = Math.hypot(event.clientX - pointerCardDrag.startX, event.clientY - pointerCardDrag.startY);
    if (!pointerCardDrag.active && distance < 8) return;
    pointerCardDrag.active = true;
    event.preventDefault();
    pointerCardDrag.source?.classList.add("dragging");
    document.body.classList.add("deck-card-dragging");
    const cardNode = cardNodeAtPoint(event.clientX, event.clientY);
    if (cardNode) {
      const bounds = cardNode.getBoundingClientRect();
      setCardDropTarget(cardNode, event.clientY < bounds.top + bounds.height / 2);
    } else {
      setDeckDropTarget(deckNodeAtPoint(event.clientX, event.clientY));
    }
  });
  document.addEventListener("pointerup", (event) => {
    if (!pointerCardDrag || event.pointerId !== pointerCardDrag.pointerId) return;
    const drag = pointerCardDrag;
    const cardTarget = drag.active ? cardNodeAtPoint(event.clientX, event.clientY) : null;
    const deckTarget = drag.active && !cardTarget ? deckNodeAtPoint(event.clientX, event.clientY) : null;
    const cardBounds = cardTarget?.getBoundingClientRect();
    const before = cardBounds ? event.clientY < cardBounds.top + cardBounds.height / 2 : false;
    pointerCardDrag = null;
    clearDeckDragStyles();
    if (cardTarget) reorderCardBefore(drag.cardId, cardTarget.dataset.treeCard, before).catch(showError);
    else if (deckTarget) moveCardToDeck(drag.cardId, deckTarget.dataset.dropDeck).catch(showError);
  });
  document.addEventListener("pointercancel", () => {
    pointerCardDrag = null;
    clearDeckDragStyles();
  });
  elements.deckList.addEventListener("click", (event) => {
    const study = event.target.closest("[data-study-deck]");
    const edit = event.target.closest("[data-deck-edit]");
    const exportButton = event.target.closest("[data-deck-export]");
    const addChild = event.target.closest("[data-add-subdeck]");
    const toggle = event.target.closest("[data-toggle-deck]");
    const move = event.target.closest("[data-move-card]");
    const order = event.target.closest("[data-order-card]");
    if (toggle) {
      if (collapsedDeckIds.has(toggle.dataset.toggleDeck)) collapsedDeckIds.delete(toggle.dataset.toggleDeck);
      else collapsedDeckIds.add(toggle.dataset.toggleDeck);
      renderDecks();
      return;
    }
    if (addChild) { showDeckEditor(null); $("#deck-parent").value = addChild.dataset.addSubdeck; return; }
    if (order) { reorderCardByStep(order.dataset.orderCard, order.dataset.orderDirection).catch(showError); return; }
    if (move) { showCardMoveDialog(move.dataset.moveCard); return; }
    if (study) { $("#study-deck").value = study.dataset.studyDeck; setView("study"); startSession(); }
    if (edit) showDeckEditor(decks.find((deck) => deck.id === edit.dataset.deckEdit));
    if (exportButton) exportDeck(exportButton.dataset.deckExport).catch(showError);
  });
  elements.cardList.addEventListener("click", (event) => {
    const button = event.target.closest("[data-edit-card]");
    if (button) showCardEditor(cards.find((card) => card.id === button.dataset.editCard));
  });
  $("#study-deck").addEventListener("change", updateStudyReady);
  $("#cram-mode").addEventListener("change", updateStudyReady);
  $("#study-order-random").addEventListener("change", () => {
    settings.randomStudyOrder = $("#study-order-random").checked;
    delete settings.studyOrder;
    db.saveSettings(settings).catch(showError);
  });
  $("#start-study").addEventListener("click", startSession);
  $("#end-study").addEventListener("click", () => { $("#study-session").classList.add("hidden"); $("#study-setup").classList.remove("hidden"); });
  $("#edit-study-card").addEventListener("click", () => {
    if (currentCard) showCardEditor(currentCard, true);
  });
  $("#flashcard").addEventListener("click", flipCard);
  $("#flashcard").addEventListener("keydown", (event) => {
    if ((event.key === " " || event.key === "Enter") && !answerShown) { event.preventDefault(); flipCard(); }
  });
  $$(".rating").forEach((button) => button.addEventListener("click", () => rateCard(button.dataset.rating).catch(showError)));
  document.addEventListener("keydown", (event) => {
    if (!$("#view-study").classList.contains("active") || $("#study-session").classList.contains("hidden")
      || /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || elements.cardDialog.open || event.target === $("#edit-study-card")) return;
    if (event.key === " " || event.key === "Enter") {
      if (!answerShown && currentCard) { event.preventDefault(); flipCard(); }
    } else if (answerShown && /^[1-4]$/.test(event.key)) {
      const rating = ["again", "hard", "good", "easy"][Number(event.key) - 1];
      rateCard(rating).catch(showError);
    }
  });
  $("#study-again").addEventListener("click", () => { $("#study-setup").classList.remove("hidden"); $("#study-session").classList.add("hidden"); updateStudyReady(); });
  $("#backup-json").addEventListener("click", () => exportFullBackup().catch(showError));
  $("#backup-csv").addEventListener("click", () => downloadFile(`recall-cards-${new Date().toISOString().slice(0, 10)}.csv`, toCsv(cards, decks), "text/csv;charset=utf-8"));
  $("#restore-json").addEventListener("change", (event) => { const file = event.target.files[0]; if (file) restoreBackup(file).catch(showError).finally(() => { event.target.value = ""; }); });
  $("#export-deck").addEventListener("click", () => exportDeck($("#export-deck-select").value).catch(showError));
  $("#import-deck-json").addEventListener("change", (event) => { const file = event.target.files[0]; if (file) importDeckFile(file).catch(showError).finally(() => { event.target.value = ""; }); });
  $("#import-text").addEventListener("change", (event) => { const file = event.target.files[0]; if (file) importTextFile(file).catch(showError).finally(() => { event.target.value = ""; }); });
  $("#clear-cards").addEventListener("click", () => {
    (async () => {
      if (!confirm("Permanently delete all cards and review history? Decks and settings will be kept.")) return;
      await db.clearCardsAndReviews(); await refreshData(); notify("All cards and review history were cleared.");
    })().catch(showError);
  });
  $("#force-refresh").addEventListener("click", () => {
    (async () => {
      if (!("serviceWorker" in navigator)) { location.reload(); return; }
      const registration = await navigator.serviceWorker.getRegistration();
      if (navigator.serviceWorker.controller) {
        await new Promise((resolve, reject) => {
          const channel = new MessageChannel();
          const timeout = setTimeout(() => reject(new Error("App cache refresh timed out. Check your connection and try again.")), 15000);
          channel.port1.onmessage = (event) => {
            clearTimeout(timeout);
            if (event.data?.ok) resolve();
            else reject(new Error(event.data?.error || "Could not refresh the app cache."));
          };
          navigator.serviceWorker.controller.postMessage({ type: "FORCE_REFRESH" }, [channel.port2]);
        });
        location.reload();
      } else {
        await registration?.update();
        location.reload();
      }
    })().catch(showError);
  });
  window.addEventListener("online", () => { $("#connection-status").innerHTML = '<span class="status-dot"></span>Online'; });
  window.addEventListener("offline", () => { $("#connection-status").innerHTML = '<span class="status-dot"></span>Offline ready'; });
}

async function init() {
  try {
    attachEvents();
    await removeLegacyStarterContent();
    await refreshData();
    document.documentElement.dataset.theme = settings.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    $("#study-order-random").checked = settings.randomStudyOrder ?? settings.studyOrder === "random";
    registerWorker();
  } catch (error) {
    showError(error);
    $("#deck-list").innerHTML = `<div class="empty-state">Local storage is unavailable. Try opening the app in a supported browser from HTTPS or localhost.</div>`;
  }
}

init();
