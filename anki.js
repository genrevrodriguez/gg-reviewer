import { unzipSync } from "./vendor/fflate-browser.js";
import { decompress as decompressZstd } from "./vendor/fzstd.js";

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd];
const textDecoder = new TextDecoder();

function isZstd(bytes) {
  return ZSTD_MAGIC.every((byte, index) => bytes[index] === byte);
}

function decodeText(bytes) {
  return textDecoder.decode(bytes);
}

function readVarint(bytes, offset) {
  let value = 0;
  let shift = 0;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value += (byte & 0x7f) * (2 ** shift);
    if (byte < 0x80) return [value, offset];
    shift += 7;
    if (shift >= 56) throw new Error("The Anki media manifest contains an invalid integer.");
  }
  throw new Error("The Anki media manifest is incomplete.");
}

function protobufFields(bytes) {
  const fields = [];
  let offset = 0;
  while (offset < bytes.length) {
    const [key, nextOffset] = readVarint(bytes, offset);
    offset = nextOffset;
    const fieldNumber = Math.floor(key / 8);
    const wireType = key & 7;
    if (wireType === 0) {
      const [value, next] = readVarint(bytes, offset);
      fields.push([fieldNumber, wireType, value]);
      offset = next;
    } else if (wireType === 2) {
      const [length, next] = readVarint(bytes, offset);
      offset = next;
      if (offset + length > bytes.length) throw new Error("The Anki media manifest is incomplete.");
      fields.push([fieldNumber, wireType, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else if (wireType === 1 || wireType === 5) {
      const length = wireType === 1 ? 8 : 4;
      if (offset + length > bytes.length) throw new Error("The Anki media manifest is incomplete.");
      fields.push([fieldNumber, wireType, bytes.subarray(offset, offset + length)]);
      offset += length;
    } else {
      throw new Error("The Anki media manifest uses an unsupported format.");
    }
  }
  return fields;
}

function getMediaNames(bytes) {
  const source = isZstd(bytes) ? decompressZstd(bytes) : bytes;
  try {
    const legacy = JSON.parse(decodeText(source));
    if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
      return Object.entries(legacy).map(([id, name]) => [String(name), id]);
    }
  } catch {
    // Modern Anki packages store the media index as a protobuf message.
  }
  return protobufFields(source).filter(([field, wire]) => field === 1 && wire === 2)
    .map(([, , record], index) => {
      const nameField = protobufFields(record).find(([field, wire]) => field === 1 && wire === 2);
      if (!nameField) throw new Error("The Anki media manifest contains an entry without a filename.");
      return [decodeText(nameField[2]), String(index)];
    });
}

function resultRows(database, query) {
  const [result] = database.exec(query);
  if (!result) return [];
  return result.values.map((values) => Object.fromEntries(result.columns.map((column, index) => [column, values[index]])));
}

function mediaDataUrl(bytes, name) {
  const extension = name.split(".").pop().toLowerCase();
  const mimeType = ({
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    webp: "image/webp",
    gif: "image/gif",
    bmp: "image/bmp",
    svg: "image/svg+xml",
    avif: "image/avif"
  })[extension];
  if (!mimeType) throw new Error(`Image occlusion media "${name}" uses an unsupported image format.`);
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

function imageName(field) {
  const match = String(field || "").match(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i);
  return (match?.[1] || match?.[2] || match?.[3] || "").replace(/&amp;/gi, "&");
}

export function splitAnkiDeckName(name) {
  return String(name || "").split(/::|\x1f/).map((part) => part.trim()).filter(Boolean);
}

export function parseOcclusionRegions(value) {
  const regionsByNumber = new Map();
  const pattern = /\{\{c(\d+)::image-occlusion:rect:left=([^:}]+):top=([^:}]+):width=([^:}]+):height=([^:}]+)(?::[^}]*)?\}\}/gi;
  let match;
  while ((match = pattern.exec(String(value || "")))) {
    const number = Number(match[1]);
    const region = {
      x: Number(match[2]),
      y: Number(match[3]),
      width: Number(match[4]),
      height: Number(match[5]),
      label: ""
    };
    if (!Object.values(region).slice(0, 4).every(Number.isFinite)
      || region.x < 0 || region.y < 0 || region.width <= 0 || region.height <= 0
      || region.x + region.width > 1.001 || region.y + region.height > 1.001) {
      throw new Error("An image-occlusion note contains an invalid mask region.");
    }
    if (!regionsByNumber.has(number)) regionsByNumber.set(number, []);
    regionsByNumber.get(number).push(region);
  }
  return regionsByNumber;
}

function fieldIndex(fields, names, fallback) {
  const index = fields.findIndex((field) => names.includes(field.name.trim().toLowerCase()));
  return index >= 0 ? index : fallback;
}

function parseTags(note) {
  const tags = String(note.tags || "").trim().split(/\s+/).filter(Boolean);
  if (note.data) {
    try {
      const dataTags = JSON.parse(note.data).tags;
      if (Array.isArray(dataTags)) tags.push(...dataTags.filter((tag) => typeof tag === "string"));
    } catch {
      // Older packages do not store JSON note data.
    }
  }
  return [...new Set(tags)];
}

function getCollectionSchema(database) {
  const collection = resultRows(database, "SELECT models, decks FROM col")[0];
  let models = {};
  let decks = {};
  try { models = JSON.parse(collection?.models || "{}"); } catch { /* Use normalized tables below. */ }
  try { decks = JSON.parse(collection?.decks || "{}"); } catch { /* Use normalized tables below. */ }
  const tables = new Set(resultRows(database, "SELECT name FROM sqlite_master WHERE type = 'table'").map((table) => table.name));
  const notetypes = tables.has("notetypes") ? resultRows(database, "SELECT id, name FROM notetypes") : [];
  const fields = tables.has("fields") ? resultRows(database, "SELECT ntid, ord, name FROM fields") : [];
  const normalizedDecks = tables.has("decks") ? resultRows(database, "SELECT id, name FROM decks") : [];
  const fieldsByType = new Map();
  for (const field of fields) {
    if (!fieldsByType.has(field.ntid)) fieldsByType.set(field.ntid, []);
    fieldsByType.get(field.ntid).push(field);
  }
  for (const [id, model] of Object.entries(models)) {
    fieldsByType.set(Number(id), (model.flds || []).slice().sort((a, b) => a.ord - b.ord));
  }
  const modelNames = new Map(notetypes.map((model) => [model.id, model.name]));
  for (const [id, model] of Object.entries(models)) modelNames.set(Number(id), model.name);
  const deckNames = new Map(normalizedDecks.map((deck) => [deck.id, deck.name]));
  for (const [id, deck] of Object.entries(decks)) deckNames.set(Number(id), deck.name);
  const modelTypes = new Map(Object.entries(models).map(([id, model]) => [Number(id), model.type]));
  return { fieldsByType, modelNames, deckNames, modelTypes };
}

function loadMedia(zip, mediaFile) {
  if (!mediaFile) return new Map();
  const mediaNames = getMediaNames(mediaFile);
  return new Map(mediaNames.map(([name, id]) => [name.toLowerCase(), id]));
}

function imageBytesFor(zip, mediaNames, name) {
  const mediaId = mediaNames.get(name.toLowerCase());
  if (mediaId === undefined) throw new Error(`The image-occlusion media "${name}" is missing from this Anki package.`);
  const packed = zip[mediaId];
  if (!packed) throw new Error(`The image-occlusion media "${name}" is missing from this Anki package.`);
  return isZstd(packed) ? decompressZstd(packed) : packed;
}

export async function parseApkg(arrayBuffer) {
  if (typeof globalThis.initSqlJs !== "function") {
    throw new Error("The local Anki database reader could not be loaded. Refresh the app and try again.");
  }
  const zip = unzipSync(new Uint8Array(arrayBuffer));
  const collectionName = ["collection.anki21b", "collection.anki21", "collection.anki2"].find((name) => zip[name]);
  if (!collectionName) throw new Error("This file is not a supported Anki package; its collection database is missing.");

  const databaseBytes = isZstd(zip[collectionName]) ? decompressZstd(zip[collectionName]) : zip[collectionName];
  const SQL = await globalThis.initSqlJs({
    locateFile: (filename) => new URL(`./vendor/${filename}`, import.meta.url).href
  });
  const database = new SQL.Database(databaseBytes);
  try {
    const { fieldsByType, modelNames, deckNames, modelTypes } = getCollectionSchema(database);
    const mediaNames = loadMedia(zip, zip.media);
    const notes = new Map(resultRows(database, "SELECT id, mid, tags, flds, data FROM notes").map((note) => [note.id, note]));
    const sourceCards = resultRows(database, "SELECT id, nid, did, ord FROM cards");
    const decks = [...deckNames].filter(([, name]) => name && name.toLowerCase() !== "default")
      .map(([id, name]) => ({ id, path: splitAnkiDeckName(name) }));
    const cards = [];
    const images = new Map();
    let skippedNotes = 0;

    for (const sourceCard of sourceCards) {
      const note = notes.get(sourceCard.nid);
      if (!note) continue;
      const fields = (fieldsByType.get(note.mid) || []).slice().sort((a, b) => a.ord - b.ord);
      const values = String(note.flds || "").split("\x1f");
      const namedValue = (names, fallback = -1) => {
        const index = fieldIndex(fields, names, fallback);
        return index >= 0 ? values[index] || "" : "";
      };
      const modelName = modelNames.get(note.mid) || "";
      const isOcclusion = /image\s*occlusion/i.test(modelName)
        || (fields.some((field) => field.name.toLowerCase() === "occlusion")
          && fields.some((field) => field.name.toLowerCase() === "image"));
      const deckPath = splitAnkiDeckName(deckNames.get(sourceCard.did));
      const common = {
        noteKey: String(note.id),
        deckPath: deckPath.length && deckPath[0].toLowerCase() !== "default" ? deckPath : [],
        tags: parseTags(note)
      };

      if (isOcclusion) {
        const masks = parseOcclusionRegions(namedValue(["occlusion"], 0));
        const regions = masks.get(sourceCard.ord + 1);
        if (!regions?.length) throw new Error(`An image-occlusion card in "${modelName}" has no mask for card ${sourceCard.ord + 1}.`);
        const name = imageName(namedValue(["image"], 1));
        if (!name) throw new Error(`An image-occlusion note in "${modelName}" has no linked image.`);
        const imageKey = name.toLowerCase();
        if (!images.has(imageKey)) images.set(imageKey, mediaDataUrl(imageBytesFor(zip, mediaNames, name), name));
        cards.push({
          ...common,
          type: "image-occlusion",
          front: namedValue(["header"], 2),
          back: [namedValue(["back extra"], 3), namedValue(["comments"], 4)].filter(Boolean).join("\n"),
          imageData: images.get(imageKey),
          occlusionOrd: sourceCard.ord + 1,
          occlusionRegions: regions,
          rationale: ""
        });
        continue;
      }

      const isCloze = modelTypes.get(note.mid) === 1 || /cloze/i.test(modelName);
      if (isCloze) {
        const text = namedValue(["text"], 0);
        const clozeNumber = sourceCard.ord + 1;
        if (!new RegExp(`\\{\\{c${clozeNumber}::`, "i").test(text)) {
          throw new Error(`A cloze card in "${modelName}" has no matching c${clozeNumber} deletion.`);
        }
        cards.push({
          ...common,
          type: "cloze",
          front: text,
          back: namedValue(["back extra"], 1),
          clozeNumber
        });
        continue;
      }

      const front = namedValue(["front"], 0);
      const back = namedValue(["back"], 1);
      if (!front || !back) {
        skippedNotes += 1;
        continue;
      }
      cards.push({
        ...common,
        type: "basic",
        front: sourceCard.ord > 0 ? back : front,
        back: sourceCard.ord > 0 ? front : back
      });
    }

    if (!cards.length) throw new Error("No usable cards were found in this Anki package.");
    return { decks, cards, skippedNotes };
  } finally {
    database.close();
  }
}
