'use strict';

// The pros schema's optional fields and campaign values, and the content
// migration, against a real Strapi on its own SQLite file. All content is made up.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const WORK = path.join('.tmp', `migration-test-${process.pid}`);
// Set before Strapi reads its configuration, so a .env file cannot point it elsewhere.
Object.assign(process.env, {
  NODE_ENV: 'test',
  HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_CLIENT: 'sqlite',
  DATABASE_FILENAME: path.join(WORK, 'data.db'),
  APP_KEYS: 'test-a,test-b',
  API_TOKEN_SALT: 'test',
  ADMIN_JWT_SECRET: 'test',
  TRANSFER_TOKEN_SALT: 'test',
  JWT_SECRET: 'test',
  STRAPI_TELEMETRY_DISABLED: 'true',
});

const { createStrapi } = require('@strapi/strapi');
const { run } = require('../scripts/migrate-pros-content');

const SITE = 'api::pros-site.pros-site';
const HOME = 'api::pros-home.pros-home';
const CONNECT = 'api::pros-how-your-clients-connect.pros-how-your-clients-connect';
const PAGE = 'api::pros-page.pros-page';
const ARTICLE = 'api::article.article';
const AUTHOR = 'api::author.author';
const UPLOADS = path.join(ROOT, 'public', 'uploads');

const OLD_CAMPAIGNS = [
  'header', 'home-hero', 'home-closing', 'how-it-works-closing', 'faq-closing', 'login', 'trainers-hero', 'trainers-closing',
  'dietitians-hero', 'dietitians-closing', 'nutritionists-hero', 'nutritionists-closing', 'blog-coming-soon', 'workout-builder-hero',
  'workout-builder-closing', 'meal-planning-hero', 'meal-planning-closing', 'client-progress-hero', 'client-progress-closing',
  'client-app-hero', 'client-app-closing',
];
const NEW_CAMPAIGNS = ['tracking-hero', 'tracking-closing', 'coaches-hero', 'coaches-closing'];

let app;
let token;
let url;
let host;
let uploadsBefore;
const realFetch = globalThis.fetch;

test.before(async () => {
  fs.mkdirSync(path.join(ROOT, WORK), { recursive: true });
  uploadsBefore = new Set(fs.readdirSync(UPLOADS));
  app = await createStrapi({ appDir: ROOT, distDir: ROOT, serveAdminPanel: false }).start();
  app.log.level = 'error';
  host = `127.0.0.1:${app.server.httpServer.address().port}`;
  url = `http://${host}`;
  const of = (uid, ...actions) => actions.map((action) => `${uid}.${action}`);
  ({ accessKey: token } = await app.service('admin::api-token').create({
    name: 'migration test',
    description: '',
    type: 'custom',
    lifespan: null,
    permissions: [
      ...[SITE, HOME, CONNECT].flatMap((uid) => of(uid, 'find', 'update')),
      ...of(PAGE, 'find', 'create', 'update', 'delete'),
      ...of(ARTICLE, 'find', 'update'),
      ...of(AUTHOR, 'find'),
      ...of('api::category.category', 'find'),
      'plugin::upload.content-api.find',
    ],
  }));
});

test.after(async () => {
  await app?.destroy();
  for (const name of fs.readdirSync(UPLOADS)) if (!uploadsBefore.has(name)) fs.rmSync(path.join(UPLOADS, name));
  fs.rmSync(path.join(ROOT, WORK), { recursive: true, force: true });
  // Strapi leaves timers behind.
  setTimeout(() => process.exit(), 200).unref();
});

test.afterEach(() => {
  globalThis.fetch = realFetch;
});

// --- Helpers -------------------------------------------------------------------

let files = 0;
const file = (name) => path.join(ROOT, WORK, `${name}-${++files}.json`);
async function migrate(command, manifest, options = {}) {
  const lines = [];
  const manifestFile = file('manifest');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  const journalFile = options.journalFile ?? file('journal');
  const code = await run({ command, url, token, manifestFile, journalFile, confirm: host, publish: true, log: (line) => lines.push(line), ...options });
  return { code, output: lines.join('\n'), journalFile };
}
const manifestOf = (...entries) => ({ version: 1, entries });
const update = (uid, fields, more = {}) => ({ id: `change ${uid}`, uid, action: 'update', approval: 'approved', publish: true, fields, ...more });
const section = (heading) => ({ heading, body: `Made-up text for ${heading}.` });
const published = (uid, where = {}) => app.documents(uid).findFirst({ status: 'published', filters: where, populate: '*' });
const draftOf = (uid, where = {}) => app.documents(uid).findFirst({ status: 'draft', filters: where, populate: '*' });

/** Every row of the content tables, to prove that nothing was written. */
async function rows() {
  const out = {};
  for (const uid of [SITE, HOME, CONNECT, PAGE, ARTICLE]) {
    out[uid] = (await app.db.query(uid).findMany({ orderBy: 'id' })).map(({ id, documentId, updatedAt, publishedAt }) => [id, documentId, updatedAt, publishedAt]);
  }
  return JSON.stringify(out);
}

const pageFields = (campaigns = ['tracking-hero', 'tracking-closing']) => ({
  seo: { after: { title: 'Sample page', description: 'Sample', h1: 'Sample', indexable: true, updated: '2026-01-01', breadcrumb: 'Sample' } },
  intro: { after: 'Sample text.' },
  heroImage: { after: { image: 'client-app-chef-cal.webp', alt: 'Sample' } },
  apply: { after: { label: 'Apply', campaign: campaigns[0] } },
  link: { after: { label: 'More', href: '/faq' } },
  sections: { after: [section('One')] },
  faq: { after: { heading: 'Questions', items: [{ question: 'Sample?', answer: 'Yes.' }] } },
  closingHeading: { after: 'End' },
  closingText: { after: 'End.' },
  closingApply: { after: { label: 'Apply', campaign: campaigns[1] } },
});
const create = (slug, fields = pageFields()) => ({ id: `new ${slug}`, uid: PAGE, slug, action: 'create', approval: 'approved', publish: true, fields });

// --- Schema ----------------------------------------------------------------------

test('the three new fields are optional, have no default, and are empty on existing content', async () => {
  for (const [uid, name] of [[SITE, 'pricingMessage'], [HOME, 'story'], [CONNECT, 'sharingChoice']]) {
    const attribute = app.contentTypes[uid].attributes[name];
    assert.ok(attribute, name);
    assert.ok(!attribute.required, name);
    assert.equal(attribute.default, undefined, name);
  }
  assert.equal((await published(SITE)).pricingMessage, null);
  assert.deepEqual((await published(HOME)).story, []);
  assert.equal((await published(CONNECT)).sharingChoice, null);
});

test('the new fields can be filled, and cleared again', async () => {
  const cases = [
    [SITE, 'pricingMessage', 'Sample price line', ['', null]],
    [HOME, 'story', [section('One'), section('Two')], [[]]],
    [CONNECT, 'sharingChoice', section('Sample'), [null]],
  ];
  for (const [uid, name, value, empties] of cases) {
    const { documentId } = await published(uid);
    const set = (next) => app.documents(uid).update({ documentId, data: { [name]: next }, status: 'published' });
    for (const empty of empties) {
      await set(value);
      const held = (await published(uid))[name];
      if (Array.isArray(value)) assert.deepEqual(held.map((item) => item.heading), ['One', 'Two']);
      else assert.equal(held.heading ?? held, value.heading ?? value);
      await set(empty);
      assert.equal((await published(uid))[name]?.length || 0, 0);
    }
  }
});

test('every campaign value, old and new, can be published; any other is refused', async () => {
  const { campaign } = app.components['pros.cta'].attributes;
  assert.deepEqual(campaign.enum, [...OLD_CAMPAIGNS, ...NEW_CAMPAIGNS]);
  const { documentId } = await published(SITE);
  const set = (value) => app.documents(SITE).update({ documentId, data: { headerApply: { label: 'Apply', campaign: value } }, status: 'published' });
  for (const value of [...OLD_CAMPAIGNS, ...NEW_CAMPAIGNS]) {
    await set(value);
    assert.equal((await published(SITE)).headerApply.campaign, value);
  }
  for (const value of ['tracking', 'Tracking-hero', 'coaches_hero', '']) await assert.rejects(set(value), undefined, `"${value}"`);
  await set('header');
});

test('the pros types are still not public', async () => {
  for (const route of ['pros-site', 'pros-home', 'pros-pages']) assert.equal((await realFetch(`${url}/api/${route}`)).status, 403);
  assert.equal((await realFetch(`${url}/api/articles?status=draft`)).status, 403);
});

// --- The manifest ------------------------------------------------------------------

test('an invalid manifest is refused with every problem, and nothing is written', async () => {
  const before = await rows();
  const bad = manifestOf(
    update(SITE, { nope: { before: null, after: 'x' }, hipaaClause: { before: 'x', after: 'y' }, closingHeading: { before: 'x', after: '' } }),
    update(HOME, { story: { before: null, after: [{ heading: 'No body' }] } }),
    create('sample-a', pageFields(['not-a-campaign', 'tracking-closing'])),
    create('sample-b', { ...pageFields(), closingHeading: { after: 'x'.repeat(256) } }),
    update('api::global.global', { siteName: { before: 'x', after: 'y' } }),
    update(CONNECT, { installHeading: { after: 'no before' } }),
    update(CONNECT, { sharingChoice: { before: null, after: section('x') } }, { id: 'held without a reason', approval: 'held' })
  );
  await assert.rejects(migrate('apply', bad), (error) => {
    for (const part of ['nope is not in the schema', 'hipaaClause is protected', 'closingHeading is required', 'body is required', '"not-a-campaign" is not one of its values', 'longer than 255', 'api::global.global is not a content type', 'needs "before" and "after"', 'names no reason']) {
      assert.match(error.message, new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    return true;
  });
  assert.equal(await rows(), before);
});

test('apply needs the host, a token, permission to publish, and a place outside the repo', async () => {
  const before = await rows();
  const change = manifestOf(update(SITE, { pricingMessage: { before: null, after: 'x' } }));
  await assert.rejects(migrate('apply', change, { confirm: undefined }), /Repeat the host/);
  await assert.rejects(migrate('apply', change, { confirm: 'example.com' }), /Repeat the host/);
  await assert.rejects(migrate('apply', change, { token: '' }), /PROS_MIGRATION_TOKEN/);
  await assert.rejects(migrate('apply', change, { publish: false }), /Add --publish/);
  await assert.rejects(migrate('apply', change, { journalFile: path.join(ROOT, 'journal.json') }), /public repository/);
  await assert.rejects(migrate('apply', change, { url: 'https://cms.example.com', confirm: 'cms.example.com' }), /PROS_MIGRATION_REMOTE/);
  await assert.rejects(migrate('dry-run', change, { url: 'http://cms.example.com' }), /needs https/);
  assert.equal(await rows(), before);
});

// --- The life of a migration ---------------------------------------------------------

test('dry run, apply, apply again, roll back, roll back again', async () => {
  const author = await app.documents(AUTHOR).create({ data: { name: 'Sample Person' } });
  const category = await app.documents('api::category.category').findFirst({ filters: { slug: 'professionals' } });
  const article = await app.documents(ARTICLE).create({
    data: {
      title: 'Sample', slug: 'sample', description: 'Old', site: 'professionals', publishedDate: '2026-01-01',
      category: category.documentId, author: author.documentId, reviewedBy: author.documentId,
      blocks: [{ __component: 'shared.rich-text', body: 'Old' }],
    },
    status: 'published',
  });
  const site = await published(SITE);
  const connect = await published(CONNECT);
  const everything = manifestOf(
    update(SITE, { pricingMessage: { before: null, after: 'Sample price line' }, closingHeading: { before: site.closingHeading, after: 'New heading' } }),
    update(HOME, { story: { before: null, after: [section('One'), section('Two')] } }),
    update(CONNECT, { sharingChoice: { before: null, after: section('Held') } }, { approval: 'held', hold: 'waits for an answer' }),
    create('sample-page'),
    update(ARTICLE, {
      description: { before: 'Old', after: 'New' },
      reviewedBy: { before: author.documentId, after: null },
      blocks: { before: [{ __component: 'shared.rich-text', body: 'Old' }], after: [{ __component: 'blog.takeaways', items: [{ text: 'New' }] }, { __component: 'shared.rich-text', body: 'New' }] },
    }, { slug: 'sample' })
  );

  const start = await rows();
  const dry = await migrate('dry-run', everything);
  assert.equal(dry.code, 0, dry.output);
  assert.match(dry.output, /HELD .*sharingChoice: waits for an answer/);
  assert.match(dry.output, /change pricingMessage/);
  assert.equal(fs.existsSync(dry.journalFile), false);
  assert.equal(await rows(), start, 'a dry run writes nothing');

  const applied = await migrate('apply', everything);
  assert.equal(applied.code, 0, applied.output);
  const site2 = await published(SITE);
  assert.equal(site2.documentId, site.documentId);
  assert.equal(site2.pricingMessage, 'Sample price line');
  assert.equal(site2.closingHeading, 'New heading');
  assert.equal(site2.hipaaClause, site.hipaaClause);
  assert.equal(site2.keyFacts.length, site.keyFacts.length);
  assert.equal((await published(CONNECT)).sharingChoice, null, 'held content is not written');
  const page = await published(PAGE, { slug: 'sample-page' });
  assert.equal(page.closingApply.campaign, 'tracking-closing');
  const article2 = await published(ARTICLE, { slug: 'sample' });
  assert.equal(article2.documentId, article.documentId);
  assert.equal(article2.author.documentId, author.documentId);
  assert.equal(article2.category.documentId, category.documentId);
  assert.equal(article2.reviewedBy, null);
  assert.deepEqual(article2.blocks.map((block) => block.__component), ['blog.takeaways', 'shared.rich-text']);

  const after = await rows();
  const again = await migrate('apply', everything);
  assert.equal(again.code, 0, again.output);
  assert.match(again.output, /0 written, 4 unchanged/);
  assert.equal(await rows(), after, 'a second run writes nothing');
  assert.equal(await app.documents(PAGE).count({ filters: { slug: 'sample-page' } }), 1);

  const back = await migrate('rollback', everything, { journalFile: applied.journalFile });
  assert.equal(back.code, 0, back.output);
  const site3 = await published(SITE);
  assert.equal(site3.documentId, site.documentId);
  assert.equal(site3.pricingMessage, null);
  assert.equal(site3.closingHeading, site.closingHeading);
  assert.deepEqual((await published(HOME)).story, []);
  assert.equal(await draftOf(PAGE, { slug: 'sample-page' }), null);
  const article3 = await published(ARTICLE, { slug: 'sample' });
  assert.equal(article3.description, 'Old');
  assert.equal(article3.reviewedBy.documentId, author.documentId);
  assert.deepEqual(article3.blocks.map((block) => block.body), ['Old']);
  assert.deepEqual((await published(CONNECT)).updatedAt, connect.updatedAt);

  const restored = await rows();
  const backAgain = await migrate('rollback', everything, { journalFile: applied.journalFile });
  assert.equal(backAgain.code, 0);
  assert.equal(await rows(), restored, 'a second rollback writes nothing');
});

test('publish: false changes the draft only, and a rollback restores it', async () => {
  const live = await published(SITE);
  const change = manifestOf(update(SITE, { closingText: { before: live.closingText, after: 'Draft text' } }, { publish: false }));
  const applied = await migrate('apply', change, { publish: false });
  assert.equal(applied.code, 0, applied.output);
  assert.equal((await published(SITE)).closingText, live.closingText);
  assert.equal((await draftOf(SITE)).closingText, 'Draft text');
  assert.equal((await migrate('rollback', change, { journalFile: applied.journalFile })).code, 0);
  assert.equal((await draftOf(SITE)).closingText, live.closingText);
});

// --- What stops it -----------------------------------------------------------------------

test('missing, ambiguous, foreign and unpublished targets stop the run before any write', async () => {
  await app.documents(ARTICLE).create({ data: { title: 'Main', slug: 'main-site', description: 'Old', site: 'caltrac' }, status: 'published' });
  await app.documents(ARTICLE).create({ data: { title: 'Draft', slug: 'only-a-draft', description: 'Old', site: 'professionals' } });
  // The API keeps slugs unique, so the double is made in the table.
  for (const documentId of ['twin-one', 'twin-two']) await app.db.query(ARTICLE).create({ data: { documentId, title: 'Twin', slug: 'twin', description: 'Old', site: 'professionals' } });
  const before = await rows();
  const one = (slug) => update(ARTICLE, { description: { before: 'Old', after: 'New' } }, { id: slug, slug });
  const { code, output, journalFile } = await migrate('apply', manifestOf(
    update(SITE, { pricingMessage: { before: null, after: 'Must not be written' } }),
    one('not-there'), one('twin'), one('main-site'), one('only-a-draft'),
    create('no-picture', { ...pageFields(), heroImage: { after: { image: 'not-in-the-library.webp', alt: 'x' } } })
  ));
  assert.equal(code, 1);
  assert.match(output, /not-there.*does not exist/);
  assert.match(output, /twin.*ambiguous/);
  assert.match(output, /main-site.*belongs to the site "caltrac"/);
  assert.match(output, /only-a-draft.*is not published/);
  assert.match(output, /0 files in the media library are named not-in-the-library\.webp/);
  assert.equal(fs.existsSync(journalFile), false);
  assert.equal(await rows(), before);
});

test('a value that changed since its approval is a conflict, and so are other unpublished edits', async () => {
  const before = await rows();
  const stale = await migrate('apply', manifestOf(update(SITE, { closingHeading: { before: 'What it said last week', after: 'New' } })));
  assert.equal(stale.code, 1);
  assert.match(stale.output, /changed since it was approved.*closingHeading/);
  assert.equal(await rows(), before);

  const { documentId, wordmark } = await published(SITE);
  await app.documents(SITE).update({ documentId, data: { wordmark: 'An editor is at work' } });
  const pending = await migrate('apply', manifestOf(update(SITE, { pricingMessage: { before: null, after: 'x' } })));
  assert.equal(pending.code, 1);
  assert.match(pending.output, /other unpublished edits.*wordmark/);
  assert.equal((await published(SITE)).wordmark, wordmark);
  await app.documents(SITE).discardDraft({ documentId });
});

test('a failure half way stops the run; it can be resumed, and each journal rolled back', async () => {
  const change = manifestOf(
    update(SITE, { pricingMessage: { before: null, after: 'Sample' } }),
    update(HOME, { story: { before: null, after: [section('One')] } }),
    create('resumed-page')
  );
  // Strapi does the write, and the answer is lost.
  globalThis.fetch = async (target, init) => {
    const response = await realFetch(target, init);
    if (init?.method === 'PUT' && String(target).includes('pros-home')) throw new Error('connection lost');
    return response;
  };
  const first = await migrate('apply', change);
  globalThis.fetch = realFetch;
  assert.equal(first.code, 1);
  assert.match(first.output, /FAILED.*connection lost/);
  assert.match(first.output, /Stopped after 1 of 3 entries\. 2 operations/);
  assert.equal(await draftOf(PAGE, { slug: 'resumed-page' }), null);

  const second = await migrate('apply', change);
  assert.equal(second.code, 0, second.output);
  assert.match(second.output, /1 written, 2 unchanged/);
  for (const { journalFile } of [second, first]) assert.equal((await migrate('rollback', change, { journalFile })).code, 0);
  assert.equal((await published(SITE)).pricingMessage, null);
  assert.deepEqual((await published(HOME)).story, []);
  assert.equal(await draftOf(PAGE, { slug: 'resumed-page' }), null);
});

test('an edit made between the check and the write is not overwritten', async () => {
  const { documentId, closingHeading } = await published(SITE);
  let reads = 0;
  globalThis.fetch = async (target, init) => {
    // The first two reads are the check; the editor saves before the third.
    if (++reads === 3) await app.documents(SITE).update({ documentId, data: { closingHeading: 'An editor was faster' }, status: 'published' });
    return realFetch(target, init);
  };
  const { code, output } = await migrate('apply', manifestOf(update(SITE, { closingHeading: { before: closingHeading, after: 'New' } })));
  globalThis.fetch = realFetch;
  assert.equal(code, 1);
  assert.match(output, /changed since it was approved/);
  assert.equal((await published(SITE)).closingHeading, 'An editor was faster');
  await app.documents(SITE).update({ documentId, data: { closingHeading }, status: 'published' });
});

test('a rollback keeps later editorial work and reports what it could not restore', async () => {
  const site = await published(SITE);
  const change = manifestOf(
    update(SITE, { closingHeading: { before: site.closingHeading, after: 'New' } }),
    update(HOME, { story: { before: null, after: [section('One')] } }),
    create('edited-page')
  );
  const applied = await migrate('apply', change);
  assert.equal(applied.code, 0, applied.output);
  const home = await published(HOME);
  const page = await published(PAGE, { slug: 'edited-page' });
  // One unrelated edit, which must stay, and two edits of what the migration wrote.
  await app.documents(SITE).update({ documentId: site.documentId, data: { wordmark: 'Edited later' }, status: 'published' });
  await app.documents(HOME).update({ documentId: home.documentId, data: { story: [section('Edited later')] }, status: 'published' });
  await app.documents(PAGE).update({ documentId: page.documentId, data: { closingText: 'Edited later' }, status: 'published' });

  const back = await migrate('rollback', change, { journalFile: applied.journalFile });
  assert.equal(back.code, 1);
  assert.match(back.output, /CONFLICT.*edited after the migration, so not overwritten: story/);
  assert.match(back.output, /CONFLICT.*so it is not deleted/);
  assert.match(back.output, /1 of 3 operations are rolled back/);
  const now = await published(SITE);
  assert.equal(now.closingHeading, site.closingHeading);
  assert.equal(now.wordmark, 'Edited later');
  assert.equal((await published(HOME)).story[0].heading, 'Edited later');
  assert.equal((await published(PAGE, { slug: 'edited-page' })).closingText, 'Edited later');
});
