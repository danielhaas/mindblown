/**
 * Ask in the product wiki: one question, answered from the pages of all the
 * product's maps the reader can open. The pure rules; access, AI policy and
 * the run itself are server services/productAsk.ts.
 *
 * The model names a file by its map's short name and its path,
 * `map2/docs/setup.md`: two repos can hold the same path, and a small local
 * model copies a short name better than an id. Nobody else sees those names:
 * `productAnswer` turns them into links that name the map.
 */
import { docSectionAnchor } from './askDocs.js';
import { productPageHref, productPageKey } from './productWiki.js';
import { parseShowcaseAnswer } from './showcaseAsk.js';

/** A map as the model knows it. */
export interface ProductAskMap {
  /** `map1`, `map2`, … */
  ref: string;
  id: string;
  name: string;
}

export interface ProductAskSource {
  /** A page of the wiki, another file of the map's repo, or tickets on the map. */
  kind: 'page' | 'file' | 'tickets';
  mapId: string;
  mapName: string;
  /** Path in the map's repo; null for tickets. */
  path: string | null;
  section: string | null;
  url: string;
}

/** GET /api/products/:id/wiki/ask — what an Ask of this reader covers. */
export interface ProductAskInfo {
  /** An AI every covered map allows is there. */
  available: boolean;
  /** One of the maps allows only the local model, so every question goes to it. */
  localOnly: boolean;
  /** Maps this reader can open that an answer leaves out. */
  notCovered: Array<{ id: string; name: string; reason: 'no-ai' | 'unreadable' }>;
}

/** The `answer` event that ends a run (POST /api/products/:id/wiki/ask). */
export interface ProductAskAnswer {
  /** Null when it could not be kept. */
  askId: string | null;
  /** Markdown; every file in it names its map. */
  body: string;
  unanswered: string | null;
  sources: ProductAskSource[];
  coveredBy: ProductAskSource | null;
  stepLimit: boolean;
  notCovered: ProductAskInfo['notCovered'];
  /** The answer into the docs of one map. Null when there is nothing to add. */
  docs: {
    /** 'adding': under way on its own. 'skipped': `note` says why; the reader can still ask for it. */
    state: 'adding' | 'skipped';
    note: string | null;
    /** The map it goes to; null = the reader has to choose one of `options`. */
    mapId: string | null;
    options: Array<{ id: string; name: string }>;
  } | null;
}

/** `map2/docs/a.md` → the map and the path; null when it names none of these maps. */
export function parseProductRef(address: string, maps: readonly ProductAskMap[]): { map: ProductAskMap; path: string } | null {
  const clean = address.trim().replace(/^\.?\/+/, '');
  const slash = clean.indexOf('/');
  const map = slash > 0 ? maps.find((m) => m.ref === clean.slice(0, slash).toLowerCase()) : undefined;
  const path = clean.slice(slash + 1).replace(/^\/+/, '');
  return map && path ? { map, path } : null;
}

const linkText = (s: string) => s.replace(/[[\]]/g, '');
// Whole links first, so nothing inside one is replaced twice. A path ends in a letter or digit: not in the full stop of the sentence.
const REFS = /\[([^\]]*)\]\(([^)\s]*)\)|`(map\d+)\/([^`\s]+)`|\b(map\d+)\/([\w@.\-/]*\w)|\b(map\d+)\b/g;

/**
 * The model's text with each `mapN/path` as the path and its map's name, as a
 * link when `href` has one for it, and each lone `mapN` as the name. Code
 * blocks stay as they are. Also used on text still streaming in.
 */
export function namedProductRefs(text: string, maps: readonly ProductAskMap[], href: (mapId: string, path: string) => string | null = () => null): string {
  const byRef = new Map(maps.map((m) => [m.ref, m]));
  const plain = (s: string) =>
    s.replace(/\b(map\d+)(?:\/([\w@.\-/]*\w))?/g, (all, ref: string, path?: string) => {
      const map = byRef.get(ref);
      return map ? (path ? `${path} (${linkText(map.name)})` : linkText(map.name)) : all;
    });
  const file = (all: string, ref: string, path: string): string => {
    const map = byRef.get(ref);
    if (!map) return all;
    const url = href(map.id, path);
    return url ? `[${linkText(path)} (${linkText(map.name)})](${url})` : `\`${path}\` (${linkText(map.name)})`;
  };
  return text
    .split(/(^[ \t]*```[\s\S]*?(?:^[ \t]*```[ \t]*$|$(?![\s\S])))/m)
    .map((part, i) =>
      i % 2 === 1
        ? part
        : part.replace(REFS, (all: string, label: string | undefined, target: string | undefined, codeRef?: string, codePath?: string, ref?: string, path?: string, lone?: string) => {
            if (target !== undefined) {
              const at = parseProductRef(target, maps);
              if (!at) return `[${plain(label ?? '')}](${target})`;
              const url = href(at.map.id, at.path);
              const text = plain(label ?? '');
              return url ? `[${text}](${url})` : text;
            }
            if (codeRef) return file(all, codeRef, codePath!);
            if (ref) return file(all, ref, path!);
            const map = byRef.get(lone!);
            return map ? linkText(map.name) : all;
          }),
    )
    .join('');
}

/** The other way round, for an earlier answer that goes back to the model: its links as `mapN/path`. */
export function productRefsForModel(text: string, maps: readonly ProductAskMap[]): string {
  const byId = new Map(maps.map((m) => [m.id, m]));
  return text.replace(/\[[^\]]*\]\(\/\?(product=[^)\s]*)\)/g, (all, query: string) => {
    const p = new URLSearchParams(query);
    const map = byId.get(p.get('map') ?? '');
    return map && p.get('page') ? `${map.ref}/${p.get('page')}` : all;
  });
}

export interface ParsedProductAnswer {
  body: string;
  unanswered: string | null;
  topic: string | null;
  sources: ProductAskSource[];
  coveredBy: ProductAskSource | null;
}

/**
 * The model's answer as the reader gets it. A source counts only when the
 * model was really given that file: `known` holds the keys (productPageKey)
 * of the pages and files it saw, with their links. What it was not given,
 * it made up, or it is hidden. A path without its map is taken when only one
 * map's file fits.
 */
export function productAnswer(raw: string, o: { productId: string; maps: readonly ProductAskMap[]; known: ReadonlyMap<string, { kind: 'page' | 'file'; url: string }>; read: readonly string[] }): ParsedProductAnswer {
  const parsed = parseShowcaseAnswer(raw, []);
  const nameOf = new Map(o.maps.map((m) => [m.id, m.name]));
  const resolve = (address: string, section: string | null): ProductAskSource | null => {
    const at = parseProductRef(address, o.maps);
    const fits = at
      ? [{ mapId: at.map.id, path: at.path }]
      : o.maps.map((m) => ({ mapId: m.id, path: address })).filter((k) => o.known.has(productPageKey(k.mapId, k.path)));
    const known = fits.length === 1 ? o.known.get(productPageKey(fits[0].mapId, fits[0].path)) : undefined;
    if (!known) return null;
    const { mapId, path } = fits[0];
    const url = known.kind === 'page' ? productPageHref(o.productId, mapId, path, section ? docSectionAnchor(section) : null) : known.url;
    return { kind: known.kind, mapId, mapName: nameOf.get(mapId)!, path, section, url };
  };
  const hrefOf = (mapId: string, path: string) => o.known.get(productPageKey(mapId, path))?.url ?? null;
  const body = namedProductRefs(parsed.body, o.maps, hrefOf);
  const plain = (s: string | null) => (s === null ? null : namedProductRefs(s, o.maps).replace(/`/g, ''));

  const sources = new Map<string, ProductAskSource>();
  const add = (s: ProductAskSource | null) => {
    const key = s && `${s.kind}:${productPageKey(s.mapId, s.path ?? '')}`;
    if (key && !sources.has(key)) sources.set(key, s);
  };
  const coveredBy = parsed.coveredBy ? resolve(parsed.coveredBy.path, parsed.coveredBy.section) : null;
  if (!parsed.unanswered) {
    add(coveredBy);
    for (const s of parsed.sources) if (s.kind === 'file') add(resolve(s.path, s.section));
    // The files it opened, also when its Sources line leaves them out.
    for (const address of o.read) add(resolve(address, null));
    // Tickets: the maps whose tickets the answer links.
    for (const m of o.maps) if (body.includes(`/?map=${m.id}&node=`)) add({ kind: 'tickets', mapId: m.id, mapName: m.name, path: null, section: null, url: `/?map=${m.id}` });
  }
  return { body, unanswered: plain(parsed.unanswered), topic: plain(parsed.topic), sources: [...sources.values()], coveredBy: parsed.unanswered ? null : coveredBy };
}

export const productSourceLabel = (s: Pick<ProductAskSource, 'kind' | 'path' | 'section' | 'mapName'>): string =>
  s.kind === 'tickets' ? `tickets on ${s.mapName}` : `${s.path}${s.section ? ` § ${s.section}` : ''} (${s.mapName})`;

/** The answer as text that is kept: the body, then its marker lines, as a map's Ask has them. */
export function productAnswerText(a: ParsedProductAnswer): string {
  if (a.unanswered) return `UNANSWERED: ${a.unanswered}`;
  return [
    a.body,
    ...(a.coveredBy ? [`Covered by the docs: ${productSourceLabel(a.coveredBy)}`] : []),
    ...(a.sources.length > 0 ? [`Sources: ${a.sources.map(productSourceLabel).join('; ')}`] : []),
    ...(a.topic ? [`Topic: ${a.topic}`] : []),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * The one map an answer is added to: the one that holds the main page on the
 * subject, else the one most sources came from. More than one map when that
 * does not decide it: the reader chooses.
 */
export function productDocsTargets(sources: readonly Pick<ProductAskSource, 'kind' | 'mapId' | 'path'>[], mainPages: ReadonlyArray<{ mapId: string; path: string; main: { mapId: string; path: string } }>): string[] {
  const cited = new Set(sources.flatMap((s) => (s.path === null ? [] : [productPageKey(s.mapId, s.path)])));
  const mains = new Set(mainPages.filter((m) => cited.has(productPageKey(m.mapId, m.path)) || cited.has(productPageKey(m.main.mapId, m.main.path))).map((m) => m.main.mapId));
  if (mains.size === 1) return [...mains];
  // Tickets say where work stands, not where a subject is explained: they count only when there is nothing else.
  const files = sources.filter((s) => s.kind !== 'tickets');
  const count = new Map<string, number>();
  for (const s of files.length > 0 ? files : sources) count.set(s.mapId, (count.get(s.mapId) ?? 0) + 1);
  const most = Math.max(...count.values());
  const top = [...count].filter(([, n]) => n === most).map(([id]) => id);
  return mains.size > 1 ? [...new Set([...mains, ...top])] : top;
}
