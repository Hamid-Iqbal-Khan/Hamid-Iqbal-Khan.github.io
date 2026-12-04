// InterviewPrep Live: a two-person interview room that runs entirely in the browser.
//
// The interviewer's page owns the room: it creates a PeerJS peer with a random id and shares the link
// ".../live/#join=<id>". The candidate's page connects to it over a WebRTC data channel (PeerJS's free
// public broker only introduces the two browsers; questions, code and events then flow directly between them).
//
// Screen rules (enforced on the candidate's page, reported live to the interviewer):
//   leaving the interview screen (switching tab or app, clicking another window, leaving full screen)
//   gives a warning the first time; the next time the interview ends and the candidate is disconnected.
// The count survives a page reload, and a terminated candidate cannot rejoin the room.

/* global Peer, CodeMirror */

// ---------------------------------------------------------------- helpers
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const app = $('#app');
const now = () => Date.now();
const clock = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const duration = ms => {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : String(m)) + ':' + String(sec).padStart(2, '0');
};
const randomId = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(10));
  return 'ipx-' + [...bytes].map(b => (b % 36).toString(36)).join('');
};
const store = {
  get(k, area = localStorage) { try { return JSON.parse(area.getItem(k) || 'null'); } catch { return null; } },
  set(k, v, area = localStorage) { try { area.setItem(k, JSON.stringify(v)); } catch { /* storage full or blocked */ } },
};
function toast(text, ms = 3800) {
  const root = $('#toast-root');
  root.innerHTML = `<div class="toast">${esc(text)}</div>`;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (root.innerHTML = ''), ms);
}
function modal(html, cls = '') {
  $('#modal-root').innerHTML = `<div class="modal-backdrop"><div class="modal ${cls}" role="alertdialog" aria-modal="true">${html}</div></div>`;
  return $('#modal-root .modal');
}
const closeModal = () => ($('#modal-root').innerHTML = '');
const topbar = (right = '') => `
  <header class="topbar">
    <a class="brand" href="./"><span class="brand-mark">IP</span><span>InterviewPrep <span style="opacity:.7;font-weight:700">Live</span></span></a>
    <span class="spacer"></span>${right}
  </header>`;

// Tiny Markdown renderer for the interviewer's reference answers (headings, code, lists, bold, inline code)
function md(src) {
  const out = [];
  const parts = String(src || '').split(/```(\w*)\n([\s\S]*?)```/g);
  for (let i = 0; i < parts.length; i++) {
    if (i % 3 === 1) continue;
    if (i % 3 === 2) { out.push(`<pre><code>${esc(parts[i])}</code></pre>`); continue; }
    const inline = s => esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>');
    let list = null;
    for (const line of parts[i].split('\n')) {
      const li = /^\s*(?:[-*]|\d+[.)–-]*\d*[.)]?)\s+(.*)$/.exec(line);
      if (li && /^\s*([-*]|\d)/.test(line)) {
        if (!list) { list = []; }
        list.push(`<li>${inline(li[1])}</li>`);
        continue;
      }
      if (list) { out.push(`<ul>${list.join('')}</ul>`); list = null; }
      if (/^#{1,6}\s/.test(line)) out.push(`<h4>${inline(line.replace(/^#+\s*/, ''))}</h4>`);
      else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
    }
    if (list) out.push(`<ul>${list.join('')}</ul>`);
  }
  return out.join('');
}

// PeerJS uses its free public broker by default. ?peerHost=localhost&peerPort=9000 points at a self-hosted one.
function peerOptions() {
  const p = new URLSearchParams(location.search);
  const o = { debug: Number(p.get('peerDebug') || 0) };
  if (p.get('peerHost')) {
    o.host = p.get('peerHost');
    o.port = Number(p.get('peerPort') || 443);
    o.path = p.get('peerPath') || '/';
    o.secure = p.get('peerSecure') !== 'false';
  }
  return o;
}
function requirePeer() {
  if (typeof Peer === 'function') return true;
  app.innerHTML = topbar() + `<div class="center-screen"><div class="card narrow"><h2>Could not load the connection library</h2>
    <p class="muted">Reload the page. If it keeps happening, check that an ad blocker is not blocking this site or peerjs.com.</p></div></div>`;
  return false;
}
const inviteUrl = id => `${location.origin}${location.pathname}${location.search}#join=${id}`;

// ---------------------------------------------------------------- question bank
let bankCache = null;
async function loadBank() {
  if (bankCache) return bankCache;
  try {
    const res = await fetch('./questions.json', { cache: 'force-cache' });
    bankCache = res.ok ? await res.json() : [];
  } catch {
    bankCache = [];
  }
  return bankCache;
}
const JAVA_STARTER = `import java.util.*;

class Solution {
    // Write your solution here


    public static void main(String[] args) {
        // Try it on an example
    }
}
`;
function planItemFromBank(q) {
  const type = q.track === 'coding' ? 'coding' : 'qa';
  const prompt =
    q.track === 'coding'
      ? 'Write a working Java solution. Talk through your approach, its time and space complexity, and edge cases.'
      : q.track === 'design'
        ? 'Walk through requirements, estimates, APIs, data model and an architecture that grows stage by stage. Use the editor for notes or a text diagram.'
        : 'Answer in your own words, as you would to the interviewer. Cover how it works, trade-offs and a real example.';
  return { id: q.id, type, track: q.track, category: q.category, title: q.question, prompt, starter: type === 'coding' ? JAVA_STARTER : '', reference: q.answer, followUps: q.followUps || [] };
}

// ---------------------------------------------------------------- routing
function route() {
  const hash = location.hash.slice(1);
  const [key, value] = hash.split('=');
  if (key === 'host' && value) return hostConsole(value);
  if (key === 'host') return hostSetup();
  if (key === 'join' && value) return candidateRoom(value);
  return landing();
}
window.addEventListener('hashchange', () => location.reload());

// ---------------------------------------------------------------- landing
function landing() {
  app.innerHTML =
    topbar(`<a class="pill dark" href="../">← Practice app</a>`) +
    `<main class="page narrow">
      <div class="eyebrow">Live interview room</div>
      <h1>Interview candidates live, with screen-switch protection.</h1>
      <p class="lead">Share one link. Push Q&amp;A, coding and system design questions, watch the candidate type in real time, and know the moment they leave the screen.</p>
      <div class="grid2">
        <a class="card role-card" href="#host"><div class="icon">🧑‍💼</div><h2>I'm the interviewer</h2>
          <p class="muted">Build a question plan from 213 questions or your own, create the room and share the link.</p>
          <span class="btn primary">Create an interview room →</span></a>
        <div class="card role-card" style="cursor:default"><div class="icon">👩‍💻</div><h2>I'm the candidate</h2>
          <p class="muted">Open the link your interviewer sent you, or paste it here.</p>
          <div class="row"><input id="join-link" class="input" style="margin:0;flex:1" placeholder="Paste invite link" aria-label="Invite link" />
          <button id="join-go" class="btn primary">Join</button></div></div>
      </div>
      <div class="card" style="margin-top:16px">
        <h2>How the screen rules work</h2>
        <ol class="rules muted">
          <li>The candidate enters <b>full screen</b> to start. The interviewer sees focus, full-screen and paste status live.</li>
          <li>Leaving the screen (another tab or app, clicking outside the window, or leaving full screen) shows a <b>warning</b> the first time.</li>
          <li>The <b>second time</b>, the interview ends automatically and the candidate is disconnected. Reloading the page doesn't reset the count.</li>
          <li>Pasting into the editor is blocked and reported. Every event is time-stamped in the interviewer's report.</li>
        </ol>
        <p class="faint">Browsers can detect leaving the screen, not a second device. Keep the camera on in your video call as well.</p>
      </div>
    </main>`;
  $('#join-go').onclick = () => {
    const v = $('#join-link').value.trim();
    const id = /#join=([\w-]+)/.exec(v)?.[1] || (/^ipx-[\w]+$/.test(v) ? v : null);
    if (!id) return toast('That does not look like an invite link.');
    location.hash = '#join=' + id;
  };
}

// ---------------------------------------------------------------- interviewer: setup
async function hostSetup() {
  const draft = store.get('ipx:draft') || { title: 'Java Backend Interview', candidate: '', warnings: 1, fullscreen: true, blockPaste: true, plan: [] };
  const save = () => store.set('ipx:draft', draft);
  app.innerHTML =
    topbar(`<a class="pill dark" href="./">Live home</a>`) +
    `<main class="page">
      <div class="eyebrow">Step 1 of 2 · Set up the interview</div>
      <h1>Plan your interview</h1>
      <p class="lead">Pick questions from the bank or write your own, set the screen rules, then create the room.</p>
      <div class="grid2">
        <div class="stack">
          <div class="card stack">
            <h2>Details and rules</h2>
            <label class="field">Interview title<input id="f-title" class="input" value="${esc(draft.title)}" /></label>
            <label class="field">Candidate name (optional)<input id="f-cand" class="input" value="${esc(draft.candidate)}" placeholder="e.g. Priya Sharma" /></label>
            <label class="field">When the candidate leaves the screen
              <select id="f-warn" class="input">
                <option value="1">Warn the first time, end the interview the second time</option>
                <option value="0">End the interview the first time</option>
                <option value="2">Warn twice, end the interview the third time</option>
              </select></label>
            <label class="check"><input id="f-fs" type="checkbox" ${draft.fullscreen ? 'checked' : ''}/> <span><b>Require full screen.</b> Leaving full screen counts as leaving the screen.</span></label>
            <label class="check"><input id="f-paste" type="checkbox" ${draft.blockPaste ? 'checked' : ''}/> <span><b>Block pasting</b> into the editor (attempts are reported).</span></label>
          </div>
          <div class="card">
            <div class="row" style="justify-content:space-between"><h2 style="margin:0">Interview plan</h2><span id="plan-count" class="pill neutral"></span></div>
            <div id="plan" style="margin-top:12px"></div>
            <button id="create" class="btn primary big" style="width:100%;margin-top:14px">Create room and get the link →</button>
          </div>
        </div>
        <div class="stack">
          <div class="card">
            <h2>Question bank</h2>
            <div class="row"><div class="seg" id="bank-track">
              <button data-t="all" class="on">All</button><button data-t="concepts">Concepts</button><button data-t="coding">Coding</button><button data-t="design">System design</button></div></div>
            <input id="bank-search" class="input" placeholder="Search, e.g. kafka, two pointers, cache" aria-label="Search the question bank" />
            <div id="bank" class="bank-list"><p class="faint" style="padding:12px">Loading questions…</p></div>
          </div>
          <div class="card stack">
            <h2>Add your own question</h2>
            <div class="seg" id="c-type"><button data-t="qa" class="on">Q&amp;A</button><button data-t="coding">Coding</button></div>
            <label class="field">Question<input id="c-title" class="input" placeholder="e.g. Reverse a linked list in place" /></label>
            <label class="field">Details for the candidate<textarea id="c-prompt" class="input" placeholder="Constraints, examples, what you expect"></textarea></label>
            <button id="c-add" class="btn">+ Add to plan</button>
          </div>
        </div>
      </div>
    </main>`;
  $('#f-warn').value = String(draft.warnings);
  const bind = (id, key, get = e => e.target.value) => ($(id).oninput = $(id).onchange = e => { draft[key] = get(e); save(); });
  bind('#f-title', 'title');
  bind('#f-cand', 'candidate');
  bind('#f-warn', 'warnings', e => Number(e.target.value));
  bind('#f-fs', 'fullscreen', e => e.target.checked);
  bind('#f-paste', 'blockPaste', e => e.target.checked);

  const renderPlan = () => {
    $('#plan-count').textContent = `${draft.plan.length} question${draft.plan.length === 1 ? '' : 's'}`;
    $('#create').disabled = draft.plan.length === 0;
    $('#plan').innerHTML = draft.plan.length
      ? draft.plan.map((p, i) => `<div class="plan-item"><span class="n">${i + 1}</span>
          <span class="q"><span class="tag ${p.type === 'coding' ? 'coding' : p.track === 'design' ? 'design' : ''}">${p.type === 'coding' ? 'CODING' : p.track === 'design' ? 'DESIGN' : 'Q&A'}</span>${esc(p.title)}</span>
          <button class="btn small ghost" data-up="${i}" title="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button class="btn small ghost" data-rm="${i}" title="Remove">✕</button></div>`).join('')
      : `<p class="muted">No questions yet. Add some from the bank or write your own.</p>`;
    $$('[data-rm]').forEach(b => (b.onclick = () => { draft.plan.splice(Number(b.dataset.rm), 1); save(); renderPlan(); renderBank(); }));
    $$('[data-up]').forEach(b => (b.onclick = () => { const i = Number(b.dataset.up); [draft.plan[i - 1], draft.plan[i]] = [draft.plan[i], draft.plan[i - 1]]; save(); renderPlan(); }));
  };

  let track = 'all';
  const bank = await loadBank();
  const renderBank = () => {
    const words = $('#bank-search').value.toLowerCase().split(/\s+/).filter(Boolean);
    const items = bank
      .filter(q => track === 'all' || q.track === track)
      .filter(q => words.every(w => (q.question + ' ' + q.category).toLowerCase().includes(w)))
      .slice(0, 120);
    const inPlan = new Set(draft.plan.map(p => p.id));
    $('#bank').innerHTML = items.length
      ? items.map(q => `<div class="bank-item"><span class="q"><span class="tag ${q.track === 'coding' ? 'coding' : q.track === 'design' ? 'design' : ''}">${esc(q.category)}</span>${esc(q.question)}</span>
          <button class="btn small ${inPlan.has(q.id) ? '' : 'primary'}" data-add="${esc(q.id)}" ${inPlan.has(q.id) ? 'disabled' : ''}>${inPlan.has(q.id) ? 'Added' : '+ Add'}</button></div>`).join('')
      : `<p class="faint" style="padding:12px">${bank.length ? 'No matches.' : 'The question bank could not be loaded; add your own questions.'}</p>`;
    $$('[data-add]').forEach(b => (b.onclick = () => { draft.plan.push(planItemFromBank(bank.find(q => q.id === b.dataset.add))); save(); renderPlan(); renderBank(); }));
  };
  $('#bank-search').oninput = renderBank;
  $$('#bank-track button').forEach(b => (b.onclick = () => { track = b.dataset.t; $$('#bank-track button').forEach(x => x.classList.toggle('on', x === b)); renderBank(); }));

  let ctype = 'qa';
  $$('#c-type button').forEach(b => (b.onclick = () => { ctype = b.dataset.t; $$('#c-type button').forEach(x => x.classList.toggle('on', x === b)); }));
  $('#c-add').onclick = () => {
    const title = $('#c-title').value.trim();
    if (!title) return toast('Write the question first.');
    draft.plan.push({ id: 'custom-' + now(), type: ctype, track: ctype === 'coding' ? 'coding' : 'concepts', category: 'Custom', title, prompt: $('#c-prompt').value.trim() || (ctype === 'coding' ? 'Write a working Java solution and explain its complexity.' : 'Answer in your own words.'), starter: ctype === 'coding' ? JAVA_STARTER : '', reference: '', followUps: [] });
    $('#c-title').value = $('#c-prompt').value = '';
    save();
    renderPlan();
  };
  $('#create').onclick = () => {
    const id = randomId();
    store.set('ipx:host:' + id, {
      id, title: draft.title || 'Interview', candidateName: draft.candidate, createdAt: now(),
      rules: { warnings: draft.warnings, fullscreen: draft.fullscreen, blockPaste: draft.blockPaste },
      plan: draft.plan, current: -1, answers: {}, scores: {}, notes: {}, done: {}, events: [],
      violations: 0, status: 'waiting', candidateKey: null, startedAt: null, endedAt: null, endReason: null,
    });
    location.hash = '#host=' + id;
  };
  renderPlan();
  renderBank();
}

// ---------------------------------------------------------------- interviewer: live console
function hostConsole(id) {
  const key = 'ipx:host:' + id;
  const s = store.get(key);
  if (!s) {
    app.innerHTML = topbar() + `<div class="center-screen"><div class="card narrow"><h2>Room not found on this device</h2>
      <p class="muted">Interview rooms are kept in the browser that created them. Open the room from that browser, or create a new one.</p>
      <a class="btn primary" href="#host">Create a room</a></div></div>`;
    return;
  }
  if (!requirePeer()) return;
  let conn = null;
  let peer = null;
  let live = { visible: true, focused: true, fullscreen: null, typing: 0 };
  let viewer = null;
  const save = () => store.set(key, s);
  const log = (text, level = '') => {
    s.events.push({ at: now(), text, level });
    save();
    renderLog();
  };
  const send = msg => conn?.open && conn.send(msg);
  const questionMsg = i => {
    const q = s.plan[i];
    return { t: 'question', index: i, total: s.plan.length, q: { title: q.title, type: q.type, prompt: q.prompt, starter: q.starter }, answer: s.answers[i] ?? null };
  };
  const ended = () => s.status === 'ended' || s.status === 'terminated';

  app.innerHTML =
    topbar(`<span id="h-status" class="pill dark"></span><span id="h-timer" class="pill dark mono">0:00</span>
      <button id="h-end" class="btn small danger">End interview</button>`) +
    `<main class="workspace">
      <section class="stack">
        <div class="panel">
          <div class="eyebrow">Invite the candidate</div>
          <h3>${esc(s.title)}</h3>
          <div class="invite"><code class="mono" id="h-link">${esc(inviteUrl(id))}</code><button id="h-copy" class="btn small primary">Copy</button></div>
          <p class="faint">Send this link in your chat or email. Keep this tab open during the interview; the room lives in it.</p>
        </div>
        <div class="panel">
          <div class="row" style="justify-content:space-between"><h3 style="margin:0">Question plan</h3><button id="h-next" class="btn small primary">Send next →</button></div>
          <div id="h-plan" style="margin-top:10px"></div>
        </div>
      </section>
      <section class="stack">
        <div class="panel">
          <div class="row" style="justify-content:space-between"><div class="eyebrow" id="h-qlabel" style="margin:0">No question sent yet</div><span id="h-typing" class="faint"></span></div>
          <div class="question-title" id="h-qtitle">Send the first question from your plan when the candidate has joined.</div>
          <div class="live-editor" id="h-editor"></div>
          <div id="h-grade" class="row hidden" style="margin-top:12px">
            <b>Score</b><span class="stars" id="h-stars"></span>
            <input id="h-note" class="input" style="margin:0;flex:1;min-width:200px" placeholder="Private notes on this answer" />
          </div>
          <details class="answer-ref hidden" id="h-ref"><summary>Reference answer and follow-ups (only you can see this)</summary><div class="md" id="h-refbody"></div></details>
        </div>
      </section>
      <section class="stack">
        <div class="panel">
          <div class="eyebrow">Screen integrity · live</div>
          <div id="h-banner"></div>
          <div class="integrity" style="margin-top:10px">
            <div class="stat"><div class="v" id="h-warn"></div><div class="l">Screen switches</div></div>
            <div class="stat"><div class="v" id="h-paste">0</div><div class="l">Paste attempts</div></div>
            <div class="stat"><div class="v" id="h-focus">–</div><div class="l">On the interview screen</div></div>
            <div class="stat"><div class="v" id="h-fs">–</div><div class="l">Full screen</div></div>
          </div>
          <h3 style="margin-top:14px">Timeline</h3>
          <div class="log" id="h-log"></div>
        </div>
        <div class="panel stack">
          <h3>Message the candidate</h3>
          <div class="row"><input id="h-msg" class="input" style="margin:0;flex:1" placeholder="e.g. Consider the empty-array case" /><button id="h-send" class="btn">Send</button></div>
          <button id="h-report" class="btn" style="width:100%">⬇ Download interview report</button>
        </div>
      </section>
    </main>`;

  viewer = CodeMirror($('#h-editor'), { value: '', mode: 'text/x-java', theme: 'material-darker', readOnly: true, lineNumbers: true, lineWrapping: true });

  const pastes = () => s.events.filter(e => /paste/i.test(e.text)).length;
  function renderStatus() {
    const st = { waiting: ['Waiting for candidate', 'dark'], lobby: ['Candidate in lobby', 'warn'], live: [conn?.open ? 'Live' : 'Candidate offline', conn?.open ? 'ok' : 'warn'], ended: ['Ended', 'neutral'], terminated: ['Terminated', 'bad'] }[s.status];
    $('#h-status').className = 'pill ' + st[1];
    $('#h-status').innerHTML = `<span class="dot ${s.status === 'live' && conn?.open ? 'live' : ''}"></span>${esc(s.candidateName ? s.candidateName + ' · ' : '')}${st[0]}`;
    const W = s.rules.warnings;
    $('#h-warn').textContent = `${s.violations} / ${W + 1}`;
    $('#h-warn').style.color = s.violations > W ? 'var(--danger)' : s.violations ? 'var(--warning)' : '';
    $('#h-paste').textContent = String(pastes());
    $('#h-focus').textContent = s.status !== 'live' || !conn?.open ? '–' : live.visible && live.focused ? '✓ Yes' : '✗ Away';
    $('#h-focus').style.color = s.status === 'live' && conn?.open ? (live.visible && live.focused ? 'var(--success)' : 'var(--danger)') : '';
    $('#h-fs').textContent = !s.rules.fullscreen ? 'Not required' : live.fullscreen === null || !conn?.open ? '–' : live.fullscreen ? '✓ On' : '✗ Off';
    const banner =
      s.status === 'terminated'
        ? `<div class="banner bad">⛔ Interview ended automatically: ${esc(s.endReason || 'the candidate left the screen too many times')}.</div>`
        : s.status === 'ended'
          ? `<div class="banner info">Interview ended${s.endReason ? ': ' + esc(s.endReason) : ''}. Download the report below.</div>`
          : s.violations > 0
            ? `<div class="banner warn">⚠️ The candidate was warned for leaving the screen. ${W + 1 - s.violations === 1 ? 'One more time ends the interview.' : ''}</div>`
            : s.status === 'waiting'
              ? `<div class="banner info">Waiting for the candidate to open the link.</div>`
              : `<div class="banner ok">✓ No screen switches so far.</div>`;
    $('#h-banner').innerHTML = banner;
    $('#h-end').disabled = ended();
    $('#h-next').disabled = ended() || s.current >= s.plan.length - 1;
  }
  function renderPlan() {
    $('#h-plan').innerHTML = s.plan
      .map((p, i) => `<div class="plan-item ${i === s.current ? 'current' : ''} ${s.done[i] ? 'done' : ''}">
        <span class="n">${s.done[i] ? '✓' : i + 1}</span><span class="q">${esc(p.title)}</span>
        ${s.scores[i] ? `<span class="faint">${'★'.repeat(s.scores[i])}</span>` : ''}
        <button class="btn small ${i === s.current ? '' : 'ghost'}" data-send="${i}" ${ended() ? 'disabled' : ''}>${i === s.current ? 'View' : 'Send'}</button></div>`)
      .join('');
    $$('[data-send]').forEach(b => (b.onclick = () => sendQuestion(Number(b.dataset.send))));
  }
  function renderQuestion() {
    const i = s.current;
    if (i < 0) return;
    const q = s.plan[i];
    $('#h-qlabel').textContent = `Question ${i + 1} of ${s.plan.length} · ${q.type === 'coding' ? 'Coding' : q.track === 'design' ? 'System design' : 'Q&A'}${s.done[i] ? ' · candidate marked done' : ''}`;
    $('#h-qtitle').textContent = q.title;
    viewer.setOption('mode', q.type === 'coding' ? 'text/x-java' : 'text/plain');
    const text = s.answers[i] ?? (q.type === 'coding' ? q.starter : '');
    if (viewer.getValue() !== text) viewer.setValue(text || '');
    $('#h-grade').classList.remove('hidden');
    $('#h-stars').innerHTML = [1, 2, 3, 4, 5].map(n => `<button data-star="${n}" class="${(s.scores[i] || 0) >= n ? 'on' : ''}" aria-label="${n} stars">★</button>`).join('');
    $$('[data-star]').forEach(b => (b.onclick = () => { s.scores[i] = Number(b.dataset.star); save(); renderQuestion(); renderPlan(); }));
    $('#h-note').value = s.notes[i] || '';
    $('#h-note').oninput = e => { s.notes[i] = e.target.value; save(); };
    const ref = q.reference || '';
    const fups = (q.followUps || []).map(f => `<h4>Follow-up: ${esc(f.question)}</h4>${md(f.answer)}`).join('');
    $('#h-ref').classList.toggle('hidden', !ref && !fups);
    $('#h-refbody').innerHTML = md(ref) + fups;
  }
  function renderLog() {
    $('#h-log').innerHTML = [...s.events].reverse().map(e => `<div class="log-item ${e.level}"><time>${clock(e.at)}</time><span>${esc(e.text)}</span></div>`).join('') || '<p class="faint">Nothing yet.</p>';
    renderStatus();
  }
  function sendQuestion(i) {
    if (ended()) return;
    if (i !== s.current) {
      s.current = i;
      save();
      log(`Sent question ${i + 1}: ${s.plan[i].title}`);
    }
    send(questionMsg(i));
    renderPlan();
    renderQuestion();
    renderStatus();
  }
  function endInterview(reason) {
    if (ended()) return;
    s.status = 'ended';
    s.endedAt = now();
    s.endReason = reason;
    save();
    send({ t: 'end', reason });
    log('Interviewer ended the interview');
    renderPlan();
  }

  function onConnection(c) {
    c.on('data', msg => handle(c, msg));
    c.on('close', () => {
      if (c !== conn) return;
      conn = null;
      if (s.status === 'live') log('Candidate disconnected (closed or lost the page)', 'warn');
      renderStatus();
    });
  }
  function handle(c, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'knock') {
      // A different person must not take over a room that already has a candidate
      if (s.candidateKey && msg.key !== s.candidateKey && s.status !== 'waiting') {
        c.send({ t: 'reject', reason: 'This interview room already has a candidate.' });
        setTimeout(() => c.close(), 300);
        return;
      }
      if (ended() && msg.key === s.candidateKey) return c.send({ t: 'end', reason: s.status === 'terminated' ? 'terminated' : s.endReason || 'ended', terminated: s.status === 'terminated' });
      c.send({ t: 'lobby', title: s.title, name: s.candidateName || '', rules: s.rules });
      if (s.status === 'waiting') { s.status = 'lobby'; save(); log('Candidate opened the link'); }
      return;
    }
    if (msg.t === 'hello') {
      if (s.candidateKey && msg.key !== s.candidateKey && s.status !== 'waiting' && s.status !== 'lobby') return c.send({ t: 'reject', reason: 'This interview room already has a candidate.' });
      if (ended()) return c.send({ t: 'end', reason: s.endReason || 'ended', terminated: s.status === 'terminated' });
      const rejoin = s.candidateKey === msg.key && s.startedAt;
      if (conn && conn !== c) conn.close();
      conn = c;
      s.candidateKey = msg.key;
      s.candidateName = msg.name || s.candidateName;
      s.status = 'live';
      s.startedAt ||= now();
      s.violations = Math.max(s.violations, msg.violations || 0);
      save();
      log(rejoin ? `${s.candidateName} reconnected` : `${s.candidateName} joined and started the interview`, 'good');
      c.send({ t: 'welcome', violations: s.violations, rules: s.rules });
      if (s.current >= 0) c.send(questionMsg(s.current));
      renderStatus();
      return;
    }
    if (c !== conn) return;
    switch (msg.t) {
      case 'answer':
        if (typeof msg.text !== 'string' || msg.index !== s.current) return;
        s.answers[msg.index] = msg.text.slice(0, 200_000);
        save();
        if (viewer.getValue() !== msg.text) {
          const scroll = viewer.getScrollInfo();
          viewer.setValue(msg.text);
          viewer.scrollTo(scroll.left, scroll.top);
          if (msg.cursor) viewer.setCursor(msg.cursor);
        }
        $('#h-typing').textContent = `✎ typing… ${msg.text.length} chars`;
        clearTimeout(live.typing);
        live.typing = setTimeout(() => ($('#h-typing').textContent = `${msg.text.length} chars`), 1500);
        break;
      case 'status':
        live = { ...live, visible: !!msg.visible, focused: !!msg.focused, fullscreen: msg.fullscreen };
        renderStatus();
        break;
      case 'event':
        log(String(msg.text).slice(0, 300), msg.level === 'bad' ? 'bad' : msg.level === 'warn' ? 'warn' : '');
        break;
      case 'violation': {
        s.violations = Math.max(s.violations, Number(msg.count) || 0);
        const W = s.rules.warnings;
        log(`Left the screen (${s.violations} of ${W + 1}): ${msg.reason}${msg.final ? '. Interview ended automatically.' : '. Candidate was warned.'}`, msg.final ? 'bad' : 'warn');
        if (msg.final) {
          s.status = 'terminated';
          s.endedAt = now();
          s.endReason = `left the screen ${s.violations} times (last: ${msg.reason})`;
          save();
          renderPlan();
        }
        renderStatus();
        break;
      }
      case 'done':
        s.done[msg.index] = true;
        save();
        log(`Candidate marked question ${msg.index + 1} as done`, 'good');
        renderPlan();
        renderQuestion();
        break;
      case 'reply':
        log(`Candidate: ${String(msg.text).slice(0, 300)}`);
        toast(`Candidate: ${String(msg.text).slice(0, 140)}`);
        break;
    }
  }

  function connectPeer(attempt = 0) {
    peer = new Peer(id, peerOptions());
    peer.on('open', () => renderStatus());
    peer.on('connection', onConnection);
    peer.on('error', err => {
      if (err.type === 'unavailable-id' && attempt < 10) {
        // After a reload the broker may still hold this id for a few seconds
        peer.destroy();
        setTimeout(() => connectPeer(attempt + 1), 3000);
      } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
        toast('Connection to the broker was lost; reconnecting…');
      } else if (err.type !== 'peer-unavailable') {
        toast('Connection error: ' + err.type);
      }
    });
    peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => peer.reconnect(), 2000); });
  }

  $('#h-copy').onclick = async () => {
    try { await navigator.clipboard.writeText(inviteUrl(id)); toast('Invite link copied'); } catch { toast('Select the link and copy it'); }
  };
  $('#h-next').onclick = () => sendQuestion(Math.min(s.plan.length - 1, s.current + 1));
  $('#h-send').onclick = () => {
    const text = $('#h-msg').value.trim();
    if (!text) return;
    if (!conn?.open) return toast('The candidate is not connected.');
    send({ t: 'message', text });
    log(`You: ${text}`);
    $('#h-msg').value = '';
  };
  $('#h-msg').onkeydown = e => e.key === 'Enter' && $('#h-send').click();
  $('#h-end').onclick = () => {
    const m = modal(`<div class="big-icon">🏁</div><h2>End the interview?</h2><p>The candidate's editor locks and they see that the interview is over.</p>
      <div class="row" style="justify-content:center"><button class="btn" id="m-no">Cancel</button><button class="btn danger" id="m-yes">End interview</button></div>`);
    $('#m-no', m).onclick = closeModal;
    $('#m-yes', m).onclick = () => { closeModal(); endInterview('ended by the interviewer'); };
  };
  $('#h-report').onclick = () => downloadReport(s);
  setInterval(() => ($('#h-timer').textContent = s.startedAt ? duration((s.endedAt || now()) - s.startedAt) : '0:00'), 1000);
  window.addEventListener('beforeunload', e => { if (s.status === 'live') { e.preventDefault(); e.returnValue = ''; } });

  renderPlan();
  renderQuestion();
  renderLog();
  connectPeer();
}

function downloadReport(s) {
  const W = s.rules.warnings;
  const lines = [
    `# ${s.title}`,
    '',
    `- **Candidate:** ${s.candidateName || 'not given'}`,
    `- **Date:** ${new Date(s.startedAt || s.createdAt).toLocaleString()}`,
    `- **Duration:** ${s.startedAt ? duration((s.endedAt || now()) - s.startedAt) : 'not started'}`,
    `- **Outcome:** ${s.status === 'terminated' ? `ended automatically, ${s.endReason}` : s.status === 'ended' ? 'completed' : s.status}`,
    `- **Screen switches:** ${s.violations} (limit ${W + 1}); paste attempts: ${s.events.filter(e => /paste/i.test(e.text)).length}`,
    `- **Average score:** ${(() => { const v = Object.values(s.scores); return v.length ? (v.reduce((a, b) => a + b, 0) / v.length).toFixed(1) + ' / 5' : 'not scored'; })()}`,
    '',
    '## Questions',
  ];
  s.plan.forEach((q, i) => {
    lines.push('', `### ${i + 1}. ${q.title}`, '', `Type: ${q.type === 'coding' ? 'Coding' : 'Q&A'}${s.scores[i] ? ` · Score: ${'★'.repeat(s.scores[i])}${'☆'.repeat(5 - s.scores[i])}` : ''}`);
    if (s.notes[i]) lines.push('', `Notes: ${s.notes[i]}`);
    lines.push('', s.answers[i] ? '```' + (q.type === 'coding' ? 'java' : '') + '\n' + s.answers[i].trimEnd() + '\n```' : '_No answer._');
  });
  lines.push('', '## Timeline', '', ...s.events.map(e => `- ${clock(e.at)}: ${e.text}`));
  const blob = new Blob([lines.join('\n')], { type: 'text/markdown' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${(s.candidateName || 'candidate').replace(/\W+/g, '-')}-interview-report.md`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------------------------------------------------------------- candidate
function candidateRoom(roomId) {
  if (!requirePeer()) return;
  const key = 'ipx:cand:' + roomId;
  // sessionStorage survives reloads of this tab, so reloading does not reset the warnings
  const me = store.get(key, sessionStorage) || store.get(key) || { key: randomId(), name: '', violations: 0, terminated: false, ended: false, started: false, answers: {} };
  const save = () => { store.set(key, me, sessionStorage); store.set(key, { ...me, answers: {} }); };
  save();
  let peer = null;
  let conn = null;
  let rules = { warnings: 1, fullscreen: true, blockPaste: true };
  let title = 'Interview';
  let current = null;
  let editor = null;
  let armed = false;
  let lastViolation = 0;
  let wasFullscreen = false;
  let sendTimer = 0;
  let resumed = false;
  const messages = [];
  const send = msg => conn?.open && conn.send(msg);
  const fsSupported = !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen);
  const isFullscreen = () => !!(document.fullscreenElement || document.webkitFullscreenElement);
  const enterFullscreen = async () => {
    if (!rules.fullscreen || !fsSupported) return;
    try {
      await (document.documentElement.requestFullscreen?.() ?? document.documentElement.webkitRequestFullscreen?.());
    } catch { /* the browser refused; the guards still watch focus and tab switches */ }
  };
  const exitFullscreen = () => { try { if (isFullscreen()) (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch { /* ignore */ } };

  const screen = (icon, heading, body, cls = '') => {
    app.innerHTML = topbar(`<span class="pill dark">${esc(title)}</span>`) + `<div class="center-screen"><div class="card narrow ${cls}" style="text-align:center">
      <div style="font-size:48px">${icon}</div><h1 style="font-size:26px">${heading}</h1><p class="muted">${body}</p></div></div>`;
  };
  const showTerminated = reason => screen('⛔', 'Your interview has ended', `You left the interview screen more times than allowed${reason ? ` (last time: ${esc(reason)})` : ''}. The interviewer has been notified. Please contact them if you think this is a mistake.`);
  const showEnded = () => screen('🏁', 'The interview is over', 'Thank you for your time. The interviewer will be in touch about next steps. You can close this tab.');

  if (me.terminated) return showTerminated(me.terminatedReason);
  if (me.ended) return showEnded();
  screen('🔌', 'Connecting to your interviewer…', 'This takes a few seconds. Keep this tab open.');

  function connect() {
    peer = new Peer(peerOptions());
    peer.on('open', () => openConn());
    peer.on('error', err => {
      if (err.type === 'peer-unavailable') {
        if (!me.started) screen('🕓', 'The interview room is not open yet', 'Your interviewer has not opened the room, or the link is wrong. This page keeps trying every few seconds.');
        setTimeout(openConn, 4000);
      } else if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') {
        setStatusPill('Reconnecting…', 'warn');
      }
    });
    peer.on('disconnected', () => { if (!peer.destroyed) setTimeout(() => peer.reconnect(), 2000); });
  }
  function openConn() {
    if (me.terminated || me.ended) return;
    const c = peer.connect(roomId, { reliable: true });
    c.on('open', () => {
      conn = c;
      setStatusPill('Connected', 'ok');
      c.send({ t: 'knock', key: me.key });
      if (me.started) {
        c.send({ t: 'hello', key: me.key, name: me.name, violations: me.violations });
        if (resumed) { c.send({ t: 'event', text: 'Candidate reloaded the page', level: 'warn' }); resumed = false; }
      }
    });
    c.on('data', handle);
    c.on('close', () => {
      if (c !== conn) return;
      conn = null;
      if (me.terminated || me.ended) return;
      setStatusPill('Reconnecting…', 'warn');
      setTimeout(openConn, 3000);
    });
  }
  function setStatusPill(text, cls) {
    const el = $('#c-conn');
    if (el) { el.className = 'pill ' + cls; el.innerHTML = `<span class="dot ${cls === 'ok' ? 'live' : ''}"></span>${esc(text)}`; }
  }

  function handle(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'reject':
        conn?.close();
        peer?.destroy();
        return screen('🚫', 'You cannot join this room', esc(msg.reason || 'The room is not available.'));
      case 'lobby':
        rules = msg.rules || rules;
        title = msg.title || title;
        if (!me.started) lobby(msg.name);
        return;
      case 'welcome':
        rules = msg.rules || rules;
        me.violations = Math.max(me.violations, msg.violations || 0);
        save();
        renderIntegrity();
        return;
      case 'question':
        current = msg;
        renderQuestion();
        return;
      case 'message':
        messages.push({ at: now(), text: String(msg.text).slice(0, 500) });
        renderMessages();
        toast(`Interviewer: ${String(msg.text).slice(0, 160)}`, 6000);
        return;
      case 'end':
        if (msg.terminated) { me.terminated = true; save(); disarm(); return showTerminated(me.terminatedReason); }
        me.ended = true;
        save();
        disarm();
        closeModal();
        exitFullscreen();
        return showEnded();
    }
  }

  function lobby(suggestedName) {
    const W = rules.warnings;
    app.innerHTML = topbar(`<span id="c-conn" class="pill ok"><span class="dot live"></span>Connected</span>`) + `
      <main class="page narrow">
        <div class="eyebrow">You're invited</div>
        <h1>${esc(title)}</h1>
        <p class="lead">Your interviewer will send the questions here. You answer in the editor, and they see your answer as you type.</p>
        <div class="card stack">
          <label class="field">Your full name<input id="c-name" class="input" value="${esc(me.name || suggestedName || '')}" placeholder="Your name" autocomplete="name" /></label>
          <div class="banner warn">Screen rules for this interview</div>
          <ul class="rules">
            ${rules.fullscreen && fsSupported ? '<li>The interview runs in <b>full screen</b>. Leaving full screen counts as leaving the screen.</li>' : ''}
            <li>Do not switch to another tab, window or app, and do not click outside this window.</li>
            <li>${W === 0 ? '<b>Leaving the screen once ends the interview immediately.</b>' : `You get <b>${W === 1 ? 'one warning' : W + ' warnings'}</b>. Leaving the screen again after that <b>ends the interview</b> and disconnects you.`}</li>
            ${rules.blockPaste ? '<li>Pasting into the editor is disabled. Type your answers.</li>' : ''}
            <li>Reloading the page does not reset your warnings. Everything is reported to the interviewer.</li>
          </ul>
          <label class="check"><input id="c-agree" type="checkbox" /> <span>I understand the rules and I'm ready to start.</span></label>
          <button id="c-start" class="btn primary big" disabled>${rules.fullscreen && fsSupported ? 'Enter full screen and start' : 'Start the interview'}</button>
        </div>
      </main>`;
    const check = () => ($('#c-start').disabled = !$('#c-agree').checked || !$('#c-name').value.trim());
    $('#c-agree').onchange = check;
    $('#c-name').oninput = check;
    check();
    $('#c-start').onclick = async () => {
      me.name = $('#c-name').value.trim().slice(0, 80);
      me.started = true;
      save();
      await enterFullscreen();
      send({ t: 'hello', key: me.key, name: me.name, violations: me.violations });
      workspace();
    };
  }

  function workspace() {
    app.innerHTML =
      topbar(`<span class="pill dark">${esc(title)}</span><span id="c-integrity" class="pill"></span><span id="c-conn" class="pill ok"><span class="dot live"></span>Connected</span>`) +
      `<main class="candidate-ws">
        <section class="panel scroll">
          <div class="eyebrow" id="c-qlabel">Waiting</div>
          <div class="question-title" id="c-qtitle">Your interviewer will send the first question in a moment.</div>
          <div class="prompt" id="c-prompt"></div>
          <div id="c-msgs" style="margin-top:18px"></div>
          <div style="margin-top:16px" class="row"><input id="c-reply" class="input" style="margin:0;flex:1" placeholder="Message your interviewer" /><button id="c-replybtn" class="btn small">Send</button></div>
        </section>
        <section class="panel editor-wrap">
          <div class="editor-head"><b id="c-edlabel">Your answer</b><span class="spacer"></span><span class="faint" id="c-count"></span>
            <button id="c-done" class="btn small primary" disabled>I'm done with this question</button></div>
          <div id="c-editor" style="flex:1;display:flex;flex-direction:column;min-height:0"></div>
        </section>
      </main>`;
    editor = CodeMirror($('#c-editor'), {
      value: '', mode: 'text/plain', theme: 'material-darker', lineNumbers: true, lineWrapping: true, indentUnit: 4,
      autoCloseBrackets: true, matchBrackets: true, readOnly: 'nocursor', placeholder: 'Waiting for a question…',
      extraKeys: { Tab: cm => cm.replaceSelection('    ') },
    });
    editor.getWrapperElement().style.flex = '1';
    editor.on('beforeChange', (cm, change) => {
      if (change.origin === 'paste' || change.origin === 'drop') {
        const n = change.text.join('\n').length;
        if (rules.blockPaste) {
          change.cancel();
          toast('Pasting is disabled in this interview.');
          send({ t: 'event', text: `Tried to paste ${n} characters (blocked)`, level: 'warn' });
        } else {
          send({ t: 'event', text: `Pasted ${n} characters`, level: 'warn' });
        }
      }
    });
    editor.on('changes', () => {
      if (!current) return;
      const text = editor.getValue();
      me.answers[current.index] = text;
      $('#c-count').textContent = `${text.length} chars`;
      clearTimeout(sendTimer);
      sendTimer = setTimeout(() => {
        save();
        const { line, ch } = editor.getCursor(); // plain numbers: CodeMirror's Pos class cannot be serialized
        send({ t: 'answer', index: current.index, text, cursor: { line, ch } });
      }, 250);
    });
    $('#c-done').onclick = () => {
      if (!current) return;
      send({ t: 'answer', index: current.index, text: editor.getValue() });
      send({ t: 'done', index: current.index });
      toast('Marked as done. Your interviewer will send the next question.');
    };
    $('#c-replybtn').onclick = () => {
      const text = $('#c-reply').value.trim();
      if (!text) return;
      send({ t: 'reply', text });
      messages.push({ at: now(), text, mine: true });
      renderMessages();
      $('#c-reply').value = '';
    };
    $('#c-reply').onkeydown = e => e.key === 'Enter' && $('#c-replybtn').click();
    renderIntegrity();
    if (current) renderQuestion();
    arm();
  }

  function renderQuestion() {
    if (!editor) return;
    const q = current.q;
    $('#c-qlabel').textContent = `Question ${current.index + 1} of ${current.total} · ${q.type === 'coding' ? 'Coding' : 'Answer in writing'}`;
    $('#c-qtitle').textContent = q.title;
    $('#c-prompt').textContent = q.prompt || '';
    $('#c-edlabel').textContent = q.type === 'coding' ? 'Your code (Java)' : 'Your answer';
    $('#c-done').disabled = false;
    editor.setOption('mode', q.type === 'coding' ? 'text/x-java' : 'text/plain');
    editor.setOption('readOnly', false);
    const text = me.answers[current.index] ?? current.answer ?? (q.type === 'coding' ? q.starter : '');
    editor.setValue(text || '');
    editor.focus();
    editor.setCursor(editor.lineCount(), 0);
    toast(`New question: ${q.title.slice(0, 90)}`);
  }
  function renderMessages() {
    const el = $('#c-msgs');
    if (!el) return;
    el.innerHTML = messages.length
      ? `<h3>Messages</h3>` + messages.map(m => `<div class="banner ${m.mine ? 'ok' : 'info'}" style="margin-top:6px;font-weight:600">${m.mine ? 'You' : 'Interviewer'}: ${esc(m.text)}</div>`).join('')
      : '';
  }
  function renderIntegrity() {
    const el = $('#c-integrity');
    if (!el) return;
    const W = rules.warnings;
    const left = W - me.violations;
    el.className = 'pill ' + (me.violations === 0 ? 'ok' : left >= 0 ? 'warn' : 'bad');
    el.textContent = me.violations === 0 ? '🛡 Stay on this screen' : `⚠️ Warning ${me.violations} of ${W}`;
  }

  // ---- screen guards
  const status = () => send({ t: 'status', visible: document.visibilityState === 'visible', focused: document.hasFocus(), fullscreen: rules.fullscreen ? isFullscreen() : null });
  function violation(reason) {
    status();
    if (!armed || me.terminated || me.ended) return;
    const t = now();
    if (t - lastViolation < 2000) return; // blur + hidden + fullscreen exit from one switch count once
    lastViolation = t;
    me.violations += 1;
    save();
    const W = rules.warnings;
    const final = me.violations > W;
    send({ t: 'violation', count: me.violations, reason, final });
    renderIntegrity();
    if (final) return terminate(reason);
    const left = W - me.violations;
    const m = modal(`<div class="big-icon">⚠️</div><h2>Warning ${me.violations} of ${W}</h2>
      <p><b>${esc(reason)}.</b><br/>Leaving the interview screen is not allowed. ${left === 0 ? '<b>If you leave again, your interview ends immediately and you will be disconnected.</b>' : `You have ${left} warning${left === 1 ? '' : 's'} left.`}</p>
      <button class="btn primary big" id="m-back">${rules.fullscreen && fsSupported ? 'Return to full screen and continue' : 'Continue the interview'}</button>`, 'warn');
    $('#m-back', m).onclick = async () => { closeModal(); await enterFullscreen(); editor?.focus(); status(); };
  }
  function terminate(reason) {
    me.terminated = true;
    me.terminatedReason = reason;
    save();
    disarm();
    send({ t: 'event', text: 'Interview ended automatically on the candidate\'s screen', level: 'bad' });
    closeModal();
    exitFullscreen();
    showTerminated(reason);
    setTimeout(() => { conn?.close(); peer?.destroy(); }, 800);
  }
  const onVisibility = () => (document.visibilityState === 'hidden' ? violation('You switched to another tab or minimized the browser') : status());
  const onBlur = () => setTimeout(() => {
    if (document.visibilityState === 'visible' && !document.hasFocus()) violation('You clicked outside the interview window or switched to another app');
  }, 300);
  const onFocus = () => status();
  const onFullscreen = () => {
    const fs = isFullscreen();
    if (wasFullscreen && !fs && rules.fullscreen) violation('You left full screen');
    wasFullscreen = fs;
    status();
  };
  const block = e => e.preventDefault();
  const onCopy = () => send({ t: 'event', text: 'Copied text from the interview page', level: '' });
  const onUnload = e => { if (armed) { e.preventDefault(); e.returnValue = ''; } };
  function arm() {
    if (armed) return;
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('fullscreenchange', onFullscreen);
    document.addEventListener('webkitfullscreenchange', onFullscreen);
    document.addEventListener('contextmenu', block);
    document.addEventListener('copy', onCopy);
    window.addEventListener('beforeunload', onUnload);
    // Give the browser a moment to finish entering full screen before the rules apply
    setTimeout(() => {
      armed = true;
      wasFullscreen = isFullscreen();
      if (rules.fullscreen && fsSupported && !wasFullscreen) send({ t: 'event', text: 'Candidate is not in full screen (the browser refused or the candidate cancelled)', level: 'warn' });
      status();
    }, 1200);
  }
  function disarm() {
    armed = false;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('fullscreenchange', onFullscreen);
    document.removeEventListener('webkitfullscreenchange', onFullscreen);
    document.removeEventListener('contextmenu', block);
    document.removeEventListener('copy', onCopy);
    window.removeEventListener('beforeunload', onUnload);
  }

  // Resuming after a reload: go straight back into the workspace; the rules apply again immediately
  if (me.started) {
    resumed = true;
    workspace();
  }
  connect();
}

route();
