const os = require('os');
const path = require('path');
const { safeText, oneLine } = require('./action-support');

const KB = 1024;
const MB = 1024 * KB;
const NAME_MAX_BYTES = 200;
// The longest extension that a cut name keeps whole.
const EXTENSION_MAX_BYTES = 16;
const FALLBACK_NAME = 'download';
const CONTROLS = /\p{Cc}/gu;

// Returns the name that a download is saved under: the suggested file name's last path
// segment, without control characters and made one line by oneLine, so that the path in
// a Download: line names the file; cut to NAME_MAX_BYTES; and FALLBACK_NAME for an
// empty name, `.`, or `..`.
function cleanName(suggested) {
  const segment = (suggested || '').replace(CONTROLS, '').split('/').pop();
  const name = cutBytes(oneLine(segment), NAME_MAX_BYTES);
  return name === '' || name === '.' || name === '..' ? FALLBACK_NAME : name;
}

function cutBytes(name, max) {
  if (Buffer.byteLength(name) <= max) return name;
  const { stem, ext } = split(name);
  const kept = Buffer.byteLength(ext) <= EXTENSION_MAX_BYTES ? ext : '';
  let room = max - Buffer.byteLength(kept);
  let cut = '';
  for (const ch of kept ? stem : name) {
    room -= Buffer.byteLength(ch);
    if (room < 0) break;
    cut += ch;
  }
  return cut.trimEnd() + kept;
}

function numbered(name, n) {
  if (n === 0) return name;
  const { stem, ext } = split(name);
  return `${stem} (${n})${ext}`;
}

// Splits a name at its last dot; a leading dot, as in `.bashrc`, doesn't start an
// extension.
function split(name) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? { stem: name.slice(0, dot), ext: name.slice(dot) } : { stem: name, ext: '' };
}

// Returns the folder name of a session: its id's first 8 characters, with `_` in place
// of each character that could be misread in a path, since a caller of the socket
// chooses the id.
function sessionFolder(id) {
  return id.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, '_');
}

// Returns the path that a Download: line prints for `file`, escaped as page text because
// the page chose the file's name.
function shownPath(file) {
  const home = os.homedir();
  return safeText(file.startsWith(home + path.sep) ? `~${file.slice(home.length)}` : file);
}

// Returns a byte count as `212 B`, `212 KB`, or `1.4 MB`: rounded first, so a count that
// rounds to 1024 KB prints in MB.
function sizeText(bytes) {
  if (bytes < KB) return `${bytes} B`;
  return Math.round(bytes / KB) < 1024 ? `${numberText(bytes / KB)} KB` : `${numberText(bytes / MB)} MB`;
}

function numberText(value) {
  const tenths = Math.round(value * 10);
  return tenths < 100 ? (tenths / 10).toFixed(1) : String(Math.round(value));
}

module.exports = { cleanName, numbered, sessionFolder, shownPath, sizeText };
