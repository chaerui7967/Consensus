// Consensus 로컬 서버: 메인 모델 답변을 다른 LLM CLI들로 교차 검수한다.
// 외부 의존성 없음. 실행: node server.js  (기본 http://127.0.0.1:4317)
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUB = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const SESS = path.join(DATA, 'sessions');
const TMP = path.join(DATA, 'tmp');
const PORT = Number(process.env.PORT) || 4317;
const HOST = '127.0.0.1';
const IS_WIN = process.platform === 'win32';
fs.mkdirSync(SESS, { recursive: true });
fs.mkdirSync(TMP, { recursive: true });

const rid = () => crypto.randomBytes(6).toString('hex');
class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

// ---------------------------------------------------------------- 프로세스 실행
function killTree(pid) {
  if (!pid) return;
  if (IS_WIN) spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  else { try { process.kill(pid, 'SIGTERM'); } catch {} }
}

function run(cmd, args, { cwd, input, timeoutMs = 0, signal } = {}) {
  return new Promise(resolve => {
    const env = { ...process.env };
    delete env.CLAUDECODE; delete env.CLAUDE_CODE_ENTRYPOINT;
    let child;
    try { child = spawn(cmd, args, { cwd, env, windowsHide: true }); }
    catch (e) { return resolve({ code: -1, out: '', err: e.message, missing: true }); }
    let out = '', err = '', done = false, killed = null, timer;
    const onAbort = () => { killed = 'aborted'; killTree(child.pid); };
    const finish = o => {
      if (done) return; done = true; clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ out, err, killed, ...o });
    };
    if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort); }
    if (timeoutMs > 0) timer = setTimeout(() => { killed = 'timeout'; killTree(child.pid); }, timeoutMs);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => finish({ code: -1, err: err + e.message, missing: e.code === 'ENOENT' }));
    child.on('close', code => finish({ code }));
    child.stdin.on('error', () => {});
    child.stdin.end(input ?? '', 'utf8');
  });
}

// codex는 npm 전역 설치(.ps1/.cmd)라 node로 진입 파일을 직접 실행한다
function codexCmd() {
  const cands = [process.env.CODEX_JS,
    path.join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
    '/usr/local/lib/node_modules/@openai/codex/bin/codex.js', '/usr/lib/node_modules/@openai/codex/bin/codex.js'];
  for (const c of cands) if (c && fs.existsSync(c)) return [process.execPath, [c]];
  return IS_WIN ? null : ['codex', []];
}

// ---------------------------------------------------------------- CLI 감지
const CLAUDE_MODELS = [['claude-opus-5-5', 'Claude Opus 5.5'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['claude-fable-5-2', 'Claude Fable 5.2']];
let cliCache = null, cliPending = null;
async function detect(force) {
  if (cliCache && !force) return cliCache;
  if (cliPending) return cliPending;
  cliPending = (async () => {
    const cx = codexCmd();
    const [cv, am, xv, xl] = await Promise.all([
      run('claude', ['--version'], { timeoutMs: 30000 }),
      run('agy', ['models'], { timeoutMs: 60000 }),
      cx ? run(cx[0], [...cx[1], '--version'], { timeoutMs: 30000 }) : { code: -1, out: '', err: '' },
      cx ? run(cx[0], [...cx[1], 'login', 'status'], { timeoutMs: 30000 }) : { code: -1, out: '', err: '' }
    ]);
    const agyModels = am.out.split(/\r?\n/).map(l => l.split('\t')).filter(p => p.length >= 2 && /^[\w.-]+$/.test(p[0].trim())).map(p => [p[0].trim(), p[1].trim()]);
    const loginTxt = xl.out + xl.err;
    cliCache = {
      claude: { ok: cv.code === 0, ver: (cv.out.match(/[\d.]+/) || [''])[0], models: CLAUDE_MODELS },
      agy: { ok: am.code === 0 && agyModels.length > 0, ver: '', models: agyModels, note: am.code === 0 ? '' : (am.err || am.out).trim().slice(-200) },
      codex: { ok: xv.code === 0, ver: (xv.out.match(/[\d.]+/) || [''])[0], loggedIn: xl.code === 0 && !/not logged in/i.test(loginTxt), models: [['', 'Codex 기본 모델']] }
    };
    cliPending = null;
    return cliCache;
  })();
  return cliPending;
}

// ---------------------------------------------------------------- 사용량 (5시간·주간 할당)
// 형식: { ts, groups: [{ name, windows: [{ key: '5h'|'week', used: 0~1, resetsAt: ms|null }] }] }
const USAGE_FILE = path.join(DATA, 'usage.json');
const usage = { claude: null, agy: null, agyAt: 0 };
try { usage.claude = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8')).claude || null; } catch {}
function noteClaudeUsage(info) {
  const w = info?.unifiedWindows; if (!w) return;
  const win = (key, x) => x ? { key, used: Number(x.utilization) || 0, resetsAt: x.resetsAt ? x.resetsAt * 1000 : null, status: x.status || '' } : null;
  usage.claude = { ts: Date.now(), groups: [{ name: 'Claude', windows: [win('5h', w.five_hour), win('week', w.seven_day)].filter(Boolean) }] };
  fsp.writeFile(USAGE_FILE, JSON.stringify({ claude: usage.claude })).catch(() => {});
}
async function agyUsage(force) {
  if (!force && usage.agy && Date.now() - usage.agyAt < 60000) return usage.agy;
  const r = await run('agy', ['usage', '--json'], { timeoutMs: 30000 });
  const j = tryJSON(r.out.trim());
  const groups = j?.command?.data?.groups;
  if (!Array.isArray(groups)) return usage.agy;
  const t = s => { const v = Date.parse(s); return v > 86400000 ? v : null; };
  usage.agy = { ts: Date.now(), groups: groups.map(g => ({
    name: g.name === 'Gemini Models' ? 'Gemini' : g.name === 'Claude and GPT models' ? 'Claude·GPT (agy)' : g.name,
    windows: (g.buckets || []).map(b => ({ key: b.window === '5h' ? '5h' : 'week', used: Math.max(0, 1 - (Number(b.remaining_fraction) || 0)), resetsAt: t(b.reset_time) }))
      .sort((a, b) => a.key === '5h' ? -1 : b.key === '5h' ? 1 : 0)
  })) };
  usage.agyAt = Date.now();
  return usage.agy;
}

// ---------------------------------------------------------------- 모델 실행
const REVIEW_SCHEMA = {
  type: 'object', additionalProperties: false,
  required: ['verdict', 'score', 'summary', 'issues', 'missing'],
  properties: {
    verdict: { type: 'string', enum: ['ok', 'warn', 'bad'] },
    score: { type: 'integer' },
    summary: { type: 'string' },
    issues: { type: 'array', items: { type: 'object', additionalProperties: false, required: ['id', 'level', 'reason', 'evidence'],
      properties: { id: { type: 'string' }, level: { type: 'string', enum: ['warn', 'bad'] }, reason: { type: 'string' }, evidence: { type: 'string' } } } },
    missing: { type: 'array', items: { type: 'string' } }
  }
};
const SCHEMA_FILE = path.join(TMP, 'review.schema.json');
fs.writeFileSync(SCHEMA_FILE, JSON.stringify(REVIEW_SCHEMA));

const tryJSON = s => { try { return JSON.parse(s); } catch { return null; } };
function extractJSON(s) {
  if (!s) return null;
  const f = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (f && tryJSON(f[1])) return tryJSON(f[1]);
  for (let i = s.indexOf('{'); i >= 0; i = s.indexOf('{', i + 1)) {
    for (let j = s.lastIndexOf('}'); j > i; j = s.lastIndexOf('}', j - 1)) { const v = tryJSON(s.slice(i, j + 1)); if (v) return v; }
  }
  return null;
}
function errText(cli, r, timeoutSec) {
  if (r.killed === 'timeout') return `시간 초과 (${timeoutSec}초). 설정에서 제한 시간을 늘릴 수 있습니다.`;
  if (r.killed === 'aborted') return '중지했습니다.';
  if (r.missing) return `${cli} CLI를 찾을 수 없습니다. 설치되어 있고 PATH에 있는지 확인하세요.`;
  const t = (r.err || r.out || '').trim();
  if (cli === 'codex' && /401|not logged in|authentication/i.test(t)) return 'codex 로그인이 필요합니다. 터미널에서 codex login 을 실행하세요.';
  return t.split(/\r?\n/).filter(Boolean).slice(-6).join('\n').slice(-800) || `${cli} 종료 코드 ${r.code}`;
}

async function runModel({ cli, model, effort, cwd, prompt, schema, timeoutSec = 0, signal }) {
  const t0 = Date.now();
  const timeoutMs = timeoutSec * 1000;
  const fail = error => ({ ok: false, error, ms: Date.now() - t0 });
  let r, text = '', json = null;
  if (cli === 'claude') {
    // stream-json: 마지막 result 줄에 답이, rate_limit_event 줄에 5시간·주간 사용률이 온다
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
      '--allowedTools', 'Read', 'Grep', 'Glob', 'WebSearch', 'WebFetch',
      '--disallowedTools', 'Bash', 'Edit', 'Write', 'NotebookEdit'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    if (schema) args.push('--json-schema', JSON.stringify(schema));
    r = await run('claude', args, { cwd, input: prompt, timeoutMs, signal });
    let j = null;
    for (const line of r.out.split(/\r?\n/)) {
      const ev = line.trim().startsWith('{') ? tryJSON(line) : null;
      if (!ev) continue;
      if (ev.type === 'rate_limit_event') noteClaudeUsage(ev.rate_limit_info);
      if (ev.type === 'result') j = ev;
    }
    if (!j || r.killed) return fail(errText(cli, r, timeoutSec));
    if (j.is_error) return fail(String(j.result || j.subtype || 'claude 오류'));
    text = j.result ?? ''; json = j.structured_output ?? null;
  } else if (cli === 'agy') {
    const args = ['--output-format', 'json', '--mode', 'plan'];
    if (model) args.push('--model', model);
    if (schema) args.push('--json-schema', SCHEMA_FILE);
    let p = prompt, pf = null;
    if (p.length > 7000) {   // Windows 명령줄 길이 제한: 긴 프롬프트는 파일로 넘긴다
      pf = path.join(TMP, `prompt-${rid()}.md`);
      await fsp.writeFile(pf, p, 'utf8');
      args.push('--add-dir', TMP);
      p = `다음 파일을 읽고 그 안의 지시를 그대로 수행하라. 이 안내문이나 파일 경로는 답에 언급하지 마라.\n${pf}`;
    }
    args.push('-p=' + p);
    r = await run('agy', args, { cwd, timeoutMs, signal });
    if (pf) fsp.unlink(pf).catch(() => {});
    const j = tryJSON(r.out.trim()) || extractJSON(r.out);
    if (!j || r.killed) return fail(errText(cli, r, timeoutSec));
    if (j.status && j.status !== 'SUCCESS') return fail(String(j.error || j.message || j.status));
    text = j.response ?? ''; json = j.structured_output ?? null;
  } else if (cli === 'codex') {
    const cx = codexCmd();
    if (!cx) return fail('codex CLI를 찾을 수 없습니다.');
    const outFile = path.join(TMP, `codex-${rid()}.txt`);
    const args = [...cx[1], 'exec', '-s', 'read-only', '--skip-git-repo-check', '--ephemeral', '--color', 'never', '-C', cwd, '-o', outFile];
    if (model) args.push('-m', model);
    if (schema) args.push('--output-schema', SCHEMA_FILE);
    r = await run(cx[0], args, { cwd, input: prompt, timeoutMs, signal });
    text = await fsp.readFile(outFile, 'utf8').catch(() => '');
    fsp.unlink(outFile).catch(() => {});
    if (!text.trim() || r.killed) return fail(errText(cli, r, timeoutSec));
  } else return fail(`알 수 없는 CLI: ${cli}`);
  if (schema && !json) json = extractJSON(text);
  return { ok: true, text: String(text).trim(), json, ms: Date.now() - t0 };
}

// ---------------------------------------------------------------- 세션 저장
const cache = new Map();
const saving = new Map();
function sdir(id) {
  if (!/^[a-z0-9]{6,40}$/.test(id || '')) throw new HttpError(400, '잘못된 세션 id');
  return path.join(SESS, id);
}
const fdir = id => path.join(sdir(id), 'files');
async function load(id) {
  if (cache.has(id)) return cache.get(id);
  let s;
  try { s = JSON.parse(await fsp.readFile(path.join(sdir(id), 'session.json'), 'utf8')); }
  catch { throw new HttpError(404, '대화를 찾을 수 없습니다'); }
  for (const m of s.msgs) {   // 서버가 꺼질 때 돌던 작업은 중단 처리
    if (m.pending) { delete m.pending; m.error = '서버가 다시 시작되어 중단되었습니다.'; }
    for (const k in m.reviews || {}) { const rv = m.reviews[k]; if (rv.pending) { delete rv.pending; rv.error = '서버가 다시 시작되어 중단되었습니다.'; } }
  }
  cache.set(id, s);
  return s;
}
function persist(s) {
  s.updated = Date.now();
  const file = path.join(sdir(s.id), 'session.json');
  const p = (saving.get(s.id) || Promise.resolve()).then(async () => {
    const data = JSON.stringify(s);
    await fsp.writeFile(file + '.tmp', data, 'utf8');
    await fsp.rename(file + '.tmp', file);
  }).catch(e => console.error('저장 실패', e));
  saving.set(s.id, p);
  return p;
}
async function listFiles(id) {
  const d = fdir(id);
  const names = await fsp.readdir(d).catch(() => []);
  const out = [];
  for (const n of names) { const st = await fsp.stat(path.join(d, n)).catch(() => null); if (st?.isFile()) out.push({ name: n, size: st.size }); }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}
function safeName(n) {
  const b = path.basename(String(n || '')).replace(/[\x00-\x1f\\/:*?"<>|]/g, '_').replace(/^\.+/, '').trim().slice(0, 150);
  if (!b) throw new HttpError(400, '파일 이름이 잘못되었습니다');
  return b;
}

// ---------------------------------------------------------------- 답변을 검수 항목으로 나누기
const LI = /^(\s{0,3})([-*+]|\d+[.)])\s+/;
function segment(md) {
  const L = String(md).replace(/\r\n?/g, '\n').split('\n');
  const blocks = []; let b = []; let code = false;
  const flush = () => { if (b.length) blocks.push({ lines: b, code: false }); b = []; };
  for (const ln of L) {
    if (code) { blocks.at(-1).lines.push(ln); if (/^\s*(```|~~~)/.test(ln)) code = false; continue; }
    if (/^\s*(```|~~~)/.test(ln)) { flush(); blocks.push({ lines: [ln], code: true }); code = true; continue; }
    if (!ln.trim()) { flush(); continue; }
    b.push(ln);
  }
  flush();
  const segs = [];
  for (const bl of blocks) {
    const text = bl.lines.join('\n');
    if (bl.code || (/^\s{2,}\S/.test(bl.lines[0]) && !LI.test(bl.lines[0]) && segs.length)) {
      if (segs.length) segs.at(-1).md += '\n\n' + text; else segs.push({ md: text, claim: false });
      continue;
    }
    const rest = [...bl.lines];
    while (rest.length && /^#{1,6}\s/.test(rest[0])) segs.push({ md: rest.shift(), claim: false });
    if (!rest.length) continue;
    if (/^\s*(---+|\*\*\*+)\s*$/.test(rest[0]) && rest.length === 1) { segs.push({ md: rest[0], claim: false }); continue; }
    if (LI.test(rest[0])) {
      let cur = null;
      for (const ln of rest) {
        const m = ln.match(LI);
        if (m && m[1].length < 2) { cur = { md: ln, claim: true }; segs.push(cur); }
        else if (cur) cur.md += '\n' + ln;
        else { cur = { md: ln, claim: true }; segs.push(cur); }
      }
      continue;
    }
    segs.push({ md: rest.join('\n'), claim: true });
  }
  let c = 0, h = 0;
  for (const s of segs) s.id = s.claim ? 'c' + (++c) : 'h' + (++h);
  return segs;
}

// ---------------------------------------------------------------- 프롬프트
const label = (cli, model) => {
  const list = cliCache?.[cli]?.models || [];
  return (list.find(x => x[0] === model) || [model, model || `${cli} 기본 모델`])[1];
};
function filesNote(files, forReview) {
  if (!files.length) return forReview ? '첨부 자료 없음. 일반 지식으로 판단하라.' : '';
  return `작업 폴더(현재 디렉터리)에 사용자가 첨부한 자료가 있다: ${files.map(f => f.name).join(', ')}.\n` +
    (forReview ? '판정하기 전에 관련 파일을 직접 열어 답변과 대조하라. 자료에 없는 내용을 자료에 있다고 쓴 항목은 bad다.'
      : '자료에 관한 요청이면 반드시 파일을 직접 열어 확인하고, 자료 내용을 쓸 때는 파일명과 위치(쪽, 절)를 밝혀라. 자료에 없는 내용을 자료에 있다고 쓰지 마라.');
}
function mainPrompt(history, request, files) {
  const hist = history.filter(m => !m.error && !m.pending).slice(-24);
  return [
    '너는 사용자의 작업을 돕는 어시스턴트다. 답은 한국어 마크다운으로 쓴다.',
    filesNote(files, false),
    '이 답변은 다른 AI들이 문단·목록 항목 단위로 검수한다. 주장 하나를 한 문단이나 한 목록 항목에 담아라. 도구 사용 과정은 쓰지 말고 최종 답만 써라.',
    hist.length ? '## 지금까지의 대화\n\n' + hist.map(m => m.role === 'user' ? `### 사용자\n${m.prompt || m.text}` : `### 어시스턴트\n${m.md}`).join('\n\n') : '',
    `## 이번 요청\n${request}`
  ].filter(Boolean).join('\n\n');
}
function reviewContext(msg, userMsg, files, instructions) {
  return [
    instructions,
    `## 사용자의 요청\n${userMsg ? (userMsg.prompt || userMsg.text) : '(없음)'}`,
    `## 검수할 답변 (작성: ${label(msg.cli, msg.model)})\n각 항목 앞의 [c번호]가 항목 id다.\n\n` + msg.segs.filter(s => s.claim).map(s => `[${s.id}] ${s.md}`).join('\n\n'),
    `## 첨부 자료\n${filesNote(files, true)}`
  ].join('\n\n');
}
const REVIEW_OUT = `## 출력 형식
JSON 객체 하나만 출력한다. 다른 글은 쓰지 않는다. 모든 문장은 한국어.
- verdict: 답변 전체 판정 "ok" | "warn" | "bad"
- score: 0~100 정수, 답변을 믿어도 되는 정도
- summary: 한두 문장 총평
- issues: 문제가 있는 항목만. 각각 {"id": 항목 id(예 "c2"), "level": "warn" 또는 "bad", "reason": 이유, "evidence": 근거 위치(파일명·쪽·URL, 없으면 "")}
- missing: 자료나 요청에 비추어 답변이 빠뜨린 중요한 내용 (문자열 배열, 없으면 [])`;

function normalizeReview(j, msg) {
  if (!j || typeof j !== 'object') return null;
  const ids = new Set(msg.segs.filter(s => s.claim).map(s => s.id));
  const lv = x => (x === 'bad' || x === 'warn' || x === 'ok') ? x : 'warn';
  const iss = (Array.isArray(j.issues) ? j.issues : []).map(i => ({
    c: ids.has(String(i.id || '').replace(/[\[\]]/g, '')) ? String(i.id).replace(/[\[\]]/g, '') : null,
    k: i.level === 'bad' ? 'bad' : 'warn', t: String(i.reason || ''), ev: String(i.evidence || '')
  })).filter(i => i.t);
  for (const m of (Array.isArray(j.missing) ? j.missing : [])) if (m) iss.push({ c: null, k: 'warn', t: '누락: ' + String(m), ev: '' });
  const s = Math.max(0, Math.min(100, Math.round(Number(j.score) || 0)));
  return { v: lv(j.verdict), s, sum: String(j.summary || ''), iss };
}

// ---------------------------------------------------------------- 작업
async function generate(s, asst, userMsg, signal) {
  const idx = s.msgs.indexOf(userMsg);
  const files = await listFiles(s.id);
  await fsp.mkdir(fdir(s.id), { recursive: true });
  const r = await runModel({ cli: asst.cli, model: asst.model, effort: asst.cli === 'claude' ? asst.effort : '', cwd: fdir(s.id),
    prompt: mainPrompt(s.msgs.slice(0, idx), userMsg.prompt || userMsg.text, files), signal });
  delete asst.pending;
  asst.ms = r.ms;
  if (r.ok && r.text) { asst.md = r.text; asst.segs = segment(r.text); delete asst.error; }
  else asst.error = r.ok ? '빈 답변이 왔습니다.' : r.error;
  await persist(s);
}

function abortOnClose(req, res) {
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableFinished) ac.abort(); });
  return ac.signal;
}

// ---------------------------------------------------------------- HTTP
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); };
async function body(req, limit = 4e6) {
  let n = 0; const chunks = [];
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpError(413, '요청이 너무 큽니다'); chunks.push(c); }
  const t = Buffer.concat(chunks).toString('utf8');
  if (!t) return {};
  const j = tryJSON(t); if (!j) throw new HttpError(400, 'JSON 형식이 아닙니다');
  return j;
}
const pickModel = m => {
  if (!m || !['claude', 'agy', 'codex'].includes(m.cli)) throw new HttpError(400, '모델 설정이 잘못되었습니다');
  return { cli: m.cli, model: String(m.model || '').slice(0, 100), effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(m.effort) ? m.effort : '' };
};
const summaryOf = s => ({ id: s.id, title: s.title, updated: s.updated, n: s.msgs.length, reviews: s.msgs.reduce((a, m) => a + Object.keys(m.reviews || {}).length, 0) });

const routes = [];
const on = (method, re, fn) => routes.push({ method, re, fn });

on('GET', /^\/api\/clis$/, async (req, res, m, url) => send(res, 200, await detect(url.searchParams.get('force') === '1')));

on('GET', /^\/api\/usage$/, async (req, res, m, url) => {
  const agy = await agyUsage(url.searchParams.get('force') === '1').catch(() => usage.agy);
  send(res, 200, { claude: usage.claude, agy, codex: null });
});
// Claude는 사용량 조회 명령이 없어서, 가장 가벼운 모델로 아주 짧게 한 번 실행해 rate_limit_event를 받는다
on('POST', /^\/api\/usage\/claude$/, async (req, res) => {
  const r = await runModel({ cli: 'claude', model: 'claude-haiku-5-5', effort: 'low', cwd: TMP, prompt: 'ok 라고만 답해', timeoutSec: 90 });
  if (!r.ok) throw new HttpError(502, r.error);
  send(res, 200, { claude: usage.claude });
});

on('GET', /^\/api\/sessions$/, async (req, res) => {
  const ids = (await fsp.readdir(SESS).catch(() => [])).filter(x => /^[a-z0-9]{6,40}$/.test(x));
  const list = [];
  for (const id of ids) { try { list.push(summaryOf(await load(id))); } catch {} }
  send(res, 200, list.sort((a, b) => b.updated - a.updated));
});
on('POST', /^\/api\/sessions$/, async (req, res) => {
  const id = Date.now().toString(36) + rid();
  await fsp.mkdir(path.join(SESS, id, 'files'), { recursive: true });
  const s = { id, title: '새 대화', created: Date.now(), updated: Date.now(), msgs: [] };
  cache.set(id, s); await persist(s);
  send(res, 200, { ...s, files: [] });
});
on('GET', /^\/api\/sessions\/(\w+)$/, async (req, res, m) => {
  const s = await load(m[1]); send(res, 200, { ...s, files: await listFiles(s.id) });
});
on('DELETE', /^\/api\/sessions\/(\w+)$/, async (req, res, m) => {
  const d = sdir(m[1]); await saving.get(m[1]); cache.delete(m[1]);
  await fsp.rm(d, { recursive: true, force: true }); send(res, 200, { ok: true });
});

on('PUT', /^\/api\/sessions\/(\w+)\/files$/, async (req, res, m, url) => {
  await load(m[1]);
  const name = safeName(url.searchParams.get('name'));
  await fsp.mkdir(fdir(m[1]), { recursive: true });
  const file = path.join(fdir(m[1]), name);
  let n = 0;
  const ws = fs.createWriteStream(file);
  try {
    for await (const c of req) { n += c.length; if (n > 200e6) throw new HttpError(413, '파일은 200MB까지 올릴 수 있습니다'); if (!ws.write(c)) await new Promise(r => ws.once('drain', r)); }
    await new Promise((r, j) => ws.end(e => e ? j(e) : r()));
  } catch (e) { ws.destroy(); await fsp.unlink(file).catch(() => {}); throw e; }
  send(res, 200, { files: await listFiles(m[1]) });
});
on('DELETE', /^\/api\/sessions\/(\w+)\/files$/, async (req, res, m, url) => {
  await load(m[1]);
  await fsp.unlink(path.join(fdir(m[1]), safeName(url.searchParams.get('name')))).catch(() => {});
  send(res, 200, { files: await listFiles(m[1]) });
});

on('POST', /^\/api\/sessions\/(\w+)\/chat$/, async (req, res, m) => {
  const s = await load(m[1]); const b = await body(req);
  const text = String(b.text || '').trim(); if (!text) throw new HttpError(400, '메시지가 비어 있습니다');
  const main = pickModel(b.main);
  const files = await listFiles(s.id);
  const user = { id: rid(), role: 'user', text, files: files.map(f => f.name), ts: Date.now() };
  const asst = { id: rid(), role: 'assistant', ...main, pending: true, ts: Date.now(), reviews: {} };
  if (!s.msgs.length) s.title = text.replace(/\s+/g, ' ').slice(0, 40);
  s.msgs.push(user, asst); await persist(s);
  await generate(s, asst, user, abortOnClose(req, res));
  send(res, 200, { user, assistant: asst, title: s.title });
});

on('POST', /^\/api\/sessions\/(\w+)\/messages\/(\w+)\/retry$/, async (req, res, m) => {
  const s = await load(m[1]); const b = await body(req);
  const asst = s.msgs.find(x => x.id === m[2] && x.role === 'assistant'); if (!asst) throw new HttpError(404, '메시지를 찾을 수 없습니다');
  const user = s.msgs[s.msgs.indexOf(asst) - 1];
  Object.assign(asst, pickModel(b.main), { pending: true, reviews: {}, ts: Date.now() }); delete asst.error; delete asst.md; delete asst.segs;
  await persist(s);
  await generate(s, asst, user, abortOnClose(req, res));
  send(res, 200, { assistant: asst });
});

on('POST', /^\/api\/sessions\/(\w+)\/messages\/(\w+)\/review$/, async (req, res, m) => {
  const s = await load(m[1]); const b = await body(req);
  const msg = s.msgs.find(x => x.id === m[2] && x.role === 'assistant' && x.segs); if (!msg) throw new HttpError(404, '검수할 답변이 없습니다');
  const slotId = String(b.slotId || '').replace(/\W/g, '').slice(0, 20); if (!slotId) throw new HttpError(400, 'slotId가 없습니다');
  const who = pickModel(b.model);
  const userMsg = s.msgs[s.msgs.indexOf(msg) - 1];
  const files = await listFiles(s.id);
  const rv = { cli: who.cli, model: who.model, pending: true, ts: Date.now(), thread: [] };
  msg.reviews = msg.reviews || {}; msg.reviews[slotId] = rv; await persist(s);
  const instructions = String(b.instructions || '').slice(0, 8000) || '너는 다른 AI의 답변을 검수하는 리뷰어다.';
  const r = await runModel({ ...who, effort: '', cwd: fdir(s.id), schema: REVIEW_SCHEMA, timeoutSec: Math.max(0, Number(b.timeout) || 0),
    prompt: reviewContext(msg, userMsg, files, instructions) + '\n\n' + REVIEW_OUT, signal: abortOnClose(req, res) });
  delete rv.pending; rv.ms = r.ms;
  if (!r.ok) rv.error = r.error;
  else { const n = normalizeReview(r.json, msg); if (n) Object.assign(rv, n); else { rv.error = '검수 결과를 JSON으로 읽지 못했습니다.'; rv.raw = r.text.slice(0, 4000); } }
  if (msg.reviews[slotId] === rv) await persist(s);
  send(res, 200, { review: rv });
});

on('POST', /^\/api\/sessions\/(\w+)\/messages\/(\w+)\/reviews\/(\w+)\/ask$/, async (req, res, m) => {
  const s = await load(m[1]); const b = await body(req);
  const msg = s.msgs.find(x => x.id === m[2]); const rv = msg?.reviews?.[m[3]];
  if (!rv || rv.pending) throw new HttpError(404, '검수 결과가 없습니다');
  const q = String(b.question || '').trim().slice(0, 4000); if (!q) throw new HttpError(400, '질문이 비어 있습니다');
  const files = await listFiles(s.id);
  const prev = rv.error ? `(이전 검수 실패: ${rv.error})` : JSON.stringify({ verdict: rv.v, score: rv.s, summary: rv.sum, issues: rv.iss });
  const thread = (rv.thread || []).map(t => `사용자: ${t.q}\n너: ${t.a || t.error || ''}`).join('\n\n');
  const prompt = reviewContext(msg, s.msgs[s.msgs.indexOf(msg) - 1], files, '너는 이 답변을 검수한 리뷰어다.') +
    `\n\n## 너의 검수 결과\n${prev}` + (thread ? `\n\n## 이어진 대화\n${thread}` : '') +
    `\n\n## 사용자의 질문\n${q}\n\n한국어 마크다운으로 간결하게 답하라. 자료를 근거로 들 때는 파일명과 위치를 밝혀라.`;
  const r = await runModel({ cli: rv.cli, model: rv.model, cwd: fdir(s.id), prompt, timeoutSec: Math.max(0, Number(b.timeout) || 0), signal: abortOnClose(req, res) });
  const t = { q, ts: Date.now(), ms: r.ms }; if (r.ok) t.a = r.text; else t.error = r.error;
  rv.thread = rv.thread || []; rv.thread.push(t); await persist(s);
  send(res, 200, { review: rv });
});

on('POST', /^\/api\/sessions\/(\w+)\/messages\/(\w+)\/apply$/, async (req, res, m) => {
  const s = await load(m[1]); const b = await body(req);
  const msg = s.msgs.find(x => x.id === m[2] && x.segs); if (!msg) throw new HttpError(404, '답변을 찾을 수 없습니다');
  const done = Object.values(msg.reviews || {}).filter(r => !r.pending && !r.error && r.iss);
  const n = done.reduce((a, r) => a + r.iss.length, 0);
  if (!n) throw new HttpError(400, '반영할 검수 의견이 없습니다');
  const main = pickModel(b.main);
  const segTxt = msg.segs.filter(x => x.claim).map(x => `[${x.id}] ${x.md.replace(/\s+/g, ' ').slice(0, 160)}`).join('\n');
  const fb = done.map(r => `### ${label(r.cli, r.model)} (판정 ${r.v}, 신뢰도 ${r.s})\n총평: ${r.sum}\n` +
    r.iss.map(i => `- ${i.c ? '[' + i.c + '] ' : ''}${i.k === 'bad' ? '오류' : '보완'}: ${i.t}${i.ev ? ` (근거: ${i.ev})` : ''}`).join('\n')).join('\n\n');
  const names = done.map(r => label(r.cli, r.model)).join(', ');
  const user = { id: rid(), role: 'user', text: `검수 의견 ${n}건 반영 요청 (${names})`, ts: Date.now(), applyOf: msg.id, files: (await listFiles(s.id)).map(f => f.name),
    prompt: `직전 답변을 아래 검수 의견에 따라 고쳐 줘. 첨부 자료로 다시 확인하고, 검수 의견이 틀렸다고 판단되면 그 항목은 고치지 말고 이유를 짧게 밝혀라. 고친 답변 전체를 다시 써라.\n\n직전 답변의 항목 번호:\n${segTxt}\n\n${fb}` };
  const asst = { id: rid(), role: 'assistant', ...main, pending: true, ts: Date.now(), reviews: {}, rev: true, revOf: msg.id };
  s.msgs.push(user, asst); await persist(s);
  await generate(s, asst, user, abortOnClose(req, res));
  send(res, 200, { user, assistant: asst });
});

async function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const f = path.normalize(path.join(PUB, p));
  if (!f.startsWith(PUB + path.sep)) { res.writeHead(403); return res.end(); }
  try {
    const data = await fsp.readFile(f);
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    res.end(data);
  } catch { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('없음'); }
}

const okHost = h => new RegExp(`^(127\\.0\\.0\\.1|localhost):${PORT}$`).test(h || '');
const server = http.createServer(async (req, res) => {
  try {
    // 로컬 전용: 다른 사이트가 이 서버로 CLI를 돌리지 못하게 막는다
    if (!okHost(req.headers.host)) throw new HttpError(403, '허용되지 않은 호스트');
    const origin = req.headers.origin;
    if (origin && !okHost(origin.replace(/^https?:\/\//, ''))) throw new HttpError(403, '허용되지 않은 출처');
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (!url.pathname.startsWith('/api/')) return await serveStatic(req, res, url);
    if (req.method !== 'GET' && req.method !== 'PUT' && !/json/.test(req.headers['content-type'] || '') && req.method !== 'DELETE') throw new HttpError(415, 'JSON으로 보내 주세요');
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (m) return await r.fn(req, res, m, url);
    }
    throw new HttpError(404, '없는 경로');
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) send(res, e.code && e.code >= 400 && e.code < 600 ? e.code : 500, { error: e.message || '서버 오류' });
    else res.end();
  }
});
server.requestTimeout = 0;
server.headersTimeout = 60000;
server.listen(PORT, HOST, () => {
  console.log(`Consensus: http://${HOST}:${PORT}`);
  detect().then(c => console.log('CLI:', Object.entries(c).map(([k, v]) => `${k}=${v.ok ? 'ok' : '없음'}${k === 'codex' && v.ok && !v.loggedIn ? '(로그인 필요)' : ''}`).join(' ')));
  if (process.argv.includes('--open')) spawn(IS_WIN ? 'cmd' : 'xdg-open', IS_WIN ? ['/c', 'start', '', `http://${HOST}:${PORT}`] : [`http://${HOST}:${PORT}`], { detached: true, stdio: 'ignore' }).on('error', () => {});
});
