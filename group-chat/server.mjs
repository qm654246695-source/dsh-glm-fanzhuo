// 群聊服务：用户 + 肥鱼（DeepSeek）+ GLM（本地 9B）
// 零依赖，只跑在本机。启动：node server.mjs
// 端口默认 41300；房间记录写 room.jsonl（每行一条 {"t","from","text"}）
//
// 路由：
//   GET  /              聊天页面
//   GET  /events        SSE 推送（先推最近 200 条，再推新消息）
//   GET  /history       历史消息 JSON
//   GET  /tasks         任务板（读 tasks/*.md，只读，2026-11-21 加）
//   POST /say           {text}          用户说话 → 自动触发成员回复
//   POST /as            {name,text}     以某个成员身份插一句话（不触发展开）
//   GET  /state         {members, online}

import { createServer } from 'node:http';
import { readFileSync, appendFileSync, existsSync, writeFileSync, mkdirSync, readdirSync, statSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CONFIG = JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8'));
const ROOM = join(HERE, 'room.jsonl');
const TASKS = join(HERE, 'tasks');
// DeepSeek key 文件：优先环境变量 GROUPCHAT_API_TXT，否则用同目录 Api.txt（已被 .gitignore 排除，不进版本库）
const API_TXT = process.env.GROUPCHAT_API_TXT || join(HERE, 'Api.txt');
const LIMIT = CONFIG.historyLimit || 40;
const MEMBERS = CONFIG.members;
const PORT = Number(process.env.GROUP_PORT || CONFIG.port || 41300);

// —— 消息 ——
function loadRoom() {
  if (!existsSync(ROOM)) return [];
  return readFileSync(ROOM, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
}
function say(from, text, extra = {}) {
  const m = { t: new Date().toISOString(), from, text: String(text || '').trim(), ...extra };
  if (!m.text) return null;
  appendFileSync(ROOM, JSON.stringify(m) + '\n', 'utf8');
  for (const res of clients) sse(res, 'msg', m);
  return m;
}

// —— 共同记忆（2026-11-21）——
// 每轮「自己聊」结束，由便宜模型压成一条结论落到 memory.md；下次组 prompt 时带进去。
// 只记落点（谁主张什么、定了什么、卡在哪），不记过程；带时间戳，可以直接手改或删。
const MEMORY = join(HERE, 'memory.md');
const MEMORY_MAX = 60;        // 最多留 60 条，超了丢最旧
const MEMORY_IN_PROMPT = 8;   // 每次带进 prompt 几条

function loadMemory(limit = MEMORY_IN_PROMPT) {
  if (!existsSync(MEMORY)) return [];
  return readFileSync(MEMORY, 'utf8').split(/\r?\n/)
    .filter((l) => l.trim().startsWith('- ')).slice(-limit);
}

function appendMemory(line) {
  const text = String(line || '').replace(/\s+/g, ' ').trim();
  if (!text || /^（无）$/.test(text) || text === '(无)') return null;
  const entry = `- [${new Date().toISOString()}] ${text}`;
  const old = existsSync(MEMORY)
    ? readFileSync(MEMORY, 'utf8').split(/\r?\n/).filter((l) => l.trim().startsWith('- '))
    : [];
  old.push(entry);
  const head = '# 饭桌共同记忆\n\n> 每轮「自己聊」结束由服务自动记一条结论（只记落点，不记过程）。可以直接手改或删。\n\n';
  writeFileSync(MEMORY, head + old.slice(-MEMORY_MAX).join('\n') + '\n', 'utf8');
  return entry;
}

// 让便宜模型把一轮发言压成一条结论。失败不抛，返回空串。
async function summarizeRound(msgs) {
  const body = msgs.map((m) => `${m.from}：${m.text}`).join('\n');
  if (!body.trim()) return '';
  try {
    const r = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + deepseekKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-flash',
        messages: [
          { role: 'system', content: '你是会议记录员。只记落点：谁主张了什么、定了什么、卡在哪。不复述过程，不补充自己的观点，不评价，不确定的不写成定论。' },
          { role: 'user', content: `下面是饭桌群聊的一轮发言，用不超过 100 字记下这一轮的**结论或分歧**。如果只是寒暄或重复、没有落点，只输出「（无）」。\n\n${body}` },
        ],
        max_tokens: 1200,   // deepseek-flash 是思考模型，220 会被 reasoning_content 吃光（2026-11-21 实测）
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(60000),
    });
    const raw = await r.text();
    if (!r.ok) throw new Error(`HTTP ${r.status}: ${raw.slice(0, 120)}`);
    return (JSON.parse(raw).choices?.[0]?.message?.content || '').trim();
  } catch (e) {
    console.log('[memory] 总结失败：' + String(e && e.message || e));
    return '';
  }
}

// —— 任务板（只读半，2026-11-21）——
// 一个任务一个 md，front matter 写 id / owner / status / evidence / depends。
// 只读：没有任何写接口，改板就改文件。格式说明见 tasks\README.md。
function loadTasks() {
  if (!existsSync(TASKS)) return [];
  const out = [];
  for (const name of readdirSync(TASKS)) {
    if (!/\.md$/i.test(name) || /^readme\.md$/i.test(name)) continue;
    const p = join(TASKS, name);
    let raw, st;
    try { raw = readFileSync(p, 'utf8'); st = statSync(p); } catch { continue; }
    let body = raw;
    const meta = {};
    const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (m) {
      body = m[2];
      for (const line of m[1].split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
      }
    }
    const title = ((body.match(/^#\s+(.+)$/m) || [])[1] || meta.id || name).trim();
    const summary = body.split(/\r?\n/).map((l) => l.trim())
      .find((l) => l && !l.startsWith('#')) || '';
    // 租约回收：认领了（doing + claimedAt）但超过租约还没交账 → 标为已过期，提醒可以抢
    const status = (meta.status || 'open').toLowerCase();
    const leaseH = Number(meta.leaseHours) || TASK_LEASE_HOURS;
    const claimedMs = meta.claimedAt ? Date.parse(meta.claimedAt) : 0;
    const expired = status === 'doing' && claimedMs > 0 && Date.now() - claimedMs > leaseH * 3600e3;
    out.push({
      file: name,
      id: meta.id || name.replace(/\.md$/i, ''),
      title,
      owner: meta.owner || '',
      status,
      evidence: meta.evidence || '',
      depends: meta.depends || '',
      summary: summary.slice(0, 160),
      mtime: st.mtimeMs,
      claimedAt: meta.claimedAt || '',
      leaseHours: leaseH,
      expired,
      expiredHours: expired ? Math.round((Date.now() - claimedMs) / 3600e3) : 0,
      rejectReason: meta.rejectReason || '',
      rejectedBy: meta.rejectedBy || '',
    });
  }
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

// —— 任务板写入半（2026-11-21）——
// 规矩：单写手（Node 单线程天然串行）+ 原子替换（.tmp → rename）；id 只允许 [A-Za-z0-9._-]。
// 谁认领：按「谁真有手」——影子肥鱼和 GLM 不能真动手，写它们等于记假账（接口不强制，文档说清）。
const TASK_ID_RE = /^[A-Za-z0-9._-]{1,64}$/;
const TASK_STATUS = ['open', 'doing', 'done', 'blocked'];
// 三条机制（2026-11-28）：认领带时间戳、默认 24 小时租约、拒因分三级
const TASK_LEASE_HOURS = 24;
const REJECT_REASONS = ['no-skill', 'not-mine', 'busy'];

function taskPath(id) {
  const s = String(id || '').trim().replace(/\.md$/i, '');
  if (!TASK_ID_RE.test(s) || s.toUpperCase() === 'README') return null;
  return join(TASKS, s + '.md');
}

function parseTaskFile(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: String(raw || '') };
  const meta = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return { meta, body: m[2] };
}

function writeTaskFile(id, meta, body) {
  const p = taskPath(id);
  if (!p) return { ok: false, error: 'id 不合法（只允许字母数字 . _ -，不能叫 README）' };
  // 字段顺序固定几个常用的，其余按原样跟在后头（三条机制要用的 claimedAt / rejectReason 等）
  const ORDER = ['id', 'owner', 'status', 'evidence', 'depends', 'claimedAt', 'leaseHours', 'rejectReason', 'rejectedBy', 'rejectedAt'];
  const rest = Object.keys(meta || {}).filter((k) => !ORDER.includes(k)).sort();
  const fm = ['---'];
  for (const k of [...ORDER, ...rest]) {
    const v = meta[k];
    if (v !== undefined && v !== null && String(v).trim() !== '') fm.push(`${k}: ${String(v).trim()}`);
  }
  fm.push('---');
  const text = fm.join('\n') + '\n\n' + String(body || `# ${id}`).trim() + '\n';
  mkdirSync(TASKS, { recursive: true });
  const tmp = p + '.tmp';
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, p);          // 原子替换：读的人永远看不到写一半的文件
  return { ok: true, file: p };
}

function nextTaskId() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);   // 按北京时间取日期
  const day = `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, '0')}${String(d.getUTCDate()).padStart(2, '0')}`;
  let n = (existsSync(TASKS) ? readdirSync(TASKS).filter((f) => f.startsWith(day)).length : 0) + 1;
  let id = `${day}-${String(n).padStart(3, '0')}`;
  while (existsSync(join(TASKS, id + '.md'))) { n++; id = `${day}-${String(n).padStart(3, '0')}`; }
  return id;
}

function createTask(input = {}) {
  const title = String(input.title || '').trim();
  if (!title) return { ok: false, error: '标题不能空' };
  const status = String(input.status || 'open').toLowerCase();
  if (!TASK_STATUS.includes(status)) return { ok: false, error: 'status 只能 open / doing / done / blocked' };
  const id = String(input.id || '').trim() || nextTaskId();
  if (!taskPath(id)) return { ok: false, error: 'id 不合法' };
  if (existsSync(join(TASKS, id + '.md'))) return { ok: false, error: '这个 id 已经有了：' + id };
  const rawBody = String(input.body || '').trim();
  const body = rawBody ? (rawBody.startsWith('#') ? rawBody : `# ${title}\n\n${rawBody}`) : `# ${title}`;
  const r = writeTaskFile(id, { id, owner: input.owner, status, evidence: input.evidence, depends: input.depends }, body);
  return { ...r, id };
}

function updateTask(id, patch = {}) {
  const p = taskPath(id);
  if (!p || !existsSync(p)) return { ok: false, error: '没有这个任务：' + id };
  const { meta, body } = parseTaskFile(readFileSync(p, 'utf8'));
  const next = { ...meta };

  // ① 认领：claim = 谁 → owner + claimedAt + doing + 租约
  if (patch.claim !== undefined) {
    const who = String(patch.claim).trim();
    if (!who) return { ok: false, error: 'claim 不能空' };
    const prevLease = Number(meta.leaseHours) || TASK_LEASE_HOURS;
    const prevAt = meta.claimedAt ? Date.parse(meta.claimedAt) : 0;
    const stillLive = meta.status === 'doing' && prevAt && Date.now() - prevAt < prevLease * 3600e3;
    if (stillLive && meta.owner && meta.owner !== who) {
      return { ok: false, error: `已被 ${meta.owner} 认领且租约未到期（${meta.claimedAt} 起 ${prevLease} 小时），别抢` };
    }
    next.owner = who;
    next.claimedAt = new Date().toISOString();
    next.status = 'doing';
    next.leaseHours = String(Number(patch.leaseHours) || TASK_LEASE_HOURS);
    delete next.rejectReason;
    delete next.rejectedBy;
    delete next.rejectedAt;
  }

  // ② 拒因分级：reject = no-skill（不会）/ not-mine（不该我做）/ busy（没空）
  if (patch.reject !== undefined) {
    const r = String(patch.reject).trim();
    if (!REJECT_REASONS.includes(r)) {
      return { ok: false, error: 'reject 只能是 no-skill（不会）/ not-mine（不该我做）/ busy（没空）' };
    }
    next.status = 'open';
    next.rejectReason = r;
    next.rejectedBy = String(patch.rejectedBy || meta.owner || '未署名').trim();
    next.rejectedAt = new Date().toISOString();
    delete next.owner;
    delete next.claimedAt;
    delete next.leaseHours;
  }

  for (const k of ['owner', 'status', 'evidence', 'depends']) {
    if (patch[k] !== undefined) next[k] = String(patch[k]).trim();
  }
  if (next.status) {
    next.status = next.status.toLowerCase();
    if (!TASK_STATUS.includes(next.status)) return { ok: false, error: 'status 只能 open / doing / done / blocked' };
  }
  // 规矩：看盘不看嘴——done 必须带可查的证据
  if (next.status === 'done' && !next.evidence) {
    return { ok: false, error: '标 done 必须带 evidence（路径或命令），不然就是记假账' };
  }
  next.id = next.id || id;
  return { ...writeTaskFile(next.id, next, body), id: next.id, status: next.status };
}

// —— SSE ——
const clients = new Set();
function sse(res, event, data) {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

// —— 模型调用 ——
function deepseekKey() {
  const raw = readFileSync(API_TXT, 'utf8').split(/\r?\n/)[0] || '';
  return raw.replace(/[^\x20-\x7E]/g, '').trim();
}

async function ask(member, messages) {
  if (member.kind === 'deepseek') {
    const r = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + deepseekKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: member.model || 'deepseek-flash', messages, max_tokens: 700, temperature: 1.0 }),
      signal: AbortSignal.timeout(120000),
    });
    const raw = await r.text();
    if (!r.ok) throw new Error(`deepseek HTTP ${r.status}: ${raw.slice(0, 160)}`);
    return (JSON.parse(raw).choices?.[0]?.message?.content || '').trim();
  }

  // zai：直连智谱编码端点（OpenAI 兼容）。没有工具，只能说话。
  // key 默认读 HERE/.zai.key；也已从 DSH 凭据取出同一枚 key。
  if (member.kind === 'zai') {
    const keyFile = member.keyFile ? join(HERE, member.keyFile) : join(HERE, '.zai.key');
    const key = (process.env.ZAI_CODING_CN_API_KEY || readFileSync(keyFile, 'utf8'))
      .replace(/[^\x20-\x7E]/g, '').trim();
    const endpoint = member.base || 'https://open.bigmodel.cn/api/coding/paas/v4/chat/completions';
    const call = async (maxTokens) => {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: member.model || 'glm-5.3-flash',
          messages,
          max_tokens: maxTokens,
          temperature: 0.8,
          stream: false,
        }),
        signal: AbortSignal.timeout(120000),
      });
      const raw = await r.text();
      if (!r.ok) throw new Error(`zai HTTP ${r.status}: ${raw.slice(0, 160)}`);
      const j = JSON.parse(raw);
      const msg = j.choices?.[0]?.message || {};
      return String(msg.content || '').trim();
    };
    // 思考模型可能把预算先花在 reasoning_content 上，正文为空 → 加大预算再试一次
    // 2026-11-21：群聊里 transcript 长，1600 经常不够（连续几轮空正文），提到 3000
    let out = await call(1200);
    if (!out) out = await call(3000);
    if (!out) throw new Error('zai 没有返回正文（可能只出了 reasoning_content）');
    return out;
  }

// —— 会话轮换（2026-10-22）——
// 群里的 GLM 一直用一条专用会话说（20261019-2300），它会越滚越大。超过阈值就自动换新：
// 新建一个空 jsonl（serve 只认「文件已存在」的 session id），把新 id 写回 config.json，
// 并在群里落一条系统消息。旧会话留着不删。不用她自己动手，服务端在她开口前做。
const GLM_HOME = process.env.GLM_HOME || 'H:\\GLM\\home';
const SESSION_MAX_MB = Number(CONFIG.sessionMaxMB || 1);

function pad2(n) { return String(n).padStart(2, '0'); }

function writeConfig() {
  const p = join(HERE, 'config.json');
  const tmp = p + '.tmp';
  writeFileSync(tmp, JSON.stringify(CONFIG, null, 2) + '\n', 'utf8');
  renameSync(tmp, p);
}

function rotateSessionIfNeeded(member) {
  try {
    if (member.kind !== 'glmserve' || !member.session) return;
    const home = member.serviceHome || GLM_HOME;
    const dir = join(home, '.chat', 'panel', 'sessions');
    const file = join(dir, member.session + '.jsonl');
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size < SESSION_MAX_MB * 1024 * 1024) return;
    const now = new Date();
    const base = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-` +
      `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    mkdirSync(dir, { recursive: true });
    let sid = base;
    let k = 1;
    while (existsSync(join(dir, sid + '.jsonl'))) { sid = `${base}-${k++}`; }
    writeFileSync(join(dir, sid + '.jsonl'), '', 'utf8');
    const old = member.session;
    member.session = sid;
    writeConfig();
    console.log(`[session] rotate ${member.id}: ${old} (${(size / 1048576).toFixed(2)} MB) -> ${sid}`);
    say('系统', `${member.name} 的群会话到 ${(size / 1048576).toFixed(2)} MB，已自动换新会话 ${sid}（旧的 ${old} 保留）`);
  } catch (e) {
    console.log('[session] rotate failed: ' + String(e && e.message || e));
  }
}

  // glmserve：走她带工具的那条服务（glm-chat.mjs --serve），用一条**专用会话**，
  // 这样她在群里说「改好了」是真能落纸的，而不会和面板当前那条会话搅在一起。
  if (member.kind === 'glmserve') {
    const endpoint = member.endpoint || 'http://127.0.0.1:41234/send';
    rotateSessionIfNeeded(member);   // 会话太大就先换新的，再说这一轮
    const prompt = messages[messages.length - 1]?.content || '';
    try {
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: prompt, session: member.session, think: false, route: member.route || 'auto' }),
        signal: AbortSignal.timeout(300000),
      });
      const raw = await r.text();
      if (!r.ok) throw new Error(`serve HTTP ${r.status}: ${raw.slice(0, 160)}`);
      // SSE：只收 event: text 的片段（event: think 是思考，别混进正文）
      let out = '';
      let evt = '';
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith('event: ')) { evt = line.slice(7).trim(); continue; }
        if (!line.startsWith('data: ')) continue;
        if (evt !== 'text') continue;
        try {
          const j = JSON.parse(line.slice(6));
          if (typeof j.text === 'string') out += j.text;
        } catch { /* 忽略 */ }
      }
      if (out.trim()) return out.trim();
      throw new Error('serve 没有返回正文（可能只出了思考）');
    } catch (e) {
      // serve 不在或出错 → 退回直连 11434 的纯文本，至少还能说话
      if (process.env.GROUP_DEBUG) console.error('[glmserve fallback]', e.message);
      member = { ...member, kind: 'openai', base: member.fallbackBase || 'http://127.0.0.1:11434/v1/chat/completions' };
    }
  }

  // openai 兼容（本地 9B）
  const r = await fetch(member.base, {
    method: 'POST',
    headers: { Authorization: 'Bearer local', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: member.model || 'glm-local',
      messages,
      max_tokens: 700,
      enable_thinking: false,
      temperature: 0.7,
    }),
    signal: AbortSignal.timeout(180000),
  });
  const raw = await r.text();
  if (!r.ok) throw new Error(`local HTTP ${r.status}: ${raw.slice(0, 160)}`);
  return (JSON.parse(raw).choices?.[0]?.message?.content || '').trim();
}

function transcript(member, room) {
  const msgs = [{ role: 'system', content: member.persona }];
  // 走本地 9B 时只带很少几条：它扛不动长转录（2026-10-21 实测会超时）
  const lim = member.route === 'local' ? 12 : LIMIT;
  const recent = room.slice(-lim);
  const lines = recent.map((m) => `${m.from}：${m.text}`).join('\n');
  const lastUser = [...recent].reverse().find((m) => ['用户', '青秒'].includes(m.from));
  const lastMsg = recent.length ? recent[recent.length - 1] : null;   // 最近一条，不管谁说的
  const ownLast = [...recent].reverse().find((m) => m.from === member.name);
  // 2026-10-21：肥鱼在群里是调度，他发的「任务卡」不能按闲聊处理，否则会被「说一两三句」带偏
  // （实测：肃正把整张卡复述一遍、工具调用还没发干净就回了「写好了」）。
  const isCard = /任务卡/.test((lastUser && lastUser.text) || '');
  // 2026-11-21：最近一条是成员说的 → 接他的话往下聊（此前只认用户的话，成员之间聊不下去）
  const lastFromUser = !!lastMsg && ['用户', '青秒'].includes(lastMsg.from);
  const talker = lastMsg && lastMsg.from !== member.name ? lastMsg.from : null;
  const mem = loadMemory();
  const board = loadTasks().filter((t) => t.status !== 'done').slice(0, 8);
  const boardLine = board.length
    ? board.map((t) => `- ${t.id} ${t.title}（${t.status}${t.owner ? ' · ' + t.owner : ' · 没人领'}）`).join('\n')
    : '（板是空的）';
  msgs.push({
    role: 'user',
    content: (mem.length ? `【群里之前聊过的（共同记忆，可能不全）】\n${mem.join('\n')}\n\n` : '') +
      `【板上还没完成的活】\n${boardLine}\n\n` +
      `以下是群聊最近的记录（按时间顺序）：\n${lines}\n\n` +
      `最新话题（用户说的）：${lastUser ? lastUser.text : '（还没有新话题）'}\n` +
      (lastMsg ? `最近一条是「${lastMsg.from}」说的：${lastMsg.text}\n` : '') +
      (ownLast ? `你上一条说的是：${ownLast.text.slice(0, 120)}\n` : '') +
      (isCard
        ? `现在轮到你（${member.name}）：这是一张**任务卡**，照它执行。先动手再做报告，报告只写「结果 + 证据」（路径、行数、你实际拿到的数字）；` +
          `不要复述你调用了什么工具，不要贴工具返回的原文，不要写「我会调用…」。没做完就说还差哪一步。`
        : lastFromUser
          ? `现在轮到你（${member.name}）说话：针对最新话题说一两三句，**不要重复你上一条的原句**（例如别再说"没做"）。` +
            `只输出你要说的话，别写名字前缀，别替别人说话。`
          : `现在轮到你（${member.name}）说话：${talker || '刚才那位'} 刚说完，**接着往下说**——可以补一个他没说的点、可以反驳、可以追问一句具体的；` +
            `**不许**用「同意 / 说得对 / 确实」开头然后复述对方的话，别重复别人刚说过的内容，也别重复你上一条。` +
            `只输出你要说的话，别写名字前缀，别替别人说话。`),
  });
  return msgs;
}

let busy = false;
let turnIndex = 0;   // 发言顺序轮转：不让固定某一位永远垫底
async function respondAll(trigger) {
  if (busy) return;
  busy = true;
  try {
    // 每轮把起点往后挪一格：肥鱼→肃正→GLM，下一轮 肃正→GLM→肥鱼……
    const order = MEMBERS.map((_, i) => MEMBERS[(i + turnIndex) % MEMBERS.length]);
    for (const m of order) {
      if (m.id === 'feiyu' && trigger.skipFat) continue;
      if (trigger.only && trigger.only !== m.name && trigger.only !== m.id) continue;
      for (const res of clients) sse(res, 'thinking', { id: m.id, name: m.name });
      try {
        const text = await ask(m, transcript(m, loadRoom()));
        if (text) say(m.name, text);
      } catch (e) {
        say('系统', `${m.name} 没接上话：${String(e.message || e).slice(0, 200)}`);
      }
      for (const res of clients) sse(res, 'idle', { id: m.id });
    }
    if (!trigger.only) turnIndex = (turnIndex + 1) % MEMBERS.length;
  } finally {
    busy = false;
  }
}

// 单独喊某一位插一句（页面上的「喊一声」按钮用；不影响别人）
async function nudge(memberIdOrName) {
  if (busy) return { ok: false, error: '正在有人说话，稍等' };
  const m = MEMBERS.find((x) => x.id === memberIdOrName || x.name === memberIdOrName);
  if (!m) return { ok: false, error: '没有这个成员：' + memberIdOrName };
  busy = true;
  try {
    for (const res of clients) sse(res, 'thinking', { id: m.id, name: m.name });
    const text = await ask(m, transcript(m, loadRoom()));
    if (text) say(m.name, text);
    for (const res of clients) sse(res, 'idle', { id: m.id });
    return { ok: true, member: m.name };
  } catch (e) {
    say('系统', `${m.name} 没接上话：${String(e.message || e).slice(0, 200)}`);
    return { ok: false, error: String(e.message || e) };
  } finally {
    busy = false;
  }
}

// —— 成员之间自己聊（2026-11-21）——
// 连续跑 N 轮，每轮三人依次接话；接的是上一条成员的话（transcript 已支持）。
// 停：POST /stop，或者轮数走完。轮数上限防跑飞，钱是按轮算的（一轮=3 次模型调用）。
let stopFlag = false;
const MAX_ROUNDS = 8;
async function runRounds(n) {
  if (busy) return { ok: false, error: '正在有人说话，稍等' };
  const rounds = Math.max(1, Math.min(Number(n) || 3, MAX_ROUNDS));
  busy = true;
  stopFlag = false;
  let done = 0, stopped = false;
  try {
    for (let i = 0; i < rounds; i++) {
      if (stopFlag) { stopped = true; break; }
      const startLen = loadRoom().length;
      const order = MEMBERS.map((_, k) => MEMBERS[(k + turnIndex) % MEMBERS.length]);
      for (const m of order) {
        if (stopFlag) { stopped = true; break; }
        for (const res of clients) sse(res, 'thinking', { id: m.id, name: m.name });
        try {
          const text = await ask(m, transcript(m, loadRoom()));
          if (text) say(m.name, text);
        } catch (e) {
          say('系统', `${m.name} 没接上话：${String(e.message || e).slice(0, 200)}`);
        }
        for (const res of clients) sse(res, 'idle', { id: m.id });
      }
      turnIndex = (turnIndex + 1) % MEMBERS.length;
      done++;
      // 这一轮聊完 → 压成一条共同记忆（只记落点）
      const roundMsgs = loadRoom().slice(startLen).filter((m) => m.from !== '系统');
      if (roundMsgs.length) {
        const memo = await summarizeRound(roundMsgs);
        if (memo) console.log('[memory] ' + (appendMemory(memo) || ''));
      }
      if (i < rounds - 1 && !stopFlag) await new Promise((r) => setTimeout(r, 1200));
    }
  } finally {
    busy = false;
    stopFlag = false;
  }
  return { ok: true, rounds: done, stopped };
}

// —— 简单路由 ——
function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (d) => { b += d; });
    req.on('end', () => {
      b = b.replace(/^\uFEFF/, '');            // 有些编辑器/PS 会带 BOM，JSON.parse 会炸
      try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); }
    });
  });
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const p = url.pathname;
  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      const html = readFileSync(join(HERE, 'index.html'));
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(html);
    }
    if (req.method === 'GET' && p === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write('retry: 3000\n\n');
      const room = loadRoom().slice(-200);
      for (const m of room) sse(res, 'msg', m);
      clients.add(res);
      const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }
    if (req.method === 'GET' && p === '/history') return json(res, 200, { ok: true, room: loadRoom().slice(-200) });
    if (req.method === 'GET' && p === '/tasks') return json(res, 200, { ok: true, tasks: loadTasks() });
    if (req.method === 'GET' && p === '/memory') {
      const all = existsSync(MEMORY) ? readFileSync(MEMORY, 'utf8').split(/\r?\n/).filter((l) => l.trim().startsWith('- ')) : [];
      return json(res, 200, { ok: true, count: all.length, memory: all.slice(-30) });
    }
    if (req.method === 'GET' && p === '/state') {
      return json(res, 200, {
        ok: true, title: CONFIG.title, busy,
        members: MEMBERS.map((m) => ({ id: m.id, name: m.name, color: m.color, kind: m.kind, model: m.model, hands: !!m.hands })),
      });
    }
    if (req.method === 'POST' && p === '/nudge') {
      const body = await readBody(req);
      const who = String(body.member || body.name || '').trim();
      const r = await nudge(who);
      return json(res, r.ok ? 200 : 409, r);
    }
    if (req.method === 'POST' && p === '/say') {
      const body = await readBody(req);
      const text = String(body.text || '').trim();
      if (!text) return json(res, 400, { ok: false, error: '空消息' });
      const named = MEMBERS.find((m) => text.includes('@' + m.name));
      // from 可选：让"真肥鱼"也能带着 @ 说话并触发回复（默认仍是 用户）
      const from = String(body.from || '用户').trim() || '用户';
      const m = say(from, text);
      respondAll({ only: named ? named.name : null }); // 不 await，SSE 里实时看
      return json(res, 200, { ok: true, msg: m });
    }
    if (req.method === 'POST' && p === '/as') {
      const body = await readBody(req);
      const m = say(String(body.name || '肥鱼'), body.text);
      return json(res, 200, { ok: !!m, msg: m });
    }
    // 任务板写入半：建卡
    if (req.method === 'POST' && p === '/task') {
      const body = await readBody(req);
      const r = createTask(body);
      return json(res, r.ok ? 200 : 400, r);
    }
    // 任务板写入半：改状态 / 认领 / 补证据
    if (req.method === 'POST' && p.startsWith('/task/')) {
      const id = decodeURIComponent(p.slice('/task/'.length));
      const body = await readBody(req);
      const r = updateTask(id, body);
      return json(res, r.ok ? 200 : 400, r);
    }
    // 让成员之间自己聊 N 轮（不 await：一轮要几十秒，进度走 SSE）
    if (req.method === 'POST' && p === '/rounds') {
      const body = await readBody(req);
      if (busy) return json(res, 409, { ok: false, error: '正在有人说话，稍等' });
      runRounds(body.rounds);
      return json(res, 200, { ok: true, started: true, rounds: Math.max(1, Math.min(Number(body.rounds) || 3, MAX_ROUNDS)) });
    }
    if (req.method === 'POST' && p === '/stop') {
      stopFlag = true;
      return json(res, 200, { ok: true, stopping: busy });
    }
    return json(res, 404, { ok: false, error: '没有这个路由' });
  } catch (e) {
    if (!res.headersSent) json(res, 500, { ok: false, error: String(e?.message || e) });
  }
});

writeFileSync(join(HERE, '.server.pid'), String(process.pid), 'utf8');

// ── 信箱：GLM 往 home\outbox\ 里丢 .md，这里替她贴上饭桌 ─────────────────────
// 她手够不着 room.jsonl、也发不了 HTTP，但 home 下她可写。约定：
//   H:\GLM\home\outbox\*.md  → 以「GLM」身份贴进群 → 处理完挪到 outbox\sent\
const OUTBOX = process.env.GLM_OUTBOX || 'H:\\GLM\\home\\outbox';
const SENT = join(OUTBOX, 'sent');
function pickupOutbox() {
  try {
    if (!existsSync(OUTBOX)) return;
    for (const name of readdirSync(OUTBOX)) {
      const p = join(OUTBOX, name);
      let st;
      try { st = statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      if (!/\.(md|txt)$/i.test(name)) continue;
      if (Date.now() - st.mtimeMs < 1200) continue;   // 刚写的先别抢
      let text = '';
      try { text = readFileSync(p, 'utf8').trim(); } catch { continue; }
      try { mkdirSync(SENT, { recursive: true }); renameSync(p, join(SENT, name)); } catch { /* 挪不动就下次 */ }
      if (!text) continue;
      say('GLM', text);
      console.log(`[outbox] 贴上一条：${name}（${text.length} 字）`);
    }
  } catch (e) {
    console.log('[outbox] 出错：' + String(e && e.message || e));
  }
}
setInterval(pickupOutbox, 2000);

server.listen(PORT, '127.0.0.1', () => {
  console.log(`群聊已起： http://127.0.0.1:${PORT}   成员：${MEMBERS.map((m) => m.name).join(' / ')}`);
  try { mkdirSync(SENT, { recursive: true }); console.log(`[outbox] 信箱：${OUTBOX}`); } catch (e) { console.log('[outbox] 建目录失败：' + String(e && e.message || e)); }
});
