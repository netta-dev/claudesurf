const { test } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { cleanName, numbered, sessionFolder, shownPath, sizeText } = require('../server/download-names');
const { setEnv } = require('./helpers');

test('a suggested name is cut to its last segment, stripped of control characters, made one line, and cut at 200 bytes between characters, keeping a short extension', () => {
  const cases = [
    ['a/b/../report.pdf', 'report.pdf'],
    ['bad\u0000na\u0007me\n.txt', 'badname.txt'],
    ['a\u007fb\u009bc.txt', 'abc.txt'],
    ['two  spaces and more.pdf', 'two spaces and more.pdf'],
    [' q [1].pdf ', 'q [1].pdf'],
    ['', 'download'],
    ['.', 'download'],
    ['..', 'download'],
    ['dir/', 'download'],
    [undefined, 'download'],
    [`${'é'.repeat(150)}.pdf`, `${'é'.repeat(98)}.pdf`],
    [`a${'é'.repeat(150)}.pdf`, `a${'é'.repeat(97)}.pdf`],
    ['😀'.repeat(60), '😀'.repeat(50)],
    [`${'x'.repeat(10)}.${'y'.repeat(300)}`, `${'x'.repeat(10)}.${'y'.repeat(189)}`],
    [`${'x'.repeat(250)}.${'y'.repeat(15)}`, `${'x'.repeat(184)}.${'y'.repeat(15)}`],
    [`${'x'.repeat(250)}.${'y'.repeat(16)}`, 'x'.repeat(200)],
    [`${'x'.repeat(199)} ${'y'.repeat(10)}`, 'x'.repeat(199)],
  ];
  for (const [suggested, saved] of cases) {
    assert.strictEqual(cleanName(suggested), saved, JSON.stringify(suggested));
    assert.ok(Buffer.byteLength(saved) <= 200);
  }
});

test("a clash puts its number ahead of the extension, and a leading dot doesn't start one", () => {
  assert.deepStrictEqual([0, 1, 2].map((n) => numbered('bill.pdf', n)), ['bill.pdf', 'bill (1).pdf', 'bill (2).pdf']);
  assert.strictEqual(numbered('archive.tar.gz', 1), 'archive.tar (1).gz');
  assert.strictEqual(numbered('README', 1), 'README (1)');
  assert.strictEqual(numbered('.bashrc', 1), '.bashrc (1)');
});

test("a session's folder is its id's first 8 characters, any of them that a path could misread replaced", () => {
  assert.strictEqual(sessionFolder('7e8b06aa-1c2d-4e5f-8a9b-0c1d2e3f4a5b'), '7e8b06aa');
  assert.strictEqual(sessionFolder('../x/.y'), '___x__y');
  assert.strictEqual(sessionFolder('s1'), 's1');
  assert.strictEqual(sessionFolder('ab-cd-ef-gh'), 'ab-cd-ef', 'a hyphen stays');
  assert.strictEqual(sessionFolder('ab_cd_ef_gh'), 'ab_cd_ef', 'an underscore stays');
});

test('a path prints from ~ under the home directory, with its brackets and backslashes escaped', (t) => {
  t.after(setEnv({ HOME: '/home/someone' }));
  assert.strictEqual(shownPath('/home/someone/dl/7e8b06aa/[r]\\.pdf'), '~/dl/7e8b06aa/\\[r\\]\\\\.pdf');
  assert.strictEqual(shownPath('/home/someone-else/r.pdf'), '/home/someone-else/r.pdf', 'a sibling of the home directory');
  assert.strictEqual(shownPath(path.join(os.tmpdir(), 'r.pdf')), path.join(os.tmpdir(), 'r.pdf'));
});

test('a size prints in B, KB, and MB, rounded before the unit is picked, with one decimal while it rounds to under 10', () => {
  const MB = 1024 * 1024;
  const sizes = [
    [0, '0 B'], [212, '212 B'], [1023, '1023 B'], [1024, '1.0 KB'], [10_188, '9.9 KB'], [10_230, '10 KB'], [212 * 1024, '212 KB'],
    [1_047_552, '1023 KB'], [1_048_064, '1.0 MB'], [1_048_575, '1.0 MB'], [1468006, '1.4 MB'], [10_433_330, '9.9 MB'], [10_433_332, '10 MB'], [15 * MB, '15 MB'],
  ];
  for (const [bytes, text] of sizes) assert.strictEqual(sizeText(bytes), text, String(bytes));
});
