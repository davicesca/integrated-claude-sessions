// Lê o estado das sessões de todas as contas num retrato único.
// Este módulo só lê arquivos: nada aqui grava, move ou apaga.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SESSIONS_DIRNAME, isDir } from './paths.js';

const SESSION_FILE = /^local_(.+)\.json$/;
const TOMBSTONE_FILE = /^deleted_(.+)$/;
const TRANSCRIPT_FILE = /^([0-9a-f-]{36})\.jsonl$/i;

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Converte um local_*.json no formato que o resto da ferramenta usa. */
export function normalizeSession(raw, { profileKey, file, filePath }) {
  const fileId = file.match(SESSION_FILE)[1];
  return {
    profile: profileKey,
    file,
    path: filePath,
    fileLocalId: `local_${fileId}`,
    localId: typeof raw.sessionId === 'string' ? raw.sessionId : `local_${fileId}`,
    cliSessionId: typeof raw.cliSessionId === 'string' ? raw.cliSessionId : null,
    title: typeof raw.title === 'string' ? raw.title : '',
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    createdAt: num(raw.createdAt),
    lastActivityAt: num(raw.lastActivityAt) ?? num(raw.lastFocusedAt) ?? num(raw.createdAt),
    completedTurns: num(raw.completedTurns) ?? 0,
    isArchived: raw.isArchived === true,
    model: typeof raw.model === 'string' ? raw.model : null,
    bridgeSessionIds: Array.isArray(raw.bridgeSessionIds) ? raw.bridgeSessionIds : [],
    error: null,
  };
}

/** Indexa as conversas (*.jsonl) de projects/ pelo id. Um id pode aparecer em mais de uma pasta. */
export function indexTranscripts(projectsDir) {
  const byId = new Map();
  for (const dirName of listDir(projectsDir)) {
    const dir = path.join(projectsDir, dirName);
    if (!isDir(dir)) continue;
    for (const f of listDir(dir)) {
      const m = f.match(TRANSCRIPT_FILE);
      if (!m) continue;
      const p = path.join(dir, f);
      let st;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const id = m[1].toLowerCase();
      const entry = { id, dirName, path: p, size: st.size, mtimeMs: st.mtimeMs };
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(entry);
    }
  }
  return byId;
}

/** Carrega contas, sessões, exclusões, conversas e worktrees. */
export function loadSnapshot({ dataDir, claudeDir, platform = process.platform }) {
  const sessionsRoot = path.join(dataDir, SESSIONS_DIRNAME);
  const config = readJson(path.join(dataDir, 'config.json')) || {};
  const currentAccount = typeof config.lastKnownAccountUuid === 'string' ? config.lastKnownAccountUuid : null;

  const profiles = [];
  const sessions = [];
  const tombstones = [];

  for (const account of listDir(sessionsRoot).sort()) {
    const accountDir = path.join(sessionsRoot, account);
    if (!isDir(accountDir)) continue;
    for (const org of listDir(accountDir).sort()) {
      const dir = path.join(accountDir, org);
      if (!isDir(dir)) continue;
      const key = `${account}/${org}`;
      profiles.push({ key, account, org, dir, current: account === currentAccount });
      for (const file of listDir(dir).sort()) {
        const filePath = path.join(dir, file);
        if (SESSION_FILE.test(file)) {
          const raw = readJson(filePath);
          if (!raw || typeof raw !== 'object') {
            sessions.push({
              ...normalizeSession({}, { profileKey: key, file, filePath }),
              error: 'Não foi possível ler o arquivo (JSON inválido ou sendo gravado pelo app).',
            });
          } else {
            sessions.push(normalizeSession(raw, { profileKey: key, file, filePath }));
          }
        } else {
          const t = file.match(TOMBSTONE_FILE);
          if (t) {
            let deletedAt = null;
            try {
              const n = Number(fs.readFileSync(filePath, 'utf8').trim());
              if (Number.isFinite(n) && n > 0) deletedAt = n;
            } catch {
              // sem data
            }
            tombstones.push({ profile: key, id: t[1], localId: `local_${t[1]}`, deletedAt });
          }
        }
      }
    }
  }

  const projectsDir = path.join(claudeDir, 'projects');
  const transcripts = indexTranscripts(projectsDir);

  const wt = readJson(path.join(dataDir, 'git-worktrees.json'));
  const worktreeList = wt && wt.worktrees ? (Array.isArray(wt.worktrees) ? wt.worktrees : Object.values(wt.worktrees)) : [];
  const worktrees = worktreeList
    .filter((w) => w && typeof w === 'object')
    .map((w) => ({
      name: w.name ?? null,
      path: w.path ?? null,
      leasedBy: w.leasedBy ?? null,
      branch: w.branch ?? null,
      baseRepo: w.baseRepo ?? null,
    }));

  return {
    dataDir,
    claudeDir,
    projectsDir,
    platform,
    currentAccount,
    profiles,
    sessions,
    tombstones,
    transcripts,
    worktrees,
  };
}

/** Lê o fim de um arquivo grande sem carregar tudo (para achar o último resumo automático). */
export function bytesSinceLastCompaction(filePath, size) {
  const needle = Buffer.from('"subtype":"compact_boundary"');
  const chunkSize = 4 * 1024 * 1024;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    let end = size;
    let carry = Buffer.alloc(0);
    while (end > 0) {
      const start = Math.max(0, end - chunkSize);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const joined = Buffer.concat([buf, carry]);
      const idx = joined.lastIndexOf(needle);
      if (idx !== -1) {
        // volta até o início da linha
        const lineStart = joined.lastIndexOf(0x0a, idx) + 1;
        return size - (start + lineStart);
      }
      carry = buf.subarray(0, Math.min(needle.length, buf.length));
      end = start;
    }
    return size; // nunca foi resumida
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Título, pasta e primeira mensagem de uma conversa, lendo só o necessário. */
export function describeTranscript(filePath, { maxBytes = 2 * 1024 * 1024 } = {}) {
  const info = { title: null, cwd: null, firstPrompt: null, entrypoint: null };
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const lines = buf.subarray(0, n).toString('utf8').split('\n');
    if (n === maxBytes) lines.pop(); // última linha pode estar cortada
    for (const line of lines) {
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (o.type === 'custom-title' && typeof o.customTitle === 'string') info.title = o.customTitle;
      if (!info.cwd && typeof o.cwd === 'string') info.cwd = o.cwd;
      if (!info.entrypoint && typeof o.entrypoint === 'string') info.entrypoint = o.entrypoint;
      if (!info.firstPrompt && o.type === 'user' && o.message && !o.isMeta) {
        const c = o.message.content;
        // Ignora blocos de contexto que as extensões colocam antes do texto (<ide_opened_file> etc.).
        const parts = typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text) : [];
        const text = parts.find((t) => typeof t === 'string' && t.trim() && !t.trimStart().startsWith('<'));
        if (text) info.firstPrompt = text.replace(/\s+/g, ' ').trim().slice(0, 120);
      }
    }
  } catch {
    // devolve o que conseguiu
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return info;
}

/** Apelidos opcionais para as contas, em ~/.claude-sessoes.json: {"apelidos": {"1a2b3c4d": "Pessoal"}} */
export function loadAliases(file = path.join(os.homedir(), '.claude-sessoes.json')) {
  const j = readJson(file);
  const a = j && typeof j.apelidos === 'object' && j.apelidos ? j.apelidos : {};
  return Object.fromEntries(Object.entries(a).filter(([, v]) => typeof v === 'string'));
}
