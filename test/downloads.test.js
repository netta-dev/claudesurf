const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { enableTargets, SetupError } = require('../server/browser');
const { Downloads } = require('../server/downloads');
const input = require('../server/input');
const navigation = require('../server/navigation');
const refusals = require('../server/refusals');
const { fakeSession, flush, frameAt, navigatedSession, printedPath, readPayload, refsIn, markedRefs, setEnv, silentLog, tmpDir, waitFor } = require('./helpers');

const SESSION_ID = '7e8b06aa-1c2d-4e5f-8a9b-0c1d2e3f4a5b';
const MB = 1024 * 1024;
const capped = (name) => `Download: cancelled — ${name}, over the 100 MB cap`;
const byBrowser = (name) => `Download: cancelled — ${name}, by the browser`;

async function setup(t) {
  const ctx = fakeSession({ t });
  t.after(() => ctx.conn.close());
  await enableTargets(ctx.conn, ctx.downloads.incoming);
  const session = await ctx.sessions.ensure(SESSION_ID);
  const tab = ctx.fake.targets.get(session.workingTargetId);
  const folder = path.join(ctx.downloads.dir, '7e8b06aa');
  const finished = async (target, url, spec) => {
    const mark = ctx.downloads.mark();
    const guid = ctx.fake.download(target, url, spec);
    await waitFor(() => ctx.downloads.ended(session, mark));
    return guid;
  };
  return { ...ctx, session, tab, folder, shown: printedPath(folder), finished };
}

function listing(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
}

test('a completed download moves from .incoming to its session\'s folder, made 0700, under the suggested name, and the report gives its path and size once', async (t) => {
  const ctx = await setup(t);
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'bill.pdf', body: 'x'.repeat(2048) });
  assert.deepStrictEqual(listing(ctx.folder), ['bill.pdf']);
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'bill.pdf'), 'utf8'), 'x'.repeat(2048));
  assert.strictEqual(fs.statSync(ctx.folder).mode & 0o777, 0o700);
  assert.deepStrictEqual(listing(ctx.downloads.incoming), [], '.incoming is empty');
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/bill.pdf (2.0 KB)`]);
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [], 'a final state is reported once');
});

test('a path under the home directory prints from ~, with its size', async (t) => {
  const ctx = await setup(t);
  t.after(setEnv({ HOME: path.dirname(ctx.downloads.dir) }));
  await ctx.finished(ctx.tab, 'blob:http://a.test/s', { file: 'r.bin', received: 212 * 1024 });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ~/${path.basename(ctx.downloads.dir)}/7e8b06aa/r.bin (212 KB)`]);
});

test('a name the folder or a download in flight holds gets a number ahead of its extension', async (t) => {
  const ctx = await setup(t);
  fs.mkdirSync(ctx.folder, { recursive: true });
  fs.writeFileSync(path.join(ctx.folder, 'bill.pdf'), 'the human\'s');
  const held = ctx.fake.download(ctx.tab, 'blob:http://a.test/held', { file: 'bill.pdf', hold: true });
  let lines = [];
  await waitFor(() => (lines = ctx.downloads.report(ctx.session)).length === 1);
  assert.deepStrictEqual(lines, [`Download: in progress — ${ctx.shown}/bill (1).pdf`], 'the held download takes the next name, which the next bill.pdf then skips');
  for (const file of ['bill.pdf', 'README', 'README', '.bashrc', '.bashrc']) await ctx.finished(ctx.tab, 'blob:http://a.test/x', { file });
  ctx.fake.finishDownload(held);
  await waitFor(() => listing(ctx.folder).includes('bill (1).pdf'));
  assert.deepStrictEqual(listing(ctx.folder), ['.bashrc', '.bashrc (1)', 'README', 'README (1)', 'bill (1).pdf', 'bill (2).pdf', 'bill.pdf']);
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'bill.pdf'), 'utf8'), 'the human\'s', 'an existing file is left alone');
});

test('a file that takes the reserved name before the download completes is left alone, and the download takes the next free name, which its line reports, and frees the name that it gave up', async (t) => {
  const ctx = await setup(t);
  const guid = ctx.fake.download(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf', hold: true });
  await waitFor(() => ctx.downloads.report(ctx.session).length === 1);
  fs.mkdirSync(ctx.folder);
  fs.writeFileSync(path.join(ctx.folder, 'r.pdf'), "the human's");
  ctx.fake.finishDownload(guid);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r (1).pdf (6 B)`]);
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'r.pdf'), 'utf8'), "the human's");
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'r (1).pdf'), 'utf8'), 'binary');
  assert.deepStrictEqual(listing(ctx.downloads.incoming), []);
  fs.rmSync(path.join(ctx.folder, 'r.pdf'));
  await ctx.finished(ctx.tab, 'blob:http://a.test/2', { file: 'r.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r.pdf (6 B)`], 'the next r.pdf takes the name once it is free');
});

test('a dangling symlink at a name counts as taken, so the download takes the next number', async (t) => {
  const ctx = await setup(t);
  fs.mkdirSync(ctx.folder);
  fs.symlinkSync(path.join(ctx.folder, 'gone'), path.join(ctx.folder, 'r.pdf'));
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r (1).pdf (6 B)`]);
});

test('a move whose every name turns out taken stops after 100 tries and reads as failed', async (t) => {
  const ctx = await setup(t);
  // A try past the 100th links, so a move without the bound ends as a save that the
  // assertions catch, rather than as an endless loop.
  const link = fs.linkSync;
  let tries = 0;
  t.mock.method(fs, 'linkSync', (from, to) => {
    tries += 1;
    if (tries > 100) return link(from, to);
    throw Object.assign(new Error('EEXIST: file already exists, link'), { code: 'EEXIST' });
  });
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: failed — r.pdf, could not be saved: EEXIST: file already exists']);
  assert.strictEqual(tries, 100);
});

test('a download that ends without its file, cancelled or failed, frees the name that its line printed, so the next download of that name takes it', async (t) => {
  const ctx = await setup(t);
  const printed = async (guid, line) => {
    let lines = [];
    await waitFor(() => (lines = ctx.downloads.report(ctx.session)).length === 1);
    assert.deepStrictEqual(lines, [line]);
    return guid;
  };
  const cancelled = await printed(ctx.fake.download(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf', hold: true }), `Download: in progress — ${ctx.shown}/r.pdf`);
  ctx.fake.cancelDownload(cancelled);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [byBrowser('r.pdf')]);
  await ctx.finished(ctx.tab, 'blob:http://a.test/2', { file: 'r.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r.pdf (6 B)`]);
  const failed = await printed(ctx.fake.download(ctx.tab, 'blob:http://a.test/3', { file: 'q.pdf', hold: true }), `Download: in progress — ${ctx.shown}/q.pdf`);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EACCES: permission denied, link'), { code: 'EACCES' }); });
  ctx.fake.finishDownload(failed);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: failed — q.pdf, could not be saved: EACCES: permission denied']);
  t.mock.restoreAll();
  await ctx.finished(ctx.tab, 'blob:http://a.test/4', { file: 'q.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/q.pdf (6 B)`]);
});

test("a download that completes past the cap ends though its file can't be removed, and one that saves ends though its .incoming file can't be unlinked", async (t) => {
  const ctx = await setup(t);
  t.mock.method(fs, 'rmSync', () => { throw Object.assign(new Error('EACCES: permission denied, rm'), { code: 'EACCES' }); });
  await ctx.finished(ctx.tab, 'blob:http://a.test/big', { file: 'big.bin', total: 0, steps: [], received: 150 * MB });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [capped('big.bin')]);
  t.mock.restoreAll();
  t.mock.method(fs, 'unlinkSync', () => { throw Object.assign(new Error('EACCES: permission denied, unlink'), { code: 'EACCES' }); });
  const guid = await ctx.finished(ctx.tab, 'blob:http://a.test/r', { file: 'r.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r.pdf (6 B)`]);
  assert.ok(listing(ctx.downloads.incoming).includes(guid), 'the file stays in .incoming for the next launch');
});

test('on a file system without hard links, or with the session folder on a different file system from .incoming, the download is copied out of .incoming, and a name that a file took meanwhile still gets the next number', async (t) => {
  const ctx = await setup(t);
  for (const code of ['EPERM', 'ENOTSUP', 'EXDEV']) {
    t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error(`${code}: cannot link, link`), { code }); });
    await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: `${code}.pdf` });
    assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/${code}.pdf (6 B)`], code);
    assert.strictEqual(fs.readFileSync(path.join(ctx.folder, `${code}.pdf`), 'utf8'), 'binary', code);
    assert.deepStrictEqual(listing(ctx.downloads.incoming), [], code);
    t.mock.restoreAll();
  }
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' }); });
  const guid = ctx.fake.download(ctx.tab, 'blob:http://a.test/2', { file: 'r.pdf', hold: true });
  await waitFor(() => ctx.downloads.report(ctx.session).length === 1);
  fs.writeFileSync(path.join(ctx.folder, 'r.pdf'), "the human's");
  ctx.fake.finishDownload(guid);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r (1).pdf (6 B)`]);
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'r.pdf'), 'utf8'), "the human's");
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'r (1).pdf'), 'utf8'), 'binary');
});

test('a download whose link fails for a reason other than a taken name reads as failed after one try, and a refused link leaves the file in .incoming', async (t) => {
  const ctx = await setup(t);
  // Each stub fails its first link and lets any later one pass, so a retry under another
  // name ends as a save that the assertions catch, rather than as an endless loop.
  const failFirst = (fail) => {
    let calls = 0;
    t.mock.method(fs, 'linkSync', (from, to) => (++calls === 1 ? fail(from, to) : undefined));
    return () => calls;
  };
  const link = fs.linkSync;
  let calls = failFirst((from, to) => {
    fs.rmSync(from);
    return link(from, to);
  });
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'gone.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: failed — gone.pdf, could not be saved: ENOENT: no such file or directory']);
  assert.strictEqual(calls(), 1);
  t.mock.restoreAll();
  calls = failFirst(() => { throw Object.assign(new Error('EACCES: permission denied, link'), { code: 'EACCES' }); });
  const guid = await ctx.finished(ctx.tab, 'blob:http://a.test/2', { file: 'kept.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: failed — kept.pdf, could not be saved: EACCES: permission denied']);
  assert.strictEqual(calls(), 1);
  assert.deepStrictEqual(listing(ctx.downloads.incoming), [guid], 'the file stays in .incoming for the next launch to delete');
  assert.deepStrictEqual(listing(ctx.folder), []);
});

test("a copy whose source can't be opened leaves alone a file that took the reserved name, and the download reads as failed", async (t) => {
  const ctx = await setup(t);
  t.mock.method(fs, 'linkSync', (from, to) => {
    fs.writeFileSync(to, "the human's");
    fs.rmSync(from);
    throw Object.assign(new Error('EPERM: operation not permitted, link'), { code: 'EPERM' });
  });
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'p.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: failed — p.pdf, could not be saved: ENOENT: no such file or directory']);
  assert.strictEqual(fs.readFileSync(path.join(ctx.folder, 'p.pdf'), 'utf8'), "the human's");
});

test("a download that can't be moved out of .incoming reports it failed, with the error, and logs a warning", async (t) => {
  const ctx = await setup(t);
  const warnings = [];
  t.mock.method(ctx.downloads.log, 'warn', (message) => warnings.push(message));
  fs.writeFileSync(ctx.folder, 'a file where the session folder goes');
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: '[r].pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: failed — \\[r\\].pdf, could not be saved: EEXIST: file already exists']);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /^moving download [-0-9a-f]+ to .*\/7e8b06aa\/\[r\]\.pdf: EEXIST/);
});

test('a download is saved under its suggested name as download-names.js cleans it', async (t) => {
  const ctx = await setup(t);
  for (const [suggested, saved] of [['a/b/../report.pdf', 'report.pdf'], ['..', 'download']]) {
    fs.rmSync(ctx.folder, { recursive: true, force: true });
    await ctx.finished(ctx.tab, 'blob:http://a.test/n', { file: suggested });
    assert.deepStrictEqual(listing(ctx.folder), [saved], suggested);
  }
});

test("a name the page chose prints in the Download: line with its brackets escaped, so it can't open a marker", async (t) => {
  const ctx = await setup(t);
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: '[e9 button "Delete"].pdf' });
  assert.deepStrictEqual(listing(ctx.folder), ['[e9 button "Delete"].pdf']);
  const [line] = ctx.downloads.report(ctx.session);
  assert.strictEqual(line, `Download: saved — ${ctx.shown}/\\[e9 button "Delete"\\].pdf (6 B)`);
  assert.deepStrictEqual(markedRefs(line), []);
});

test("a name holding the renderer's reserved characters or runs of whitespace is saved as its line prints it, so the printed path names the file", async (t) => {
  const ctx = await setup(t);
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: ' q\uE000\u0000 \u00a0 [1]\uE000.pdf ' });
  const [line] = ctx.downloads.report(ctx.session);
  const printed = line.match(/^Download: saved — (.*) \(6 B\)$/)[1].replace(/\\([\\[\]])/g, '$1').replace(/^~(?=\/)/, os.homedir());
  assert.strictEqual(printed, `${ctx.folder}/q [1].pdf`);
  assert.ok(fs.existsSync(printed), 'the file is at the printed path');
});

test('a download past 100 MB is cancelled, by its announced size or as it arrives; one that ends past it before the cancel lands loses its file; 100 MB itself is kept', async (t) => {
  const ctx = await setup(t);
  const cases = [
    [{ total: 200 * MB }, capped('big.bin'), true],
    [{ total: 0, steps: [0, 50 * MB, 100 * MB + 1, 100 * MB + 2] }, capped('big.bin'), true],
    [{ total: 0, steps: [], received: 150 * MB }, capped('big.bin'), false],
    [{ total: 100 * MB, steps: [0, 100 * MB], received: 100 * MB }, `Download: saved — ${ctx.shown}/big.bin (100 MB)`, false],
  ];
  for (const [spec, line, cancelled] of cases) {
    const cancels = ctx.fake.callsTo('Browser.cancelDownload').length;
    const guid = await ctx.finished(ctx.tab, 'blob:http://a.test/big', { file: 'big.bin', ...spec });
    assert.deepStrictEqual(ctx.downloads.report(ctx.session), [line], JSON.stringify(spec));
    const sent = ctx.fake.callsTo('Browser.cancelDownload').slice(cancels).map((c) => c.params);
    assert.deepStrictEqual(sent, cancelled ? [{ guid }] : [], JSON.stringify(spec));
    assert.deepStrictEqual(listing(ctx.downloads.incoming), [], '.incoming is empty');
  }
  assert.deepStrictEqual(listing(ctx.folder), ['big.bin']);
});

test('a cancel that Chrome refuses leaves the download to complete past the cap, which then reads as cancelled over the cap', async (t) => {
  const ctx = await setup(t);
  const rejections = [];
  const onRejection = (e) => rejections.push(e);
  process.on('unhandledRejection', onRejection);
  t.after(() => process.off('unhandledRejection', onRejection));
  ctx.fake.handle('Browser.cancelDownload', () => { throw { code: -32000, message: 'No download with given id' }; });
  await ctx.finished(ctx.tab, 'blob:http://a.test/big', { file: 'big.bin', total: 0, steps: [0, 120 * MB], received: 150 * MB });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [capped('big.bin')]);
  assert.strictEqual(ctx.fake.callsTo('Browser.cancelDownload').length, 1);
  assert.deepStrictEqual(listing(ctx.downloads.incoming), [], 'the file that completed past the cap is gone');
  assert.deepStrictEqual(rejections, []);
});

test('a download that the browser cancels reads cancelled by the browser', async (t) => {
  const ctx = await setup(t);
  const guid = ctx.fake.download(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf', hold: true });
  await waitFor(() => ctx.downloads.report(ctx.session).length === 1);
  ctx.fake.cancelDownload(guid);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [byBrowser('r.pdf')]);
  assert.deepStrictEqual(listing(ctx.folder), []);
});

test("a download is its session's when a popup of the session, a same-process child frame, or an out-of-process frame reports it, by either event first, or the main frame by the browser-level event alone", async (t) => {
  const ctx = await setup(t);
  const popup = ctx.fake.openWindow(ctx.tab, 'http://a.test/popup');
  await waitFor(() => ctx.sessions.target(popup.targetId) && ctx.sessions.target(popup.targetId).sessionId === SESSION_ID);
  const frame = await frameAt(ctx, ctx.tab, 'http://frame.test/child');
  await ctx.finished(popup, 'http://a.test/popup.bin', { file: 'popup.bin' });
  await ctx.finished(ctx.tab, 'blob:http://a.test/c1', { file: 'child-page-first.bin', frameId: 'CHILD-FRAME', via: ['page', 'browser'] });
  await ctx.finished(ctx.tab, 'blob:http://a.test/c2', { file: 'child-browser-first.bin', frameId: 'CHILD-FRAME', via: ['browser', 'page'] });
  await ctx.finished(frame, 'http://frame.test/f.bin', { file: 'frame.bin' });
  await ctx.finished(ctx.tab, 'blob:http://a.test/b', { file: 'browser-only.bin', via: ['browser'] });
  assert.deepStrictEqual(listing(ctx.folder), ['browser-only.bin', 'child-browser-first.bin', 'child-page-first.bin', 'frame.bin', 'popup.bin']);
  assert.deepStrictEqual(listing(path.join(ctx.downloads.dir, 'other')), []);
  assert.strictEqual(ctx.downloads.report(ctx.session).length, 4, 'three lines and a count');
});

test("a download from a tab outside every session lands in other and stays out of every session's report", async (t) => {
  const ctx = await setup(t);
  const human = ctx.fake.createTarget({ url: 'http://a.test/mine' });
  await waitFor(() => ctx.sessions.target(human.targetId) !== null);
  const other = path.join(ctx.downloads.dir, 'other');
  ctx.fake.download(human, 'http://a.test/mine.bin', { file: 'mine.bin' });
  ctx.fake.download(ctx.tab, 'blob:http://a.test/x', { file: 'unknown-frame.bin', frameId: 'CHILD-FRAME', via: ['browser'] });
  await waitFor(() => listing(other).length === 2);
  assert.deepStrictEqual(listing(other), ['mine.bin', 'unknown-frame.bin']);
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), []);
});

test("a download in progress reports the path it will get, stays listed until it ends, and lands there", async (t) => {
  const ctx = await setup(t);
  const guid = ctx.fake.download(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf', hold: true });
  let lines = [];
  await waitFor(() => (lines = ctx.downloads.report(ctx.session)).length === 1);
  assert.deepStrictEqual(lines, [`Download: in progress — ${ctx.shown}/r.pdf`]);
  fs.mkdirSync(ctx.folder, { recursive: true });
  await ctx.finished(ctx.tab, 'blob:http://a.test/2', { file: 'r.pdf' });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: in progress — ${ctx.shown}/r.pdf`, `Download: saved — ${ctx.shown}/r (1).pdf (6 B)`], 'the second r.pdf found the name taken');
  ctx.fake.finishDownload(guid);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/r.pdf (6 B)`]);
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), []);
});

test('a report prints three lines, then counts the rest, those a full list dropped included; it takes every ended one and keeps those in progress', async (t) => {
  const ctx = await setup(t);
  const held = ctx.fake.download(ctx.tab, 'blob:http://a.test/held', { file: 'held.bin', hold: true });
  for (let i = 1; i <= 24; i++) await ctx.finished(ctx.tab, `blob:http://a.test/${i}`, { file: `f${i}.bin` });
  const first = ctx.downloads.report(ctx.session);
  assert.deepStrictEqual(first, [
    `Download: in progress — ${ctx.shown}/held.bin`,
    `Download: saved — ${ctx.shown}/f6.bin (6 B)`,
    `Download: saved — ${ctx.shown}/f7.bin (6 B)`,
    '… and 22 more',
  ], 'the list keeps 20, the held one among them, so the count covers the 5 ended ones it dropped first');
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: in progress — ${ctx.shown}/held.bin`]);
  ctx.fake.finishDownload(held);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [`Download: saved — ${ctx.shown}/held.bin (6 B)`]);
});

test('a full list of downloads all in progress drops its oldest one, whose file still lands', async (t) => {
  const ctx = await setup(t);
  const guids = [];
  for (let i = 1; i <= 22; i++) guids.push(ctx.fake.download(ctx.tab, `blob:http://a.test/${i}`, { file: `h${i}.bin`, hold: true }));
  await waitFor(() => !ctx.downloads.ended(ctx.session, 21));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [
    `Download: in progress — ${ctx.shown}/h3.bin`,
    `Download: in progress — ${ctx.shown}/h4.bin`,
    `Download: in progress — ${ctx.shown}/h5.bin`,
    '… and 19 more',
  ], 'the list keeps h3 to h22, and the count covers the 2 it dropped');
  ctx.fake.finishDownload(guids[0]);
  await waitFor(() => listing(ctx.folder).includes('h1.bin'));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [
    `Download: in progress — ${ctx.shown}/h3.bin`,
    `Download: in progress — ${ctx.shown}/h4.bin`,
    `Download: in progress — ${ctx.shown}/h5.bin`,
    '… and 17 more',
  ], 'h1 left the list as it was dropped, and the last report counted the drops');
});

test('a closed pipe ends each download in flight as cancelled by the browser', async (t) => {
  const ctx = await setup(t);
  ctx.fake.download(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf', hold: true });
  await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
  ctx.conn.close();
  assert.ok(ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [byBrowser('r.pdf')]);
});

test('a tracker built on a relative directory names an absolute .incoming, the path that enableTargets hands Chrome', () => {
  const downloads = new Downloads({ sessions: null, dir: path.join('relative', 'downloads'), log: silentLog });
  assert.strictEqual(downloads.incoming, path.resolve('relative', 'downloads', '.incoming'));
});

test("a failed move's error prints made safe as page text is, so it can't open a marker", async (t) => {
  const ctx = await setup(t);
  t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('EACCES: [e9 button "Delete"]\u0000 denied, link'), { code: 'EACCES' }); });
  await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf' });
  const [line] = ctx.downloads.report(ctx.session);
  assert.strictEqual(line, 'Download: failed — r.pdf, could not be saved: EACCES: \\[e9 button "Delete"\\] denied');
  assert.deepStrictEqual(markedRefs(line), []);
});

test('the log names each ended download by guid, with the short session id, or unattributed, and how it ended', async (t) => {
  const ctx = await setup(t);
  const lines = [];
  t.mock.method(ctx.downloads.log, 'info', (message) => { if (message.startsWith('download ')) lines.push(message); });
  const saved = await ctx.finished(ctx.tab, 'blob:http://a.test/1', { file: 'r.pdf' });
  const cancelled = ctx.fake.download(ctx.tab, 'blob:http://a.test/2', { file: 'c.pdf', hold: true });
  await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
  ctx.fake.cancelDownload(cancelled);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  const human = ctx.fake.createTarget({ url: 'http://a.test/mine' });
  await waitFor(() => ctx.sessions.target(human.targetId) !== null);
  const other = ctx.fake.download(human, 'http://a.test/mine.bin', { file: 'mine.bin' });
  await waitFor(() => lines.length === 3);
  assert.deepStrictEqual(lines, [
    `download ${saved} (session 7e8b06aa) saved to ${ctx.folder}/r.pdf`,
    `download ${cancelled} (session 7e8b06aa) cancelled, by the browser`,
    `download ${other} (unattributed) saved to ${ctx.downloads.dir}/other/mine.bin`,
  ]);
});

test('a willBegin without a guid leaves nothing to track: the mark stays, and the next acting call prints no Download: line', async (t) => {
  const ctx = await acting(t, () => {});
  const tab = ctx.fake.targets.get(ctx.session.workingTargetId);
  const mark = ctx.downloads.mark();
  const params = { frameId: tab.targetId, url: 'http://a.test/x', suggestedFilename: 'x.bin' };
  ctx.fake.emit('Page.downloadWillBegin', params, tab.sessionId);
  ctx.fake.emit('Browser.downloadWillBegin', params);
  await flush(ctx.conn);
  assert.strictEqual(ctx.downloads.mark(), mark);
  const r = await ctx.click('noop');
  assert.strictEqual(r.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nChanged: nothing');
});

test('prepare empties .incoming, creating the directory 0700 when it is missing, and fails as setup_error when it cannot', (t) => {
  const dir = tmpDir('claudesurf-prepare');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const downloads = new Downloads({ sessions: null, dir: path.join(dir, 'downloads'), log: silentLog });
  downloads.prepare();
  assert.strictEqual(fs.statSync(downloads.dir).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(downloads.incoming).mode & 0o777, 0o700);
  fs.writeFileSync(path.join(downloads.incoming, 'dead-guid'), 'partial');
  fs.mkdirSync(path.join(downloads.dir, '7e8b06aa'));
  downloads.prepare();
  assert.deepStrictEqual(listing(downloads.incoming), []);
  assert.deepStrictEqual(listing(downloads.dir), ['.incoming', '7e8b06aa'], 'the session folders stay');
  fs.writeFileSync(path.join(dir, 'file'), '');
  const blocked = new Downloads({ sessions: null, dir: path.join(dir, 'file', 'downloads'), log: silentLog });
  assert.throws(() => blocked.prepare(), (e) => e instanceof SetupError && /CLAUDESURF_DOWNLOADS_DIR/.test(e.message));
});

test('a session folder is named by the id\'s first 8 characters, any of them that a path could misread replaced', async (t) => {
  const ctx = fakeSession({ t });
  t.after(() => ctx.conn.close());
  await enableTargets(ctx.conn, ctx.downloads.incoming);
  const session = await ctx.sessions.ensure('../x/.y');
  const mark = ctx.downloads.mark();
  ctx.fake.download(ctx.fake.targets.get(session.workingTargetId), 'blob:http://a.test/1', { file: 'r.pdf' });
  await waitFor(() => ctx.downloads.ended(session, mark));
  assert.deepStrictEqual(listing(ctx.downloads.dir), ['.incoming', '___x__y']);
});

function page(elements, extra = {}) {
  return { title: 'A', text: 'text', elements, scrollY: 0, pageHeight: 1200, viewportHeight: 600, ...extra };
}

async function acting(t, onClick, { pages = {} } = {}) {
  const elements = [{ kind: 'button', label: 'go', visible: true, onClick }, { kind: 'button', label: 'noop', visible: true }];
  const ctx = await navigatedSession({ t, url: 'http://a.test/', site: { 'http://a.test/': page(elements), ...pages } });
  const { payload } = await readPayload(ctx.sessions, ctx.session, { maxChars: 40000, offset: 0, hidden: false });
  const refs = refsIn(payload);
  const folder = path.join(ctx.downloads.dir, 's1');
  const click = (name, deadline) => input.click(ctx.context, ctx.session, { ref: refs[name] }, deadline);
  return { ...ctx, folder, shown: printedPath(folder), click };
}

test('a click whose page downloads a blob waits for it and prints where it was saved', async (t) => {
  let guid = null;
  const ctx = await acting(t, (fake, target) => {
    guid = fake.download(target, 'blob:http://a.test/bill', { file: 'bill.pdf', hold: true });
    setTimeout(() => fake.finishDownload(guid), 300);
  });
  const started = Date.now();
  const r = await ctx.click('go');
  assert.ok(Date.now() - started < 2000, `the download's end ended the wait (${Date.now() - started} ms)`);
  assert.strictEqual(r.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: saved — ${ctx.shown}/bill.pdf (6 B)\nChanged: nothing`);
  assert.deepStrictEqual(listing(ctx.folder), ['bill.pdf']);
});

test('a download still arriving when the budget runs out prints in progress, and the next call prints it saved at that path', async (t) => {
  let guid = null;
  const ctx = await acting(t, (fake, target) => { guid = fake.download(target, 'blob:http://a.test/big', { file: 'big.bin', hold: true }); });
  const started = Date.now();
  // A 4 s deadline leaves 1 s once the summary's reserve is set aside.
  const r = await ctx.click('go', started + 4_000);
  const took = Date.now() - started;
  assert.ok(took >= 990 && took < 2_500, `the wait ran to the reserve and ended there (${took} ms)`);
  assert.strictEqual(r.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: in progress — ${ctx.shown}/big.bin\nChanged: nothing`);
  ctx.fake.finishDownload(guid);
  await waitFor(() => listing(ctx.folder).includes('big.bin'));
  const next = await ctx.click('noop');
  assert.strictEqual(next.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: saved — ${ctx.shown}/big.bin (6 B)\nChanged: nothing`);
});

// Records each download wait of a call, with `at`, the time it began, and answers it
// with `answer(index, wait)`; `wait()` runs the real wait. Returns the records. A
// download wait's deadline is neither undefined, as settling's are, nor `deadline`, as a
// navigation's is; the mock passes those other waits through after `passing(opts)`.
function recordDownloadWaits(t, ctx, deadline, answer = () => Promise.resolve(false), passing = () => {}) {
  const waits = [];
  const waitUntil = ctx.sessions.waitUntil.bind(ctx.sessions);
  t.mock.method(ctx.sessions, 'waitUntil', (targetId, predicate, opts) => {
    if (opts.deadline === undefined || opts.deadline === deadline) {
      passing(opts);
      return waitUntil(targetId, predicate, opts);
    }
    waits.push({ ...opts, at: Date.now() });
    return answer(waits.length - 1, () => waitUntil(targetId, predicate, opts));
  });
  return waits;
}

test("the wait for a call's downloads lasts 10 s from when it first runs, and keeps that end when a navigation during it sends the call round again", async (t) => {
  const ctx = await acting(t, (fake, target) => fake.download(target, 'blob:http://a.test/big', { file: 'big.bin', hold: true }), {
    pages: { 'http://a.test/next': page([], { title: 'Next' }) },
  });
  const tab = ctx.fake.targets.get(ctx.session.workingTargetId);
  // The clock runs in real time and jumps 3 s ahead as the call first settles, after the
  // action and before the first download wait, so an end counted from the action falls
  // 3 s short of one counted from that wait.
  const real = Date.now;
  let offset = 0;
  let offsetAtFirstWait = null;
  t.mock.method(Date, 'now', () => real() + offset);
  const deadline = Date.now() + 33_000;
  const waits = recordDownloadWaits(t, ctx, deadline, (index, wait) => {
    if (index > 0) return Promise.resolve(false);
    offsetAtFirstWait = offset;
    ctx.fake.navigateByPage(tab, 'http://a.test/next');
    return wait();
  }, (opts) => {
    if (opts.deadline === undefined && offset === 0) offset = 3_000;
  });
  const started = real();
  const r = await ctx.click('go', deadline);
  const took = real() - started;
  assert.ok(took < 3_000, `the navigation ended the first wait at once (${took} ms)`);
  assert.strictEqual(offsetAtFirstWait, 3_000, 'the clock jumped as the call settled, before the first download wait');
  assert.strictEqual(r.head, `URL: http://a.test/next\nTitle: Next\nNavigated: yes\nDownload: in progress — ${ctx.shown}/big.bin`);
  assert.strictEqual(waits.length, 2, 'the navigation sent the call round to a second wait');
  assert.deepStrictEqual(waits.map((w) => w.timeout), [10_000, 10_000]);
  const end = waits[0].deadline;
  // The call computes the end before the mock records `at`, so the end can fall short of
  // `at` + 10 s but can't pass it.
  assert.ok(end > waits[0].at + 9_000 && end <= waits[0].at + 10_000, `10 s from the first wait (${end - waits[0].at} ms)`);
  assert.strictEqual(waits[1].deadline, end, 'the second wait keeps the first one\'s end');
});

test("the wait for a call's downloads ends at the summary's reserve when that comes sooner, and a download already in progress as the call began isn't waited for", async (t) => {
  let guid = null;
  const ctx = await acting(t, (fake, target) => { guid = fake.download(target, 'blob:http://a.test/big', { file: 'big.bin', hold: true }); });
  let deadline = Date.now() + 5_000;
  let waits = recordDownloadWaits(t, ctx, deadline);
  await ctx.click('go', deadline);
  assert.deepStrictEqual(waits.map(({ timeout, deadline: end }) => ({ timeout, deadline: end })), [{ timeout: 10_000, deadline: deadline - 3_000 }]);
  t.mock.restoreAll();
  assert.ok(guid && !ctx.downloads.ended(ctx.session, 0), 'the download is still in progress');
  deadline = Date.now() + 33_000;
  waits = recordDownloadWaits(t, ctx, deadline);
  const r = await ctx.click('noop', deadline);
  assert.deepStrictEqual(waits, []);
  assert.strictEqual(r.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: in progress — ${ctx.shown}/big.bin\nChanged: nothing`);
});

test('a click whose download passes the cap prints it cancelled', async (t) => {
  const ctx = await acting(t, (fake, target) => fake.download(target, 'blob:http://a.test/big', { file: 'big.bin', total: 0, steps: [0, 120 * MB], hold: true }));
  const r = await ctx.click('go');
  assert.strictEqual(r.head, `URL: http://a.test/\nTitle: A\nNavigated: no\n${capped('big.bin')}\nChanged: nothing`);
});

test('a download the page began between calls prints on the next acting call', async (t) => {
  const ctx = await acting(t, () => {});
  const tab = ctx.fake.targets.get(ctx.session.workingTargetId);
  const mark = ctx.downloads.mark();
  ctx.fake.download(tab, 'blob:http://a.test/timer', { file: 'timer.csv' });
  await waitFor(() => ctx.downloads.ended(ctx.session, mark));
  const r = await ctx.click('noop');
  assert.strictEqual(r.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: saved — ${ctx.shown}/timer.csv (6 B)\nChanged: nothing`);
  const again = await ctx.click('noop');
  assert.strictEqual(again.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nChanged: nothing');
});

test('a call that began five downloads prints three lines and counts the rest, and the next call leaves them out', async (t) => {
  const ctx = await acting(t, (fake, target) => {
    for (let i = 1; i <= 5; i++) fake.download(target, `blob:http://a.test/${i}`, { file: `r${i}.pdf` });
  });
  const r = await ctx.click('go');
  assert.strictEqual(r.head, [
    'URL: http://a.test/', 'Title: A', 'Navigated: no',
    `Download: saved — ${ctx.shown}/r1.pdf (6 B)`,
    `Download: saved — ${ctx.shown}/r2.pdf (6 B)`,
    `Download: saved — ${ctx.shown}/r3.pdf (6 B)`,
    '… and 2 more',
    'Changed: nothing',
  ].join('\n'));
  const again = await ctx.click('noop');
  assert.strictEqual(again.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nChanged: nothing');
});

test("a navigation that starts during the wait for a download is waited for, and the download prints with the new page's state", async (t) => {
  const ctx = await acting(t, (fake, target) => {
    const guid = fake.download(target, 'blob:http://a.test/bill', { file: 'bill.pdf', hold: true });
    setTimeout(() => fake.navigateByPage(target, 'http://a.test/thanks'), 200);
    setTimeout(() => fake.finishDownload(guid), 600);
  }, { pages: { 'http://a.test/thanks': page([], { title: 'Thanks' }) } });
  const r = await ctx.click('go');
  assert.strictEqual(r.head, `URL: http://a.test/thanks\nTitle: Thanks\nNavigated: yes\nDownload: saved — ${ctx.shown}/bill.pdf (6 B)`);
});

test('a click whose page downloads and then closes its tab prints the download after the Tab: line', async (t) => {
  const ctx = await acting(t, (fake, target) => {
    const guid = fake.download(target, 'blob:http://a.test/bill', { file: 'bill.pdf', hold: true });
    setTimeout(() => { fake.finishDownload(guid); fake.destroyTarget(target.targetId); }, 100);
  });
  const r = await ctx.click('go');
  assert.strictEqual(r.head, `Tab: the working tab closed during the call; the next call returns to a working tab\nDownload: saved — ${ctx.shown}/bill.pdf (6 B)`);
});

async function gated(t, onClick) {
  const elements = [{ kind: 'link', label: 'save', visible: true, onClick }];
  const ctx = await navigatedSession({ t, allow: ['a.test'], url: 'http://a.test/', site: { 'http://a.test/': page(elements) } });
  const refs = refsIn((await readPayload(ctx.sessions, ctx.session, { maxChars: 40000, offset: 0, hidden: false })).payload);
  return { ...ctx, refs, shown: printedPath(path.join(ctx.downloads.dir, 's1')) };
}

test("a refused download's URL is matched without its fragment, which the request's URL lacks", async (t) => {
  const ctx = await gated(t, (fake, target) => fake.downloadLink(target, 'http://a.test/file.bin#part', { file: 'saved.bin' }));
  fs.writeFileSync(ctx.policyFile, '');
  const r = await input.click(ctx.context, ctx.session, { ref: ctx.refs.save });
  assert.strictEqual(r.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: cancelled — saved.bin, blocked by the domain gate\nChanged: nothing');
});

test('a refused download reads as blocked by the domain gate though another response took the refusal before Chrome cancelled the download', async (t) => {
  const ctx = await gated(t, (fake, target) => fake.downloadLink(target, 'http://a.test/file.bin', { file: 'saved.bin' }));
  const failRequest = ctx.fake.handlers.get('Fetch.failRequest');
  ctx.fake.handle('Fetch.failRequest', (p, sid, f) => {
    refusals.takeRest(ctx.session);
    return failRequest(p, sid, f);
  });
  fs.writeFileSync(ctx.policyFile, '');
  const r = await input.click(ctx.context, ctx.session, { ref: ctx.refs.save });
  assert.strictEqual(r.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: cancelled — saved.bin, blocked by the domain gate\nChanged: nothing');
  assert.deepStrictEqual(r.blocked, [], 'the other response took the refusal');
});

test("a cancelled download takes the record of its URL's refused request, so a later cancel of the same URL without a refusal reads as cancelled by the browser", async (t) => {
  let refused = true;
  const ctx = await gated(t, (fake, target) => {
    if (refused) {
      fake.downloadLink(target, 'http://a.test/file.bin', { file: 'saved.bin' });
      return;
    }
    const guid = fake.download(target, 'http://a.test/file.bin', { file: 'saved.bin', hold: true });
    setTimeout(() => fake.cancelDownload(guid), 50);
  });
  fs.writeFileSync(ctx.policyFile, '');
  const first = await input.click(ctx.context, ctx.session, { ref: ctx.refs.save });
  assert.match(first.head, /\nDownload: cancelled — saved\.bin, blocked by the domain gate\n/);
  refused = false;
  const second = await input.click(ctx.context, ctx.session, { ref: ctx.refs.save });
  assert.match(second.head, /\nDownload: cancelled — saved\.bin, by the browser\n/);
});

test("a refusal's record matches only a download that begins within 2 s after it, so a later cancel of a refused navigation's URL reads as cancelled by the browser", async (t) => {
  const ctx = await setup(t);
  // waitFor's deadline reads Date.now, so the clock keeps real time plus an offset that
  // the test moves forward; a wait whose condition never holds still reaches its deadline.
  const real = Date.now;
  let offset = 0;
  t.mock.method(Date, 'now', () => real() + offset);
  const begin = async (url, file) => {
    const guid = ctx.fake.download(ctx.tab, url, { file, hold: true });
    await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
    return guid;
  };
  const cancel = async (guid) => {
    ctx.fake.cancelDownload(guid);
    await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  };
  ctx.downloads.refused(ctx.session, 'http://a.test/1');
  offset += 1_000;
  await cancel(await begin('http://a.test/1', '1.bin'));
  ctx.downloads.refused(ctx.session, 'http://a.test/2');
  offset += 3_000;
  await cancel(await begin('http://a.test/2', '2.bin'));
  const early = await begin('http://a.test/3', '3.bin');
  offset += 1;
  ctx.downloads.refused(ctx.session, 'http://a.test/3');
  await cancel(early);
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [
    'Download: cancelled — 1.bin, blocked by the domain gate',
    byBrowser('2.bin'),
    byBrowser('3.bin'),
  ], 'a download begun 1 s after the refusal matches it; one begun 3 s after, or one begun before it, does not');
});

test('a refusal and a download that begins in the same millisecond match', async (t) => {
  const ctx = await setup(t);
  // The clock is frozen, so both land in one millisecond, and the tracker's handlers run
  // directly, since a wait on a frozen clock can't time out.
  t.mock.method(Date, 'now', () => 1_000_000);
  ctx.downloads.refused(ctx.session, 'http://a.test/1');
  ctx.downloads.onBegin({ guid: 'same-ms', frameId: ctx.tab.targetId, url: 'http://a.test/1', suggestedFilename: '1.bin' }, ctx.tab.sessionId);
  ctx.downloads.onProgress({ guid: 'same-ms', totalBytes: 0, receivedBytes: 0, state: 'canceled' });
  t.mock.restoreAll();
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: cancelled — 1.bin, blocked by the domain gate']);
});

test("a refusal's record and a download are matched by their URLs without fragments", async (t) => {
  const ctx = await setup(t);
  for (const [i, url] of [[1, 'http://a.test/1#y'], [2, 'http://a.test/1']]) {
    ctx.downloads.refused(ctx.session, 'http://a.test/1#x');
    const guid = ctx.fake.download(ctx.tab, url, { file: `${i}.bin`, hold: true });
    await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
    ctx.fake.cancelDownload(guid);
    await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  }
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: cancelled — 1.bin, blocked by the domain gate', 'Download: cancelled — 2.bin, blocked by the domain gate']);
});

test("a refusal's record goes with the first cancelled download that matches it", async (t) => {
  const ctx = await setup(t);
  ctx.downloads.refused(ctx.session, 'http://a.test/1');
  for (const file of ['a.bin', 'b.bin']) {
    const guid = ctx.fake.download(ctx.tab, 'http://a.test/1', { file, hold: true });
    await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
    ctx.fake.cancelDownload(guid);
    await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  }
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), ['Download: cancelled — a.bin, blocked by the domain gate', byBrowser('b.bin')]);
});

test("one session's refusal leaves another session's cancelled download of the same URL as cancelled by the browser", async (t) => {
  const ctx = await setup(t);
  const other = await ctx.sessions.ensure('s2');
  const otherTab = ctx.fake.targets.get(other.workingTargetId);
  ctx.downloads.refused(ctx.session, 'http://a.test/x');
  const guid = ctx.fake.download(otherTab, 'http://a.test/x', { file: 'x.bin', hold: true });
  await waitFor(() => !ctx.downloads.ended(other, 0));
  ctx.fake.cancelDownload(guid);
  await waitFor(() => ctx.downloads.ended(other, 0));
  assert.deepStrictEqual(ctx.downloads.report(other), [byBrowser('x.bin')]);
});

test("a download of a refused URL that passes the cap reads as over the cap", async (t) => {
  const ctx = await setup(t);
  ctx.downloads.refused(ctx.session, 'http://a.test/big');
  await ctx.finished(ctx.tab, 'http://a.test/big', { file: 'big.bin', total: 200 * MB });
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [capped('big.bin')]);
});

test("a download that completes past the cap leaves its URL's refusal record for a cancelled download of that URL", async (t) => {
  const ctx = await setup(t);
  ctx.downloads.refused(ctx.session, 'http://a.test/1');
  await ctx.finished(ctx.tab, 'http://a.test/1', { file: 'a.bin', total: 0, steps: [], received: 150 * MB });
  const guid = ctx.fake.download(ctx.tab, 'http://a.test/1', { file: 'b.bin', hold: true });
  await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
  ctx.fake.cancelDownload(guid);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [capped('a.bin'), 'Download: cancelled — b.bin, blocked by the domain gate']);
});

test("the tracker keeps the URLs of a session's last 8 refused requests", async (t) => {
  const ctx = await setup(t);
  for (let i = 1; i <= 9; i++) ctx.downloads.refused(ctx.session, `http://a.test/${i}`);
  for (const i of [1, 2]) {
    const guid = ctx.fake.download(ctx.tab, `http://a.test/${i}`, { file: `${i}.bin`, hold: true });
    await waitFor(() => !ctx.downloads.ended(ctx.session, 0));
    ctx.fake.cancelDownload(guid);
    await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  }
  assert.deepStrictEqual(ctx.downloads.report(ctx.session), [byBrowser('1.bin'), 'Download: cancelled — 2.bin, blocked by the domain gate']);
});

test('a download that the browser cancels reads as cancelled by the browser though the gate stopped a navigation to another URL in the same call', async (t) => {
  const ctx = await gated(t, (fake, target) => {
    fake.navigateByPage(target, 'http://evil.test/');
    const guid = fake.download(target, 'blob:http://a.test/x', { file: 'x.bin', hold: true });
    setTimeout(() => fake.cancelDownload(guid), 50);
  });
  const r = await input.click(ctx.context, ctx.session, { ref: ctx.refs.save });
  assert.strictEqual(r.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: cancelled — x.bin, by the browser\nChanged: nothing');
  assert.deepStrictEqual(r.blocked.map(({ kind, how, url }) => `${kind} ${how} ${url}`), ['navigation stopped http://evil.test/']);
});

test("a download that a popup of the session reports ends the call's wait as it ends", async (t) => {
  let popup = null;
  const ctx = await acting(t, (fake) => {
    const guid = fake.download(popup, 'http://a.test/p.bin', { file: 'p.bin', hold: true });
    setTimeout(() => fake.finishDownload(guid), 300);
  });
  popup = ctx.fake.openWindow(ctx.fake.targets.get(ctx.session.workingTargetId), 'http://a.test/popup');
  await waitFor(() => ctx.sessions.target(popup.targetId) && ctx.sessions.target(popup.targetId).sessionId === ctx.session.id);
  const started = Date.now();
  const r = await ctx.click('go', started + 33_000);
  const took = Date.now() - started;
  assert.ok(took < 3_000, `the download's end woke the wait on the working tab (${took} ms)`);
  assert.strictEqual(r.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: saved — ${ctx.shown}/p.bin (6 B)\nChanged: nothing`);
});

test("a call waits for its own session's downloads alone, and its report gives its own session's alone", async (t) => {
  let s1Tab = null;
  let guid = null;
  const ctx = await acting(t, (fake) => { guid = fake.download(s1Tab, 'blob:http://a.test/s1', { file: 's1.bin', hold: true }); });
  s1Tab = ctx.fake.targets.get(ctx.session.workingTargetId);
  const s2 = await ctx.sessions.ensure('s2');
  await navigation.navigate(ctx.context, s2, { url: 'http://a.test/', name: 's2' });
  const refs = refsIn((await readPayload(ctx.sessions, s2, { maxChars: 40000, offset: 0, hidden: false })).payload);
  const started = Date.now();
  const r = await input.click(ctx.context, s2, { ref: refs.go }, started + 33_000);
  const took = Date.now() - started;
  assert.ok(took < 2_000, `s2 didn't wait for s1's download (${took} ms)`);
  assert.strictEqual(r.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nChanged: nothing');
  assert.ok(guid && !ctx.downloads.ended(ctx.session, 0), "s1's download is still in progress");
  ctx.fake.finishDownload(guid);
  await waitFor(() => ctx.downloads.ended(ctx.session, 0));
  const next = await ctx.click('noop');
  assert.strictEqual(next.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: saved — ${ctx.shown}/s1.bin (6 B)\nChanged: nothing`);
});

test('a same-origin <a download> that the domain gate refuses reads as blocked by the domain gate beside its Blocked: line, without a wait', async (t) => {
  const ctx = await gated(t, (fake, target) => fake.downloadLink(target, 'http://a.test/file.bin', { file: 'saved.bin' }));
  const { refs, shown } = ctx;
  fs.writeFileSync(ctx.policyFile, '');
  const started = Date.now();
  const r = await input.click(ctx.context, ctx.session, { ref: refs.save }, started + 33_000);
  assert.ok(Date.now() - started < 2_000, `the refusal ended the download at once (${Date.now() - started} ms)`);
  assert.strictEqual(r.head, 'URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: cancelled — saved.bin, blocked by the domain gate\nChanged: nothing');
  assert.deepStrictEqual(r.blocked.map(({ kind, how, url }) => `${kind} ${how} ${url}`), ['navigation stopped http://a.test/file.bin']);
  fs.writeFileSync(ctx.policyFile, 'a.test\n');
  const allowed = await input.click(ctx.context, ctx.session, { ref: refs.save });
  assert.strictEqual(allowed.head, `URL: http://a.test/\nTitle: A\nNavigated: no\nDownload: saved — ${shown}/saved.bin (6 B)\nChanged: nothing`);
});
