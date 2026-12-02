// ═══════════════════════════════════════════════════════════════════════════════
// CONDUCTOR — owns the shared clock and the state of the piece: a timed score
// played by groups of phones: one of the examples in scores.js, a group's
// final project (a folder in ../groups/, listed in ../groups/index.json), or a
// piece loaded from a link (see pieces.js).
// The conductor never plays sound itself; open a phone tab too to monitor.
// ═══════════════════════════════════════════════════════════════════════════════

// ── Room ──────────────────────────────────────────────────────────────────────
// One room for the whole session: every piece is played in it (pick them from
// the Piece menu), so phones scan the QR code once. The conductor remembers
// its room on this computer, so reopening the page keeps the same code.
// ?room=new starts a fresh one.
const ROOM_KEY = 'ensembleRoom';
let room = params.get('room');
if (!room) { try { room = localStorage.getItem(ROOM_KEY); } catch (e) {} }
if (!room || room.toLowerCase() === 'new') room = randomId(4, 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789');
room = room.toUpperCase();
try { localStorage.setItem(ROOM_KEY, room); } catch (e) {}
if (params.get('room') !== room) {
  params.set('room', room);
  history.replaceState(null, '', `${location.pathname}?${params}`);
}
const T = topics(room);

const performerURL = (() => {
  const u = new URL('./index.html', location.href);
  u.searchParams.set('room', room);
  if (params.get('broker')) u.searchParams.set('broker', params.get('broker'));
  return u.toString();
})();

// ── State of the piece (published retained, so late joiners get it) ──────────
// Piece & transport state (T.state) is kept strictly separate from per-phone
// group assignments (T.assign), so a mobile device joining mid-piece NEVER
// republishes T.state or touches already-playing phones.
const myCid = 'cond-' + randomId(8);
let S = {
  v: 2, rev: 0, cid: null, epoch: null, playing: false, stopAt: 0, T0: 0,
  standby: false, // every phone shows a black screen (stays awake and connected)
  scoreIdx: 0, score: SCORES[0], overrides: [],
  source: null, // folder of a piece loaded from a link (its sounds are there); null for scores.js
  link: null,   // the link it was loaded from
  muted: [], // groups silenced from the timeline (click a group's letter)
};
let A = { v: 2, rev: 0, cid: null, assign: {}, nextSlot: 0 };

let activeCid = null;          // cid of whichever conductor currently owns this room
let lastOtherCondAt = 0;       // last live heartbeat/takeover heard from another conductor
let booted = false;            // true after initial subscribe + retained/probe grace window
let sawRetainedState = false;  // true once a retained/remote T.state has been adopted
let sawRetainedAssign = false; // true once a retained/remote T.assign has been adopted
let hasPublishedState = false; // true once this tab has published T.state
let userActed = false;         // true once the user explicitly acted on this tab
let bootTimer = null;
let assignTimer = null;
let listeningSince = null;     // when this tab first started hearing the phones' heartbeats
let dealTimer = null;
let unpublishedKeeps = false;  // groups kept from the phones' own reports, not published yet
let hasPublishedAssign = false; // true once this tab has published T.assign
const DEAL_WAIT = 4000;        // ms
let netOnline = false;
let netStatusTxt = 'CONNECTING…';

const isActive = () => activeCid === myCid;
const otherConductorAlive = () => !!(activeCid && activeCid !== myCid && (localNow() - lastOtherCondAt < 5000));

let durations = {};          // sound URL → seconds (one-shots on the timeline)
const missing = new Set();   // sound URLs whose file couldn't be loaded
let comp = compileScore(S.score);

// Where the score's sounds are: the built-in folder, or the linked piece's own
const scoreURL = n => soundURL(n, S.score, S.source);

const roster = new Map();    // id → { assign, rtt, jitter, lat, ready, playing, epoch, first, last, gone }

// A phone that stops reporting (screen locked, app switched, tab closed) is
// kept in the roster as "asleep" so you can see which one to go and wake;
// it's dropped only after a long silence.
const ASLEEP_MS = 8000, FORGET_MS = 30 * 60 * 1000;
const awake = p => !p.gone && localNow() - p.last < ASLEEP_MS;
const awakeIds = () => [...roster.entries()].filter(([, p]) => awake(p))
  .sort((a, b) => a[1].first - b[1].first).map(e => e[0]);
const hasUnassignedPhones = () => [...roster.entries()].some(([id, p]) => awake(p) && !A.assign[id]);
const roomHasLivePhones = () => [...roster.values()].some(p => p.playing || p.assign || p.epoch);

function cancelAssignTimer() {
  if (assignTimer) { clearTimeout(assignTimer); assignTimer = null; }
}

function stepDown(otherCid, aliveAt = localNow()) {
  activeCid = otherCid;
  lastOtherCondAt = aliveAt;
  cancelAssignTimer();
  updateNetLabel();
}

function claimLeadership(takeover = false) {
  const wasActive = isActive();
  activeCid = myCid;
  booted = true;
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  if (client && client.connected && (!wasActive || takeover)) {
    client.publish(T.conductor, JSON.stringify({ cid: myCid, alive: true, takeover }));
  }
  updateNetLabel();
}

function finishBoot() {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  booted = true;
  if (otherConductorAlive()) {
    updateNetLabel();
    return;
  }
  // No other live conductor replied: claim leadership WITHOUT republishing T.state
  // so reloading mid-performance never interrupts active playback.
  claimLeadership(false);
  if (!startGroup && !sawRetainedState && !S.score && !S.source && !roomHasLivePhones() && PIECES.length) {
    loadGroup(PIECES[0].path, { publish: false });
  }
  if (sawRetainedState) {
    if (hasUnassignedPhones()) ensureAssigned();
  } else if (!roomHasLivePhones() && S.score && roster.size > 0) {
    publishState();
    ensureAssigned();
  }
}

// ── Broker ────────────────────────────────────────────────────────────────────
const client = connectBroker(myCid);

client.on('connect', () => {
  netOnline = true;
  setNet('ONLINE', true);
  client.subscribe([T.state, T.assign, T.conductor, T.ping, T.presence], () => {
    if (listeningSince === null) listeningSince = localNow();
    if (isActive()) {
      client.publish(T.conductor, JSON.stringify({ cid: myCid, alive: true, takeover: userActed }));
    } else {
      client.publish(T.conductor, JSON.stringify({ cid: myCid, probe: true }));
    }
    if (!booted && !bootTimer) {
      bootTimer = setTimeout(finishBoot, 1000);
    }
  });
});
client.on('reconnect', () => { netOnline = false; setNet('RECONNECTING…', false); });
client.on('offline',   () => { netOnline = false; setNet('OFFLINE', false); });
client.on('error', err => { netOnline = false; setNet('ERROR: ' + err.message, false); });

client.on('message', (topic, buf) => {
  // Clock requests: only the active conductor answers, so two conductor tabs
  // never feed conflicting clocks into performers' NTP sync.
  if (topic === T.ping) {
    if (!isActive()) return;
    const m = safeParse(buf);
    if (m && m.id) client.publish(T.pong(m.id), JSON.stringify({ t0: m.t0, tc: localNow() }));
    return;
  }
  const m = safeParse(buf);
  if (!m) return;

  if (topic === T.conductor) {
    if (!m.cid || m.cid === myCid) return;
    if (m.probe) {
      if (isActive()) client.publish(T.conductor, JSON.stringify({ cid: myCid, alive: true }));
      return;
    }
    if (m.alive) {
      if (m.takeover || !isActive() || m.cid > myCid) {
        stepDown(m.cid);
      } else {
        client.publish(T.conductor, JSON.stringify({ cid: myCid, alive: true }));
      }
    }
    return;
  }

  if (topic === T.presence) {
    const prev = roster.get(m.id);
    if (m.gone) { if (prev) prev.gone = true; return; } // broker's last will: connection lost
    roster.set(m.id, { ...m, gone: false, first: prev ? prev.first : localNow(), last: localNow() });
    if (!booted || !isActive()) return;
    // Never overwrite an active room whose retained T.state hasn't arrived yet
    if (!sawRetainedState && !hasPublishedState && (m.playing || m.assign || m.epoch)) return;
    // In a brand-new empty room with a locally-loaded default piece, publish
    // initial T.state once when the first phone joins so it can preload audio.
    if (!sawRetainedState && !hasPublishedState && S.score) publishState();
    if (!prev || !A.assign[m.id]) ensureAssigned();
    return;
  }

  if (topic === T.state) {
    if (m.v !== 2) return;
    if (m.cid === myCid) return;
    const incomingRev = typeof m.rev === 'number' ? m.rev : 0;
    const shouldAdopt = !userActed || !isActive() || incomingRev > (S.rev || 0);
    if (!shouldAdopt) return;
    sawRetainedState = true;
    const { assign: legacyAssign, nextSlot: legacyNextSlot, ...stateFields } = m;
    S = { ...S, ...stateFields, rev: Math.max(S.rev || 0, incomingRev) };
    if (!sawRetainedAssign && legacyAssign && typeof legacyAssign === 'object') {
      A.assign = { ...legacyAssign };
      if (typeof legacyNextSlot === 'number') A.nextSlot = legacyNextSlot;
    }
    comp = compileScore(S.score);
    loadDurations(comp.sounds.map(scoreURL));
    if (booted && m.cid && m.cid !== myCid) {
      // If we haven't heard a live heartbeat from m.cid, probe to see if it's
      // actually alive vs a delayed retained message from a reloaded tab.
      const heardLive = activeCid === m.cid && (localNow() - lastOtherCondAt < 5000);
      stepDown(m.cid, heardLive ? lastOtherCondAt : localNow() - 2500);
      if (!heardLive && client && client.connected) {
        client.publish(T.conductor, JSON.stringify({ cid: myCid, probe: true }));
      }
    } else {
      cancelAssignTimer();
    }
    refreshUI();
    return;
  }

  if (topic === T.assign) {
    if (m.v !== 2) return;
    if (m.cid === myCid) return;
    const incomingRev = typeof m.rev === 'number' ? m.rev : 0;
    if (isActive() && userActed && incomingRev < (A.rev || 0)) return;
    sawRetainedAssign = true;
    unpublishedKeeps = false;
    A = {
      v: 2,
      rev: Math.max(A.rev || 0, incomingRev),
      cid: m.cid || null,
      assign: (m.assign && typeof m.assign === 'object') ? { ...m.assign } : {},
      nextSlot: typeof m.nextSlot === 'number' ? m.nextSlot : Object.keys(m.assign || {}).length,
    };
    cancelAssignTimer();
    renderRoster();
  }
});

// Active conductor heartbeat & automatic seamless takeover if previous tab died
setInterval(() => {
  if (!client || !client.connected || !booted) return;
  if (isActive()) {
    client.publish(T.conductor, JSON.stringify({ cid: myCid, alive: true }));
  } else if (activeCid && activeCid !== myCid && localNow() - lastOtherCondAt >= 4000) {
    claimLeadership(false);
    if (hasUnassignedPhones()) ensureAssigned();
  }
  updateNetLabel();
}, 1500);

function publishState() {
  S.v = 2;
  S.rev = Math.max((S.rev || 0) + 1, Date.now());
  S.cid = myCid;
  hasPublishedState = true;
  client.publish(T.state, JSON.stringify(S), { retain: true, qos: 1 });
  refreshUI();
}

function publishAssign() {
  cancelAssignTimer();
  A.v = 2;
  A.rev = Math.max((A.rev || 0) + 1, Date.now());
  A.cid = myCid;
  hasPublishedAssign = true;
  unpublishedKeeps = false;
  client.publish(T.assign, JSON.stringify(A), { retain: true, qos: 1 });
  renderRoster();
}

// ═══════════════════════════════════════════════════════════════════════════════
// PHONES
// ═══════════════════════════════════════════════════════════════════════════════
// ── Level calibration ─────────────────────────────────────────────────────────
// Every phone plays its test sound in turn, CALIB_GAP apart, in roster order,
// so the room can hear each one alone and set its volume. One message carries
// the start time and the order; each phone schedules its own turn on the
// shared clock, so the gaps stay even whatever the network does.
let calib = null; // { t0, gap, order: [id…] }

function calibrate() {
  userActed = true;
  claimLeadership(true);
  const order = rosterRows().filter(r => awake(r.p)).map(r => r.id);
  if (!order.length) return;
  calib = { t0: localNow() + LEAD_START, gap: CALIB_GAP, order };
  client.publish(T.calib, JSON.stringify(calib));
}

// ── Standby ───────────────────────────────────────────────────────────────────
// Black out every phone between pieces. Carried in the retained state, so
// phones that join or reload while it's on go straight to black.
function toggleStandby() {
  userActed = true;
  claimLeadership(true);
  S.standby = !S.standby;
  publishState();
}

// Highlight the phone whose turn it is, and show progress on the button
function renderCalib() {
  const btn = document.getElementById('calibBtn');
  const i = calib ? Math.floor((localNow() - calib.t0) / calib.gap) : -1;
  const active = calib && i < calib.order.length && localNow() < calib.t0 + calib.order.length * calib.gap;
  const id = active && i >= 0 ? calib.order[i] : null;
  document.querySelectorAll('#rosterBody tr[data-id]').forEach(tr =>
    tr.classList.toggle('pinged', tr.dataset.id === id));
  const txt = !active ? '♪   Calibrate levels'
    : i < 0 ? '♪   Calibrating…' : `♪   Calibrating ${i + 1} / ${calib.order.length}`;
  if (btn.textContent !== txt) btn.textContent = txt;
  if (!active) calib = null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// THE PIECE
// ═══════════════════════════════════════════════════════════════════════════════
const scoreNow = () => (localNow() - S.T0) / 1000;

function selectScore(i) {
  if (i === 'link') return; // the piece already loaded from a link
  if (String(i).startsWith('group:')) return loadGroup(i.slice(6));
  const status = document.getElementById('linkStatus');
  status.textContent = 'A public repo folder with score.json and its sounds.';
  status.classList.remove('bad');
  setScore(SCORES[+i], +i, null, null);
}

// ── The pieces: every folder in ../groups/ with a score.json ──────────────────
// Listed in ../groups/index.json (see pieces.js), examples first.
let PIECES = [];

async function loadGroup(slug, { publish = true } = {}) {
  const status = document.getElementById('linkStatus');
  status.textContent = 'Loading…';
  status.classList.remove('bad');
  try {
    const rel = groupLink(slug);
    const { score } = await loadPiece(rel);
    if (!publish && (sawRetainedState || userActed || otherConductorAlive() || roomHasLivePhones())) return;
    // Keep S.source relative so local simulator tabs fetch from localhost
    // while phones on a tunnel or GitHub Pages fetch from their own origin.
    setScore(score, -1, rel, rel, publish);
    status.textContent = `Loaded “${comp.title}” from groups/${slug}/`;
    if (!publish && booted && isActive() && !sawRetainedState && !hasPublishedState && !roomHasLivePhones() && roster.size > 0) {
      publishState();
      ensureAssigned();
    }
  } catch (e) {
    status.textContent = `groups/${slug}: ${e.message}`;
    status.classList.add('bad');
    refreshUI();
  }
}

// Make `score` the piece: one of scores.js (idx), or one loaded from `link`,
// whose sounds are in the folder `source`
function setScore(score, idx, source, link, publish = true) {
  if (publish) { userActed = true; claimLeadership(true); }
  S.scoreIdx = idx;
  S.score = score;
  S.source = source;
  S.link = link;
  S.muted = [];
  document.getElementById('fromCtrl').value = '0:00'; // a new piece starts from the top
  comp = compileScore(S.score);
  loadDurations(comp.sounds.map(scoreURL));
  if (publish) {
    if (S.playing) { S.playing = false; S.stopAt = localNow() + LEAD_CHANGE; }
    rebalance(false); // re-deal every phone into this score's groups
    publishState();
    publishAssign();
  } else {
    refreshUI();
  }
}

// Load a piece from a link (a student's GitHub repo, usually): its score.json
// goes to every phone, and each phone fetches its sounds from that folder.
let linkBusy = false;
async function loadLink() {
  const input = document.getElementById('linkCtrl'), status = document.getElementById('linkStatus');
  if (linkBusy) return;
  linkBusy = true;
  status.textContent = 'Loading…';
  status.classList.remove('bad');
  try {
    const link = input.value.trim();
    const { base, score } = await loadPiece(link);
    setScore(score, -1, base, link);
    status.textContent = `Loaded “${comp.title}” from ${base}`;
  } catch (e) {
    status.textContent = e.message;
    status.classList.add('bad');
  } finally { linkBusy = false; }
}

function togglePlay() {
  userActed = true;
  claimLeadership(true);
  if (!S.playing) return startScore();
  S.playing = false;
  S.stopAt = localNow() + LEAD_CHANGE;
  publishState();
}

function startScore() {
  userActed = true;
  claimLeadership(true);
  const from = parseTime(document.getElementById('fromCtrl').value || '0') || 0;
  S.epoch = randomId();
  S.playing = true;
  S.overrides = [];
  S.T0 = localNow() + LEAD_START - from * 1000;
  publishState();
  if (hasUnassignedPhones()) ensureAssigned();
}

// Live drift override on top of the score (d = ratio − 1, null = follow score)
let ratioTimer = null, ratioPending = null;
function updateRatio() {
  const v = +document.getElementById('ratioCtrl').value;
  document.getElementById('ratioVal').textContent = v.toFixed(4);
  ratioPending = v;
  if (ratioTimer) return; // throttle: at most one message every 150 ms
  const flush = () => {
    if (ratioPending === null) { ratioTimer = null; return; }
    addOverride(ratioPending - 1);
    ratioPending = null;
    ratioTimer = setTimeout(flush, 150);
  };
  flush();
}

function addOverride(d) {
  if (!S.playing) return;
  userActed = true;
  claimLeadership(true);
  const t = Math.max(0, scoreNow() + LEAD_CHANGE / 1000);
  const list = S.overrides.filter(o => o.t < t);
  const last = list[list.length - 1];
  if (d === null && (!last || last.d === null)) return;
  list.push({ t, d });
  S.overrides = list;
  publishState();
}

function followScore() { addOverride(null); }

const overriding = () => {
  const last = S.overrides[S.overrides.length - 1];
  return !!(last && last.d !== null);
};

// Deal every phone present into groups, in join order: A, B, C, D, A, B, …
function rebalance(publish) {
  if (publish) { userActed = true; claimLeadership(true); }
  const ids = awakeIds();
  A.assign = {};
  ids.forEach((id, i) => { A.assign[id] = slotToAssign(i, comp.groups); });
  A.nextSlot = ids.length;
  if (publish) publishAssign();
}

// A phone's own report of its [group, phone number], if it fits this score
// and no other phone holds that slot
function keepReportedAssign(id, p) {
  const a = p && p.assign;
  if (!Array.isArray(a) || a.length !== 2) return false;
  const gi = comp.groups.indexOf(a[0]), rank = a[1];
  if (gi < 0 || !Number.isInteger(rank) || rank < 1) return false;
  if (Object.values(A.assign).some(x => x && x[0] === a[0] && x[1] === rank)) return false;
  A.assign[id] = [a[0], rank];
  A.nextSlot = Math.max(A.nextSlot, (rank - 1) * comp.groups.length + gi + 1);
  return true;
}

// New phones (and returning phones that lost their slot) get the next slot;
// only publishes lightweight T.assign — NEVER touches T.state!
function ensureAssigned() {
  if (!booted || !isActive()) return;
  let changed = unpublishedKeeps;
  const ids = [...roster.entries()].sort((a, b) => a[1].first - b[1].first).map(e => e[0]);
  // First keep the group each phone says it already has (its heartbeat
  // carries it), so a conductor that lost the assignments (reload, broker
  // dropped the retained message) never reshuffles phones mid-piece.
  for (const id of ids) {
    if (!A.assign[id] && keepReportedAssign(id, roster.get(id))) changed = unpublishedKeeps = true;
  }
  // Without the retained assignments, first hear every phone (they report every
  // 3 s). Nothing is published until then: a partial list would look, to the
  // phones not in it yet, as if they had lost their place.
  if (!sawRetainedAssign && !hasPublishedAssign) {
    const waitMs = listeningSince === null ? DEAL_WAIT : listeningSince + DEAL_WAIT - localNow();
    if (waitMs > 0) {
      if (!dealTimer) dealTimer = setTimeout(() => { dealTimer = null; ensureAssigned(); }, waitMs + 20);
      return;
    }
  }
  for (const id of ids) {
    if (A.assign[id]) continue;
    A.assign[id] = slotToAssign(A.nextSlot++, comp.groups);
    changed = true;
  }
  if (changed && !assignTimer) assignTimer = setTimeout(() => { assignTimer = null; if (isActive()) publishAssign(); }, 300);
}

// ── Durations (one-shots on the timeline; also finds missing sound files) ────
const durCtx = new OfflineAudioContext(1, 1, 44100);
async function loadDurations(urls) {
  urls = urls.filter(u => !(u in durations) && !missing.has(u));
  await Promise.all(urls.map(async u => {
    durations[u] = null; // loading
    try {
      const r = await fetch(u);
      if (!r.ok) throw new Error('HTTP ' + r.status);
      durations[u] = (await durCtx.decodeAudioData(await r.arrayBuffer())).duration;
    } catch (e) { delete durations[u]; missing.add(u); }
  }));
  if (urls.length) refreshUI();
}

// ═══════════════════════════════════════════════════════════════════════════════
// UI
// ═══════════════════════════════════════════════════════════════════════════════
function setNet(txt, ok) {
  netStatusTxt = txt;
  const el = document.getElementById('netTxt');
  el.textContent = ok && otherConductorAlive() ? 'ONLINE · STANDBY' : txt;
  el.title = ok && otherConductorAlive()
    ? 'Another conductor tab is active in this room; this tab is mirroring passively. Click any control to take over.'
    : '';
  el.classList.toggle('ok', ok && !otherConductorAlive());
}

function updateNetLabel() {
  setNet(netStatusTxt, netOnline);
}

function refreshUI() {
  const play = document.getElementById('btnPlay');
  play.textContent = S.playing ? '■   Stop' : '▶   Start';
  play.classList.toggle('on', S.playing);
  const sb = document.getElementById('standbyBtn');
  sb.textContent = S.standby ? '◼   Standby: on' : '◻   Standby: off';
  sb.classList.toggle('on', !!S.standby);

  renderScoreMenu();
  document.getElementById('editLink').href = 'editor.html?' +
    (S.source ? 'link=' + encodeURIComponent(S.link || S.source) : 'score=' + S.scoreIdx);
  document.getElementById('scoreCredit').textContent = creditLine(S.score);
  document.getElementById('scoreErr').textContent = [...comp.errors,
    ...comp.sounds.filter(n => missing.has(scoreURL(n))).map(n => `sound "${n}" not found (${scoreURL(n)})`)].join(' · ');
  document.getElementById('btnFollow').disabled = !overriding();

  const ratioCtrl = document.getElementById('ratioCtrl');
  if (document.activeElement !== ratioCtrl && ratioPending === null) {
    const r = overriding() ? 1 + S.overrides[S.overrides.length - 1].d : 1;
    ratioCtrl.value = r;
    document.getElementById('ratioVal').textContent = overriding() ? r.toFixed(4) : 'score';
  }
  renderStatus();
}

// The menu: the groups' final projects, the examples of scores.js, and the
// piece loaded from a link (if that's the one)
function renderScoreMenu() {
  const sel = document.getElementById('scoreSel');
  const opt = (v, t) => `<option value="${escapeHTML(v)}">${escapeHTML(t)}</option>`;
  const current = PIECES.find(p => S.link === groupLink(p.path));
  const item = p => opt('group:' + p.path, p.example ? p.title : `${p.group || p.path} — ${p.title}`);
  const section = (label, list) => list.length ? `<optgroup label="${label}">${list.map(item).join('')}</optgroup>` : '';
  let html = section('Examples', PIECES.filter(p => p.example)) +
    section('Final projects', PIECES.filter(p => !p.example)) +
    (SCORES.length ? `<optgroup label="Built-in">${SCORES.map((s, i) => opt(String(i), s.title || 'Score ' + (i + 1))).join('')}</optgroup>` : '');
  if (S.source && !current) html += opt('link', `Linked: ${comp.title}`);
  if (sel.dataset.html !== html) sel.innerHTML = sel.dataset.html = html;
  sel.value = current ? 'group:' + current.path : S.source ? 'link' : String(S.scoreIdx);
}

const escapeHTML = s => String(s).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

function renderStatus() {
  let txt;
  if (!S.playing) txt = 'STOPPED';
  else {
    const st = scoreNow();
    txt = st < 0 ? `COUNT-IN ${Math.ceil(-st)}` : st > comp.end ? 'END'
        : `${fmtTime(st)} / ${fmtTime(comp.end)}${overriding() ? ' · OVERRIDE' : ''}`;
  }
  document.getElementById('statusTxt').textContent = txt;
}

// Roster rows in display order: by group, then phone
function rosterRows() {
  const label = id => {
    const a = A.assign[id];
    if (!a) return { txt: '…', color: themeColor('--mid'), sort: 1e9 };
    return { txt: a[0] + a[1], color: groupColor(a[0], comp.groups), sort: comp.groups.indexOf(a[0]) * 1000 + a[1] };
  };
  return [...roster.entries()].map(([id, p]) => ({ id, p, l: label(id) }))
    .sort((a, b) => a.l.sort - b.l.sort || a.p.first - b.p.first);
}

function renderRoster() {
  const now = localNow();
  for (const [id, p] of roster) if (now - p.last > FORGET_MS) roster.delete(id);
  const rows = rosterRows();
  const up = rows.filter(r => awake(r.p)), asleep = rows.length - up.length;

  document.getElementById('countTxt').textContent = up.length + (asleep ? ` · ${asleep} asleep` : '');
  document.getElementById('qrBigCount').textContent = `${up.length} ${up.length === 1 ? 'phone' : 'phones'} joined`;
  document.getElementById('groupCounts').textContent =
    comp.groups.map(g => `${g} ${up.filter(r => A.assign[r.id] && A.assign[r.id][0] === g).length}`).join(' · ');
  document.getElementById('rosterBody').innerHTML = rows.length ? rows.map(({ id, p, l }) => `
    <tr class="${awake(p) ? '' : 'asleep'}" data-id="${id}">
      <td><span class="swatch" style="background:${l.color}"></span>${l.txt}</td>
      <td>${id.slice(0, 4)}</td>
      <td>${p.rtt == null ? '—' : Math.round(p.rtt)}</td>
      <td>${p.jitter == null ? '—' : '±' + p.jitter.toFixed(1)}</td>
      <td>${p.lat == null ? '—' : Math.round(p.lat)}</td>
      <td>${!awake(p) ? `asleep ${fmtAgo(now - p.last)}` : p.ready ? 'ready' : 'loading'}</td>
    </tr>`).join('')
    : '<tr><td colspan="6" class="empty">Waiting for phones… scan the code to join.</td></tr>';
}

const fmtAgo = ms => ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.floor(ms / 60000)} min`;

// ── Timeline (drawn by timeline.js) ───────────────────────────────────────────
function drawTimeline() {
  const from = parseTime(document.getElementById('fromCtrl').value || '0') || 0;
  const playing = S.playing;
  drawScoreTimeline(document.getElementById('timeline'), comp, {
    overrides: S.overrides, now: playing ? scoreNow() : null, head: playing ? scoreNow() : from,
    muted: S.muted || [], duration: n => durations[scoreURL(n)] || null,
  });
}

// The column of group letters (CSS px), same layout as drawTimeline()
function groupAtLetter(ev) {
  const r = document.getElementById('timeline').getBoundingClientRect();
  const x = ev.clientX - r.left, y = ev.clientY - r.top - 16;
  if (x > 28 || y < 0) return null;
  return comp.groups[Math.floor(y / ((r.height - 16) / comp.groups.length))] || null;
}

// Click a group's letter to mute / unmute it (works while playing, too)
function toggleMute(g) {
  userActed = true;
  claimLeadership(true);
  const m = new Set(S.muted || []);
  m.has(g) ? m.delete(g) : m.add(g);
  S.muted = [...m];
  publishState();
}

function timelineClick(ev) {
  const g = groupAtLetter(ev);
  if (g) return toggleMute(g);
  if (S.playing) return;
  const canvas = document.getElementById('timeline');
  const r = canvas.getBoundingClientRect();
  const t = Math.max(0, Math.min(comp.end, Math.round(canvas._x2t(ev.clientX - r.left))));
  document.getElementById('fromCtrl').value = fmtTime(t);
}

function renderLoop() {
  drawTimeline();
  renderStatus();
  renderCalib();
  requestAnimationFrame(renderLoop);
}

function themeChanged() {
  toggleTheme();
  document.getElementById('themeBtn').textContent =
    document.documentElement.dataset.theme === 'dark' ? '◐   Light' : '◐   Dark';
}

// ── Boot ──────────────────────────────────────────────────────────────────────
document.getElementById('roomTxt').textContent = room;
const link = document.getElementById('joinLink');
link.href = link.textContent = performerURL;
if (/^(localhost|127\.|\[::1\])/.test(location.hostname)) {
  link.insertAdjacentHTML('afterend',
    '<p class="hint" style="color:var(--c2);margin-top:0.5rem">Phones can’t open “localhost”. ' +
    'Open this page through a tunnel address instead (see the README).</p>');
}
try {
  const qr = qrcode(0, 'M');
  qr.addData(performerURL);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
  document.getElementById('qr').innerHTML = document.getElementById('qrBig').innerHTML = svg;
} catch (e) { /* QR library unavailable: the link is still there */ }

// Large QR code: a modal <dialog> gives us Esc to close and focus handling
const qrOverlay = document.getElementById('qrOverlay');
document.getElementById('qrBigLink').textContent = performerURL;
document.getElementById('qr').addEventListener('click', ev => {
  if (ev.currentTarget.firstChild) qrOverlay.showModal(); // nothing to enlarge without the library
});
qrOverlay.addEventListener('click', () => qrOverlay.close());

document.getElementById('linkCtrl').addEventListener('keydown', ev => { if (ev.key === 'Enter') loadLink(); });
document.getElementById('timeline').addEventListener('click', timelineClick);
document.getElementById('timeline').addEventListener('mousemove', ev => {
  ev.currentTarget.style.cursor = groupAtLetter(ev) ? 'pointer' : '';
});

document.getElementById('themeBtn').textContent =
  document.documentElement.dataset.theme === 'dark' ? '◐   Light' : '◐   Dark';
refreshUI();
renderRoster();
setInterval(renderRoster, 1000);
loadDurations(comp.sounds.map(scoreURL));
requestAnimationFrame(renderLoop);
// conductor.html?group=<folder> opens that piece (listed or not), in the same
// room. Otherwise the room keeps the piece the broker remembers, or, if it has
// none (a new room), opens on the first piece of the list without overwriting
// an existing room.
const startGroup = params.get('group');
if (startGroup) {
  userActed = true;
  claimLeadership(true);
  loadGroup(startGroup.trim());
  params.delete('group'); // a reload keeps whatever piece is playing by then
  history.replaceState(null, '', `${location.pathname}?${params}`);
}
loadPieceIndex().then(pieces => {
  PIECES = pieces;
  refreshUI();
  if (booted && isActive() && !startGroup && !sawRetainedState && !S.score && !S.source && !roomHasLivePhones() && PIECES.length) {
    loadGroup(PIECES[0].path, { publish: false });
  }
});
