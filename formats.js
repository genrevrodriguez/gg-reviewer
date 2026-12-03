export function makeId(prefix = "id") {
  return `${prefix}-${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`}`;
}

export function cleanHtml(value) {
  const withBreaks = String(value || "").replace(/<\s*br\s*\/?\s*>/gi, "\n")
    .replace(/<\/\s*(p|div|li|h[1-6])\s*>/gi, "\n")
    .replace(/<\s*li[^>]*>/gi, "• ");
  const doc = new DOMParser().parseFromString(withBreaks, "text/html");
  doc.querySelectorAll("script, style, canvas, #err, #image-occlusion-container, #toggle, [data-shape]").forEach((node) => node.remove());
  doc.querySelectorAll("span.cloze, span.cloze-inactive").forEach((span) => {
    const ordinal = span.getAttribute("data-ordinal");
    const answer = span.classList.contains("cloze") && span.hasAttribute("data-cloze")
      ? span.getAttribute("data-cloze")
      : span.textContent;
    const text = ordinal && answer ? `{{c${ordinal}::${answer}}}` : span.textContent;
    span.replaceWith(doc.createTextNode(text || ""));
  });
  return (doc.body.textContent || "").replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function containsCloze(value) {
  return /\{\{c\d+::[\s\S]+?\}\}/i.test(String(value || ""));
}

export function getClozeNumbers(value) {
  return [...new Set([...String(value || "").matchAll(/\{\{c(\d+)::[\s\S]+?\}\}/gi)].map((match) => Number(match[1])))].sort((a, b) => a - b);
}

export function renderCloze(value, reveal = false, activeNumber = null) {
  const source = String(value || "");
  const pattern = /\{\{c(\d+)::([\s\S]*?)(?:::(.*?))?\}\}/gi;
  let html = "";
  let offset = 0;
  let match;
  while ((match = pattern.exec(source))) {
    html += escapeHtml(source.slice(offset, match.index));
    const number = Number(match[1]);
    const answer = escapeHtml(match[2]);
    const hint = match[3] ? ` (${escapeHtml(match[3])})` : "";
    if (activeNumber !== null && activeNumber !== number) html += answer;
    else html += reveal
      ? `<span class="cloze-revealed">${answer}</span>`
      : `<span class="cloze-hidden">${hint || "____"}</span>`;
    offset = pattern.lastIndex;
  }
  return html + escapeHtml(source.slice(offset));
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]));
}

function splitDelimited(line, delimiter) {
  const cells = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '"') {
      if (quoted && line[i + 1] === '"') { cell += '"'; i += 1; }
      else quoted = !quoted;
    } else if (char === delimiter && !quoted) {
      cells.push(cell); cell = "";
    } else cell += char;
  }
  cells.push(cell);
  return cells;
}

function splitRecords(text, delimiter) {
  const records = [];
  let record = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') {
      if (quoted && text[i + 1] === '"') {
        record += '""';
        i += 1;
      } else {
        quoted = !quoted;
        record += char;
      }
    } else if ((char === "\n" || char === "\r") && !quoted) {
      if (record.trim()) records.push(record);
      record = "";
      if (char === "\r" && text[i + 1] === "\n") i += 1;
    } else record += char;
  }
  if (record.trim()) records.push(record);
  return records;
}

function detectDelimiter(text) {
  const meta = text.match(/^#separator:(.+)$/mi)?.[1]?.trim().toLowerCase();
  const aliases = { tab: "\t", comma: ",", semicolon: ";", pipe: "|" };
  if (meta) return aliases[meta] || (meta.length === 1 ? meta : "\t");
  const dataLine = text.split(/\r?\n/).find((line) => line.trim() && !line.trimStart().startsWith("#")) || "";
  return ["\t", ",", ";", "|"].map((char) => ({ char, count: splitDelimited(dataLine, char).length }))
    .sort((a, b) => b.count - a.count)[0].count > 1
    ? ["\t", ",", ";", "|"].map((char) => ({ char, count: splitDelimited(dataLine, char).length })).sort((a, b) => b.count - a.count)[0].char
    : "\t";
}

export function parseDelimitedNotes(text) {
  const source = String(text).replace(/^\uFEFF/, "");
  const delimiter = detectDelimiter(source);
  const records = splitRecords(source, delimiter);
  const columnLine = records.find((line) => /^#columns:/i.test(line.trim()));
  const frontColumns = ["front", "prompt", "question", "text", "cloze", "cloze text"];
  const backColumns = ["back", "answer", "response", "extra", "back extra", "extra info", "explanation"];
  let headerRecordIndex = -1;
  let columns = columnLine
    ? splitDelimited(columnLine.trim().replace(/^#columns:/i, ""), delimiter).map((name) => name.trim().toLowerCase())
    : [];
  if (!columnLine) {
    headerRecordIndex = records.findIndex((line) => {
      if (line.trimStart().startsWith("#")) return false;
      const names = splitDelimited(line, delimiter).map((name) => cleanHtml(name).trim().toLowerCase());
      const hasFront = names.some((name) => frontColumns.includes(name));
      const hasOtherHeader = names.some((name) => backColumns.includes(name) || ["tags", "tag", "rationale", "safety checks"].includes(name));
      return hasFront && hasOtherHeader;
    });
    if (headerRecordIndex >= 0) {
      columns = splitDelimited(records[headerRecordIndex], delimiter).map((name) => cleanHtml(name).trim().toLowerCase());
    }
  }
  const columnIndex = (names) => columns.findIndex((column) => names.includes(column));
  const notes = [];
  const renderedClozeNotes = new Set();
  let skipped = 0;
  for (let recordIndex = 0; recordIndex < records.length; recordIndex += 1) {
    const line = records[recordIndex];
    if (recordIndex === headerRecordIndex) continue;
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const rawFields = splitDelimited(line, delimiter);
    const frontIndex = columnIndex(frontColumns);
    const backIndex = columnIndex(backColumns);
    const tagsIndex = columnIndex(["tags", "tag"]);
    const rationaleIndex = columnIndex(["rationale", "nclex rationale", "clinical pearl"]);
    const safetyIndex = columnIndex(["safety", "key labs", "safety checks"]);
    const rawFront = rawFields[frontIndex >= 0 ? frontIndex : 0] || "";
    const renderedCloze = /<span\b[^>]*\bclass=["'][^"']*\bcloze(?:-inactive)?\b/i.test(rawFront);
    const fields = rawFields.map(cleanHtml);
    if (!fields[0]) { skipped += 1; continue; }
    const valueAt = (index, fallback) => index >= 0 ? fields[index] || "" : fields[fallback] || "";
    const front = valueAt(frontIndex, 0);
    let back = valueAt(backIndex, columns.length ? -1 : 1);
    const type = containsCloze(front) ? "cloze" : "basic";
    if (renderedCloze && type === "cloze") {
      const signature = front.replace(/\s+/g, " ").trim();
      if (renderedClozeNotes.has(signature)) continue;
      renderedClozeNotes.add(signature);
      if (back.replace(/\s+/g, " ").trim() === signature) back = "";
    }
    if (!front || (!back && type !== "cloze")) { skipped += 1; continue; }
    notes.push({
      type,
      front,
      back,
      rationale: valueAt(rationaleIndex, columns.length ? -1 : 2),
      safety: valueAt(safetyIndex, columns.length ? -1 : 3),
      tags: valueAt(tagsIndex, columns.length ? -1 : 4).split(/[,\s]+/).filter(Boolean)
    });
  }
  return { notes, skipped };
}

export function toCsv(cards, decks) {
  const names = new Map(decks.map((deck) => [deck.id, deck.name]));
  const rows = [["Deck", "Type", "Front", "Back", "Rationale", "Safety checks", "Tags", "State", "Ease", "Interval days", "Due at"]];
  const exportedNotes = new Set();
  for (const card of cards) {
    if (card.type === "cloze" && card.noteId) {
      if (exportedNotes.has(card.noteId)) continue;
      exportedNotes.add(card.noteId);
    }
    rows.push([names.get(card.deckId) || "", card.type || "basic", card.front, card.back, card.rationale || "", card.safety || "", (card.tags || []).join(", "), card.state, card.ease, card.intervalDays, new Date(card.dueAt).toISOString()]);
  }
  return rows.map((row) => row.map((field) => `"${String(field ?? "").replace(/"/g, '""')}"`).join(",")).join("\r\n");
}

export function downloadFile(name, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
