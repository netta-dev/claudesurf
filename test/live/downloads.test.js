// Tests downloads in headless Chrome with 127.0.0.1 on the allowlist. Most tests start a
// download the way a page can and check the saved file and its Download: line; one
// checks that the domain gate cancels an `<a download>` link that it refuses.

const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const input = require('../../server/input');
const navigation = require('../../server/navigation');
const { tabs } = require('../../server/tabs');
const { liveBinary, liveBrowser, printedPath, readPayload, refsIn } = require('../helpers');
const { serve } = require('../fixtures/serve');

const skip = liveBinary() ? false : 'no Chrome binary found';

let live, site, session, folder, shown;
before(async () => {
  if (skip) return;
  live = await liveBrowser({ allow: ['127.0.0.1'] });
  site = await serve();
  session = await live.sessions.ensure('7e8b06aa-live-downloads');
  folder = path.join(live.downloads.dir, '7e8b06aa');
  shown = printedPath(folder);
});
after(async () => {
  if (skip) return;
  site.close();
  await live.close();
});
beforeEach(() => {
  if (!skip) fs.rmSync(folder, { recursive: true, force: true });
});

async function open() {
  await navigation.navigate(live.context, session, { url: `${site.base}/downloads.html`, name: 'live downloads' });
  const { payload } = await readPayload(live.sessions, session, { maxChars: 40000, offset: 0, hidden: false });
  return refsIn(payload);
}

function unchanged(download) {
  return `URL: ${site.base}/downloads.html\nTitle: Downloads fixture\nNavigated: no\n${download}\nChanged: nothing`;
}

async function click(refs, name) {
  const started = Date.now();
  const r = await input.click(live.context, session, { ref: refs[name] });
  assert.ok(Date.now() - started < 3000, `the download's end ended the wait (${Date.now() - started} ms)`);
  return r;
}

test('navigate to an attachment saves it and returns Navigated: no with its Download: line, leaving the page', { skip }, async () => {
  await open();
  const started = Date.now();
  const r = await navigation.navigate(live.context, session, { url: `${site.base}/download`, name: 'live downloads' });
  assert.ok(Date.now() - started < 3000, `Chrome's drop and the download's end ended the waits (${Date.now() - started} ms)`);
  assert.strictEqual(r.head, unchanged(`Download: saved — ${shown}/fixture.bin (6 B)`));
  assert.strictEqual(fs.readFileSync(path.join(folder, 'fixture.bin'), 'utf8'), 'binary');
  assert.deepStrictEqual(fs.readdirSync(live.downloads.incoming), [], '.incoming is empty');
});

test('a click on an attachment link saves the file and reads as an unchanged page', { skip }, async () => {
  const refs = await open();
  const r = await click(refs, 'Attachment link');
  assert.strictEqual(r.head, unchanged(`Download: saved — ${shown}/fixture.bin (6 B)`));
  assert.strictEqual(fs.readFileSync(path.join(folder, 'fixture.bin'), 'utf8'), 'binary');
});

test("a click that builds a blob and saves it through an <a download> saves the file under the attribute's name", { skip }, async () => {
  const refs = await open();
  const r = await click(refs, 'Blob download');
  assert.strictEqual(r.head, unchanged(`Download: saved — ${shown}/bill.pdf (13 B)`));
  assert.strictEqual(fs.readFileSync(path.join(folder, 'bill.pdf'), 'utf8'), '%PDF-1.4 bill');
  const again = await click(refs, 'Blob download');
  assert.strictEqual(again.head, unchanged(`Download: saved — ${shown}/bill (1).pdf (13 B)`), 'a second copy gets a number');
});

test("a target=_blank link to an attachment saves into the session's folder: Chrome reports the download on the new tab's session before it closes that tab", { skip }, async () => {
  const refs = await open();
  const r = await click(refs, 'Blank attachment link');
  assert.strictEqual(r.head, unchanged(`Download: saved — ${shown}/fixture.bin (6 B)`));
  assert.ok(!fs.existsSync(path.join(live.downloads.dir, 'other')), 'other stays absent');
});

test('tabs new to an attachment saves the file, Chrome keeps the new tab open on its blank page, and the daemon makes it the working tab', { skip }, async () => {
  await open();
  const started = Date.now();
  const r = await tabs(live.context, session, { op: 'new', target: `${site.base}/download` }, started + 33_000);
  assert.ok(Date.now() - started < 3000, `the drop and the download's end ended the waits (${Date.now() - started} ms)`);
  assert.strictEqual(r.head.replace(/#[0-9a-f]{16}/, '#<nonce>'), `URL: about:blank#<nonce>\nTitle: \nNavigated: no\nDownload: saved — ${shown}/fixture.bin (6 B)\nChanged: not tracked (read the page first)`);
  const working = live.sessions.target(session.workingTargetId);
  assert.ok(working && working.url.startsWith('about:blank#'), 'the new tab is the working tab');
});

test("an <a download> link in a same-origin frame saves into the session's folder, which only the page session's Page.downloadWillBegin can name", { skip }, async () => {
  const refs = await open();
  const r = await click(refs, 'Frame link');
  assert.strictEqual(r.head, unchanged(`Download: saved — ${shown}/fixture.bin (6 B)`));
  assert.ok(!fs.existsSync(path.join(live.downloads.dir, 'other')), 'other stays absent');
});

test('an <a download> link that the domain gate refuses reads as blocked by the domain gate beside its Blocked: line', { skip }, async () => {
  const refs = await open();
  fs.writeFileSync(live.policyFile, '');
  try {
    const r = await click(refs, 'Save link');
    assert.strictEqual(r.head, unchanged('Download: cancelled — saved.bin, blocked by the domain gate'));
    assert.deepStrictEqual(r.blocked.map(({ kind, how, url }) => `${kind} ${how} ${url}`), [`navigation stopped ${site.base}/download`]);
  } finally {
    fs.writeFileSync(live.policyFile, '127.0.0.1\n');
  }
});
