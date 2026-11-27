// Verificações do diagnóstico. Recebem o retrato de load.js e devolvem problemas.
// Só leem: nenhuma verificação altera arquivos.
import fs from 'node:fs';
import { projectDirMatches } from './paths.js';
import { bytesSinceLastCompaction, describeTranscript } from './load.js';

export const SEVERITY = { erro: 0, aviso: 1, info: 2 };
export const DEFAULT_LARGE_MB = 4;

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function bareId(id) {
  return id.startsWith('local_') ? id.slice(6) : id;
}

/**
 * @returns {Array<{code:string, severity:'erro'|'aviso'|'info', title:string, items:Array<object>, hint?:string}>}
 */
export function diagnose(snap, { largeMb = DEFAULT_LARGE_MB } = {}) {
  const problems = [];
  const add = (p) => {
    if (p.items.length) problems.push(p);
  };
  const live = snap.sessions.filter((s) => !s.error);
  const transcriptOf = (id) => (id ? snap.transcripts.get(id.toLowerCase()) || [] : []);

  // 1. Registros que não dá para ler
  add({
    code: 'registro-invalido',
    severity: 'erro',
    title: 'Registros de sessão ilegíveis',
    hint: 'Se o app estava gravando no momento, rode de novo. Se persistir, o arquivo está corrompido.',
    items: snap.sessions.filter((s) => s.error).map((s) => ({ profile: s.profile, file: s.file, detail: s.error })),
  });

  // 2. Nome do arquivo e id interno diferentes
  add({
    code: 'registro-inconsistente',
    severity: 'aviso',
    title: 'Nome do arquivo não bate com o id da sessão',
    hint: 'Costuma acontecer com cópias feitas à mão. O app pode não reconhecer a sessão.',
    items: live
      .filter((s) => s.localId !== s.fileLocalId)
      .map((s) => ({ profile: s.profile, session: s.localId, title: s.title, detail: `arquivo ${s.file}` })),
  });

  // 3. Sessão sem a conversa (não dá para retomar)
  add({
    code: 'sem-conversa',
    severity: 'erro',
    title: 'Sessões cuja conversa não existe mais',
    hint: 'O arquivo .jsonl não está em projects/ (por exemplo, a limpeza automática do Claude Code remove conversas antigas). Abrir essa sessão não vai trazer o histórico.',
    items: live
      .filter((s) => (s.cliSessionId ? transcriptOf(s.cliSessionId).length === 0 : s.completedTurns > 0))
      .map((s) => ({
        profile: s.profile,
        session: s.localId,
        title: s.title,
        detail: s.cliSessionId ? `conversa ${s.cliSessionId} não encontrada` : 'registro sem id de conversa',
      })),
  });

  // 4. Conversa existe, mas fora da pasta que corresponde ao cwd
  add({
    code: 'conversa-em-outra-pasta',
    severity: 'aviso',
    title: 'Conversa guardada numa pasta diferente da pasta da sessão',
    hint: 'O Claude Code procura a conversa pela pasta da sessão. Se ela estiver em outra, retomar pode falhar.',
    items: live
      .filter((s) => {
        if (!s.cwd || !s.cliSessionId) return false;
        const t = transcriptOf(s.cliSessionId);
        return t.length > 0 && !t.some((x) => projectDirMatches(x.dirName, s.cwd, snap.platform));
      })
      .map((s) => ({
        profile: s.profile,
        session: s.localId,
        title: s.title,
        detail: `pasta da sessão: ${s.cwd}; conversa em: ${transcriptOf(s.cliSessionId)
          .map((x) => x.dirName)
          .join(', ')}`,
      })),
  });

  // 5. Pasta de trabalho que não existe mais
  add({
    code: 'pasta-inexistente',
    severity: 'aviso',
    title: 'Sessões cuja pasta de trabalho não existe mais',
    hint: 'A conversa continua legível, mas a sessão não consegue rodar nada até a pasta voltar.',
    items: live
      .filter((s) => s.cwd && !exists(s.cwd))
      .map((s) => ({ profile: s.profile, session: s.localId, title: s.title, detail: s.cwd })),
  });

  // 6. Conversas grandes (o app avisa que a retomada pode falhar)
  const largeBytes = largeMb * 1024 * 1024;
  const byCli = groupBy(live.filter((s) => s.cliSessionId), (s) => s.cliSessionId.toLowerCase());
  const largeItems = [];
  for (const [cli, group] of byCli) {
    const t = transcriptOf(cli);
    if (!t.length) continue;
    const biggest = t.reduce((a, b) => (b.size > a.size ? b : a));
    if (biggest.size < largeBytes) continue;
    const since = bytesSinceLastCompaction(biggest.path, biggest.size);
    largeItems.push({
      transcript: cli,
      size: biggest.size,
      sinceCompaction: since,
      title: group[0].title,
      profiles: unique(group.map((s) => s.profile)),
      sessions: unique(group.map((s) => s.localId)),
    });
  }
  largeItems.sort((a, b) => b.size - a.size);
  add({
    code: 'conversa-grande',
    severity: 'aviso',
    title: `Conversas grandes (acima de ${largeMb} MB)`,
    hint: 'O próprio app avisa ao importar: "Resume may fail if this exceeds the SDK prompt-size cap". São as candidatas mais prováveis a falhar na importação.',
    items: largeItems,
  });

  // 7. A mesma conversa usada por sessões em contas diferentes
  const shared = [];
  for (const [cli, group] of byCli) {
    // Cópias arquivadas não contam: arquivar é justamente como se resolve (e é o que o "mover" faz na origem).
    const activeProfs = unique(group.filter((s) => !s.isArchived).map((s) => s.profile));
    if (activeProfs.length < 2) continue;
    const copies = group
      .map((s) => ({
        profile: s.profile,
        session: s.localId,
        title: s.title,
        turns: s.completedTurns,
        lastActivityAt: s.lastActivityAt,
        archived: s.isArchived,
      }))
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    shared.push({ transcript: cli, title: copies[0].title, copies });
  }
  shared.sort((a, b) => (b.copies[0].lastActivityAt ?? 0) - (a.copies[0].lastActivityAt ?? 0));
  add({
    code: 'conversa-compartilhada',
    severity: 'aviso',
    title: 'A mesma conversa aberta em mais de uma conta',
    hint: 'Todas as cópias gravam no mesmo arquivo. Continuar em mais de uma conta mistura as conversas. Deixe só uma ativa: arquive as outras no app ou use "claude-sessoes mover" (a mais recente aparece primeiro).',
    items: shared,
  });

  // 8. Mesma sessão em contas diferentes, mas apontando para conversas diferentes
  const byLocal = groupBy(live, (s) => s.localId);
  const diverged = [];
  for (const [localId, group] of byLocal) {
    const clis = unique(group.map((s) => s.cliSessionId).filter(Boolean));
    if (clis.length < 2) continue;
    diverged.push({
      session: localId,
      title: group[0].title,
      copies: group.map((s) => ({
        profile: s.profile,
        transcript: s.cliSessionId,
        turns: s.completedTurns,
        lastActivityAt: s.lastActivityAt,
        size: transcriptOf(s.cliSessionId)[0]?.size ?? null,
      })),
    });
  }
  add({
    code: 'copia-divergente',
    severity: 'aviso',
    title: 'Mesma sessão em contas diferentes, mas com conversas diferentes',
    hint: 'Pode indicar uma importação que falhou: a retomada não deu certo e o app começou uma conversa nova. Compare tamanho e turnos para achar o histórico completo.',
    items: diverged,
  });

  // 9. Marcas de exclusão
  const liveByBare = groupBy(live, (s) => bareId(s.localId));
  const blocked = [];
  const zombie = [];
  for (const t of snap.tombstones) {
    const alive = liveByBare.get(t.id) || [];
    const same = alive.filter((s) => s.profile === t.profile);
    const others = alive.filter((s) => s.profile !== t.profile);
    if (same.length) {
      zombie.push({ profile: t.profile, session: t.localId, title: same[0].title, deletedAt: t.deletedAt });
    } else if (others.length) {
      blocked.push({
        profile: t.profile,
        session: t.localId,
        title: others[0].title,
        deletedAt: t.deletedAt,
        aliveIn: unique(others.map((s) => s.profile)),
      });
    }
  }
  add({
    code: 'apagada-e-viva',
    severity: 'aviso',
    title: 'Sessões marcadas como apagadas que continuam na mesma conta',
    hint: 'Estado inconsistente: o app pode esconder ou apagar a sessão na próxima abertura.',
    items: zombie,
  });
  add({
    code: 'reimportacao-bloqueada',
    severity: 'info',
    title: 'Sessões apagadas numa conta e vivas em outra',
    hint: 'A conta onde ela foi apagada guarda uma marca de exclusão. Importar a sessão de volta para essa conta pode não funcionar.',
    items: blocked,
  });

  // 10. Conversas sem nenhuma sessão no app
  const referenced = new Set(live.map((s) => s.cliSessionId?.toLowerCase()).filter(Boolean));
  // Sessões importadas recebem local_<id da conversa>; a marca de exclusão delas aponta para a conversa.
  const tombByBare = groupBy(snap.tombstones, (t) => t.id.toLowerCase());
  const orphans = [];
  for (const [id, entries] of snap.transcripts) {
    if (referenced.has(id)) continue;
    const e = entries.reduce((a, b) => (b.size > a.size ? b : a));
    const d = describeTranscript(e.path);
    orphans.push({
      transcript: id,
      size: e.size,
      mtimeMs: e.mtimeMs,
      title: d.title || d.firstPrompt || '(sem título)',
      cwd: d.cwd,
      entrypoint: d.entrypoint,
      deletedIn: (tombByBare.get(id) || []).map((t) => ({ profile: t.profile, deletedAt: t.deletedAt })),
    });
  }
  orphans.sort((a, b) => b.mtimeMs - a.mtimeMs);
  add({
    code: 'conversa-orfa',
    severity: 'info',
    title: 'Conversas que nenhuma conta mostra',
    hint: 'Podem ser sessões abertas só no terminal ou sobras de sessões apagadas. Dá para importá-las no app.',
    items: orphans,
  });

  // 11. Worktrees reservados por sessões que não existem mais
  const allLocal = new Set(live.map((s) => s.localId));
  add({
    code: 'worktree-sem-sessao',
    severity: 'aviso',
    title: 'Worktrees de sessões que já foram apagadas',
    hint: 'O app mantém o worktree quando há alterações não commitadas. Revise antes de apagar a pasta.',
    items: snap.worktrees
      .filter((w) => w.leasedBy && !allLocal.has(w.leasedBy))
      .map((w) => ({
        session: w.leasedBy,
        title: w.name,
        detail: `${w.path}${w.path && !exists(w.path) ? ' (pasta não existe mais)' : ''}; branch ${w.branch}`,
      })),
  });

  problems.sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity]);
  return problems;
}

function groupBy(arr, keyFn) {
  const m = new Map();
  for (const x of arr) {
    const k = keyFn(x);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

function unique(arr) {
  return [...new Set(arr)];
}
