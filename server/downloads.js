// The download tracker. Chrome saves each download into the downloads directory's
// `.incoming` folder under its guid (browser.js's enableTargets). The tracker follows
// each download by guid, from Page.downloadWillBegin and Browser.downloadWillBegin to
// its final Browser.downloadProgress, and attributes it to the session that owns the tab
// or frame that reported it. A completed download moves to
// `<dir>/<session folder>/<name>`, where the folder is named after the session id's
// first 8 characters, or `other` for an unattributed download. A download past
// CAP_BYTES is cancelled.
//
// For each session, the tracker lists up to MAX_LISTED downloads that an acting call has
// yet to report in a final state. An acting call waits on its session's working tab,
// through `ended`, until the downloads that the session began during the call have
// ended; the tracker notifies that tab as each of the session's downloads ends.
//
// Lifecycle: one tracker per daemon. `attach(conn)` and then `prepare()` follow each
// launch; `prepare()` empties `.incoming`, since Chrome exits with the pipe and anything
// left there is a dead partial file. A closed pipe ends every download in flight as
// cancelled by the browser.

const fs = require('fs');
const path = require('path');
const { SetupError } = require('./browser');
const { safeText } = require('./action-support');
const { cleanName, numbered, sessionFolder, shownPath, sizeText } = require('./download-names');

const INCOMING = '.incoming';
const OTHER = 'other';
const MB = 1024 * 1024;
const CAP_MB = 100;
const CAP_BYTES = CAP_MB * MB;
// The most downloads a session's list holds. A full list drops its oldest ended download,
// or its oldest one while all of them are in progress.
const MAX_LISTED = 20;
const LINES = 3;
// The most refusals by the domain gate that the tracker keeps per session; the oldest
// goes first.
const MAX_REFUSED = 8;
// How long after a refusal a download of its URL may begin and still count as refused:
// Chrome sends the download's willBegin within milliseconds of the gate's
// Fetch.failRequest.
const REFUSAL_WINDOW_MS = 2_000;
// The most names that a move tries before the download counts as failed. A move tries
// another name when a file appeared at the previous one after `taken` checked it, and a
// name that `taken` misses would otherwise repeat forever.
const MAX_PLACE_TRIES = 100;
// The link errors after which a copy stands in: those of a file system without hard
// links, and EXDEV for a session folder on a different file system from `.incoming`.
const COPY_INSTEAD = new Set(['EPERM', 'ENOTSUP', 'EXDEV']);
const IN_PROGRESS = 'in progress';
const SAVED = 'saved';
const CANCELLED = 'cancelled';
const FAILED = 'failed';

class Downloads {
  constructor({ sessions, dir, log }) {
    this.sessions = sessions;
    this.dir = path.resolve(dir);
    this.incoming = path.join(this.dir, INCOMING);
    this.log = log;
    this.conn = null;
    // The number of downloads begun, which stamps each record's seq.
    this.count = 0;
    this.inFlight = new Map();
    // session id → { list, dropped }: the records yet to be reported in a final state, in
    // the order they began, and the count dropped from a full list since the last report.
    this.listed = new Map();
    // The destinations taken by downloads in flight, which the disk doesn't show yet.
    this.reserved = new Set();
    // session id → { url, at } for each refusal by the domain gate, most recent last,
    // until a cancelled download takes it; `url` is without its fragment.
    this.refusals = new Map();
  }

  // Discards any partial files in `.incoming`, so call it only once this launch holds the
  // profile. Throws SetupError when the directories can't be created.
  prepare() {
    try {
      fs.rmSync(this.incoming, { recursive: true, force: true });
      fs.mkdirSync(this.incoming, { recursive: true, mode: 0o700 });
    } catch (e) {
      throw new SetupError(`The downloads directory ${this.dir} can't be prepared: ${e.message}; fix its permissions or point CLAUDESURF_DOWNLOADS_DIR elsewhere`);
    }
  }

  // Starts tracking the downloads of the browser behind `conn` and makes the tracker
  // reachable as `sessions.downloads`. Call it after each launch, before the first
  // acting call.
  attach(conn) {
    this.conn = conn;
    conn.on('Page.downloadWillBegin', (p, sid) => this.onBegin(p, sid));
    conn.on('Browser.downloadWillBegin', (p) => this.onBegin(p, null));
    conn.on('Browser.downloadProgress', (p) => this.onProgress(p));
    conn.onClose(() => this.onClosed());
    this.sessions.downloads = this;
  }

  // Records the domain gate's refusal of a main-frame request to `url` in one of the
  // session's tabs. Chrome cancels a same-origin `<a download>` link's download right
  // after the gate fails its request, and that download then reads as blocked by the
  // domain gate.
  refused(session, url) {
    let entries = this.refusals.get(session.id);
    if (!entries) {
      entries = [];
      this.refusals.set(session.id, entries);
    }
    entries.push({ url: withoutFragment(url), at: Date.now() });
    if (entries.length > MAX_REFUSED) entries.shift();
  }

  mark() {
    return this.count;
  }

  ended(session, mark) {
    for (const d of this.inFlight.values()) if (d.sessionId === session.id && d.seq > mark) return false;
    return true;
  }

  // Returns the Download: lines of the session's listed downloads, LINES at most and then
  // a count of the rest, and takes every ended one off the list, the counted ones
  // included. A download in progress stays listed, and its line names the path that its
  // file is set to take; if a file takes that name before the download completes, the
  // download gets the next number.
  report(session) {
    const entry = this.listed.get(session.id);
    if (!entry) return [];
    const { list, dropped } = entry;
    const lines = list.slice(0, LINES).map((d) => this.line(d));
    const more = Math.max(0, list.length - LINES) + dropped;
    if (more) lines.push(`… and ${more} more`);
    entry.list = list.filter((d) => d.state === IN_PROGRESS);
    entry.dropped = 0;
    return lines;
  }

  line(d) {
    if (d.state === IN_PROGRESS) return `Download: in progress — ${shownPath(this.destination(d))}`;
    if (d.state === SAVED) return `Download: saved — ${shownPath(d.path)} (${sizeText(d.received)})`;
    const name = safeText(d.name);
    if (d.state === FAILED) return `Download: failed — ${name}, could not be saved: ${safeText(d.error)}`;
    return `Download: cancelled — ${name}, ${cancelReason(d)}`;
  }

  // Records a download at its first willBegin event and attributes it at the first one
  // that names a session's tab or frame. Chrome sends both events before any progress.
  onBegin({ guid, frameId, url, suggestedFilename }, cdpSessionId) {
    if (!guid) return;
    let d = this.inFlight.get(guid);
    if (!d) {
      this.count += 1;
      d = { guid, seq: this.count, begunAt: Date.now(), sessionId: null, url: url || '', name: cleanName(suggestedFilename), state: IN_PROGRESS, received: 0, capped: false, refused: false, path: null, error: null };
      this.inFlight.set(guid, d);
    }
    if (d.sessionId) return;
    d.sessionId = this.owner(frameId, cdpSessionId);
    if (d.sessionId) this.list(d);
  }

  // Returns the id of the session that owns the tab that reported a download, or null
  // when the reporter is outside every session. A Page event comes from the tab of the
  // protocol session that carried it. A browser-level event names the reporter by its
  // main frame, `frameId`. A frame target counts as its root page. A same-process child
  // frame lacks a target of its own, so only its page's Page.downloadWillBegin names it.
  // The protocol marks that event deprecated in favor of Browser.downloadWillBegin;
  // test/live/downloads.test.js fails if Chrome stops sending it.
  owner(frameId, cdpSessionId) {
    const reporter = cdpSessionId ? this.sessions.byCdpSession(cdpSessionId) : this.sessions.target(frameId);
    const page = reporter && this.sessions.rootPage(reporter);
    return (page && page.sessionId) || null;
  }

  list(d) {
    let entry = this.listed.get(d.sessionId);
    if (!entry) {
      entry = { list: [], dropped: 0 };
      this.listed.set(d.sessionId, entry);
    }
    entry.list.push(d);
    if (entry.list.length <= MAX_LISTED) return;
    const oldest = entry.list.find((x) => x.state !== IN_PROGRESS) || entry.list[0];
    entry.list.splice(entry.list.indexOf(oldest), 1);
    entry.dropped += 1;
  }

  // A download can complete past the cap before the cancel takes effect; it then reads as
  // cancelled, and its file is deleted.
  onProgress({ guid, totalBytes, receivedBytes, state }) {
    const d = this.inFlight.get(guid);
    if (!d) return;
    d.received = receivedBytes || 0;
    const over = Math.max(d.received, totalBytes || 0) > CAP_BYTES;
    if (state === 'inProgress') {
      if (over && !d.capped) this.cancel(d);
      return;
    }
    if (state === 'completed' && over) {
      d.capped = true;
      try {
        fs.rmSync(this.incomingFile(d), { force: true });
      } catch (e) {
        this.log.warn(`removing ${this.incomingFile(d)}: ${e.message}`);
      }
    }
    if (state === 'completed' && !over) {
      this.save(d);
    } else {
      d.state = CANCELLED;
      d.refused = state === 'canceled' && this.takeRefusal(d);
    }
    this.end(d);
  }

  // Returns whether a recent refusal by the domain gate of the download's URL explains its
  // cancellation, and consumes that refusal so that it can't explain a second download.
  takeRefusal(d) {
    const entries = d.sessionId && this.refusals.get(d.sessionId);
    if (!entries) return false;
    const url = withoutFragment(d.url);
    const index = entries.findIndex((e) => e.url === url && d.begunAt >= e.at && d.begunAt - e.at <= REFUSAL_WINDOW_MS);
    if (index < 0) return false;
    entries.splice(index, 1);
    return true;
  }

  cancel(d) {
    d.capped = true;
    this.conn.send('Browser.cancelDownload', { guid: d.guid })
      .catch((e) => this.log.info(`cancelling download ${d.guid}: ${e.message}`));
  }

  // Moves a completed download's file to its destination. A move that fails counts the
  // download as failed, and leaves whatever Chrome wrote in `.incoming`, which the next
  // launch empties.
  save(d) {
    const from = this.incomingFile(d);
    try {
      this.place(d, from);
    } catch (e) {
      this.log.warn(`moving download ${d.guid} to ${d.path}: ${e.message}`);
      d.state = FAILED;
      d.error = e.message.split(',')[0];
      return;
    }
    d.state = SAVED;
    try {
      fs.unlinkSync(from);
    } catch (e) {
      this.log.info(`removing ${from}: ${e.message}`);
    }
  }

  // Puts the download's file at its destination without overwriting a file, and throws
  // when that fails. If a file has taken the reserved name, the download takes the next
  // free one, up to MAX_PLACE_TRIES names.
  place(d, from) {
    fs.mkdirSync(path.dirname(this.destination(d)), { recursive: true, mode: 0o700 });
    for (let tries = 1; ; tries++) {
      try {
        linkOrCopy(from, d.path);
        return;
      } catch (e) {
        if (e.code !== 'EEXIST' || tries === MAX_PLACE_TRIES) throw e;
        this.reserved.delete(d.path);
        d.path = null;
        this.destination(d);
      }
    }
  }

  incomingFile(d) {
    return path.join(this.incoming, d.guid);
  }

  // Returns the download's path, reserved from the first call until `end`, so that the
  // in-progress line and the move start from the same name.
  destination(d) {
    if (d.path) return d.path;
    const folder = path.join(this.dir, d.sessionId ? sessionFolder(d.sessionId) : OTHER);
    for (let n = 0; ; n++) {
      const candidate = path.join(folder, numbered(d.name, n));
      if (this.reserved.has(candidate) || taken(candidate)) continue;
      this.reserved.add(candidate);
      d.path = candidate;
      return candidate;
    }
  }

  end(d) {
    this.inFlight.delete(d.guid);
    if (d.path) this.reserved.delete(d.path);
    const owner = d.sessionId ? `session ${d.sessionId.slice(0, 8)}` : 'unattributed';
    const how = d.state === SAVED ? `saved to ${d.path}` : d.state === FAILED ? 'failed' : `cancelled, ${cancelReason(d)}`;
    this.log.info(`download ${d.guid} (${owner}) ${how}`);
    const session = d.sessionId && this.sessions.peek(d.sessionId);
    const working = session && session.workingTargetId && this.sessions.target(session.workingTargetId);
    if (working) this.sessions.notify(working);
  }

  onClosed() {
    for (const d of [...this.inFlight.values()]) {
      d.state = CANCELLED;
      this.end(d);
    }
  }
}

function cancelReason(d) {
  return (d.capped && `over the ${CAP_MB} MB cap`) || (d.refused && 'blocked by the domain gate') || 'by the browser';
}

function withoutFragment(url) {
  return url.split('#')[0];
}

function taken(file) {
  try {
    // lstat counts a dangling symlink at the name as taken, since a link or a copy there
    // fails too.
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function linkOrCopy(from, to) {
  try {
    fs.linkSync(from, to);
  } catch (e) {
    if (!COPY_INSTEAD.has(e.code)) throw e;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

module.exports = { Downloads };
