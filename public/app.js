{
// ================================================================ 기본값
const PROMPT0 = `너는 다른 AI가 쓴 답변을 검수하는 리뷰어다.
메인 모델이 본 것과 같은 첨부 자료가 작업 폴더에 있다. 필요한 파일을 직접 열어 답변과 대조하라.
항목(c번호)마다 판단하고, 문제가 있는 항목만 issues에 적어라.
- bad: 자료나 사실과 어긋남, 자료에 없는 내용을 있다고 씀, 질문의 전제가 틀림
- warn: 부정확하거나 근거가 약함, 확인할 수 없음, 보완이 필요함
근거를 댈 때는 파일명과 위치(쪽, 절)를 적어라.
자료에 있는데 답변이 빠뜨린 중요한 내용은 missing에 적어라.`;
const DEF = {
  main: { cli: 'claude', model: 'claude-opus-5-5', effort: 'high' },
  slots: [{ id: 'r1', cli: 'agy', model: 'gemini-4-neon-high' }, { id: 'r2', cli: 'agy', model: 'gemini-4-hydrogen-high' }],
  quick: 'r1', prompt: PROMPT0, timeout: '300', codexModels: ''
};
const CLIS = ['claude', 'agy', 'codex'];
const COL = { claude: '#d97757', agy: '#2f6bff', codex: '#8a63d2' };
const CLAUDE_FALLBACK = [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-fable-5-2', 'Claude Fable 5.2']];
const EXAMPLES = [
  ['면접 예상질문', '첨부한 채용공고와 이력서를 보고 1차 기술면접 예상질문 10개를 뽑아줘. 각 질문마다 나올 만한 꼬리질문도 하나씩 붙여줘.'],
  ['문서에서 찾기', '첨부한 문서에서 재택근무와 관련된 규정을 모두 찾아서, 원문 문장과 쪽 번호로 정리해줘.'],
  ['근거 달린 요약', '첨부한 문서의 핵심 내용을 5줄로 요약하고, 줄마다 근거가 되는 쪽 번호를 달아줘.']
];

// ================================================================ 상태
const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function loadCfg() {
  try {
    const c = JSON.parse(localStorage.getItem('consensus.cfg') || 'null');
    if (c && c.main && Array.isArray(c.slots)) return { ...structuredClone(DEF), ...c };
  } catch {}
  return structuredClone(DEF);
}
const S = { clis: null, sessions: [], sid: null, sess: null, cfg: loadCfg(), D: null, menu: false, target: null, jobs: new Map(), armed: null, uploading: 0, ask: {}, view: 'chat', usage: null, uopen: false, probing: false, theme: document.documentElement.dataset.theme || 'auto' };
const saveCfg = () => { try { localStorage.setItem('consensus.cfg', JSON.stringify(S.cfg)); } catch {} };
let slotN = Math.max(9, ...S.cfg.slots.map(s => +String(s.id).replace(/\D/g, '') || 0));
const newSlotId = () => 'r' + (++slotN);

// ================================================================ 모델 이름·색
function models(cli) {
  if (cli === 'codex') return [['', 'Codex 기본 모델'], ...S.cfg.codexModels.split(',').map(x => x.trim()).filter(Boolean).map(x => [x, x])];
  const c = S.clis?.[cli];
  if (c?.models?.length) return c.models;
  return cli === 'claude' ? CLAUDE_FALLBACK : [];
}
const label = (cli, m) => (models(cli).find(x => x[0] === m) || [m, m || '기본 모델'])[1];
const vendor = (cli, m) => cli === 'codex' ? 'Codex' : (cli === 'claude' || String(m).startsWith('claude')) ? 'Claude' : 'Gemini';
const color = (cli, m) => cli === 'agy' && String(m).startsWith('claude') ? COL.claude : COL[cli] || '#888';
function short(cli, m) {
  if (cli === 'codex') return m ? 'Codex ' + m : 'Codex';
  let l = label(cli, m).replace(/^Gemini \d+(\.\d+)? /, '').replace(/^Claude /, '').replace(/ \d+(\.\d+)?/, '');
  if (cli === 'agy' && String(m).startsWith('claude')) l += '·agy';
  return l.replace(/\((\w+)\)/, (a, b) => b === 'XHigh' ? 'XH' : b[0]).trim();
}
function cliState(k) {
  if (!S.clis) return { ok: true, why: '' };
  const c = S.clis[k];
  if (!c?.ok) return { ok: false, why: '설치 안 됨' };
  if (k === 'codex' && !c.loggedIn) return { ok: false, why: '로그인 필요' };
  return { ok: true, why: '' };
}
function allOpts(cli, cur) {
  return CLIS.map(k => {
    const st = cliState(k);
    let ms = models(k);
    if (k === cli && !ms.some(x => x[0] === cur)) ms = [[cur, cur || '기본 모델'], ...ms];
    return `<optgroup label="${k} CLI${st.ok ? '' : ' (' + st.why + ')'}">${ms.map(([v, l]) => `<option value="${k}|${esc(v)}"${k === cli && v === cur ? ' selected' : ''}>${esc(l)}${st.ok ? '' : ' · ' + st.why}</option>`).join('')}</optgroup>`;
  }).join('');
}
const splitOpt = v => { const i = v.indexOf('|'); return { cli: v.slice(0, i), model: v.slice(i + 1) }; };
function mainCmd(m) {
  if (m.cli === 'claude') return `claude -p --model ${m.model} --effort ${m.effort || 'high'} --output-format stream-json --verbose  (프롬프트는 stdin, 작업 폴더 = 이 대화의 자료 폴더)`;
  if (m.cli === 'agy') return `agy --model ${m.model} --mode plan --output-format json -p="…"  (작업 폴더 = 이 대화의 자료 폴더)`;
  return `codex exec -s read-only ${m.model ? '-m ' + m.model + ' ' : ''}-C <자료 폴더>  (프롬프트는 stdin)`;
}
const sec = ms => ms < 60000 ? Math.round(ms / 1000) + '초' : Math.floor(ms / 60000) + '분 ' + Math.round(ms % 60000 / 1000) + '초';
const sizeTxt = n => n < 1024 ? n + 'B' : n < 1048576 ? Math.round(n / 1024) + 'KB' : (n / 1048576).toFixed(1) + 'MB';
function when(ts) {
  const d = new Date(ts), n = new Date();
  if (d.toDateString() === n.toDateString()) return d.toTimeString().slice(0, 5);
  return `${d.getMonth() + 1}월 ${d.getDate()}일`;
}
const quickSlot = () => S.cfg.slots.find(s => s.id === S.cfg.quick) || S.cfg.slots[0];
const same = (a, b) => a.cli === b.cli && a.model === b.model;

// ================================================================ 마크다운 (모델 출력은 항상 이스케이프 후 변환)
function inl(t) {
  return String(t).split(/(`[^`]+`)/).map((p, i) => i % 2 ? `<code>${esc(p.slice(1, -1))}</code>` :
    esc(p).replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')).join('');
}
const LIRE = /^(\s*)([-*+]|\d+[.)])\s+(.*)/;
function md(src) {
  const L = String(src || '').replace(/\r\n?/g, '\n').split('\n');
  let h = '', i = 0, m;
  while (i < L.length) {
    const ln = L[i];
    if (/^\s*(```|~~~)/.test(ln)) {
      const f = []; i++;
      while (i < L.length && !/^\s*(```|~~~)/.test(L[i])) f.push(L[i++]);
      i++; h += `<pre><code>${esc(f.join('\n'))}</code></pre>`; continue;
    }
    if (!ln.trim()) { i++; continue; }
    if ((m = ln.match(/^(#{1,6})\s+(.*)/))) { const n = Math.min(m[1].length + 1, 4); h += `<h${n}>${inl(m[2])}</h${n}>`; i++; continue; }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(ln)) { h += '<hr>'; i++; continue; }
    if (/^\s*\|/.test(ln)) {
      const rows = []; while (i < L.length && /^\s*\|/.test(L[i])) rows.push(L[i++]);
      const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
      let head = null, body = rows;
      if (rows[1] && /^[\s|:-]+$/.test(rows[1])) { head = cells(rows[0]); body = rows.slice(2); }
      h += `<div class="tw"><table>${head ? `<thead><tr>${head.map(c => `<th>${inl(c)}</th>`).join('')}</tr></thead>` : ''}<tbody>${body.map(r => `<tr>${cells(r).map(c => `<td>${inl(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
      continue;
    }
    if (/^\s*>/.test(ln)) { const q = []; while (i < L.length && /^\s*>/.test(L[i])) q.push(L[i++].replace(/^\s*>\s?/, '')); h += `<blockquote>${md(q.join('\n'))}</blockquote>`; continue; }
    if ((m = ln.match(LIRE))) {
      const ord = /\d/.test(m[2]), start = ord ? parseInt(m[2], 10) : 1, items = [];
      while (i < L.length) {
        const x = L[i], mm = x.match(LIRE);
        if (mm && mm[1].length < 2) { items.push([mm[3]]); i++; continue; }
        if (!x.trim()) { const nx = L[i + 1]; if (nx !== undefined && (/^\s{2,}\S/.test(nx) || (LIRE.test(nx) && nx.match(LIRE)[1].length < 2))) { items.at(-1).push(''); i++; continue; } break; }
        if (/^\s{2,}/.test(x)) { items.at(-1).push(x.replace(/^\s{2,4}/, '')); i++; continue; }
        if (!/^(#|\s*```|\s*\||\s*>)/.test(x)) { items.at(-1).push(x); i++; continue; }
        break;
      }
      const tag = ord ? 'ol' : 'ul';
      h += `<${tag}${ord && start !== 1 ? ` start="${start}"` : ''}>${items.map(it => `<li>${it.length > 1 ? md(it.join('\n')) : inl(it[0])}</li>`).join('')}</${tag}>`;
      continue;
    }
    const p = [];
    while (i < L.length && L[i].trim() && !/^(\s*(```|~~~)|#{1,6}\s|\s*\||\s*>|\s*([-*+]|\d+[.)])\s+)/.test(L[i])) p.push(L[i++]);
    if (!p.length) p.push(L[i++]);
    h += `<p>${p.map(inl).join('<br>')}</p>`;
  }
  return h;
}
const plain = s => String(s).replace(/```[\s\S]*?```/g, ' ').replace(/^\s*([-*+]|\d+[.)])\s+/, '').replace(/[#>*`|_]/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();

// ================================================================ API
async function api(method, url, body, signal) {
  const r = await fetch(url, { method, signal, headers: method === 'GET' ? {} : { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
  return j;
}
function toast(t) { const el = $('toast'); el.textContent = t; el.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => el.classList.remove('on'), 3200); }
const msgById = id => S.sess?.msgs.find(m => m.id === id);
const doneRevs = m => Object.entries(m?.reviews || {}).filter(([, r]) => !r.pending && !r.error && r.iss);
function flags(m) {
  const f = {};
  for (const [, r] of doneRevs(m)) for (const i of r.iss) if (i.c && f[i.c] !== 'bad') f[i.c] = i.k;
  return f;
}
function pickTarget() {
  const as = (S.sess?.msgs || []).filter(m => m.role === 'assistant' && m.segs);
  const withRev = as.filter(m => Object.keys(m.reviews || {}).length);
  S.target = (withRev.at(-1) || as.at(-1))?.id || null;
}

// ================================================================ 그리기
// ---- 상단: CLI 상태 + 사용량(5시간·주간)
const lv = x => x >= 0.9 ? 'bad' : x >= 0.7 ? 'warn' : 'ok';
const pct = x => Math.round(x * 100) + '%';
function usageOf(k) {
  const u = S.usage; if (!u) return null;
  if (k === 'claude') return u.claude?.groups?.[0] || null;
  if (k === 'agy') return u.agy?.groups?.find(g => g.name === 'Gemini') || u.agy?.groups?.[0] || null;
  return null;
}
function resetTxt(ms) {
  if (!ms) return '아직 사용 안 함';
  const d = new Date(ms), left = ms - Date.now();
  if (left <= 0) return '곧 초기화';
  const hm = d.toTimeString().slice(0, 5);
  if (left < 86400000) { const h = Math.floor(left / 3600000), m = Math.round(left % 3600000 / 60000); return `${hm} 초기화 (${h ? h + '시간 ' : ''}${m}분 후)`; }
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${hm} 초기화`;
}
const ago = ts => { const m = Math.round((Date.now() - ts) / 60000); return m < 1 ? '방금' : m < 60 ? m + '분 전' : Math.round(m / 60) + '시간 전'; };
function chips() {
  if (!S.clis) { $('chips').innerHTML = '<span>CLI 확인 중…</span>'; return; }
  $('chips').innerHTML = CLIS.map(k => {
    const c = S.clis[k], st = cliState(k), g = usageOf(k);
    const right = !st.ok ? esc(st.why) : g ? `<span class="uu">${g.windows.map(w => `${w.key === '5h' ? '5h' : '주'} <b class="lv-${lv(w.used)}">${pct(w.used)}</b>`).join(' · ')}</span>` : esc(c.ver || '준비됨');
    return `<button class="chip ub" data-usage="${k}" title="${k} 사용량 보기" aria-expanded="${!!S.uopen}"><i class="dot" style="--c:${st.ok ? 'var(--ok)' : c?.ok ? 'var(--warn)' : 'var(--line)'}"></i><b class="mono">${k}</b><small>${right}</small></button>`;
  }).join('') + '<button class="btn sm" id="clire" title="CLI 상태와 사용량 다시 확인" aria-label="CLI 상태와 사용량 다시 확인">↻</button>';
}
function usagePanel() {
  const el = $('usage');
  if (!S.uopen) { el.hidden = true; return; }
  el.hidden = false;
  const bars = g => g.windows.map(w => `<div class="ub2" style="--c:var(--${lv(w.used)})"><span>${w.key === '5h' ? '5시간' : '주간'}</span><div class="tr" role="img" aria-label="${pct(w.used)} 사용"><i style="width:${Math.min(100, w.used * 100).toFixed(1)}%"></i></div><small>${pct(w.used)} 사용</small></div><div class="ub2"><span></span><small style="grid-column:2/4">${esc(resetTxt(w.resetsAt))}</small></div>`).join('');
  const cl = S.usage?.claude?.groups?.[0];
  let h = `<div class="ug"><h4><i class="dot" style="--c:${COL.claude}"></i>Claude <small class="mono" style="color:var(--mute);font-weight:400">claude</small></h4>` +
    (cl ? bars(cl) + `<p class="note" style="margin:6px 0 0">${ago(S.usage.claude.ts)} 실행 기준. Claude를 실행할 때마다 갱신됩니다.</p>`
      : `<p class="sub" style="margin:4px 0 8px">claude CLI는 사용량 조회 명령이 없어서, Claude를 한 번 실행해야 알 수 있습니다.</p>`) +
    `<button class="btn sm" id="uprobe" style="margin-top:6px"${S.probing ? ' disabled' : ''}>${S.probing ? '확인 중…' : '지금 확인 (Haiku로 짧게 1회 실행)'}</button></div>`;
  for (const g of S.usage?.agy?.groups || []) h += `<div class="ug"><h4><i class="dot" style="--c:${g.name === 'Gemini' ? COL.agy : COL.claude}"></i>${esc(g.name)} <small class="mono" style="color:var(--mute);font-weight:400">agy</small></h4>${bars(g)}</div>`;
  if (!S.usage?.agy) h += `<div class="ug"><h4><i class="dot" style="--c:${COL.agy}"></i>Gemini <small class="mono" style="color:var(--mute);font-weight:400">agy</small></h4><p class="sub" style="margin:4px 0 0">사용량을 불러오지 못했습니다.</p></div>`;
  h += `<div class="ug"><h4><i class="dot" style="--c:${COL.codex}"></i>Codex <small class="mono" style="color:var(--mute);font-weight:400">codex</small></h4><p class="sub" style="margin:4px 0 0">${cliState('codex').ok ? 'codex CLI는 사용량 조회를 지원하지 않습니다.' : '로그인한 뒤 사용할 수 있습니다.'}</p></div>`;
  h += `<div class="ufoot"><span>agy ${S.usage?.agy ? ago(S.usage.agy.ts) : '–'} 기준</span><button class="btn sm" id="urefresh">새로고침</button></div>`;
  el.innerHTML = h;
}
async function loadUsage(force) {
  try { S.usage = await api('GET', '/api/usage' + (force ? '?force=1' : '')); chips(); usagePanel(); } catch {}
}
function setTheme(t) {
  S.theme = t;
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t; else delete document.documentElement.dataset.theme;
  try { localStorage.setItem('consensus.theme', t); } catch {}
  themeBtns();
}
function themeBtns() { document.querySelectorAll('[data-theme-set]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.themeSet === S.theme))); }
function comp() {
  const m = S.cfg.main;
  $('mm').innerHTML = allOpts(m.cli, m.model);
  $('me').value = m.effort || 'high';
  $('mew').style.display = m.cli === 'claude' ? '' : 'none';
  $('cmd').textContent = mainCmd(m);
  const files = S.sess?.files || [];
  $('files').innerHTML = files.length || S.uploading ? `<label>이 대화의 자료 · 메인과 검수 모델이 같은 파일을 봅니다</label>${files.map(f => `<span class="chip">${esc(f.name)} <small>${sizeTxt(f.size)}</small><button class="x" style="min-width:24px;height:24px;font-size:15px" data-rf="${esc(f.name)}" aria-label="${esc(f.name)} 빼기">×</button></span>`).join('')}${S.uploading ? `<span class="chip"><small>올리는 중 ${S.uploading}개…</small></span>` : ''}` : '';
  const busy = S.jobs.has('main');
  $('sendbtn').textContent = busy ? '중지' : '보내기';
  $('sendbtn').classList.toggle('pri', !busy);
}
function side() {
  $('slist').innerHTML = S.sessions.length ? S.sessions.map(s => `<div class="sitem${s.id === S.sid ? ' on' : ''}"><button data-open="${esc(s.id)}">${esc(s.title)}<small>${when(s.updated)} · 메시지 ${s.n} · 검수 ${s.reviews}</small></button><button class="x${S.armed === s.id ? ' armed' : ''}" data-del="${esc(s.id)}" aria-label="대화 삭제">${S.armed === s.id ? '삭제' : '×'}</button></div>`).join('') : '<p class="note">아직 대화가 없습니다.</p>';
}
function hello() {
  return `<div class="hello"><h1>자료를 올리고 질문하면, 다른 모델이 바로 검수합니다</h1><p>메인 모델의 답을 문단·항목 단위로 나눠서, 검수 모델들이 같은 자료를 직접 열어 대조합니다.</p><ol><li><b>+ 자료</b>로 채용공고, 이력서, 규정집 같은 파일을 올립니다. 끌어다 놓아도 됩니다.</li><li>메인 모델에게 질문합니다.</li><li>답변 아래 검수 버튼을 누르면 오른쪽에 항목별 판정이 쌓입니다.</li></ol><div class="ex">${EXAMPLES.map(([t, q], i) => `<button data-ex="${i}"><b>${esc(t)}</b><br><span style="color:var(--mute);font-size:13px">${esc(q)}</span></button>`).join('')}</div></div>`;
}
function chat() {
  const s = S.sess;
  if (!s || !s.msgs.length) { $('thread').innerHTML = hello(); return; }
  let prev = [];
  const qs = quickSlot();
  $('thread').innerHTML = s.msgs.map(m => {
    if (m.role === 'user') {
      const nf = (m.files || []).filter(f => !prev.includes(f)); prev = m.files || prev;
      return `<div class="msg user"><div class="who">나</div><div class="bub">${nf.length ? `<div class="row" style="margin-bottom:6px">${nf.map(f => `<span class="tag t-n">${esc(f)}</span>`).join('')}</div>` : ''}${esc(m.text)}${m.prompt ? `<details><summary>모델에게 보낸 전체 요청</summary><pre>${esc(m.prompt)}</pre></details>` : ''}</div></div>`;
    }
    const who = `<div class="who" style="--c:${color(m.cli, m.model)}"><i class="dot"></i>${vendor(m.cli, m.model)} <em>${esc(label(m.cli, m.model))} · <span class="mono">${esc(m.cli)}</span>${m.ms ? ' · ' + sec(m.ms) : ''}</em>${m.rev ? ' <span class="tag t-ok">검수 반영본</span>' : ''}`;
    if (m.pending) return `<div class="msg">${who}</div><div class="typing"><span><i></i><i></i><i></i></span><span data-since="${m.ts}">0초</span><button class="btn sm" data-stop="main">중지</button></div></div>`;
    if (m.error) return `<div class="msg" id="msg-${esc(m.id)}">${who}</div><div class="err">${esc(m.error)}</div><div class="acts"><button class="btn sm" data-retry="${esc(m.id)}">지금 메인 모델로 다시 시도</button></div></div>`;
    const d = doneRevs(m), nrev = Object.keys(m.reviews || {}).length;
    return `<div class="msg" id="msg-${esc(m.id)}">${who}${d.length ? ` <em>· 검수 ${d.length}건</em>` : ''}</div><div class="body">${m.segs.map(g => `<div class="seg" data-c="${esc(g.id)}">${md(g.md)}</div>`).join('')}</div><div class="acts">${qs ? `<button class="btn pri" data-send="quick" data-m="${esc(m.id)}"><i class="dot" style="--c:${color(qs.cli, qs.model)}"></i>${esc(short(qs.cli, qs.model))}에게 검수</button>` : ''}<button class="btn" data-send="all" data-m="${esc(m.id)}"${S.cfg.slots.length ? '' : ' disabled'}>검수 패널 전체 (${S.cfg.slots.length})</button><button class="btn sm" data-copy="${esc(m.id)}">복사</button>${S.target === m.id ? (nrev ? '<span class="tag t-ok">검수판에 표시 중</span>' : '') : nrev ? `<button class="btn sm" data-show="${esc(m.id)}">검수판에서 보기</button>` : ''}</div></div>`;
  }).join('');
  const t = msgById(S.target);
  if (t) { const f = flags(t); document.querySelectorAll(`#msg-${CSS.escape(t.id)} .seg`).forEach(el => { const k = f[el.dataset.c]; if (k) el.classList.add('f-' + k); }); }
}
function panelHtml(mid) {
  return `<div class="panel"><div class="ptitle"><b>검수 패널</b><div class="row"><button class="btn sm" id="setbtn2">설정</button><div class="pop"><button class="btn sm" id="addbtn" aria-expanded="${S.menu}">+ 검수자 추가</button>${S.menu ? `<div class="menu">${CLIS.map(k => { const st = cliState(k); return `<button data-add="${k}"><i class="dot" style="--c:${COL[k]}"></i><span class="mono">${k}</span><small>${st.ok ? (k === 'agy' ? 'Gemini · Claude' : k === 'codex' ? 'GPT 계열' : 'Claude') : st.why}</small></button>`; }).join('')}</div>` : ''}</div></div></div>` +
    (S.cfg.slots.map(s => `<div class="slot"><i class="dot" style="--c:${color(s.cli, s.model)}"></i><span class="tag t-n mono">${s.cli}</span><select class="sel" data-slot="${esc(s.id)}" aria-label="검수 모델">${allOpts(s.cli, s.model)}</select><button class="x" data-rm="${esc(s.id)}" aria-label="검수자 빼기">×</button></div>${same(s, S.cfg.main) ? '<div class="warn">메인 모델과 같은 모델입니다. 자기 답을 검수하게 됩니다.</div>' : ''}${!cliState(s.cli).ok ? `<div class="warn">${s.cli}: ${cliState(s.cli).why}. ${s.cli === 'codex' ? '구독 후 터미널에서 <code>codex login</code>을 실행하고 ↻를 누르세요.' : ''}</div>` : ''}`).join('') || '<p class="note">검수자가 없습니다. 하나 이상 추가하세요.</p>') +
    (mid ? `<div class="acts"><button class="btn sm pri" data-send="all" data-m="${esc(mid)}"${S.cfg.slots.length ? '' : ' disabled'}>이 답변을 패널 전체로 검수</button></div>` : '') + '</div>';
}
function summary(m, keys) {
  const R = m.reviews, d = doneRevs(m), f = flags(m);
  if (!d.length) return keys.some(k => R[k].pending) ? '검수 진행 중' : '검수가 실패했습니다';
  const bad = Object.keys(f).filter(c => f[c] === 'bad');
  const claims = m.segs.filter(g => g.claim).map(g => g.id);
  if (!bad.length) return Object.keys(f).length || d.some(([, r]) => r.iss.length) ? '큰 오류 없음, 보완할 점 있음' : `검수자 ${d.length}명 모두 문제를 찾지 못했습니다`;
  bad.sort((a, b) => claims.indexOf(a) - claims.indexOf(b));
  const c = bad[0], cnt = d.filter(([, r]) => r.iss.some(i => i.c === c && i.k === 'bad')).length;
  return `${claims.indexOf(c) + 1}번 항목, 검수자 ${d.length}명 중 ${cnt}명이 오류로 지적${bad.length > 1 ? ` (오류 항목 총 ${bad.length}개)` : ''}`;
}
function rev() {
  const m = msgById(S.target);
  const all = S.sess?.msgs.filter(x => x.role === 'assistant' && x.segs) || [];
  if (!m) {
    $('rev').innerHTML = `<div class="rhead"><h2>검수할 답변이 아직 없습니다</h2><p>메인 모델에게 질문한 뒤 답변 아래 검수 버튼을 누르세요.</p></div>` + panelHtml(null);
    $('tabn').textContent = ''; return;
  }
  const R = m.reviews || {};
  const order = [...S.cfg.slots.map(s => s.id).filter(id => R[id]), ...Object.keys(R).filter(id => !S.cfg.slots.some(s => s.id === id))];
  const idx = all.indexOf(m) + 1;
  let h = `<div class="rhead"><h2>${order.length ? esc(summary(m, order)) : '아직 검수 전입니다'}</h2><p>검수 대상: 답변 #${idx}${m.rev ? ' (반영본)' : ''} · ${esc(label(m.cli, m.model))} · 자료 ${(S.sess.files || []).length}개로 대조</p></div>`;
  h += panelHtml(m.id);
  if (!order.length) { $('rev').innerHTML = h + '<p class="empty">답변 아래 검수 버튼을 누르면 여기에 검수자별 결과가 나란히 쌓입니다.</p>'; $('tabn').textContent = ''; return; }
  const d = doneRevs(m);
  if (d.length) {
    const avg = Math.round(d.reduce((a, [, r]) => a + r.s, 0) / d.length);
    const c = { ok: 0, warn: 0, bad: 0 }; d.forEach(([, r]) => c[r.v]++);
    h += `<div class="verdict"><div class="vtop"><b>${avg}</b><span>평균 신뢰도</span><span class="tag t-ok">동의 ${c.ok}</span><span class="tag t-warn">부분 동의 ${c.warn}</span><span class="tag t-bad">반대 ${c.bad}</span></div>`;
  } else h += '<div class="verdict">';
  const claims = m.segs.filter(g => g.claim);
  h += `<div class="gwrap"><div class="grid" style="--n:${order.length}"><div class="grow"><div class="h" style="text-align:left;padding-left:8px">항목별 판정</div>${order.map(k => `<div class="h" title="${esc(label(R[k].cli, R[k].model))}">${esc(short(R[k].cli, R[k].model))}</div>`).join('')}</div>`;
  h += claims.map((g, i) => `<div class="grow"><button class="q" data-hl="${esc(g.id)}" title="${esc(plain(g.md))}">${i + 1}. ${esc(plain(g.md))}</button>${order.map(k => {
    const r = R[k];
    if (r.pending) return '<div class="cell c-wait">…</div>';
    if (r.error || !r.iss) return '<div class="cell c-wait">–</div>';
    const is = r.iss.filter(y => y.c === g.id); const v = is.some(y => y.k === 'bad') ? 'bad' : is.length ? 'warn' : 'ok';
    return `<div class="cell c-${v}">${v === 'ok' ? '✓' : v === 'bad' ? '✕' : '!'}</div>`;
  }).join('')}</div>`).join('') + '</div></div></div>';
  h += order.map(k => card(m, k)).join('');
  const n = d.reduce((a, [, r]) => a + r.iss.length, 0);
  if (n) h += `<div class="apply"><button class="btn pri" id="apply"${S.jobs.has('main') ? ' disabled' : ''}>검수 의견 ${n}건을 메인(${esc(short(S.cfg.main.cli, S.cfg.main.model))})에게 반영 요청</button></div>`;
  $('rev').innerHTML = h;
  $('tabn').textContent = `(${d.length})`;
}
function card(m, k) {
  const r = m.reviews[k], key = `${m.id}:${k}`;
  const slot = S.cfg.slots.find(s => s.id === k);
  const hd = `<div class="chead" style="--c:${color(r.cli, r.model)}"><i class="dot"></i><strong>${vendor(r.cli, r.model)} · ${esc(label(r.cli, r.model))}</strong><span class="tag t-n mono">${esc(r.cli)}</span>`;
  if (r.pending) return `<div class="card">${hd}<span class="sc" data-since="${r.ts}">0초</span></div><div class="cbody"><p style="color:var(--mute)">자료를 열어 대조하는 중입니다…</p><div class="skel" style="width:90%"></div><div class="skel" style="width:70%"></div><button class="btn sm" data-stopr="${esc(key)}">중지</button></div></div>`;
  const stale = slot && !same(slot, r);
  const foot = `${stale ? `<div class="stale">이 칸의 모델을 ${esc(label(slot.cli, slot.model))}(으)로 바꿨습니다. 다시 검수하면 갱신됩니다.</div>` : ''}<div class="cfoot"><div class="row"><button class="btn sm${stale ? ' pri' : ''}" data-re="${esc(k)}">다시 검수</button>${slot ? '' : '<span class="note" style="margin:0">패널에서 뺀 검수자</span>'}</div></div>`;
  if (r.error) return `<div class="card">${hd}<span class="tag t-bad">실패</span>${r.ms ? `<span class="sc">${sec(r.ms)}</span>` : ''}</div><div class="cbody"><div class="err">${esc(r.error)}</div>${r.raw ? `<details><summary>모델이 보낸 원문</summary><pre>${esc(r.raw)}</pre></details>` : ''}</div>${foot}</div>`;
  const [bc, bt] = { ok: ['t-ok', '동의'], warn: ['t-warn', '부분 동의'], bad: ['t-bad', '반대'] }[r.v] || ['t-n', r.v];
  const asking = S.jobs.has('ask:' + key);
  const thread = (r.thread || []).map(t => `<div class="qa"><div class="q">Q. ${esc(t.q)}</div>${t.error ? `<div class="err">${esc(t.error)}</div>` : `<div class="body">${md(t.a)}</div>`}</div>`).join('');
  return `<div class="card">${hd}<span class="tag ${bc}">${bt}</span><span class="sc">신뢰도 ${r.s}${r.ms ? ' · ' + sec(r.ms) : ''}</span></div><div class="cbody"><p>${esc(r.sum)}</p>${r.iss.map(i => `<button class="iss"${i.c ? ` data-hl="${esc(i.c)}"` : ''} style="--k:var(--${i.k})"><b>${i.c ? esc(i.c.replace('c', '')) + '번 ' : ''}${i.k === 'bad' ? '오류' : '보완'}</b>${esc(i.t)}${i.ev ? `<span>근거: ${esc(i.ev)}</span>` : ''}</button>`).join('')}${thread}${asking ? `<div class="qa"><div class="q">Q. ${esc(S.ask[key + ':q'] || '')}</div><div class="typing"><span><i></i><i></i><i></i></span><span data-since="${S.ask[key + ':t']}">0초</span></div></div>` : `<form class="ask" data-ask="${esc(key)}"><input type="text" placeholder="이 검수자에게 더 묻기" value="${esc(S.ask[key] || '')}" data-askin="${esc(key)}" aria-label="검수자에게 질문"><button class="btn sm" type="submit">묻기</button></form>`}</div>${foot}</div>`;
}
function draw() { chips(); usagePanel(); themeBtns(); comp(); side(); chat(); rev(); dlg(); }

// ================================================================ 동작
async function refreshList() { try { S.sessions = await api('GET', '/api/sessions'); side(); } catch {} }
async function openSession(id) {
  try {
    S.sess = await api('GET', `/api/sessions/${id}`); S.sid = id;
    try { localStorage.setItem('consensus.last', id); } catch {}
    pickTarget(); $('side').classList.remove('open'); draw(); scrollEnd();
  } catch (e) { toast(e.message); }
}
async function newSession() {
  const s = await api('POST', '/api/sessions');
  S.sess = s; S.sid = s.id; S.target = null;
  try { localStorage.setItem('consensus.last', s.id); } catch {}
  await refreshList(); draw();
}
function scrollEnd() { const t = $('thread'); t.scrollTop = t.scrollHeight; }
function view(v) {
  S.view = v; $('main').dataset.v = v;
  $('tab-chat').setAttribute('aria-selected', v === 'chat'); $('tab-rev').setAttribute('aria-selected', v === 'rev');
}
const narrow = () => innerWidth <= 760;

async function runMain(kind, payload, localMsgs) {
  if (S.jobs.has('main')) { toast('메인 모델이 이미 답을 쓰는 중입니다.'); return; }
  if (!S.sid) await newSession();
  const sid = S.sid, ac = new AbortController();
  S.jobs.set('main', ac);
  if (localMsgs) S.sess.msgs.push(...localMsgs);
  draw(); scrollEnd();
  try {
    const url = kind === 'chat' ? `/api/sessions/${sid}/chat` : kind === 'apply' ? `/api/sessions/${sid}/messages/${payload.mid}/apply` : `/api/sessions/${sid}/messages/${payload.mid}/retry`;
    const r = await api('POST', url, { ...payload, main: S.cfg.main }, ac.signal);
    if (S.sid === sid) {
      if (localMsgs) S.sess.msgs.splice(S.sess.msgs.length - localMsgs.length, localMsgs.length);
      if (r.user) S.sess.msgs.push(r.user);
      if (kind === 'retry') { const i = S.sess.msgs.findIndex(x => x.id === payload.mid); if (i >= 0) S.sess.msgs[i] = r.assistant; }
      else S.sess.msgs.push(r.assistant);
      if (r.title) S.sess.title = r.title;
      if (r.assistant.segs) S.target = r.assistant.id;
    }
  } catch (e) {
    if (S.sid === sid) {
      if (e.name === 'AbortError') { S.jobs.delete('main'); setTimeout(() => S.sid === sid && openSession(sid), 700); return; }
      const a = [...S.sess.msgs].reverse().find(x => x.role === 'assistant' && x.pending);
      if (a) { delete a.pending; a.error = e.message; }
      else toast(e.message);
    }
  } finally {
    if (S.jobs.get('main') === ac) S.jobs.delete('main');
    draw(); scrollEnd(); refreshList(); loadUsage();
  }
}
function sendText(text) {
  const files = (S.sess?.files || []).map(f => f.name);
  runMain('chat', { text }, [{ id: 'tmp-u', role: 'user', text, files, ts: Date.now() }, { id: 'tmp-a', role: 'assistant', ...S.cfg.main, pending: true, ts: Date.now() }]);
}
function applyReviews(mid) {
  const m = msgById(mid); const n = doneRevs(m).reduce((a, [, r]) => a + r.iss.length, 0);
  runMain('apply', { mid }, [{ id: 'tmp-u', role: 'user', text: `검수 의견 ${n}건 반영 요청`, ts: Date.now() }, { id: 'tmp-a', role: 'assistant', ...S.cfg.main, pending: true, ts: Date.now(), rev: true }]);
  if (narrow()) view('chat');
}
function retry(mid) {
  const m = msgById(mid); if (!m) return;
  Object.assign(m, S.cfg.main, { pending: true, ts: Date.now() }); delete m.error;
  runMain('retry', { mid });
}

async function review(slotId, mid) {
  const sid = S.sid, m = msgById(mid); if (!m) return;
  const slot = S.cfg.slots.find(s => s.id === slotId) || m.reviews?.[slotId];
  if (!slot) return;
  const key = `rv:${mid}:${slotId}`;
  S.jobs.get(key)?.abort();
  const ac = new AbortController(); S.jobs.set(key, ac);
  m.reviews = m.reviews || {};
  m.reviews[slotId] = { cli: slot.cli, model: slot.model, pending: true, ts: Date.now(), thread: [] };
  S.target = mid; draw();
  try {
    const r = await api('POST', `/api/sessions/${sid}/messages/${mid}/review`, { slotId, model: { cli: slot.cli, model: slot.model }, instructions: S.cfg.prompt, timeout: +S.cfg.timeout || 0 }, ac.signal);
    if (S.sid === sid && S.jobs.get(key) === ac) { const mm = msgById(mid); if (mm) mm.reviews[slotId] = r.review; }
  } catch (e) {
    if (S.sid === sid && S.jobs.get(key) === ac) { const mm = msgById(mid); if (mm) mm.reviews[slotId] = { cli: slot.cli, model: slot.model, error: e.name === 'AbortError' ? '중지했습니다.' : e.message, ts: Date.now() }; }
  } finally {
    if (S.jobs.get(key) === ac) S.jobs.delete(key);
    draw(); refreshList(); loadUsage();
  }
}
async function ask(key, q) {
  const [mid, slotId] = key.split(':'), sid = S.sid;
  const jk = 'ask:' + key, ac = new AbortController();
  S.jobs.set(jk, ac); S.ask[key] = ''; S.ask[key + ':q'] = q; S.ask[key + ':t'] = Date.now(); rev();
  try {
    const r = await api('POST', `/api/sessions/${sid}/messages/${mid}/reviews/${slotId}/ask`, { question: q, timeout: +S.cfg.timeout || 0 }, ac.signal);
    if (S.sid === sid) { const m = msgById(mid); if (m) m.reviews[slotId] = r.review; }
  } catch (e) { toast(e.message); S.ask[key] = q; }
  finally { S.jobs.delete(jk); rev(); }
}
async function upload(list) {
  list = [...list]; if (!list.length) return;
  if (!S.sid) await newSession();
  const sid = S.sid;
  S.uploading += list.length; comp();
  for (const f of list) {
    try {
      const r = await fetch(`/api/sessions/${sid}/files?name=${encodeURIComponent(f.name)}`, { method: 'PUT', body: f });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || r.statusText);
      if (S.sid === sid) S.sess.files = j.files;
    } catch (e) { toast(`${f.name}: ${e.message}`); }
    finally { S.uploading--; comp(); }
  }
  rev();
}

// ================================================================ 설정 대화상자
function dlg() {
  const D = S.D;
  if (!D) { $('dlg').innerHTML = ''; return; }
  const clash = D.slots.some(s => same(s, D.main));
  $('dlg').innerHTML = `<div class="ov" id="ov"><div class="dlg" role="dialog" aria-modal="true" aria-labelledby="dt"><header><h2 id="dt">모델 설정</h2><p>대화할 메인 모델과 답변을 검수할 모델들을 정합니다. 이 브라우저에 저장됩니다.</p></header><div class="in">
  <section><h3>메인 대화 모델</h3><p class="sub">왼쪽 대화창에서 답을 쓰는 모델입니다. 대화 중에도 입력창 위에서 바꿀 수 있고, 바꾸면 다음 답부터 적용됩니다.</p>
  <div class="row"><select class="sel" id="d-main" aria-label="메인 모델">${allOpts(D.main.cli, D.main.model)}</select>${D.main.cli === 'claude' ? `<label for="d-eff" class="sub" style="margin:0">노력</label><select class="sel" id="d-eff">${['low', 'medium', 'high', 'xhigh', 'max'].map(x => `<option${x === (D.main.effort || 'high') ? ' selected' : ''}>${x}</option>`).join('')}</select>` : ''}</div>
  <details><summary>실행 명령</summary><pre>${esc(mainCmd(D.main))}</pre></details></section>
  <section><h3>기본 검수 패널</h3><p class="sub">"패널 전체 검수"를 누르면 이 모델들이 동시에 검수합니다. <b>빠른 검수</b>로 고른 하나는 답변마다 붙는 첫 번째 버튼이 됩니다.</p>
  ${D.slots.map(s => `<div class="dslot"><label><input type="radio" name="quick" value="${esc(s.id)}"${s.id === D.quick ? ' checked' : ''}>빠른 검수</label><span class="tag t-n mono">${s.cli}</span><select class="sel" data-dslot="${esc(s.id)}" aria-label="검수 모델">${allOpts(s.cli, s.model)}</select><button class="x" data-drm="${esc(s.id)}" aria-label="빼기">×</button></div>`).join('') || '<p class="sub">검수자가 없습니다.</p>'}
  ${clash ? '<div class="warn">메인과 같은 모델이 검수 패널에 있습니다. 같은 모델은 같은 실수를 놓치기 쉬우니 다른 모델을 권합니다.</div>' : ''}
  <div class="row" style="margin-top:10px">${CLIS.map(k => `<button class="btn sm" data-dadd="${k}"><i class="dot" style="--c:${COL[k]}"></i>+ <span class="mono">${k}</span></button>`).join('')}</div></section>
  <section><h3>Codex 모델</h3><p class="sub">codex는 모델 목록을 알려주지 않습니다. 쓸 모델 이름을 쉼표로 적으면 선택지에 나타납니다. 비우면 codex 설정의 기본 모델을 씁니다.${cliState('codex').ok ? '' : ` 지금 상태: ${cliState('codex').why}. 구독 후 터미널에서 <code>codex login</code>을 실행하세요.`}</p><div class="row"><input type="text" id="d-cx" value="${esc(D.codexModels)}" placeholder="예: 모델 이름1, 모델 이름2" aria-label="codex 모델 이름"></div></section>
  <section><h3>검수 지시문</h3><p class="sub">모든 검수 모델에게 답변, 원래 요청, 자료 목록과 함께 보냅니다. 출력 형식(JSON)은 앱이 따로 붙입니다.</p><textarea id="d-prompt" aria-label="검수 지시문">${esc(D.prompt)}</textarea>
  <div class="row" style="margin-top:10px"><label for="d-to" class="sub" style="margin:0">검수 제한 시간</label><select class="sel" id="d-to">${[['120', '2분'], ['300', '5분'], ['600', '10분'], ['0', '제한 없음']].map(([v, l]) => `<option value="${v}"${v === String(D.timeout) ? ' selected' : ''}>${l}</option>`).join('')}</select></div></section>
  </div><footer><button class="btn sp" id="d-reset">기본값으로</button><button class="btn" id="d-cancel">취소</button><button class="btn pri" id="d-save">저장</button></footer></div></div>`;
}
function openSet() { S.D = structuredClone(S.cfg); dlg(); $('d-save').focus(); }

// ================================================================ 이벤트
document.addEventListener('input', e => {
  const t = e.target;
  if (t.id === 'd-prompt' && S.D) S.D.prompt = t.value;
  if (t.id === 'd-cx' && S.D) S.D.codexModels = t.value;
  if (t.dataset.askin) S.ask[t.dataset.askin] = t.value;
  if (t.id === 'q') { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 200) + 'px'; }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape') { if (S.D) { S.D = null; dlg(); } else if (S.menu) { S.menu = false; rev(); } } });
document.addEventListener('change', e => {
  const t = e.target, D = S.D;
  if (D && t.closest('#dlg')) {
    if (t.id === 'd-main') { Object.assign(D.main, splitOpt(t.value)); dlg(); }
    else if (t.id === 'd-eff') D.main.effort = t.value;
    else if (t.id === 'd-to') D.timeout = t.value;
    else if (t.name === 'quick') D.quick = t.value;
    else if (t.dataset.dslot) { Object.assign(D.slots.find(s => s.id === t.dataset.dslot), splitOpt(t.value)); dlg(); }
    return;
  }
  if (t.dataset.slot) { Object.assign(S.cfg.slots.find(s => s.id === t.dataset.slot), splitOpt(t.value)); saveCfg(); draw(); return; }
  if (t.id === 'mm') { Object.assign(S.cfg.main, splitOpt(t.value)); saveCfg(); draw(); return; }
  if (t.id === 'me') { S.cfg.main.effort = t.value; saveCfg(); comp(); return; }
  if (t.id === 'fi') { upload(t.files); t.value = ''; }
});
document.addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target;
  if (f.id === 'form') {
    if (S.jobs.has('main')) { S.jobs.get('main').abort(); return; }
    const v = $('q').value.trim(); if (!v) return;
    $('q').value = ''; $('q').style.height = 'auto';
    sendText(v);
  } else if (f.dataset.ask) {
    const q = (S.ask[f.dataset.ask] || '').trim(); if (q) ask(f.dataset.ask, q);
  }
});
$('q').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('form').requestSubmit(); } });
document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (S.D) {
    if (e.target.id === 'ov' || b?.id === 'd-cancel') { S.D = null; dlg(); return; }
    if (!b) return;
    if (b.id === 'd-save') { S.cfg = S.D; S.D = null; if (!S.cfg.slots.some(s => s.id === S.cfg.quick)) S.cfg.quick = S.cfg.slots[0]?.id; saveCfg(); draw(); toast('설정을 저장했습니다.'); return; }
    if (b.id === 'd-reset') { const p = S.D.codexModels; S.D = structuredClone(DEF); S.D.codexModels = p; dlg(); return; }
    if (b.dataset.dadd) { const k = b.dataset.dadd, id = newSlotId(); S.D.slots.push({ id, cli: k, model: models(k)[0]?.[0] ?? '' }); if (S.D.slots.length === 1) S.D.quick = id; dlg(); return; }
    if (b.dataset.drm) { S.D.slots = S.D.slots.filter(s => s.id !== b.dataset.drm); if (S.D.quick === b.dataset.drm) S.D.quick = S.D.slots[0]?.id; dlg(); return; }
    return;
  }
  if (S.menu && !b?.closest('.pop')) { S.menu = false; rev(); }
  if (S.armed && !b?.dataset.del) { S.armed = null; side(); }
  if (!b) return;
  const d = b.dataset;
  if (b.id === 'setbtn' || b.id === 'setbtn2') return openSet();
  if (S.uopen && !b?.closest('#usage') && !b?.dataset.usage) { S.uopen = false; usagePanel(); chips(); }
  if (b.id === 'clire') { S.clis = null; chips(); loadUsage(true); try { S.clis = await api('GET', '/api/clis?force=1'); } catch (er) { toast(er.message); } draw(); return; }
  if (d.usage) { S.uopen = !S.uopen; chips(); usagePanel(); if (S.uopen) loadUsage(); return; }
  if (d.themeSet) return setTheme(d.themeSet);
  if (b.id === 'urefresh') { loadUsage(true); return; }
  if (b.id === 'uprobe') { S.probing = true; usagePanel(); try { const r = await api('POST', '/api/usage/claude'); S.usage = { ...(S.usage || {}), claude: r.claude }; } catch (er) { toast(er.message); } S.probing = false; chips(); usagePanel(); return; }
  if (b.id === 'sidebtn') { $('side').classList.toggle('open'); return; }
  if (b.id === 'newbtn') { if (S.sess && !S.sess.msgs.length && !(S.sess.files || []).length) { $('side').classList.remove('open'); $('q').focus(); return; } await newSession(); $('side').classList.remove('open'); $('q').focus(); return; }
  if (b.id === 'tab-chat') return view('chat');
  if (b.id === 'tab-rev') return view('rev');
  if (d.open) return openSession(d.open);
  if (d.del) {
    if (S.armed !== d.del) { S.armed = d.del; side(); return; }
    S.armed = null;
    try { await api('DELETE', `/api/sessions/${d.del}`); if (S.sid === d.del) { S.sid = null; S.sess = null; S.target = null; } await refreshList(); draw(); } catch (er) { toast(er.message); }
    return;
  }
  if (d.ex) { $('q').value = EXAMPLES[+d.ex][1]; $('q').focus(); $('q').dispatchEvent(new Event('input', { bubbles: true })); return; }
  if (d.rf) { try { const j = await api('DELETE', `/api/sessions/${S.sid}/files?name=${encodeURIComponent(d.rf)}`); S.sess.files = j.files; comp(); rev(); } catch (er) { toast(er.message); } return; }
  if (d.stop === 'main') { S.jobs.get('main')?.abort(); return; }
  if (d.stopr) { S.jobs.get('rv:' + d.stopr)?.abort(); return; }
  if (d.retry) return retry(d.retry);
  if (d.copy) { const m = msgById(d.copy); try { await navigator.clipboard.writeText(m.md); toast('답변을 복사했습니다.'); } catch { toast('복사하지 못했습니다.'); } return; }
  if (d.show) { S.target = d.show; draw(); if (narrow()) view('rev'); return; }
  if (d.send) {
    const ids = d.send === 'quick' ? [quickSlot()?.id].filter(Boolean) : S.cfg.slots.map(s => s.id);
    if (!ids.length) { toast('검수 패널이 비어 있습니다. 설정에서 검수 모델을 추가하세요.'); return; }
    ids.forEach(id => review(id, d.m));
    if (narrow()) view('rev');
    return;
  }
  if (b.id === 'addbtn') { S.menu = !S.menu; rev(); return; }
  if (d.add) { S.menu = false; const id = newSlotId(); S.cfg.slots.push({ id, cli: d.add, model: models(d.add)[0]?.[0] ?? '' }); if (S.cfg.slots.length === 1) S.cfg.quick = id; saveCfg(); if (S.target) review(id, S.target); else draw(); return; }
  if (d.rm) { S.cfg.slots = S.cfg.slots.filter(s => s.id !== d.rm); if (S.cfg.quick === d.rm) S.cfg.quick = S.cfg.slots[0]?.id; saveCfg(); draw(); return; }
  if (d.re) return review(d.re, S.target);
  if (d.hl) {
    if (narrow()) view('chat');
    const el = document.querySelector(`#msg-${CSS.escape(S.target)} .seg[data-c="${CSS.escape(d.hl)}"]`);
    if (el) { document.querySelectorAll('.seg.hl').forEach(x => x.classList.remove('hl')); el.classList.add('hl'); el.scrollIntoView({ block: 'center', behavior: 'smooth' }); setTimeout(() => el.classList.remove('hl'), 1800); }
    return;
  }
  if (b.id === 'apply') return applyReviews(S.target);
});
// 끌어다 놓기로 자료 올리기
{
  const c = $('chat'); let n = 0;
  c.addEventListener('dragenter', e => { if ([...e.dataTransfer.types].includes('Files')) { n++; c.classList.add('dragging'); } });
  c.addEventListener('dragleave', () => { if (--n <= 0) { n = 0; c.classList.remove('dragging'); } });
  c.addEventListener('dragover', e => e.preventDefault());
  c.addEventListener('drop', e => { e.preventDefault(); n = 0; c.classList.remove('dragging'); if (e.dataTransfer.files.length) upload(e.dataTransfer.files); });
}
setInterval(() => document.querySelectorAll('[data-since]').forEach(el => { el.textContent = sec(Date.now() - +el.dataset.since); }), 1000);

// ================================================================ 시작
(async () => {
  draw();
  api('GET', '/api/clis').then(c => { S.clis = c; draw(); }).catch(() => toast('CLI 상태를 확인하지 못했습니다.'));
  await refreshList();
  let last = null; try { last = localStorage.getItem('consensus.last'); } catch {}
  const pick = S.sessions.find(s => s.id === last) || S.sessions[0];
  if (pick) await openSession(pick.id); else draw();
  loadUsage();
  setInterval(() => loadUsage(), 120000);
  if (location.hash === '#settings') openSet();
  if (location.hash === '#usage') { S.uopen = true; await loadUsage(); }
})();
}
