import { Document, isMap, isScalar, isSeq, Pair, parseDocument, YAMLMap, YAMLSeq, type Node } from "yaml";
import type { Bank } from "./bank.js";

/**
 * The bank file's text with `bank` as its content, keeping everything the change doesn't touch:
 * the header comment, key order, quoting, flow lists, and each entry's or bullet's own comment.
 * Entries and bullets are matched by id, so a comment moves with its item when the item is
 * reordered and goes away with it when it's deleted. Values that didn't change keep their node,
 * so `dates: 2027` stays unquoted even though the bank holds it as the string "2027".
 */
export function writeBankText(text: string, bank: Bank): string {
  const doc: Document = parseDocument(text);
  if (doc.errors.length) throw new Error(`The bank file isn't valid YAML: ${doc.errors[0]!.message}`);
  if (!isMap(doc.contents)) throw new Error("The bank file isn't a YAML mapping");
  const root = doc.contents;

  // Contact details live in .env, never in the file. A missing key goes first, where the schema puts it.
  const contact = root.get("contact", true);
  if (!root.has("contact")) {
    // The file's header comment belongs to the first key in the parsed document; keep it on top.
    const key = doc.createNode("contact");
    const first = root.items[0];
    if (first && isScalar(first.key) && first.key.commentBefore) {
      key.commentBefore = first.key.commentBefore;
      first.key.commentBefore = undefined;
    }
    root.items.unshift(new Pair(key, doc.createNode({}, { flow: true })));
  } else if (!isMap(contact) || contact.items.length) root.set("contact", doc.createNode({}, { flow: true }));
  setList(doc, root, "education", bank.education);
  setList(doc, root, "experience", bank.experience);
  setList(doc, root, "projects", bank.projects);
  setSkills(doc, root, bank.skills);
  // Left out of a file that has none, like any other default.
  if (root.has("publications") || bank.publications.length) {
    // An item's `tracks: []` (every track) is the default; setFields leaves it out unless the file wrote it.
    setList(doc, root, "publications", bank.publications.map((p) => (p.tracks.length || hasKey(root, p.id, "tracks") ? p : { id: p.id, text: p.text })));
  }
  return doc.toString({ lineWidth: 0, flowCollectionPadding: false });
}

type Item = { id: string } & Record<string, unknown>;

/** Whether the file's publication with this id writes `key`. */
function hasKey(root: YAMLMap, id: string, key: string): boolean {
  const list = root.get("publications", true);
  return isSeq(list) && list.items.some((n) => isMap(n) && String(n.get("id")) === id && n.has(key));
}

/** Replaces the list at `key` with `items`, reusing the node of each item whose id it already has. */
function setList(doc: Document, parent: YAMLMap, key: string, items: Item[]): void {
  const existing = parent.get(key, true);
  if (!isSeq(existing)) {
    parent.set(key, doc.createNode(items.map(plain)));
    return;
  }
  // The comment above a list's first item belongs to the list in the parsed document; give it to the item.
  const first = existing.items[0];
  if (existing.commentBefore && first && isMap(first)) {
    first.commentBefore = [existing.commentBefore, first.commentBefore].filter(Boolean).join("\n");
    existing.commentBefore = undefined;
  }
  const byId = new Map<string, YAMLMap>();
  for (const node of existing.items) if (isMap(node)) byId.set(String(node.get("id")), node);
  const spaced = existing.items.slice(1).some((n) => isMap(n) && n.spaceBefore);
  // A list the file writes as `[]` turns into a block list once it has items, as the rest of the file is.
  if (existing.flow && !existing.items.length && items.length) existing.flow = false;
  existing.items = items.map((item) => {
    const node = byId.get(item.id);
    if (!node) {
      const created = doc.createNode(plain(item)) as YAMLMap;
      created.spaceBefore = spaced;
      return created;
    }
    setFields(doc, node, item);
    return node;
  });
  const head = existing.items[0];
  if (head && isMap(head)) head.spaceBefore = false;
}

/**
 * Sets each field of `item` on `node`, leaving fields whose value is unchanged as they are. A field
 * set to undefined is removed; one the file leaves out stays out while it has the schema's default
 * (an empty list, `nda: false`); keys the schema doesn't know are kept.
 */
function setFields(doc: Document, node: YAMLMap, item: Item): void {
  for (const [key, value] of Object.entries(item)) {
    if (value === undefined) {
      node.delete(key);
    } else if (!node.has(key) && (value === false || (Array.isArray(value) && value.length === 0))) {
      continue;
    } else if (key === "bullets") {
      setList(doc, node, key, value as Item[]);
    } else if (!sameValue(node.get(key, true), value)) {
      const old = node.get(key, true);
      const created = doc.createNode(value) as Node;
      if (isSeq(old) && isSeq(created)) created.flow = old.flow;
      node.set(key, created);
    }
  }
}

function setSkills(doc: Document, root: YAMLMap, skills: Record<string, string[]>): void {
  const existing = root.get("skills", true);
  if (!isMap(existing)) {
    root.set("skills", doc.createNode(skills));
    return;
  }
  // As in setList: the comment above the first group belongs to the map; give it to the group.
  const first = existing.items[0];
  if (existing.commentBefore && first && isScalar(first.key)) {
    first.key.commentBefore = [existing.commentBefore, first.key.commentBefore].filter(Boolean).join("\n");
    existing.commentBefore = undefined;
  }
  const byGroup = new Map(existing.items.map((p) => [isScalar(p.key) ? String(p.key.value) : "", p]));
  existing.items = Object.entries(skills).map(([group, items]) => {
    const pair = byGroup.get(group);
    if (!pair) return doc.createPair(group, items);
    if (!sameValue(pair.value as Node, items)) {
      const created = doc.createNode(items) as YAMLSeq;
      if (isSeq(pair.value)) created.flow = pair.value.flow;
      pair.value = created;
    }
    return pair;
  });
}

/** Whether a parsed node already holds `value`; a number holds the same string ("2027"). */
function sameValue(node: unknown, value: unknown): boolean {
  if (node === undefined || node === null) return false;
  const current = (node as Node).toJSON();
  if (typeof value === "string" && (typeof current === "number" || typeof current === "string")) return String(current) === value;
  return JSON.stringify(current) === JSON.stringify(value);
}

/** An item without undefined fields, for a new node. */
function plain(item: Item): Record<string, unknown> {
  return JSON.parse(JSON.stringify(item)) as Record<string, unknown>;
}
