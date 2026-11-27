// "trazer": as sessões seguem você para a conta em que o app vai abrir.
// Para cada conversa ativa em outra conta, a sessão vem para a conta de destino e as cópias
// nas outras contas são arquivadas. Este módulo só lê e monta o plano; quem grava é apply.js.
import fs from 'node:fs';
import path from 'node:path';
import { checkSession, recordForTarget, resolveProfile, serializeLike, fileSha, sha256, MoveError } from './move.js';
import { fmtDate } from './report.js';
import { DEFAULT_LARGE_MB } from './checks.js';

/** A conta em que o app vai abrir: a última usada (config.json). */
export function currentProfile(snap) {
  const cur = snap.profiles.filter((p) => p.current);
  if (cur.length === 1) return cur[0];
  if (!cur.length) throw new MoveError('Não sei em qual conta o app vai abrir (o config.json do app não diz). Use --para <conta>.');
  throw new MoveError('A conta em que o app vai abrir tem mais de uma organização. Use --para <conta>/<organização>.');
}

const recency = (a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);

function archiveAction(s, L) {
  const text = fs.readFileSync(s.path, 'utf8');
  return {
    type: 'write',
    kind: 'archive',
    path: s.path,
    content: serializeLike(text, { ...JSON.parse(text), isArchived: true }),
    expect: sha256(Buffer.from(text, 'utf8')),
    label: `Arquivar "${s.title || '(sem título)'}" em ${L(s.profile)}`,
  };
}

/**
 * @returns {{target, brought: object[], archivedOnly: object[], skipped: object[], actions: object[]}}
 * skipped[].kind: 'apagada' (você apagou na conta de destino) | 'divergente' | 'bloqueada'
 */
export function planBring(snap, labels, { to, largeMb = DEFAULT_LARGE_MB } = {}) {
  const L = (k) => labels.get(k) ?? k;
  const target = to ? resolveProfile(snap, labels, to) : currentProfile(snap);
  const live = snap.sessions.filter((s) => !s.error && s.cliSessionId);

  const byCli = new Map();
  const clisOfLocal = new Map();
  for (const s of live) {
    const k = s.cliSessionId.toLowerCase();
    if (!byCli.has(k)) byCli.set(k, []);
    byCli.get(k).push(s);
    if (!clisOfLocal.has(s.localId)) clisOfLocal.set(s.localId, new Set());
    clisOfLocal.get(s.localId).add(k);
  }

  const brought = [];
  const archivedOnly = [];
  const skipped = [];
  const actions = [];

  for (const group of byCli.values()) {
    const others = group.filter((s) => s.profile !== target.key && !s.isArchived).sort(recency);
    if (!others.length) continue;
    const newest = others[0];
    const base = { title: newest.title || '(sem título)', session: newest.localId, from: newest.profile, lastActivityAt: newest.lastActivityAt };

    // A mesma sessão apontando para conversas diferentes: não dá para escolher sozinho.
    const divergent = [...new Set(group.filter((s) => clisOfLocal.get(s.localId).size > 1).map((s) => s.localId))];
    if (divergent.length) {
      for (const lid of divergent) {
        if (skipped.some((x) => x.kind === 'divergente' && x.session === lid)) continue;
        const copies = live.filter((s) => s.localId === lid).sort(recency);
        const short = lid.slice(6, 14);
        skipped.push({
          ...base,
          title: copies[0].title || base.title,
          session: lid,
          from: copies[0].profile,
          kind: 'divergente',
          reason:
            `cada conta aponta para uma conversa diferente (${copies.map((c) => `${L(c.profile)}: conversa ${c.cliSessionId.slice(0, 8)}, ${c.completedTurns} turnos`).join('; ')}). ` +
            `Escolha qual manter com "claude-sessoes mover ${short} --de <conta> --para <conta> --substituir".`,
        });
      }
      continue;
    }

    // Já está ativa na conta de destino: só arquiva as cópias das outras contas.
    const hereActive = group.filter((s) => s.profile === target.key && !s.isArchived);
    if (hereActive.length) {
      try {
        actions.push(...others.map((s) => archiveAction(s, L)));
        archivedOnly.push({ ...base, title: hereActive[0].title || base.title, in: others.map((s) => s.profile) });
      } catch (e) {
        skipped.push({ ...base, kind: 'bloqueada', reason: `não consegui ler um dos registros: ${e.message}` });
      }
      continue;
    }

    const chk = checkSession(snap, newest, { largeMb });
    if (chk.blockers.length) {
      skipped.push({ ...base, kind: 'bloqueada', reason: chk.blockers[0] });
      continue;
    }

    // Apagada por você na conta de destino depois do último uso: respeita.
    const tomb = snap.tombstones.find((t) => t.profile === target.key && t.localId === newest.localId);
    if (tomb && (!tomb.deletedAt || tomb.deletedAt >= (newest.lastActivityAt ?? 0))) {
      skipped.push({
        ...base,
        kind: 'apagada',
        reason: `você apagou esta sessão em ${L(target.key)}${tomb.deletedAt ? ` em ${fmtDate(tomb.deletedAt)}` : ''}, depois do último uso (${fmtDate(newest.lastActivityAt)}).`,
      });
      continue;
    }

    let archives;
    try {
      archives = others.map((s) => archiveAction(s, L));
    } catch (e) {
      skipped.push({ ...base, kind: 'bloqueada', reason: `não consegui ler um dos registros: ${e.message}` });
      continue;
    }
    const targetPath = path.join(target.dir, newest.file);
    const existing = snap.sessions.find((s) => s.profile === target.key && s.file === newest.file);
    actions.push({
      type: 'write',
      kind: existing ? 'replace' : 'create',
      path: targetPath,
      content: serializeLike(chk.rawText, recordForTarget(chk.raw).record),
      expect: fileSha(targetPath),
      label: `${existing ? 'Trocar a cópia arquivada' : 'Criar'} "${base.title}" em ${L(target.key)}`,
    });
    if (tomb) {
      const tombPath = path.join(target.dir, `deleted_${tomb.id}`);
      actions.push({ type: 'remove', kind: 'untombstone', path: tombPath, expect: fileSha(tombPath), label: `Tirar a marca de "apagada" de "${base.title}" em ${L(target.key)}` });
    }
    actions.push(...archives);
    brought.push({
      ...base,
      turns: newest.completedTurns,
      replaced: Boolean(existing),
      tombstoneRemoved: Boolean(tomb),
      archivedIn: others.map((s) => s.profile),
      warnings: chk.warnings,
    });
  }

  brought.sort(recency);
  return { target, brought, archivedOnly, skipped, actions };
}
