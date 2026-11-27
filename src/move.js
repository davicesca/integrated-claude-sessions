// Planeja mover uma sessão de uma conta para outra e desfazer o que foi feito.
// Este módulo só lê: quem grava é apply.js, e só depois de --confirmar.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fmtDate, fmtSize } from './report.js';
import { bytesSinceLastCompaction } from './load.js';
import { DEFAULT_LARGE_MB } from './checks.js';

export class MoveError extends Error {}

export function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** sha256 do arquivo, ou null se ele não existe. */
export function fileSha(p) {
  try {
    return sha256(fs.readFileSync(p));
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

const bare = (localId) => localId.replace(/^local_/, '');
const short = (id) => bare(id).slice(0, 8);

// Campos que só valem na conta onde a sessão foi criada. Na cópia eles são removidos
// e o app preenche de novo para a conta de destino quando a sessão for aberta.
const ACCOUNT_FIELDS = [
  ['bridgeSessionIds', 'ligação com o Remote Control'],
  ['remoteControlUserEnabled', 'Remote Control ligado nesta sessão'],
  ['remoteMcpServersConfig', 'conectores da conta (claude.ai)'],
  ['connectorKeyHolders', 'chaves dos conectores'],
];
// Ambientes salvos ficam em ccd-session-presets.json, separados por conta. Só os "builtin" existem em todas.
const ENV_FIELDS = ['envScopeId', 'startedFromEnvironmentId'];

function meaningful(v) {
  if (Array.isArray(v)) return v.length > 0;
  if (v && typeof v === 'object') return Object.keys(v).length > 0;
  return v !== undefined && v !== null && v !== false && v !== '';
}

/** Cópia do registro para a conta de destino, sem o que é preso à conta de origem. */
export function recordForTarget(raw) {
  const record = { ...raw };
  const cleared = [];
  for (const [field, label] of ACCOUNT_FIELDS) {
    if (!(field in record)) continue;
    if (meaningful(record[field])) cleared.push(label);
    delete record[field];
  }
  if (record.steeredByRemoteClient === true) record.steeredByRemoteClient = false;
  const envIds = ENV_FIELDS.map((f) => record[f]).filter((v) => typeof v === 'string' && !v.startsWith('builtin'));
  if (envIds.length) {
    for (const f of ENV_FIELDS) if (typeof record[f] === 'string' && !record[f].startsWith('builtin')) delete record[f];
    cleared.push('ambiente salvo da conta de origem (volta ao padrão)');
  }
  return { record, cleared };
}

/** Acha uma conta pelo começo do id, da organização ou do apelido. */
export function resolveProfile(snap, labels, query) {
  const q = query.trim().toLowerCase();
  const label = (p) => (labels.get(p.key) || '').toLowerCase();
  const matches = snap.profiles.filter(
    (p) => p.key.toLowerCase().startsWith(q) || p.account.startsWith(q) || p.org.startsWith(q) || (q && label(p).startsWith(q))
  );
  if (matches.length === 1) return matches[0];
  const list = (ps) => ps.map((p) => `  ${labels.get(p.key)}`).join('\n');
  if (!matches.length) throw new MoveError(`Nenhuma conta corresponde a "${query}". Contas:\n${list(snap.profiles)}`);
  throw new MoveError(`Mais de uma conta corresponde a "${query}". Use mais letras do id:\n${list(matches)}`);
}

/** Sessões que correspondem ao texto: começo do Id, do id da conversa ou parte do título. */
export function findSessions(snap, query) {
  const text = query.trim().toLowerCase();
  if (!text) return [];
  const usable = snap.sessions.filter((s) => !s.error);
  const q = text.replace(/^local_/, '');
  if (/^[0-9a-f-]{4,}$/.test(q)) {
    // O Id da sessão (o que o "listar" mostra) vem antes do id da conversa.
    const byLocal = usable.filter((s) => bare(s.localId).toLowerCase().startsWith(q));
    if (byLocal.length) return byLocal;
    const byCli = usable.filter((s) => (s.cliSessionId || '').toLowerCase().startsWith(q));
    if (byCli.length) return byCli;
  }
  const exact = usable.filter((s) => s.title.toLowerCase() === text);
  if (exact.length) return exact;
  return usable.filter((s) => s.title.toLowerCase().includes(text));
}

function isInside(child, parent, platform) {
  const norm = (p) => {
    const r = path.resolve(p);
    return platform === 'win32' || platform === 'darwin' ? r.toLowerCase() : r;
  };
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * O que impede copiar esta sessão para outra conta, o que merece aviso, e o registro original inteiro.
 * Usado por "mover" e por "trazer".
 */
export function checkSession(snap, source, { largeMb = DEFAULT_LARGE_MB } = {}) {
  const blockers = [];
  const warnings = [];

  if (source.localId !== source.fileLocalId) {
    blockers.push(`O nome do arquivo (${source.file}) não bate com o id interno (${source.localId}). Não movo um registro assim para não espalhar o problema.`);
  }

  // conversa
  const transcripts = source.cliSessionId ? snap.transcripts.get(source.cliSessionId.toLowerCase()) || [] : [];
  const transcript = transcripts.length ? transcripts.reduce((a, b) => (b.size > a.size ? b : a)) : null;
  if (!transcript) {
    blockers.push('A conversa desta sessão não existe mais no disco. Mover não traria o histórico.');
  } else if (transcript.size >= largeMb * 1024 * 1024) {
    const since = bytesSinceLastCompaction(transcript.path, transcript.size);
    const part = since != null && since < transcript.size ? ` (${fmtSize(since)} desde o último resumo automático)` : '';
    warnings.push(`A conversa tem ${fmtSize(transcript.size)}${part}. Mover não muda isso: se o app tem dificuldade para retomá-la, vai continuar tendo.`);
  }

  // pasta temporária do app
  const scratchRoot = path.join(snap.dataDir, 'scratch-workspaces');
  if (source.cwd && isInside(source.cwd, scratchRoot, snap.platform)) {
    blockers.push(
      'Esta sessão não tem pasta própria: usa uma pasta temporária que o app criou para ela na conta de origem e que é apagada junto com a sessão. Antes de mover, escolha uma pasta para ela no app.'
    );
  } else if (source.cwd && !exists(source.cwd)) {
    warnings.push(`A pasta de trabalho da sessão não existe mais (${source.cwd}).`);
  }

  // registro original, inteiro
  let raw = null;
  let rawText = null;
  try {
    rawText = fs.readFileSync(source.path, 'utf8');
    raw = JSON.parse(rawText);
  } catch (e) {
    blockers.push(`Não consegui ler o registro da sessão: ${e.message}`);
  }
  return { blockers, warnings, transcript, raw, rawText };
}

/** Conteúdo novo do registro, com o mesmo final de linha do original. */
export function serializeLike(rawText, obj) {
  return JSON.stringify(obj) + (rawText.endsWith('\n') ? '\n' : '');
}

/**
 * Monta o plano de mover uma sessão. Nada é gravado aqui.
 * @returns {{session, source, target, existing, cleared, actions, blockers, warnings, transcript}}
 */
export function planMove(snap, labels, { query, to, from, replace = false, keepSource = false, largeMb = DEFAULT_LARGE_MB }) {
  const L = (key) => labels.get(key) ?? key;
  const target = resolveProfile(snap, labels, to);

  const found = findSessions(snap, query);
  const ids = [...new Set(found.map((s) => s.localId))];
  if (!ids.length) throw new MoveError(`Nenhuma sessão corresponde a "${query}". Use o Id que aparece em "claude-sessoes listar".`);
  if (ids.length > 1) {
    const lines = ids.slice(0, 12).map((id) => {
      const s = found.find((x) => x.localId === id);
      const where = [...new Set(found.filter((x) => x.localId === id).map((x) => L(x.profile)))].join(', ');
      return `  ${short(id)}  "${s.title || '(sem título)'}"  ${where}`;
    });
    if (ids.length > 12) lines.push(`  … e mais ${ids.length - 12}`);
    throw new MoveError(`Mais de uma sessão corresponde a "${query}". Use o Id:\n${lines.join('\n')}`);
  }
  const localId = ids[0];
  const copies = snap.sessions.filter((s) => !s.error && s.localId === localId);

  let sources = copies.filter((s) => s.profile !== target.key);
  if (from) {
    const fp = resolveProfile(snap, labels, from);
    sources = sources.filter((s) => s.profile === fp.key);
    if (!sources.length) {
      throw new MoveError(fp.key === target.key ? 'A conta de origem e a de destino são a mesma.' : `Essa sessão não está na conta ${L(fp.key)}.`);
    }
  }
  if (!sources.length) throw new MoveError(`A sessão "${copies[0].title}" já está só na conta ${L(target.key)}.`);
  if (sources.length > 1) {
    throw new MoveError(
      `A sessão "${sources[0].title}" está em mais de uma conta (${sources.map((s) => L(s.profile)).join(', ')}). Diga de qual copiar com --de <conta>.`
    );
  }
  const source = sources[0];
  const { blockers, warnings, transcript, raw, rawText } = checkSession(snap, source, { largeMb });
  const actions = [];

  const targetPath = path.join(target.dir, source.file);
  const existing = snap.sessions.find((s) => s.profile === target.key && s.file === source.file) || null;
  if (existing && !replace) {
    blockers.push(
      `A conta ${L(target.key)} já tem esta sessão (${existing.completedTurns} turnos, última atividade ${fmtDate(existing.lastActivityAt)}). ` +
        'Use --substituir para trocá-la pela cópia da origem. A atual fica guardada na cópia de segurança.'
    );
  }
  if (existing && replace) {
    if ((existing.lastActivityAt ?? 0) > (source.lastActivityAt ?? 0)) {
      warnings.push(
        `A cópia que já está em ${L(target.key)} é mais recente (${fmtDate(existing.lastActivityAt)}) que a da origem (${fmtDate(source.lastActivityAt)}). Confira se é mesmo a da origem que você quer manter.`
      );
    }
    if (existing.cliSessionId && source.cliSessionId && existing.cliSessionId.toLowerCase() !== source.cliSessionId.toLowerCase()) {
      warnings.push('A cópia do destino aponta para outra conversa. Essa conversa continua no disco, só deixa de aparecer na conta de destino.');
    }
  }

  const twins = snap.sessions.filter(
    (s) =>
      !s.error &&
      s.profile === target.key &&
      s.file !== source.file &&
      s.cliSessionId &&
      source.cliSessionId &&
      s.cliSessionId.toLowerCase() === source.cliSessionId.toLowerCase()
  );
  for (const t of twins) {
    warnings.push(
      `A conta ${L(target.key)} já tem outra sessão com esta mesma conversa ("${t.title}", Id ${short(t.localId)}), provavelmente criada pela importação do app. Depois de mover, apague uma das duas no app para não continuar a conversa em dois lugares.`
    );
  }

  const worktree = snap.worktrees.find((w) => w.leasedBy === source.localId);
  if (worktree) {
    warnings.push(
      `A sessão usa o worktree "${worktree.name}". Ele continua funcionando na conta de destino, mas não apague a cópia arquivada na origem: o app pode apagar o worktree junto.`
    );
  }

  let cleared = [];
  if (raw && !blockers.length) {
    const nl = rawText.endsWith('\n') ? '\n' : '';
    const out = recordForTarget(raw);
    cleared = out.cleared;
    actions.push({
      type: 'write',
      kind: existing ? 'replace' : 'create',
      path: targetPath,
      content: JSON.stringify(out.record) + nl,
      expect: fileSha(targetPath),
      label: existing
        ? `Substituir a cópia que já está em ${L(target.key)} pela da origem`
        : `Criar a sessão em ${L(target.key)}, com título, modelo e configurações${source.isArchived ? ' (continua arquivada)' : ''}`,
    });
    const tomb = snap.tombstones.find((t) => t.profile === target.key && t.localId === source.localId);
    if (tomb) {
      const tombPath = path.join(target.dir, `deleted_${tomb.id}`);
      actions.push({
        type: 'remove',
        kind: 'untombstone',
        path: tombPath,
        expect: fileSha(tombPath),
        label: `Tirar a marca de "apagada" que ${L(target.key)} tem para esta sessão${tomb.deletedAt ? ` (de ${fmtDate(tomb.deletedAt)})` : ''}`,
      });
    }
    if (!keepSource && !source.isArchived) {
      actions.push({
        type: 'write',
        kind: 'archive',
        path: source.path,
        content: JSON.stringify({ ...raw, isArchived: true }) + nl,
        expect: sha256(Buffer.from(rawText, 'utf8')),
        label: `Arquivar a sessão em ${L(source.profile)} (fica como reserva; dá para desarquivar no app)`,
      });
    }
  }

  return {
    session: { localId, title: source.title, cliSessionId: source.cliSessionId, cwd: source.cwd },
    source,
    target,
    existing,
    transcript,
    cleared,
    actions,
    blockers,
    warnings,
  };
}

// ---------- desfazer ----------

/** Operações gravadas em <raiz>/<id>/manifest.json, mais recentes primeiro. */
export function listBackups(root) {
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out = [];
  for (const id of names) {
    const dir = path.join(root, id);
    let manifest = null;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    } catch {
      continue;
    }
    out.push({ id, dir, manifest });
  }
  return out.sort((a, b) => (b.manifest.createdAt ?? 0) - (a.manifest.createdAt ?? 0));
}

/** Plano para voltar os arquivos ao estado de antes de uma operação. */
export function planUndo(root, query) {
  const all = listBackups(root);
  if (!all.length) throw new MoveError('Ainda não há nenhuma operação para desfazer.');
  const q = query.toLowerCase();
  let b;
  if (['ultimo', 'último', 'last'].includes(q)) {
    // "ultimo" é a última mudança feita com "mover" ou "trazer"; um "desfazer" só se desfaz pelo id.
    b = all.find((x) => ['mover', 'trazer'].includes(x.manifest.command) && x.manifest.status === 'done' && !x.manifest.undoneAt);
    if (!b) throw new MoveError('Não há nenhuma mudança feita com "mover" ou "trazer" que ainda não tenha sido desfeita.');
  } else {
    const m = all.filter((x) => x.id.toLowerCase().startsWith(q));
    if (!m.length) throw new MoveError(`Nenhuma operação com id "${query}". Rode "claude-sessoes desfazer" para ver a lista.`);
    if (m.length > 1) throw new MoveError(`Mais de uma operação começa com "${query}":\n${m.map((x) => '  ' + x.id).join('\n')}`);
    b = m[0];
  }
  const man = b.manifest;
  const blockers = [];
  const actions = [];
  if (man.undoneAt) blockers.push(`Esta operação já foi desfeita em ${fmtDate(man.undoneAt)}.`);
  else if (man.status !== 'done' && man.status !== 'started') blockers.push('Esta operação falhou e o que ela tinha feito já foi revertido na hora.');
  const rel = (p) => (man.dataDir ? path.relative(man.dataDir, p) : p);
  if (!blockers.length) {
    for (const f of [...(man.files || [])].reverse()) {
      const cur = fileSha(f.path);
      if (cur === f.before) continue; // já está como antes
      if (cur !== f.after) {
        blockers.push(
          `${rel(f.path)} mudou depois da operação (o app pode ter gravado nele). Não vou sobrescrever.` +
            (f.backup ? ` A versão de antes está em ${path.join(b.dir, f.backup)}.` : '')
        );
        continue;
      }
      if (f.backup) {
        actions.push({ type: 'write', path: f.path, content: fs.readFileSync(path.join(b.dir, f.backup)), expect: cur, label: `Restaurar ${rel(f.path)}` });
      } else {
        actions.push({ type: 'remove', path: f.path, expect: cur, label: `Remover ${rel(f.path)}, que a operação criou` });
      }
    }
    if (!actions.length && !blockers.length) blockers.push('Os arquivos já estão como antes da operação. Nada a desfazer.');
  }
  return { backup: b, actions, blockers };
}
