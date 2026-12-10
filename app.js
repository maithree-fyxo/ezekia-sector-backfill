/* Ezekia Sector Backfill — static browser app (no build step).
 * Companies: Claude researches Primary Sector / Subsector / Relationship Type -> review -> sync custom fields.
 * People: tags derived by rule from employer / assignment client company -> review -> bulk tag sync.
 */
'use strict';

// ---------- tiny helpers ----------
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const norm = (s) => String(s ?? '').toLowerCase().replace(/[‐-―−-]/g, '-').replace(/\s+/g, ' ').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PAGE_SIZE = 100;

function log(msg) {
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  const el = $('log');
  el.textContent = line + '\n' + el.textContent.slice(0, 200000);
  console.log(line);
}

// ---------- IndexedDB key-value store ----------
const DB = {
  db: null,
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('ezekia-backfill', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  get(k) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('kv').objectStore('kv').get(k);
      t.onsuccess = () => res(t.result); t.onerror = () => rej(t.error);
    });
  },
  set(k, v) {
    return new Promise((res, rej) => {
      const t = this.db.transaction('kv', 'readwrite').objectStore('kv').put(v, k);
      t.onsuccess = () => res(); t.onerror = () => rej(t.error);
    });
  },
  clear() {
    return new Promise((res) => { const t = this.db.transaction('kv', 'readwrite').objectStore('kv').clear(); t.onsuccess = () => res(); });
  },
};

// ---------- state ----------
const S = {
  schema: null,      // {companyFields:[{id,label,options[]}], personTags:[{id,text}]}
  companies: {},     // id -> company item
  people: {},        // id -> person item
  projectCompany: {},// projectId -> companyId
  usage: { input: 0, output: 0, searches: 0 },
  coPage: 0, ppPage: 0,
  stopResearch: false, busy: false,
};
let saveTimer = null;
function saveSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    await DB.set('companies', S.companies);
    await DB.set('people', S.people);
    await DB.set('projectCompany', S.projectCompany);
    await DB.set('schema', S.schema);
    await DB.set('usage', S.usage);
    await DB.set('config', readConfig());
  }, 400);
}

// ---------- config ----------
const CONFIG_IDS = ['ezBase', 'proxyUrl', 'model', 'webSearch', 'concurrency', 'mapSector', 'mapSubsector', 'mapRel',
  'relInvestor', 'relPortfolio', 'personRelTags', 'invSectorTag', 'invSubTag', 'coIncludeOrphans', 'rememberKeys'];
function readConfig() {
  const c = {};
  for (const id of CONFIG_IDS) { const el = $(id); c[id] = el.type === 'checkbox' ? el.checked : el.value; }
  return c;
}
function applyConfig(c) {
  if (!c) return;
  for (const id of CONFIG_IDS) {
    if (!(id in c)) continue;
    const el = $(id);
    if (el.type === 'checkbox') el.checked = !!c[id];
    else if (el.tagName === 'SELECT' && ![...el.options].some((o) => o.value === String(c[id]))) {
      const o = document.createElement('option'); o.value = o.textContent = c[id]; el.appendChild(o); el.value = c[id];
    } else el.value = c[id];
  }
}
function keys() { return { ez: $('ezToken').value.trim(), an: $('anKey').value.trim() }; }
function persistKeys() {
  try {
    if ($('rememberKeys').checked) localStorage.setItem('ezb-keys', JSON.stringify(keys()));
    else localStorage.removeItem('ezb-keys');
  } catch (_) { /* storage unavailable */ }
}

// ---------- modal ----------
function confirmBox(html) {
  return new Promise((res) => {
    $('modalBody').innerHTML = html; $('modal').classList.remove('hidden');
    const done = (v) => { $('modal').classList.add('hidden'); $('modalOk').onclick = $('modalCancel').onclick = null; res(v); };
    $('modalOk').onclick = () => done(true); $('modalCancel').onclick = () => done(false);
  });
}

// ---------- HTTP with retry ----------
async function fetchRetry(url, opts, label, tries = 5) {
  let delay = 1500;
  for (let i = 0; i < tries; i++) {
    let r;
    try { r = await fetch(url, opts); }
    catch (e) {
      if (i === tries - 1) throw new Error(`${label}: network/CORS error (${e.message}). If this is Ezekia, set a Proxy URL in Setup → Advanced.`);
      await sleep(delay); delay *= 2; continue;
    }
    if (r.status === 429 || r.status >= 500) {
      if (i === tries - 1) throw new Error(`${label}: HTTP ${r.status}`);
      const ra = parseFloat(r.headers.get('retry-after'));
      await sleep(Number.isFinite(ra) ? ra * 1000 : delay); delay *= 2; continue;
    }
    return r;
  }
}

// ---------- Ezekia client ----------
function ezBase() { return ($('proxyUrl').value.trim() || $('ezBase').value.trim()).replace(/\/+$/, ''); }
async function ez(method, path, body) {
  const r = await fetchRetry(ezBase() + path, {
    method,
    headers: { Authorization: 'Bearer ' + keys().ez, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  }, `Ezekia ${method} ${path.split('?')[0]}`);
  const text = await r.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch (_) { /* not json */ }
  if (!r.ok) {
    const err = new Error(`Ezekia ${method} ${path.split('?')[0]} → HTTP ${r.status}: ${(json && (json.message || json.error)) || text.slice(0, 200)}`);
    err.status = r.status; throw err;
  }
  return json;
}
const listOf = (j) => (Array.isArray(j) ? j : (j && Array.isArray(j.data) ? j.data : []));
const metaOf = (j) => (j && (Array.isArray(j.meta) ? j.meta[0] : j.meta)) || {};

async function ezAll(path, onPage) {
  const out = [];
  for (let page = 1; page < 10000; page++) {
    const sep = path.includes('?') ? '&' : '?';
    const j = await ez('GET', `${path}${sep}count=${PAGE_SIZE}&page=${page}`);
    const rows = listOf(j); out.push(...rows);
    const m = metaOf(j);
    onPage && onPage(out.length, m.total || null);
    if (!rows.length || (m.lastPage && page >= m.lastPage) || (!m.lastPage && rows.length < PAGE_SIZE)) break;
  }
  return out;
}

// custom field dropdown options: tolerate several shapes of labelData
function parseOptions(field) {
  let d = field.labelData ?? field.options ?? field.values;
  if (typeof d === 'string') { try { d = JSON.parse(d); } catch (_) { d = d.split(/\r?\n|,/); } }
  if (d && !Array.isArray(d)) d = d.options || d.values || d.choices || d.items || Object.values(d);
  if (!Array.isArray(d)) return [];
  return d.map((o) => (typeof o === 'string' ? o : (o && (o.label ?? o.value ?? o.text ?? o.name)) || ''))
    .map((s) => String(s).trim()).filter(Boolean);
}
const cvText = (v) => (Array.isArray(v) ? v.join(', ') : v == null ? '' : String(v)).trim();

// ---------- Claude client ----------
async function claude(body) {
  const r = await fetchRetry('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': keys().an, 'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true', 'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  }, 'Claude');
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Claude HTTP ${r.status}: ${j.error?.message || ''}`);
  S.usage.input += j.usage?.input_tokens || 0;
  S.usage.output += j.usage?.output_tokens || 0;
  S.usage.searches += j.usage?.server_tool_use?.web_search_requests || 0;
  renderUsage();
  return j;
}
async function loadModels() {
  const sel = $('model'); const prev = sel.value;
  try {
    const r = await fetch('https://api.anthropic.com/v1/models?limit=100', {
      headers: { 'x-api-key': keys().an, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error?.message || r.status);
    sel.innerHTML = j.data.map((m) => `<option value="${esc(m.id)}">${esc(m.display_name || m.id)}</option>`).join('');
    const sonnet = j.data.find((m) => /sonnet/i.test(m.id));
    sel.value = [...sel.options].some((o) => o.value === prev) ? prev : (sonnet ? sonnet.id : j.data[0]?.id);
    return true;
  } catch (e) {
    log('Could not list Claude models: ' + e.message);
    if (!sel.options.length) sel.innerHTML = '<option value="claude-sonnet-4-5">claude-sonnet-4-5</option>';
    return false;
  }
}

// ---------- mapping ----------
function fieldById(id) { return (S.schema?.companyFields || []).find((f) => String(f.id) === String(id)); }
function opts(which) { return fieldById($(which).value)?.options || []; }
function relTagNames() { return $('personRelTags').value.split(',').map((s) => s.trim()).filter(Boolean); }
function tagByText(text) { return (S.schema?.personTags || []).find((t) => norm(t.text) === norm(text)); }

function fillSelect(sel, items, current, blank = '— none —') {
  sel.innerHTML = `<option value="">${blank}</option>` + items.map((i) => `<option value="${esc(i.value)}">${esc(i.label)}</option>`).join('');
  if (current != null && items.some((i) => String(i.value) === String(current))) sel.value = current;
}
function renderMapping(autodetect) {
  const fields = S.schema?.companyFields || [];
  const items = fields.map((f) => ({ value: f.id, label: `${f.label} (${f.options.length} options)` }));
  const find = (fn) => fields.find(fn)?.id;
  const guess = {
    mapRel: find((f) => /relationship/i.test(f.label)),
    mapSubsector: find((f) => /sub[\s-]?sector/i.test(f.label)),
    mapSector: find((f) => /sector/i.test(f.label) && !/sub[\s-]?sector/i.test(f.label)),
  };
  for (const id of ['mapSector', 'mapSubsector', 'mapRel']) {
    const cur = $(id).value; fillSelect($(id), items, autodetect && !cur ? guess[id] : cur || guess[id]);
  }
  renderRelValues();
}
function renderRelValues() {
  const o = opts('mapRel').map((v) => ({ value: v, label: v }));
  const g = (re) => o.find((x) => re.test(x.value))?.value;
  fillSelect($('relInvestor'), o, $('relInvestor').value || g(/investor|fund|private equity/i));
  fillSelect($('relPortfolio'), o, $('relPortfolio').value || g(/portfolio/i));
  const tags = S.schema?.personTags || [];
  const missing = [...relTagNames(), $('invSectorTag').value, $('invSubTag').value].filter((n) => n && !tagByText(n));
  const sectorTagsMissing = [...opts('mapSector'), ...opts('mapSubsector')].filter((n) => !tagByText(n));
  $('mappingSummary').className = 'status' + (missing.length || sectorTagsMissing.length ? ' err' : ' ok');
  $('mappingSummary').textContent = !S.schema ? '' :
    `${tags.length} person tags found in Ezekia.` +
    (missing.length ? `\nNot found as person tags: ${missing.join(', ')}` : '') +
    (sectorTagsMissing.length ? `\nSector/subsector values with no matching person tag (people needing them will be flagged): ${sectorTagsMissing.slice(0, 12).join(', ')}${sectorTagsMissing.length > 12 ? '…' : ''}` : '') +
    (!missing.length && !sectorTagsMissing.length ? '\nEvery sector value has a matching person tag.' : '');
}

// ---------- connect ----------
async function connect() {
  const st = $('connectStatus'); st.className = 'status'; st.textContent = 'Connecting…';
  persistKeys();
  try {
    if (!keys().ez) throw new Error('Add the Ezekia API token.');
    const fieldsJ = await ez('GET', '/custom-fields/companies/');
    const companyFields = listOf(fieldsJ).map((f) => ({ id: f.id, label: f.label || f.name || `Field ${f.id}`, type: f.labelType, options: parseOptions(f) }));
    const tagsJ = await ez('GET', '/statuses/person');
    const personTags = listOf(tagsJ).map((t) => ({ id: t.id, text: t.text || t.name || '' }));
    S.schema = { companyFields, personTags };
    renderMapping(true);
    let msg = `Ezekia OK: ${companyFields.length} company custom fields, ${personTags.length} person tags.`;
    if (keys().an) msg += (await loadModels()) ? '\nClaude OK.' : '\nClaude key could not list models; check it.';
    else msg += '\nAdd a Claude key before researching.';
    st.className = 'status ok'; st.textContent = msg;
    $('btnLoad').disabled = false; saveSoon();
  } catch (e) {
    st.className = 'status err'; st.textContent = e.message; log(e.message);
  }
}

// ---------- load records ----------
function setBar(id, done, total) { $(id).style.width = total ? Math.min(100, (100 * done) / total) + '%' : '0'; }

async function loadRecords() {
  if (!S.schema) return;
  const st = $('loadStatus'); st.className = 'status';
  const fSec = $('mapSector').value, fSub = $('mapSubsector').value, fRel = $('mapRel').value;
  if (!fSec || !fSub || !fRel) { st.className = 'status err'; st.textContent = 'Map all three company fields first.'; return; }
  $('btnLoad').disabled = true;
  try {
    st.textContent = 'Loading companies…';
    const cos = await ezAll('/v4/companies?fields[]=manager.customValues&fields[]=relationships.projects&counts[]=relationships.contacts',
      (n, t) => { st.textContent = `Loading companies… ${n}${t ? ' / ' + t : ''}`; setBar('loadBar', n, t); });
    S.projectCompany = {};
    const prevCo = S.companies; const nextCo = {};
    for (const c of cos) {
      const cvs = c.manager?.customValues || c.customValues || [];
      const val = (fid) => cvText(cvs.find((v) => String(v.field?.id ?? v.fieldId) === String(fid))?.value);
      const projects = (c.relationships?.projects || []).map((p) => p.id);
      projects.forEach((pid) => { S.projectCompany[pid] = c.id; });
      const old = prevCo[c.id];
      nextCo[c.id] = {
        id: c.id, name: c.name || c.label || '',
        links: (c.links || []).map((l) => l.url || l.link || l.value).filter(Boolean).slice(0, 5),
        description: (c.description || '').slice(0, 600),
        industries: (c.industries || []).map((i) => i.name || i.value || i).filter((x) => typeof x === 'string'),
        contacts: c.counts?.relationships?.contacts ?? c.counts?.['relationships.contacts'] ?? c.relationships?.contacts?.length ?? 0,
        projects: projects.length, linkedPeople: 0,
        current: { sector: val(fSec), subsector: val(fSub), rel: val(fRel) },
        proposal: old?.proposal || null, final: old?.final || null,
        status: old?.status || 'pending', error: old?.error || '',
      };
    }
    S.companies = nextCo;

    st.textContent = 'Loading people…';
    const ppl = await ezAll('/v4/people?fields[]=manager.tags&fields[]=profile.positions&fields[]=relationships.assignmentsAsCandidate',
      (n, t) => { st.textContent = `Loading people… ${n}${t ? ' / ' + t : ''}`; setBar('loadBar', n, t); });
    const prevPp = S.people; const nextPp = {};
    for (const p of ppl) {
      const positions = p.profile?.positions || p.positions || [];
      const current = positions.filter((x) => x.company?.id && (x.primary || x.tense === true || !x.endDate));
      const primary = positions.find((x) => x.primary && x.company?.id) || current[0] || null;
      const assignments = (p.relationships?.assignmentsAsCandidate || []).map((a) => ({ id: a.id, company: a.company || '' }));
      const old = prevPp[p.id];
      nextPp[p.id] = {
        id: p.id, name: p.fullName || p.name || `${p.firstName || ''} ${p.lastName || ''}`.trim(),
        tags: (p.manager?.tags || p.tags || []).map((t) => ({ id: t.id, text: t.text || t.name || '' })),
        employerId: primary?.company?.id || null, employerName: primary?.company?.name || '',
        assignments,
        proposal: old?.proposal || null, status: old?.status || '', error: old?.error || '',
      };
      for (const x of current) if (S.companies[x.company.id]) S.companies[x.company.id].linkedPeople++;
    }
    S.people = nextPp;
    buildPeople();
    st.className = 'status ok';
    st.textContent = `Loaded ${cos.length} companies and ${ppl.length} people. ${companyQueue().length} companies need coding; ${Object.values(S.people).filter((p) => p.status && p.status !== 'done').length} people need tags.`;
    log(st.textContent);
    saveSoon(); renderAll();
  } catch (e) {
    st.className = 'status err'; st.textContent = e.message; log(e.message);
  } finally { $('btnLoad').disabled = false; }
}

// ---------- companies ----------
const needs = (c) => ({ sector: !c.current.sector, subsector: !c.current.subsector, rel: !c.current.rel });
const needsAny = (c) => { const n = needs(c); return n.sector || n.subsector || n.rel; };
const attached = (c) => c.contacts > 0 || c.projects > 0 || c.linkedPeople > 0;
function companyQueue() {
  const orphans = $('coIncludeOrphans').checked;
  return Object.values(S.companies)
    .filter((c) => needsAny(c) || c.status === 'synced')
    .filter((c) => orphans || attached(c))
    .sort((a, b) => (b.projects - a.projects) || ((b.contacts + b.linkedPeople) - (a.contacts + a.linkedPeople)) || a.name.localeCompare(b.name));
}
function effective(c) {
  if (!c) return { sector: '', subsector: '', rel: '' };
  const f = (c.status === 'approved' || c.status === 'synced') && c.final ? c.final : {};
  return { sector: c.current.sector || f.sector || '', subsector: c.current.subsector || f.subsector || '', rel: c.current.rel || f.rel || '' };
}

function researchPrompt(c) {
  const n = needs(c);
  const rel = opts('mapRel');
  return `You are coding a company record in an executive-search CRM (Ezekia) for a UK-based executive search firm that works with private-equity investors and their portfolio companies.

Company: ${c.name}
Ezekia ID: ${c.id}
Links: ${c.links.join(' | ') || 'none'}
Industry (Ezekia native): ${c.industries.join(', ') || 'none'}
Description: ${c.description || 'none'}
Already set: Primary Sector = "${c.current.sector || ''}", Subsector = "${c.current.subsector || ''}", Relationship Type = "${c.current.rel || ''}"

Fill ONLY these missing fields: ${[n.sector && 'primarySector', n.subsector && 'subsector', n.rel && 'relationshipType'].filter(Boolean).join(', ')}.

Allowed Primary Sector values (use exactly one, verbatim):
${opts('mapSector').map((v) => '- ' + v).join('\n')}

Allowed Subsector values (use exactly one, verbatim; it must sit under the chosen Primary Sector — subsector prefixes are sector codes):
${opts('mapSubsector').map((v) => '- ' + v).join('\n')}

Allowed Relationship Type values (use exactly one, verbatim):
${rel.map((v) => '- ' + v).join('\n')}
Guidance: "${$('relInvestor').value}" = the company is itself an investor (private equity / VC / investment firm or fund). "${$('relPortfolio').value}" = the company is currently owned or backed by a private-equity or VC investor. Otherwise use the value meaning a private or other company, if one exists.

Rules:
- Identify the right company first (use the links if given). If you cannot identify it with reasonable confidence, return empty strings and confidence "low".
- Only use the allowed values above. If the right value is not clear, return "" for that field rather than guessing. Never invent a catch-all value.
- Keep the rationale to one short sentence. Include up to 3 source URLs you relied on.

Reply with ONLY this JSON object and nothing else:
{"primarySector":"","subsector":"","relationshipType":"","confidence":"high|medium|low","rationale":"","sources":[]}`;
}

function pickAllowed(v, allowed) {
  if (!v) return '';
  const hit = allowed.find((a) => norm(a) === norm(v));
  return hit || '';
}

async function researchOne(c) {
  const messages = [{ role: 'user', content: researchPrompt(c) }];
  const body = { model: $('model').value || 'claude-sonnet-4-5', max_tokens: 1500, messages };
  if ($('webSearch').checked) body.tools = [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }];
  let j;
  for (let turn = 0; turn < 4; turn++) {
    j = await claude(body);
    if (j.stop_reason !== 'pause_turn') break;
    messages.push({ role: 'assistant', content: j.content });
  }
  const text = (j.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  const m = text.match(/\{[\s\S]*\}/g);
  if (!m) throw new Error('No JSON in Claude reply');
  let out = null;
  for (let i = m.length - 1; i >= 0 && !out; i--) { try { out = JSON.parse(m[i]); } catch (_) { /* try previous */ } }
  if (!out) throw new Error('Could not parse Claude JSON');
  const n = needs(c);
  const prop = {
    sector: n.sector ? pickAllowed(out.primarySector, opts('mapSector')) : '',
    subsector: n.subsector ? pickAllowed(out.subsector, opts('mapSubsector')) : '',
    rel: n.rel ? pickAllowed(out.relationshipType, opts('mapRel')) : '',
    confidence: ['high', 'medium', 'low'].includes(out.confidence) ? out.confidence : 'low',
    rationale: String(out.rationale || '').slice(0, 400),
    sources: (Array.isArray(out.sources) ? out.sources : []).filter((u) => /^https?:\/\//.test(u)).slice(0, 3),
    rejectedValues: [n.sector && out.primarySector && !pickAllowed(out.primarySector, opts('mapSector')) ? out.primarySector : null,
      n.subsector && out.subsector && !pickAllowed(out.subsector, opts('mapSubsector')) ? out.subsector : null,
      n.rel && out.relationshipType && !pickAllowed(out.relationshipType, opts('mapRel')) ? out.relationshipType : null].filter(Boolean),
  };
  return prop;
}

async function runResearch() {
  if (S.busy) return;
  if (!keys().an) { await confirmBox('<p>Add your Claude API key in Setup first.</p>'); return; }
  const todo = companyQueue().filter((c) => c.status === 'pending' || c.status === 'error');
  if (!todo.length) { await confirmBox('<p>No pending companies to research.</p>'); return; }
  const ok = await confirmBox(`<h3>Research ${todo.length} companies?</h3><p>Claude (${esc($('model').value)})${$('webSearch').checked ? ' with web search (up to 3 searches each)' : ''} will propose values. Nothing is written to Ezekia until you approve and sync.</p><p class="hint">You can stop at any time; progress is saved.</p>`);
  if (!ok) return;
  S.busy = true; S.stopResearch = false;
  $('btnResearch').disabled = true; $('btnStopResearch').disabled = false;
  let done = 0; const total = todo.length; const conc = Math.max(1, Math.min(8, +$('concurrency').value || 3));
  const queue = [...todo];
  const worker = async () => {
    while (queue.length && !S.stopResearch) {
      const c = queue.shift();
      c.status = 'researching'; renderCompanies();
      try {
        const p = await researchOne(c);
        c.proposal = p; c.final = { sector: p.sector, subsector: p.subsector, rel: p.rel };
        c.status = 'proposed'; c.error = p.rejectedValues.length ? `Claude suggested values not in the dropdown: ${p.rejectedValues.join(', ')}` : '';
      } catch (e) { c.status = 'error'; c.error = e.message; log(`Research failed for ${c.name} (${c.id}): ${e.message}`); }
      done++; setBar('coBar', done, total); renderCompanies(); saveSoon();
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  todo.forEach((c) => { if (c.status === 'researching') c.status = 'pending'; });
  S.busy = false; $('btnResearch').disabled = false; $('btnStopResearch').disabled = true;
  log(`Research finished: ${done}/${total}${S.stopResearch ? ' (stopped)' : ''}.`);
  renderCompanies(); saveSoon();
}

function filteredCompanies() {
  const q = norm($('coSearch').value), st = $('coFilter').value, cf = $('coConf').value;
  return companyQueue().filter((c) => (!q || norm(c.name).includes(q) || String(c.id) === q)
    && (!st || c.status === st) && (!cf || c.proposal?.confidence === cf));
}

function selectHtml(kind, c, allowed, field) {
  const need = needs(c)[field];
  if (!need) return `<span class="cur">${esc(c.current[field])}</span>`;
  const v = c.final?.[field] || '';
  const locked = c.status === 'synced' || c.status === 'researching';
  return `<select data-co="${c.id}" data-f="${field}" ${locked ? 'disabled' : ''}><option value="">—</option>${allowed.map((a) => `<option ${a === v ? 'selected' : ''}>${esc(a)}</option>`).join('')}</select>`;
}

function renderCompanies() {
  const all = companyQueue();
  const count = (s) => all.filter((c) => c.status === s).length;
  $('coStats').innerHTML = [['in queue', all.length], ['pending', count('pending')], ['proposed', count('proposed')], ['approved', count('approved')], ['synced', count('synced')], ['error', count('error')]]
    .map(([k, v]) => `<span class="chip">${k} <b>${v}</b></span>`).join('');
  const rows = filteredCompanies();
  const pages = Math.max(1, Math.ceil(rows.length / 100)); S.coPage = Math.min(S.coPage, pages - 1);
  const slice = rows.slice(S.coPage * 100, S.coPage * 100 + 100);
  const sec = opts('mapSector'), sub = opts('mapSubsector'), rel = opts('mapRel');
  $('coTable').innerHTML = `<thead><tr><th>Company</th><th>People / projects</th><th>Primary Sector</th><th>Subsector</th><th>Relationship Type</th><th>Claude</th><th>Status</th><th></th></tr></thead><tbody>` +
    slice.map((c) => `<tr>
      <td><b>${esc(c.name)}</b><div class="cur">#${c.id}${c.links[0] ? ` · <a href="${esc(c.links[0])}" target="_blank" rel="noopener">link</a>` : ''}</div></td>
      <td>${Math.max(c.contacts || 0, c.linkedPeople || 0)} / ${c.projects}</td>
      <td>${selectHtml('s', c, sec, 'sector')}</td>
      <td>${selectHtml('s', c, sub, 'subsector')}</td>
      <td>${selectHtml('s', c, rel, 'rel')}</td>
      <td><div class="why">${c.proposal ? `<span class="conf-${c.proposal.confidence}">● ${c.proposal.confidence}</span> ${esc(c.proposal.rationale)} ${c.proposal.sources.map((u, i) => `<a href="${esc(u)}" target="_blank" rel="noopener">[${i + 1}]</a>`).join(' ')}` : ''}${c.error ? `<div class="conf-low">${esc(c.error)}</div>` : ''}</div></td>
      <td><span class="badge b-${c.status}">${c.status}</span></td>
      <td>${c.status === 'synced' ? '' : `<button data-act="approve" data-co="${c.id}">✓</button> <button data-act="reject" data-co="${c.id}">✕</button>${c.status !== 'pending' ? ` <button data-act="redo" data-co="${c.id}" title="Research again">↻</button>` : ''}`}</td>
    </tr>`).join('') + '</tbody>';
  $('coPager').innerHTML = pager(rows.length, S.coPage, pages, 'co');
}
function pager(n, page, pages, key) {
  return `${n} rows · page ${page + 1} of ${pages} <button data-pg="${key}" data-d="-1" ${page === 0 ? 'disabled' : ''}>‹</button><button data-pg="${key}" data-d="1" ${page >= pages - 1 ? 'disabled' : ''}>›</button>`;
}

function approveCompanies(list) {
  let n = 0;
  for (const c of list) {
    if (c.status === 'synced' || !c.final) continue;
    if (!c.final.sector && !c.final.subsector && !c.final.rel) continue;
    c.status = 'approved'; n++;
  }
  log(`Approved ${n} companies.`); buildPeople(); renderAll(); saveSoon();
}

async function syncCompanies() {
  if (S.busy) return;
  const list = Object.values(S.companies).filter((c) => c.status === 'approved');
  if (!list.length) { await confirmBox('<p>No approved companies to sync.</p>'); return; }
  const writes = list.reduce((n, c) => n + ['sector', 'subsector', 'rel'].filter((f) => needs(c)[f] && c.final[f]).length, 0);
  if (!(await confirmBox(`<h3>Write to Ezekia?</h3><p>${list.length} companies, ${writes} field values. Only empty fields are filled; existing values are never overwritten.</p>`))) return;
  S.busy = true; $('btnSyncCo').disabled = true;
  const fid = { sector: $('mapSector').value, subsector: $('mapSubsector').value, rel: $('mapRel').value };
  let done = 0, ok = 0;
  const queue = [...list];
  const worker = async () => {
    while (queue.length) {
      const c = queue.shift();
      try {
        for (const f of ['sector', 'subsector', 'rel']) {
          if (!needs(c)[f] || !c.final[f]) continue;
          try {
            await ez('PUT', `/companies/${c.id}/additional-info`, { fieldId: +fid[f], value: c.final[f] });
          } catch (e) {
            if (e.status !== 400 && e.status !== 422) throw e;
            // alternative body shape accepted by some Ezekia versions
            await ez('PUT', `/companies/${c.id}/additional-info`, { modelId: c.id, customValues: [{ fieldId: +fid[f], value: c.final[f] }] });
          }
          c.current[f] = c.final[f];
        }
        c.status = 'synced'; c.error = ''; ok++;
      } catch (e) { c.status = 'error'; c.error = e.message; log(`Sync failed for ${c.name} (${c.id}): ${e.message}`); }
      done++; setBar('coBar', done, list.length);
      if (done % 10 === 0) { renderCompanies(); saveSoon(); }
    }
  };
  await Promise.all([worker(), worker()]);
  S.busy = false; $('btnSyncCo').disabled = false;
  log(`Company sync: ${ok}/${list.length} succeeded.`);
  buildPeople(); renderAll(); saveSoon();
}

// ---------- people ----------
function buildPeople() {
  const relNames = relTagNames().map(norm);
  const secSet = new Set(opts('mapSector').map(norm)), subSet = new Set(opts('mapSubsector').map(norm));
  const byName = {}; for (const c of Object.values(S.companies)) byName[norm(c.name)] = c;
  const invRel = norm($('relInvestor').value), pfRel = norm($('relPortfolio').value);

  for (const p of Object.values(S.people)) {
    if (p.status === 'synced') continue;
    const have = p.tags.map((t) => norm(t.text));
    const hasRel = have.some((t) => relNames.includes(t));
    const hasSec = have.some((t) => secSet.has(t));
    const hasSub = have.some((t) => subSet.has(t));
    if (hasRel && hasSec && hasSub) { p.status = 'done'; p.proposal = null; continue; }
    const keepDecision = p.status === 'rejected' || p.status === 'approved';

    let relTag = '', secTag = '', subTag = '', basis = '', src = null, problem = '';
    // 1) candidate on an assignment -> client company's sectors
    const clients = p.assignments.map((a) => S.companies[S.projectCompany[a.id]] || byName[norm(a.company)]).filter(Boolean);
    const client = clients.find((c) => effective(c).sector) || clients[0];
    if (client) {
      const e = effective(client);
      relTag = 'Candidate'; secTag = e.sector; subTag = e.subsector; src = client; basis = 'Candidate on assignment for ' + client.name;
      if (!e.sector) problem = `Client company "${client.name}" has no sector yet`;
    } else if (p.assignments.length) {
      problem = 'Candidate, but assignment client company not found';
    } else {
      // 2) current employer
      const emp = S.companies[p.employerId];
      if (!emp) problem = p.employerName ? `Employer "${p.employerName}" not found in loaded companies` : 'No current employer on record';
      else {
        const e = effective(emp); src = emp;
        if (invRel && norm(e.rel) === invRel) { relTag = 'Investor'; secTag = $('invSectorTag').value; subTag = $('invSubTag').value; basis = `Works at investor ${emp.name}`; }
        else {
          relTag = pfRel && norm(e.rel) === pfRel ? 'Portfolio Company' : 'Private Company';
          secTag = e.sector; subTag = e.subsector; basis = `Works at ${emp.name}${e.rel ? ' (' + e.rel + ')' : ''}`;
          if (!e.rel) problem = `Employer "${emp.name}" has no Relationship Type yet`;
          else if (!e.sector) problem = `Employer "${emp.name}" has no sector yet`;
        }
      }
    }
    // only add what's missing
    const add = [];
    if (!hasRel && relTag) add.push(relTag);
    if (!hasSec && secTag) add.push(secTag);
    if (!hasSub && subTag) add.push(subTag);
    const unknown = add.filter((t) => !tagByText(t));
    if (!problem && !hasRel && !relTag) problem = 'No relationship type could be derived';
    if (!problem && unknown.length) problem = `No person tag in Ezekia named: ${unknown.join(', ')}`;
    if (!problem && !add.length) problem = 'Nothing to add';
    p.proposal = { add, basis, sourceId: src?.id || null, sourceName: src?.name || '', problem };
    p.status = problem ? 'blocked' : keepDecision ? p.status : 'ready';
  }
}

function peopleQueue() { return Object.values(S.people).filter((p) => p.status && p.status !== 'done'); }
function filteredPeople() {
  const q = norm($('ppSearch').value), st = $('ppFilter').value;
  return peopleQueue().filter((p) => (!st || p.status === st)
    && (!q || norm(p.name).includes(q) || norm(p.proposal?.sourceName).includes(q) || String(p.id) === q))
    .sort((a, b) => (a.status === 'blocked') - (b.status === 'blocked') || a.name.localeCompare(b.name));
}
function renderPeople() {
  const all = peopleQueue();
  const count = (s) => all.filter((p) => p.status === s).length;
  $('ppStats').innerHTML = [['need tags', all.length], ['ready', count('ready')], ['blocked', count('blocked')], ['approved', count('approved')], ['synced', count('synced')], ['error', count('error')]]
    .map(([k, v]) => `<span class="chip">${k} <b>${v}</b></span>`).join('');
  const rows = filteredPeople();
  const pages = Math.max(1, Math.ceil(rows.length / 100)); S.ppPage = Math.min(S.ppPage, pages - 1);
  const slice = rows.slice(S.ppPage * 100, S.ppPage * 100 + 100);
  $('ppTable').innerHTML = `<thead><tr><th>Person</th><th>Existing tags</th><th>Tags to add</th><th>Basis</th><th>Status</th><th></th></tr></thead><tbody>` +
    slice.map((p) => `<tr>
      <td><b>${esc(p.name)}</b><div class="cur">#${p.id}</div></td>
      <td class="cur">${esc(p.tags.map((t) => t.text).join(', '))}</td>
      <td>${(p.proposal?.add || []).map((t) => `<span class="badge">${esc(t)}</span>`).join(' ')}</td>
      <td><div class="why">${esc(p.proposal?.basis || '')}${p.proposal?.problem ? `<div class="conf-low">${esc(p.proposal.problem)}</div>` : ''}${p.error ? `<div class="conf-low">${esc(p.error)}</div>` : ''}</div></td>
      <td><span class="badge b-${p.status}">${p.status}</span></td>
      <td>${p.status === 'ready' || p.status === 'rejected' || p.status === 'error' ? `<button data-pact="approve" data-pp="${p.id}">✓</button>` : ''} ${p.status === 'ready' || p.status === 'approved' ? `<button data-pact="reject" data-pp="${p.id}">✕</button>` : ''}</td>
    </tr>`).join('') + '</tbody>';
  $('ppPager').innerHTML = pager(rows.length, S.ppPage, pages, 'pp');
}

async function syncPeople() {
  if (S.busy) return;
  const list = Object.values(S.people).filter((p) => p.status === 'approved' && p.proposal?.add?.length);
  if (!list.length) { await confirmBox('<p>No approved people to sync.</p>'); return; }
  // group people by identical tag sets -> one bulk call per group (chunks of 50)
  const groups = {};
  for (const p of list) {
    const ids = p.proposal.add.map((t) => tagByText(t)?.id).filter(Boolean).sort((a, b) => a - b);
    if (ids.length !== p.proposal.add.length) { p.status = 'error'; p.error = 'Tag not found in Ezekia'; continue; }
    (groups[ids.join(',')] ||= { tags: ids, people: [] }).people.push(p);
  }
  const calls = Object.values(groups).reduce((n, g) => n + Math.ceil(g.people.length / 50), 0);
  if (!(await confirmBox(`<h3>Add tags in Ezekia?</h3><p>${list.length} people in ${calls} bulk requests. Tags are only added; none are removed.</p>`))) return;
  S.busy = true; $('btnSyncPp').disabled = true;
  let done = 0, ok = 0;
  for (const g of Object.values(groups)) {
    for (let i = 0; i < g.people.length; i += 50) {
      const chunk = g.people.slice(i, i + 50);
      try {
        await ez('POST', '/people/tags', { people: chunk.map((p) => p.id), tags: g.tags });
        chunk.forEach((p) => { p.status = 'synced'; p.error = ''; p.tags.push(...p.proposal.add.map((t) => tagByText(t))); }); ok += chunk.length;
      } catch (e) { chunk.forEach((p) => { p.status = 'error'; p.error = e.message; }); log('People tag sync failed: ' + e.message); }
      done += chunk.length; setBar('ppBar', done, list.length);
    }
  }
  S.busy = false; $('btnSyncPp').disabled = false;
  log(`People sync: ${ok}/${list.length} tagged.`); renderPeople(); saveSoon();
}

// ---------- CSV ----------
function downloadCsv(name, header, rows) {
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const csv = [header, ...rows].map((r) => r.map(q).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- render ----------
function renderUsage() {
  const u = S.usage;
  $('usage').textContent = u.input || u.output ? `Claude: ${(u.input / 1000).toFixed(0)}k in · ${(u.output / 1000).toFixed(0)}k out · ${u.searches} searches` : '';
}
function renderAll() { renderCompanies(); renderPeople(); renderUsage(); }

// ---------- events ----------
function bind() {
  document.querySelectorAll('#tabs button').forEach((b) => b.onclick = () => {
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + b.dataset.tab));
  });
  $('btnConnect').onclick = connect;
  $('btnLoad').onclick = loadRecords;
  $('btnReset').onclick = async () => {
    if (!(await confirmBox('<h3>Clear local data?</h3><p>Removes the loaded records, reviews and statuses from this browser. Nothing in Ezekia changes.</p>'))) return;
    await DB.clear(); S.companies = {}; S.people = {}; S.projectCompany = {}; S.usage = { input: 0, output: 0, searches: 0 };
    renderAll(); log('Local data cleared.');
  };
  $('rememberKeys').onchange = persistKeys;
  ['ezToken', 'anKey'].forEach((id) => $(id).addEventListener('change', persistKeys));
  ['mapSector', 'mapSubsector'].forEach((id) => $(id).onchange = () => { renderRelValues(); saveSoon(); });
  $('mapRel').onchange = () => { $('relInvestor').value = ''; $('relPortfolio').value = ''; renderRelValues(); saveSoon(); };
  ['relInvestor', 'relPortfolio', 'personRelTags', 'invSectorTag', 'invSubTag', 'model', 'webSearch', 'concurrency', 'proxyUrl', 'ezBase']
    .forEach((id) => $(id).addEventListener('change', () => { renderRelValues(); saveSoon(); }));
  $('coIncludeOrphans').onchange = () => { S.coPage = 0; renderCompanies(); saveSoon(); };

  $('btnResearch').onclick = runResearch;
  $('btnStopResearch').onclick = () => { S.stopResearch = true; $('btnStopResearch').disabled = true; };
  $('btnApproveHigh').onclick = () => approveCompanies(companyQueue().filter((c) => c.status === 'proposed' && c.proposal?.confidence === 'high'));
  $('btnApproveVisible').onclick = () => approveCompanies(filteredCompanies().filter((c) => c.status === 'proposed' || c.status === 'rejected'));
  $('btnSyncCo').onclick = syncCompanies;
  $('btnExportCo').onclick = () => downloadCsv('companies-backfill.csv',
    ['Ezekia ID', 'Company', 'Status', 'Current Sector', 'Current Subsector', 'Current Rel. Type', 'New Sector', 'New Subsector', 'New Rel. Type', 'Confidence', 'Rationale', 'Sources'],
    companyQueue().map((c) => [c.id, c.name, c.status, c.current.sector, c.current.subsector, c.current.rel, c.final?.sector, c.final?.subsector, c.final?.rel, c.proposal?.confidence, c.proposal?.rationale, (c.proposal?.sources || []).join(' ')]));
  ['coSearch', 'coFilter', 'coConf'].forEach((id) => $(id).addEventListener('input', () => { S.coPage = 0; renderCompanies(); }));

  $('coTable').addEventListener('change', (e) => {
    const s = e.target.closest('select[data-co]'); if (!s) return;
    const c = S.companies[s.dataset.co]; c.final = { ...(c.final || {}), [s.dataset.f]: s.value };
    if (c.status === 'pending' || c.status === 'error') c.status = 'proposed';
    if (c.status === 'approved') buildPeople();
    renderCompanies(); saveSoon();
  });
  $('coTable').addEventListener('click', async (e) => {
    const b = e.target.closest('button[data-act]'); if (!b) return;
    const c = S.companies[b.dataset.co];
    if (b.dataset.act === 'approve') { approveCompanies([c]); return; }
    if (b.dataset.act === 'reject') c.status = 'rejected';
    if (b.dataset.act === 'redo') {
      if (!keys().an) return; c.status = 'researching'; renderCompanies();
      try { const p = await researchOne(c); c.proposal = p; c.final = { sector: p.sector, subsector: p.subsector, rel: p.rel }; c.status = 'proposed'; c.error = ''; }
      catch (err) { c.status = 'error'; c.error = err.message; }
    }
    buildPeople(); renderAll(); saveSoon();
  });

  $('btnBuildPeople').onclick = () => { buildPeople(); renderPeople(); saveSoon(); log('People queue rebuilt.'); };
  $('btnApproveReady').onclick = () => { peopleQueue().filter((p) => p.status === 'ready').forEach((p) => p.status = 'approved'); renderPeople(); saveSoon(); };
  $('btnApprovePpVisible').onclick = () => { filteredPeople().filter((p) => p.status === 'ready' || p.status === 'rejected').forEach((p) => p.status = 'approved'); renderPeople(); saveSoon(); };
  $('btnSyncPp').onclick = syncPeople;
  $('btnExportPp').onclick = () => downloadCsv('people-backfill.csv',
    ['Ezekia ID', 'Person', 'Status', 'Existing tags', 'Tags to add', 'Basis', 'Problem'],
    peopleQueue().map((p) => [p.id, p.name, p.status, p.tags.map((t) => t.text).join('; '), (p.proposal?.add || []).join('; '), p.proposal?.basis, p.proposal?.problem]));
  ['ppSearch', 'ppFilter'].forEach((id) => $(id).addEventListener('input', () => { S.ppPage = 0; renderPeople(); }));
  $('ppTable').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-pact]'); if (!b) return;
    S.people[b.dataset.pp].status = b.dataset.pact === 'approve' ? 'approved' : 'rejected';
    renderPeople(); saveSoon();
  });

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-pg]'); if (!b) return;
    const k = b.dataset.pg === 'co' ? 'coPage' : 'ppPage'; S[k] = Math.max(0, S[k] + (+b.dataset.d));
    b.dataset.pg === 'co' ? renderCompanies() : renderPeople();
  });
  $('btnClearLog').onclick = () => { $('log').textContent = ''; };
  window.addEventListener('beforeunload', (e) => { if (S.busy) { e.preventDefault(); e.returnValue = ''; } });
}

// ---------- boot ----------
(async function boot() {
  bind();
  await DB.open();
  try {
    const k = JSON.parse(localStorage.getItem('ezb-keys') || 'null');
    if (k) { $('ezToken').value = k.ez || ''; $('anKey').value = k.an || ''; $('rememberKeys').checked = true; }
  } catch (_) { /* ignore */ }
  S.schema = (await DB.get('schema')) || null;
  S.companies = (await DB.get('companies')) || {};
  S.people = (await DB.get('people')) || {};
  S.projectCompany = (await DB.get('projectCompany')) || {};
  S.usage = (await DB.get('usage')) || S.usage;
  const cfg = await DB.get('config');
  if (S.schema) renderMapping(false);
  applyConfig(cfg);
  if (S.schema) { renderRelValues(); $('btnLoad').disabled = false; }
  // reset any interrupted research
  Object.values(S.companies).forEach((c) => { if (c.status === 'researching') c.status = 'pending'; });
  if (!$('model').options.length) $('model').innerHTML = '<option value="claude-sonnet-4-5">claude-sonnet-4-5</option>';
  renderAll();
  if (Object.keys(S.companies).length) log(`Restored ${Object.keys(S.companies).length} companies and ${Object.keys(S.people).length} people from this browser.`);
})();
