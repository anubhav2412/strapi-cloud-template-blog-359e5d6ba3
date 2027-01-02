'use strict';

/**
 * Applies a manifest of approved field changes to the professionals content of a
 * running Strapi, and takes them back again.
 *
 *   node scripts/migrate-pros-content.js dry-run  --url <strapi> --manifest <file>
 *   node scripts/migrate-pros-content.js apply    --url <strapi> --manifest <file> --journal <new file> --confirm <host> [--publish]
 *   node scripts/migrate-pros-content.js rollback --url <strapi> --journal <file> --confirm <host>
 *
 * It works through the REST API with the custom token in PROS_MIGRATION_TOKEN,
 * since Strapi Cloud has no shell. Nothing imports it: the server never runs it.
 *
 * - A change names the value it replaces (`before`). A field that holds anything
 *   else is a conflict, and a conflict anywhere stops the run before any write.
 * - Everything is checked first: the manifest against this repo's schemas, and
 *   every target. Then each entry is read again right before it is written, and
 *   read back after.
 * - A publish is refused where the draft holds other unpublished edits, because
 *   it would publish those too.
 * - REST has no transaction across requests. The journal is written before and
 *   after each write, so a stopped run can be applied again (what is done is
 *   skipped) or rolled back.
 * - A Strapi that is not on this machine also needs PROS_MIGRATION_REMOTE=<host>
 *   for apply and rollback.
 *
 * The manifest and the journal hold unpublished content, and this repo is public:
 * files inside the repo are refused, except the tests' synthetic ones.
 * The format and the steps are in the README, "Migrating pros content".
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual, parseArgs } = require('util');

const ROOT = path.join(__dirname, '..');
const ARTICLE_UID = 'api::article.article';
const SYNTHETIC = [path.join(ROOT, 'tests') + path.sep, path.join(ROOT, '.tmp') + path.sep];

// Legal identity and legal sentences: never changed by a content migration.
const PROTECTED = new Set(['companyName', 'supportEmail', 'legalEmail', 'hipaaClause', 'accessWording']);

class MigrationError extends Error {}
const fail = (message) => {
  throw new MigrationError(message);
};

// --- Schemas -----------------------------------------------------------------

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function modelOf(uid) {
  const name = /^api::(pros-[a-z-]+|article)\.\1$/.exec(uid ?? '')?.[1];
  const file = name && path.join(ROOT, 'src', 'api', name, 'content-types', name, 'schema.json');
  if (!file || !fs.existsSync(file)) fail(`${uid} is not a content type this tool may change`);
  const schema = readJson(file);
  const single = schema.kind === 'singleType';
  return { uid, single, path: single ? schema.info.singularName : schema.info.pluralName, attributes: schema.attributes };
}

const components = new Map();
function componentOf(uid) {
  if (!components.has(uid)) {
    const [category, name] = uid.split('.');
    components.set(uid, readJson(path.join(ROOT, 'src', 'components', category, `${name}.json`)).attributes);
  }
  return components.get(uid);
}

/** The query that fills in every component, media and relation, at every depth. */
function populate(attributes, prefix = 'populate') {
  const params = [];
  const nested = (key, uid) => {
    const below = populate(componentOf(uid), `${key}[populate]`);
    return below.length ? below : [[`${key}[populate]`, '*']];
  };
  for (const [name, attribute] of Object.entries(attributes)) {
    const key = `${prefix}[${name}]`;
    if (attribute.type === 'media') params.push([key, 'true']);
    else if (attribute.type === 'relation') params.push([`${key}[fields][0]`, 'documentId']);
    else if (attribute.type === 'component') params.push(...nested(key, attribute.component));
    else if (attribute.type === 'dynamiczone') {
      for (const uid of attribute.components) params.push(...nested(`${key}[on][${uid}]`, uid));
    }
  }
  return params;
}

const isEmpty = (value) =>
  value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);

/**
 * Walks a value by its attribute. `leaf` maps media and relations. Ids and
 * timestamps are left out. With `compact`, so are empty fields, and defaults are
 * filled in: two values that mean the same then compare equal.
 */
function walk(attribute, value, leaf, compact) {
  const object = (attributes, item) => {
    const out = {};
    for (const [name, child] of Object.entries(attributes)) {
      let next = item[name];
      if (compact && isEmpty(next)) next = child.default;
      if (next === undefined || (compact && isEmpty(next))) continue;
      out[name] = next === null ? null : walk(child, next, leaf, compact);
    }
    return out;
  };
  if (isEmpty(value)) return value;
  if (attribute.type === 'media' || attribute.type === 'relation') {
    return Array.isArray(value) ? value.map((item) => leaf(attribute, item)) : leaf(attribute, value);
  }
  if (attribute.type === 'component') {
    const attributes = componentOf(attribute.component);
    return Array.isArray(value) ? value.map((item) => object(attributes, item)) : object(attributes, value);
  }
  if (attribute.type === 'dynamiczone') {
    return value.map((item) => ({ __component: item.__component, ...object(componentOf(item.__component), item) }));
  }
  return value;
}

// A manifest names a file by its upload name and a relation by its documentId.
const nameOf = (attribute, item) => (typeof item === 'string' ? item : attribute.type === 'media' ? item.name : item.documentId);
const meaning = (attribute, value) => {
  const out = walk(attribute, value, nameOf, true);
  return isEmpty(out) ? null : out;
};
const same = (attribute, a, b) => isDeepStrictEqual(meaning(attribute, a), meaning(attribute, b));

/** What is wrong with a new value, by path. Strapi checks most of it again, but only once it is writing. */
function problems(attribute, value, at) {
  const inside = (attributes, item, where) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [`${where} is not an object`];
    const unknown = Object.keys(item).filter((name) => !(name in attributes) && name !== '__component');
    return [
      ...unknown.map((name) => `${where}.${name} is not in the schema`),
      ...Object.entries(attributes).flatMap(([name, child]) => problems(child, item[name], `${where}.${name}`)),
    ];
  };
  if (isEmpty(value)) return attribute.required && attribute.default === undefined ? [`${at} is required`] : [];
  switch (attribute.type) {
    case 'component':
      if (Boolean(attribute.repeatable) !== Array.isArray(value)) return [`${at} has the wrong shape`];
      return [value].flat().flatMap((item, index) =>
        inside(componentOf(attribute.component), item, attribute.repeatable ? `${at}[${index}]` : at)
      );
    case 'dynamiczone':
      if (!Array.isArray(value)) return [`${at} is not a list`];
      return value.flatMap((item, index) =>
        attribute.components.includes(item?.__component)
          ? inside(componentOf(item.__component), item, `${at}[${index}]`)
          : [`${at}[${index}]: ${item?.__component} is not allowed here`]
      );
    case 'enumeration':
      return attribute.enum.includes(value) ? [] : [`${at}: "${value}" is not one of its values`];
    case 'boolean':
      return typeof value === 'boolean' ? [] : [`${at} is not a boolean`];
    case 'media':
      return !attribute.multiple && typeof value === 'string' ? [] : [`${at} is not one file name`];
    case 'relation':
      return [`${at}: a manifest may only clear a relation`];
    default: {
      if (typeof value !== 'string') return [`${at} is not text`];
      // Postgres stores `string` and `uid` in 255 characters. SQLite does not check.
      const max = attribute.maxLength ?? (['string', 'uid'].includes(attribute.type) ? 255 : Infinity);
      return value.length > max ? [`${at} is longer than ${max} characters`] : [];
    }
  }
}

// --- The manifest --------------------------------------------------------------

const targetOf = (entry) => `${entry.uid.split('.')[1]}${entry.slug ? `/${entry.slug}` : ''}`;

/** The manifest, checked against the schemas. Throws with every problem in it. */
function checkManifest(manifest) {
  const found = [];
  const seen = new Set();
  if (manifest?.version !== 1 || !Array.isArray(manifest.entries) || manifest.entries.length === 0) {
    fail('The manifest needs "version": 1 and a list of entries');
  }
  for (const [index, entry] of manifest.entries.entries()) {
    const at = entry?.id ?? `entries[${index}]`;
    try {
      const model = modelOf(entry.uid);
      if (!entry.id) fail('has no id');
      if (!['approved', 'held'].includes(entry.approval)) fail('approval must be "approved" or "held"');
      if (entry.approval === 'held' && !entry.hold) fail('is held but names no reason in "hold"');
      if (!['update', 'create'].includes(entry.action)) fail('action must be "update" or "create"');
      if (typeof entry.publish !== 'boolean') fail('publish must be true or false');
      if (model.single ? entry.slug || entry.action === 'create' : !entry.slug) fail('a collection entry needs a slug; a single type has none and is only updated');
      if (entry.action === 'create' && entry.uid !== 'api::pros-page.pros-page') fail('only pros-page entries may be created');
      const fields = Object.keys(entry.fields ?? {});
      if (fields.length === 0) fail('has no fields');
      for (const name of fields) {
        const attribute = model.attributes[name];
        const where = `${targetOf(entry)}.${name}`;
        if (seen.has(where)) found.push(`${at}: ${where} is changed twice`);
        seen.add(where);
        if (!attribute) found.push(`${at}: ${where} is not in the schema`);
        else if (PROTECTED.has(name) || ['slug', 'site'].includes(name)) found.push(`${at}: ${where} is protected`);
        else {
          const change = entry.fields[name];
          if (!change || !('after' in change) || (entry.action === 'update' && !('before' in change))) {
            found.push(`${at}: ${where} needs "before" and "after"`);
          } else found.push(...problems(attribute, change.after, where).map((problem) => `${at}: ${problem}`));
        }
      }
      if (entry.action === 'create') {
        for (const [name, attribute] of Object.entries(model.attributes)) {
          if (attribute.required && name !== 'slug' && !entry.fields[name]) found.push(`${at}: ${name} is required`);
        }
      }
    } catch (error) {
      if (!(error instanceof MigrationError)) throw error;
      found.push(`${at}: ${error.message}`);
    }
  }
  const ids = manifest.entries.map((entry) => entry?.id);
  if (new Set(ids).size !== ids.length) found.push('two entries have the same id');
  if (found.length) fail(`The manifest is not valid:\n  ${found.join('\n  ')}`);
}

// --- Strapi --------------------------------------------------------------------

function client(url, token) {
  const base = url.replace(/\/+$/, '');
  return async function request(method, route, params = [], data) {
    const query = new URLSearchParams(params).toString();
    const response = await fetch(`${base}/api/${route}${query ? `?${query}` : ''}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(data && { 'Content-Type': 'application/json' }) },
      ...(data && { body: JSON.stringify({ data }) }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await response.text();
    if (method === 'GET' && response.status === 404) return null;
    if (!response.ok) {
      let message = text.slice(0, 300);
      try {
        const { error } = JSON.parse(text);
        message = [error.message, ...(error.details?.errors ?? []).map((item) => `${item.path?.join('.')}: ${item.message}`)].join('; ');
      } catch {}
      fail(`${method} ${route}: HTTP ${response.status} ${message}`);
    }
    return text ? JSON.parse(text) : null;
  };
}

/** The target's draft and published versions, or nulls. Throws when two documents match. */
async function read(api, model, slug) {
  const get = async (status) => {
    const params = [['status', status], ...populate(model.attributes)];
    if (model.single) return (await api('GET', model.path, params))?.data ?? null;
    const { data } = await api('GET', model.path, [['filters[slug][$eq]', slug], ...params]);
    if (data.length > 1) fail(`${data.length} documents have the slug "${slug}"; the target is ambiguous`);
    return data[0] ?? null;
  };
  const [draft, published] = await Promise.all([get('draft'), get('published')]);
  if (draft && published && draft.documentId !== published.documentId) {
    fail(`the draft and the published version are two documents (${draft.documentId}, ${published.documentId}); the target is ambiguous`);
  }
  return { draft, published };
}

/** Names of the fields, besides `except`, whose draft and published values differ. */
const differing = (model, a, b, except = {}) =>
  Object.entries(model.attributes)
    .filter(([name, attribute]) => !(name in except) && !same(attribute, a?.[name], b?.[name]))
    .map(([name]) => name);

/** One entry against what Strapi holds: unchanged, or the change to make. Throws on any conflict. */
async function planEntry(api, entry) {
  const model = modelOf(entry.uid);
  const { draft, published } = await read(api, model, entry.slug);
  const versions = entry.publish ? [draft, published] : [draft];
  const names = Object.keys(entry.fields);
  const holds = (version, name, side) => same(model.attributes[name], version?.[name], entry.fields[name][side]);
  const done = versions.every((version) => version && names.every((name) => holds(version, name, 'after')));

  if (entry.action === 'create') {
    if (!draft) return { model, change: 'create', fields: names };
    const extra = Object.keys(model.attributes).filter((name) => name !== 'slug' && !names.includes(name) && !isEmpty(meaning(model.attributes[name], draft[name])));
    if (!names.every((name) => holds(draft, name, 'after')) || extra.length) fail('an entry with this slug exists and holds other content');
    return { model, draft, published, change: done ? null : 'update', fields: [] };
  }

  if (!draft) fail('the target document does not exist');
  if (entry.uid === ARTICLE_UID && draft.site !== 'professionals') fail(`the article belongs to the site "${draft.site ?? 'caltrac'}"`);
  const conflicts = names.filter((name) => !versions.every((version) => holds(version, name, 'before') || holds(version, name, 'after')));
  if (entry.publish && !published) fail('the document is not published, and this tool does not publish it for the first time');
  if (conflicts.length) fail(`changed since it was approved, so not overwritten: ${conflicts.join(', ')}`);
  if (done) return { model, draft, published, change: null, fields: [] };
  if (entry.publish) {
    const pending = differing(model, draft, published, entry.fields);
    if (pending.length) fail(`the draft has other unpublished edits that a publish would release: ${pending.join(', ')}`);
  }
  return { model, draft, published, change: 'update', fields: names.filter((name) => !versions.every((version) => holds(version, name, 'after'))) };
}

/** Finds each file the new values name: one the entry already uses, or the only one in the media library. */
async function fileIds(api, entry, plan) {
  const ids = new Map();
  const collect = (attribute, value, add) => walk(attribute, value, (child, item) => (child.type === 'media' && add(item), item), false);
  for (const name of Object.keys(entry.fields)) collect(plan.model.attributes[name], plan.draft?.[name], (file) => ids.set(file.name, file.id));
  const wanted = new Set();
  for (const [name, { after }] of Object.entries(entry.fields)) collect(plan.model.attributes[name], after, (file) => wanted.add(file));
  for (const file of wanted) {
    if (ids.has(file)) continue;
    const found = await api('GET', 'upload/files', [['filters[name][$eq]', file]]);
    if (found?.length !== 1) fail(`${found?.length ?? 0} files in the media library are named ${file}; it needs exactly one`);
    ids.set(file, found[0].id);
  }
  return ids;
}

/** Plans every approved entry. Nothing is written here. */
async function planAll(api, manifest) {
  const plans = [];
  const errors = [];
  for (const entry of manifest.entries) {
    if (entry.approval === 'held') continue;
    try {
      const plan = await planEntry(api, entry);
      if (plan.change) plan.files = await fileIds(api, entry, plan);
      plans.push({ entry, plan });
    } catch (error) {
      errors.push(`${entry.id} (${targetOf(entry)}): ${error.message}`);
    }
  }
  return { plans, errors };
}

// --- Apply -----------------------------------------------------------------------

/** A value as Strapi takes it: files and relations by id. */
const writable = (attribute, value, files) => {
  const out = walk(attribute, value, (child, item) => (child.type === 'media' ? (typeof item === 'string' ? files.get(item) : item.id) : nameOf(child, item)), false);
  // Strapi clears a list with an empty list, and refuses null for it.
  if (isEmpty(out) && (attribute.repeatable || attribute.type === 'dynamiczone')) return [];
  return out ?? null;
};

const save = (file, journal) => {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(journal, null, 2));
  fs.renameSync(`${file}.tmp`, file);
};

const write = (api, model, documentId, status, data) =>
  documentId
    ? api('PUT', model.single ? model.path : `${model.path}/${documentId}`, [['status', status]], data)
    : api('POST', model.path, [['status', status]], data);

async function applyEntry(api, entry, journal, journalFile, log) {
  // Read again: an editor may have saved since the check of the whole manifest.
  const plan = await planEntry(api, entry);
  if (!plan.change) return log(`unchanged  ${entry.id}`);
  const { model, draft } = plan;
  const files = await fileIds(api, entry, plan);
  const pick = (side) => Object.fromEntries(Object.entries(entry.fields).map(([name, change]) => [name, writable(model.attributes[name], side(name, change), files)]));
  const after = pick((name, change) => change.after);
  const op = {
    id: entry.id,
    uid: entry.uid,
    slug: entry.slug,
    publish: entry.publish,
    created: plan.change === 'create',
    documentId: draft?.documentId ?? null,
    // What was there, as Strapi takes it back, and both sides as they compare.
    // The published version: after a write that stopped half way the draft is new already.
    restore: draft ? pick((name) => (entry.publish ? plan.published : draft)?.[name]) : null,
    before: Object.fromEntries(Object.entries(entry.fields).map(([name, change]) => [name, change.before ?? null])),
    after: Object.fromEntries(Object.entries(entry.fields).map(([name, change]) => [name, change.after])),
    state: 'started',
  };
  journal.operations.push(op);
  save(journalFile, journal);

  const status = entry.publish ? 'published' : 'draft';
  const written = await write(api, model, op.documentId, status, op.created ? { slug: entry.slug, ...after } : after);
  op.documentId ??= written.data.documentId;
  op.state = 'written';
  save(journalFile, journal);

  const now = await read(api, model, entry.slug);
  const check = await planEntry(api, entry);
  if (check.change || now.draft.documentId !== op.documentId) fail('Strapi does not hold what was written');
  const lost = draft ? differing(model, draft, now.draft, entry.fields) : [];
  if (lost.length) fail(`fields outside the manifest changed during the write: ${lost.join(', ')}`);
  op.state = 'verified';
  save(journalFile, journal);
  log(`${op.created ? 'created   ' : 'updated   '} ${entry.id}  ${op.documentId}  ${status}  ${op.created ? '' : plan.fields.join(', ')}`);
}

// --- Rollback ----------------------------------------------------------------------

async function rollbackOne(api, op, log) {
  const model = modelOf(op.uid);
  const { draft, published } = await read(api, model, op.slug);
  const versions = op.publish ? [draft, published] : [draft];
  const names = Object.keys(op.after);
  const holds = (version, name, side) => same(model.attributes[name], version?.[name], op[side][name]);

  if (op.created) {
    if (!draft) return log(`restored already  ${op.id}`);
    if (op.documentId && draft.documentId !== op.documentId) fail('another document has this slug now');
    const edited = [draft, published].some((version) => version && !names.every((name) => holds(version, name, 'after')));
    const extra = Object.keys(model.attributes).filter((name) => name !== 'slug' && !names.includes(name) && !isEmpty(meaning(model.attributes[name], draft[name])));
    if (edited || extra.length) fail('the new entry was edited after the migration, so it is not deleted');
    await api('DELETE', `${model.path}/${draft.documentId}`);
    if ((await read(api, model, op.slug)).draft) fail('the entry is still there after the delete');
    return log(`deleted   ${op.id}  ${draft.documentId}`);
  }

  if (!draft) fail('the document is gone');
  if (draft.documentId !== op.documentId) fail('the document was replaced by another one');
  if (versions.every((version) => names.every((name) => holds(version, name, 'before')))) return log(`restored already  ${op.id}`);
  const edited = names.filter((name) => !versions.every((version) => holds(version, name, 'after') || holds(version, name, 'before')));
  if (edited.length) fail(`edited after the migration, so not overwritten: ${edited.join(', ')}`);
  if (op.publish) {
    if (!published) fail('the document was unpublished after the migration');
    const pending = differing(model, draft, published, op.after);
    if (pending.length) fail(`the draft has other unpublished edits that a publish would release: ${pending.join(', ')}`);
  }
  await write(api, model, op.documentId, op.publish ? 'published' : 'draft', op.restore);
  const now = await read(api, model, op.slug);
  const wrong = names.filter((name) => !(op.publish ? [now.draft, now.published] : [now.draft]).every((version) => holds(version, name, 'before')));
  if (wrong.length) fail(`Strapi does not hold the earlier value of ${wrong.join(', ')}`);
  log(`restored  ${op.id}  ${op.documentId}  ${names.join(', ')}`);
}

// --- Commands ------------------------------------------------------------------------

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Runs one command. Returns 0 when all of it worked and 1 when anything did not. */
async function run({ command, url, token, manifestFile, journalFile, confirm, publish = false, remote, log = console.log }) {
  if (!['dry-run', 'apply', 'rollback'].includes(command)) fail('The command is dry-run, apply or rollback');
  if (!url || !URL.canParse(url)) fail('--url needs the address of a Strapi');
  const { host, hostname, protocol } = new URL(url);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(hostname);
  if (!local && protocol !== 'https:') fail('A Strapi that is not on this machine needs https');
  if (!token) fail('PROS_MIGRATION_TOKEN is not set');
  for (const file of [manifestFile, journalFile].filter(Boolean).map((item) => path.resolve(item))) {
    const inRepo = !path.relative(ROOT, file).startsWith('..') && !path.isAbsolute(path.relative(ROOT, file));
    if (inRepo && !SYNTHETIC.some((folder) => file.startsWith(folder))) fail(`${file} is inside this public repository; keep manifests and journals outside it`);
  }
  if (command !== 'dry-run') {
    if (confirm !== host) fail(`${command} writes to ${host}. Repeat the host to go on: --confirm ${host}`);
    if (!local && remote !== host) fail(`${host} is not on this machine. Set PROS_MIGRATION_REMOTE=${host} to allow it`);
    if (!journalFile) fail(`${command} needs --journal <file>`);
  }
  const api = client(url, token);

  if (command === 'rollback') {
    const journal = readJson(journalFile);
    if (journal.host !== host) fail(`The journal is for ${journal.host}, not ${host}`);
    let failed = 0;
    for (const op of [...journal.operations].reverse()) {
      try {
        await rollbackOne(api, op, log);
        op.state = 'rolled-back';
      } catch (error) {
        failed += 1;
        log(`CONFLICT  ${op.id}: ${error.message}`);
      }
      save(journalFile, journal);
    }
    log(`${journal.operations.length - failed} of ${journal.operations.length} operations are rolled back`);
    return failed ? 1 : 0;
  }

  if (!manifestFile) fail(`${command} needs --manifest <file>`);
  const text = fs.readFileSync(manifestFile, 'utf8');
  const manifest = JSON.parse(text);
  checkManifest(manifest);
  log(`${command} on ${host}: ${manifest.entries.length} entries, manifest sha256 ${sha256(text).slice(0, 16)}`);
  for (const entry of manifest.entries) if (entry.approval === 'held') log(`HELD      ${entry.id}  ${Object.keys(entry.fields).join(', ')}: ${entry.hold}`);

  const { plans, errors } = await planAll(api, manifest);
  if (command === 'dry-run' || errors.length) {
    for (const { entry, plan } of plans) {
      log(`${{ create: 'create    ', update: 'update    ' }[plan.change] ?? 'unchanged '} ${entry.id}  ${plan.draft?.documentId ?? '(new)'}  ${entry.publish ? 'publish' : 'draft only'}`);
      for (const name of Object.keys(entry.fields)) log(`             ${plan.change && (plan.change === 'create' || plan.fields.includes(name)) ? 'change' : 'same  '} ${name}`);
    }
  }
  for (const error of errors) log(`PROBLEM   ${error}`);
  if (errors.length) {
    log(`${errors.length} problems. Nothing was written.`);
    return 1;
  }
  if (command === 'dry-run') {
    log('Nothing was written.');
    return 0;
  }

  const publishing = plans.filter(({ entry, plan }) => plan.change && entry.publish);
  if (publishing.length && !publish) fail(`${publishing.length} entries would be published. Add --publish to allow it. Nothing was written.`);
  const journal = { version: 1, host, manifestSha256: sha256(text), startedAt: new Date().toISOString(), operations: [] };
  // `wx`: a journal is the only way back, so an existing one is never replaced.
  fs.writeFileSync(journalFile, JSON.stringify(journal), { flag: 'wx' });
  for (const [index, { entry }] of plans.entries()) {
    try {
      await applyEntry(api, entry, journal, journalFile, log);
    } catch (error) {
      log(`FAILED    ${entry.id} (${targetOf(entry)}): ${error.message}`);
      log(`Stopped after ${index} of ${plans.length} entries. ${journal.operations.length} operations are in ${journalFile}.`);
      log('Correct the cause and apply again with a new journal, or roll this journal back.');
      return 1;
    }
  }
  log(`Done: ${journal.operations.length} written, ${plans.length - journal.operations.length} unchanged.`);
  return 0;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      url: { type: 'string' },
      manifest: { type: 'string' },
      journal: { type: 'string' },
      confirm: { type: 'string' },
      publish: { type: 'boolean' },
    },
  });
  return run({
    command: positionals[0],
    url: values.url,
    token: process.env.PROS_MIGRATION_TOKEN,
    manifestFile: values.manifest,
    journalFile: values.journal,
    confirm: values.confirm,
    publish: values.publish,
    remote: process.env.PROS_MIGRATION_REMOTE,
  });
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error instanceof MigrationError ? error.message : error);
      process.exit(1);
    }
  );
}

module.exports = { run, checkManifest, MigrationError, modelOf, populate };
