/**
 * What a reader may see of a map's repo (Team onboarding 2/6).
 *
 * The Wiki tab, the list_docs / read_doc tools and the repo tools behind
 * Ask serve the connected repo to everyone with view on the map. Readers
 * are the people a map is shared with to get them on board; they are not
 * the people who run the project. So a reader — view on the map, no
 * edit — does not see:
 *
 *   - a file under an operations folder (deploy/, infra/, ops/, terraform/,
 *     k8s/, ansible/, secrets/ …) or one named like a runbook or a secret
 *     store — hosting details, server names, procedures;
 *   - a file whose text holds a secret or an internal host — the same
 *     deterministic scan the AI-written doc changes pass (scanDocText).
 *
 * Editors see everything, and the Wiki tab tells them which docs their
 * readers don't see, and why. The rule is generic, with no setting: a map
 * shared wider is safe by default.
 */
import { scanDocText } from './askDocs.js';

/** Folder names (any depth, case-insensitive) whose files readers don't see. */
export const READER_HIDDEN_DIRS = [
  'deploy',
  'deployment',
  'deployments',
  'infra',
  'infrastructure',
  'ops',
  'operations',
  'devops',
  'ansible',
  'terraform',
  'k8s',
  'kubernetes',
  'helm',
  'secrets',
  'private',
] as const;

const HIDDEN_DIR_SET = new Set<string>(READER_HIDDEN_DIRS);

/** File names readers don't see wherever they sit: runbooks, env files, secret stores. */
const HIDDEN_FILE = /^(?:(?:runbooks?|on-?call)(?:\..*)?|\.env(?:\..*)?|.*(?:secret|credential|password)s?(?:\..*)?)$/i;
/** `.env.example` & co. show how to configure, not the values. */
const SAMPLE_ENV = /^\.env\.(?:example|sample|template|dist)$/i;

/** Why the path alone keeps a file from readers, or null. */
export function readerHiddenPathReason(path: string): string | null {
  const parts = path.split('/').filter(Boolean);
  const name = parts.pop() ?? '';
  const dir = parts.find((p) => HIDDEN_DIR_SET.has(p.toLowerCase()));
  if (dir) return `it sits in ${dir}/, which holds how the project is run`;
  if (HIDDEN_FILE.test(name) && !SAMPLE_ENV.test(name)) return `its name (${name}) marks it as operational or secret`;
  return null;
}

/**
 * Why readers don't see this file, or null when they may. `text` null =
 * not read yet: only the path is judged.
 */
export function readerHiddenReason(path: string, text: string | null): string | null {
  const byPath = readerHiddenPathReason(path);
  if (byPath || text === null) return byPath;
  const finding = scanDocText(text, '').find((f) => f.blocking);
  return finding ? `the text ${finding.reason}` : null;
}
