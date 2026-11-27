// Formatação para o terminal e para JSON.
import path from 'node:path';

export function makeStyle(enabled) {
  const wrap = (code) => (s) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return { bold: wrap('1'), dim: wrap('2'), red: wrap('31'), yellow: wrap('33'), cyan: wrap('36'), green: wrap('32') };
}

const dateFmt = new Intl.DateTimeFormat('pt-BR', {
  day: '2-digit',
  month: '2-digit',
  year: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
});

export function fmtDate(ms) {
  return typeof ms === 'number' ? dateFmt.format(new Date(ms)).replace(',', '') : '—';
}

export function fmtSize(bytes) {
  if (typeof bytes !== 'number') return '—';
  const mb = bytes / (1024 * 1024);
  if (mb < 0.1) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${mb.toLocaleString('pt-BR', { maximumFractionDigits: 1, minimumFractionDigits: 1 })} MB`;
}

function short(id) {
  return id ? id.slice(0, 8) : '—';
}

/** Rótulo curto e estável para cada conta/organização. */
export function profileLabels(snap, aliases = {}) {
  const orgsByAccount = new Map();
  for (const p of snap.profiles) orgsByAccount.set(p.account, (orgsByAccount.get(p.account) || 0) + 1);
  const labels = new Map();
  for (const p of snap.profiles) {
    let label = orgsByAccount.get(p.account) > 1 ? `${short(p.account)}/${short(p.org)}` : short(p.account);
    const alias = Object.entries(aliases).find(([k]) => p.key.startsWith(k) || p.account.startsWith(k) || p.org.startsWith(k));
    if (alias) label = `${alias[1]} (${label})`;
    if (p.current) label += ' *';
    labels.set(p.key, label);
  }
  return labels;
}

function truncate(s, n) {
  s = String(s ?? '');
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

export function table(headers, rows, { maxWidths = [] } = {}) {
  const cells = [headers, ...rows].map((r) => r.map((c, i) => truncate(c, maxWidths[i] ?? 60)));
  const widths = headers.map((_, i) => Math.max(...cells.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(cells[0]), widths.map((w) => '─'.repeat(w)).join('  '), ...cells.slice(1).map(line)].join('\n');
}

export function renderHeader(snap, st) {
  const nTranscripts = snap.transcripts.size;
  return [
    st.bold('Sessões do Claude Desktop'),
    st.dim(`Dados do app: ${snap.dataDir}`),
    st.dim(`Conversas:    ${snap.projectsDir}`),
    `${snap.profiles.length} conta(s) · ${snap.sessions.length} sessão(ões) · ${nTranscripts} conversa(s) em disco`,
  ].join('\n');
}

export function renderAccounts(snap, labels, st) {
  const rows = snap.profiles.map((p) => {
    const ss = snap.sessions.filter((s) => s.profile === p.key);
    const last = Math.max(0, ...ss.map((s) => s.lastActivityAt ?? 0));
    return [
      labels.get(p.key),
      short(p.org),
      String(ss.filter((s) => !s.isArchived).length),
      String(ss.filter((s) => s.isArchived).length),
      String(snap.tombstones.filter((t) => t.profile === p.key).length),
      last ? fmtDate(last) : '—',
    ];
  });
  return (
    table(['Conta', 'Organização', 'Ativas', 'Arquivadas', 'Apagadas', 'Última atividade'], rows) +
    '\n' +
    st.dim('* conta conectada no app agora')
  );
}

const TAGS = {
  'registro-invalido': 'ilegível',
  'registro-inconsistente': 'id errado',
  'sem-conversa': 'sem conversa',
  'conversa-em-outra-pasta': 'outra pasta',
  'pasta-inexistente': 'pasta sumiu',
  'conversa-grande': 'grande',
  'conversa-compartilhada': 'em várias contas',
  'copia-divergente': 'cópia divergente',
  'apagada-e-viva': 'apagada?',
};

/** Marca cada sessão (perfil + id) com os problemas em que ela aparece. */
export function tagsBySession(problems) {
  const m = new Map();
  const put = (profile, session, tag) => {
    const k = `${profile}|${session}`;
    if (!m.has(k)) m.set(k, new Set());
    m.get(k).add(tag);
  };
  for (const p of problems) {
    const tag = TAGS[p.code];
    if (!tag) continue;
    for (const it of p.items) {
      if (it.copies) for (const c of it.copies) put(c.profile, c.session ?? it.session, tag);
      else if (it.profiles && it.sessions) for (const pr of it.profiles) for (const s of it.sessions) put(pr, s, tag);
      else if (it.profile && it.session) put(it.profile, it.session, tag);
      else if (it.profile && it.file) put(it.profile, `local_${it.file.slice(6, -5)}`, tag);
    }
  }
  return m;
}

export function renderList(snap, labels, problems, st, { profileFilter, showArchived }) {
  const tags = tagsBySession(problems);
  const out = [];
  for (const p of snap.profiles) {
    if (profileFilter && !profileFilter(p, labels.get(p.key))) continue;
    const ss = snap.sessions
      .filter((s) => s.profile === p.key && (showArchived || !s.isArchived))
      .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    out.push(st.bold(`\nConta ${labels.get(p.key)}`) + st.dim(`  (${ss.length} sessão(ões))`));
    if (!ss.length) continue;
    const rows = ss.map((s) => {
      const t = s.cliSessionId ? snap.transcripts.get(s.cliSessionId.toLowerCase()) : null;
      const size = t && t.length ? Math.max(...t.map((x) => x.size)) : null;
      const tg = [...(tags.get(`${p.key}|${s.localId}`) || [])];
      if (s.isArchived) tg.unshift('arquivada');
      return [
        s.error ? '(ilegível)' : s.title || '(sem título)',
        s.cwd ? path.win32.basename(s.cwd) || s.cwd : '—',
        String(s.completedTurns),
        fmtDate(s.lastActivityAt),
        fmtSize(size),
        s.localId.slice(6, 14),
        tg.join(', '),
      ];
    });
    out.push(
      table(['Título', 'Pasta', 'Turnos', 'Última atividade', 'Tamanho', 'Id', 'Observações'], rows, {
        maxWidths: [44, 22, 6, 16, 9, 8, 60],
      })
    );
  }
  return out.join('\n');
}

const ICON = { erro: '✖', aviso: '▲', info: '•' };
const SECTION = { erro: 'ERROS', aviso: 'AVISOS', info: 'INFORMAÇÕES' };

export function renderProblems(problems, labels, st, { verbose = false, limit = 8 } = {}) {
  if (!problems.length) return st.green('Nenhum problema encontrado.');
  const color = { erro: st.red, aviso: st.yellow, info: st.cyan };
  const L = (k) => labels.get(k) ?? short(k);
  const out = [];
  let current = null;
  for (const p of problems) {
    if (p.severity !== current) {
      current = p.severity;
      const n = problems.filter((x) => x.severity === current).reduce((a, x) => a + x.items.length, 0);
      out.push('\n' + color[current](st.bold(`${SECTION[current]} (${n})`)));
    }
    out.push(`${color[p.severity](ICON[p.severity])} ${st.bold(p.title)} ${st.dim(`[${p.code}] · ${p.items.length}`)}`);
    if (p.hint) out.push(st.dim(`  ${p.hint}`));
    const shown = verbose ? p.items : p.items.slice(0, limit);
    for (const it of shown) out.push(...renderItem(p.code, it, L, st).map((l) => '    ' + l));
    if (shown.length < p.items.length) out.push(st.dim(`    … e mais ${p.items.length - shown.length} (use --tudo)`));
  }
  return out.join('\n');
}

function renderItem(code, it, L, st) {
  const title = `"${truncate(it.title || '(sem título)', 60)}"`;
  switch (code) {
    case 'conversa-grande':
      return [
        `${fmtSize(it.size).padStart(8)}  ${title}` +
          st.dim(
            `  ${it.sinceCompaction != null && it.sinceCompaction < it.size ? `${fmtSize(it.sinceCompaction)} desde o último resumo · ` : ''}contas: ${it.profiles
              .map(L)
              .join(', ')}`
          ),
      ];
    case 'conversa-compartilhada':
      return [
        `${title} ${st.dim(`conversa ${short(it.transcript)}`)}`,
        ...it.copies.map(
          (c, i) =>
            `  ${i === 0 ? '→' : ' '} ${L(c.profile).padEnd(14)} ${String(c.turns).padStart(4)} turnos  última: ${fmtDate(c.lastActivityAt)}${
              c.archived ? ' (arquivada)' : ''
            }${c.session && c.title !== it.title ? st.dim(` "${truncate(c.title, 30)}"`) : ''}`
        ),
      ];
    case 'copia-divergente':
      return [
        `${title} ${st.dim(`sessão ${short(it.session.slice(6))}`)}`,
        ...it.copies.map(
          (c) =>
            `    ${L(c.profile).padEnd(14)} conversa ${short(c.transcript)}  ${fmtSize(c.size).padStart(8)}  ${String(c.turns).padStart(4)} turnos  última: ${fmtDate(
              c.lastActivityAt
            )}`
        ),
      ];
    case 'reimportacao-bloqueada':
      return [`${title} ${st.dim(`apagada em ${L(it.profile)} (${fmtDate(it.deletedAt)}) · viva em ${it.aliveIn.map(L).join(', ')}`)}`];
    case 'apagada-e-viva':
      return [`${title} ${st.dim(`conta ${L(it.profile)} · marcada como apagada em ${fmtDate(it.deletedAt)}`)}`];
    case 'conversa-orfa':
      return [
        `${fmtSize(it.size).padStart(8)}  ${title}` +
          st.dim(
            `  ${fmtDate(it.mtimeMs)} · ${it.cwd ?? 'pasta desconhecida'}${it.entrypoint ? ` · ${it.entrypoint}` : ''} · ${short(it.transcript)}${
              it.deletedIn?.length ? ` · sessão apagada em ${it.deletedIn.map((d) => `${L(d.profile)} (${fmtDate(d.deletedAt)})`).join(', ')}` : ''
            }`
          ),
      ];
    case 'worktree-sem-sessao':
      return [`${it.title} ${st.dim(`· ${it.detail} · era da sessão ${short(it.session.slice(6))}`)}`];
    default:
      return [`${it.profile ? L(it.profile) + '  ' : ''}${title}${it.detail ? st.dim('  ' + it.detail) : ''}`];
  }
}

/** Versão serializável do retrato e dos problemas. */
export function toJson(snap, problems, labels) {
  return {
    dataDir: snap.dataDir,
    projectsDir: snap.projectsDir,
    currentAccount: snap.currentAccount,
    accounts: snap.profiles.map((p) => ({
      key: p.key,
      account: p.account,
      org: p.org,
      label: labels.get(p.key),
      current: p.current,
      sessions: snap.sessions.filter((s) => s.profile === p.key).length,
      tombstones: snap.tombstones.filter((t) => t.profile === p.key).length,
    })),
    sessions: snap.sessions.map(({ path: _p, ...s }) => s),
    transcripts: [...snap.transcripts.values()].flat().map(({ path: _p, ...t }) => t),
    problems,
  };
}

// ---------- mover e desfazer ----------

function renderBlockersAndWarnings(blockers, warnings, st) {
  const out = [];
  if (warnings.length) {
    out.push('', st.yellow(st.bold('Atenção')));
    for (const w of warnings) out.push(`  ${st.yellow('▲')} ${w}`);
  }
  if (blockers.length) {
    out.push('', st.red(st.bold('Não dá para continuar')));
    for (const b of blockers) out.push(`  ${st.red('✖')} ${b}`);
  }
  return out;
}

export function renderMovePlan(plan, labels, st) {
  const L = (k) => labels.get(k) ?? k;
  const s = plan.source;
  const out = [
    st.bold(`Mover "${s.title || '(sem título)'}"`) + st.dim(`  Id ${s.localId.slice(6, 14)}`),
    `  De:    ${L(s.profile)}` + st.dim(`  ${s.completedTurns} turnos · última atividade ${fmtDate(s.lastActivityAt)}${s.isArchived ? ' · arquivada' : ''}`),
    `  Para:  ${L(plan.target.key)}`,
  ];
  if (s.cwd) out.push(`  Pasta: ${s.cwd}`);
  if (plan.transcript) {
    out.push(st.dim(`  A conversa (${fmtSize(plan.transcript.size)}) fica onde está: as contas usam o mesmo arquivo em projects/.`));
  }
  if (plan.actions.length) {
    out.push('', st.bold('O que vai ser feito'));
    plan.actions.forEach((a, i) => out.push(`  ${i + 1}. ${a.label}`));
  }
  if (plan.cleared.length) {
    out.push('', st.bold('Fica de fora da cópia, por ser da conta de origem'));
    for (const c of plan.cleared) out.push(`  - ${c}`);
  }
  out.push(...renderBlockersAndWarnings(plan.blockers, plan.warnings, st));
  return out.join('\n');
}

const STATUS = { done: 'feita', started: 'incompleta', failed: 'falhou (revertida)', 'failed-partial': 'falhou (revertida em parte)' };

export function renderBackups(list, labels, st) {
  if (!list.length) return 'Nenhuma operação registrada ainda.';
  const L = (k) => (k ? labels.get(k) ?? k.slice(0, 8) : '—');
  const rows = list.map(({ id, manifest: m }) => [
    id,
    fmtDate(m.createdAt),
    m.command === 'desfazer' ? `desfazer ${m.of ?? ''}` : m.automatic ? `${m.command} (automático)` : m.command,
    m.title ?? '',
    m.command === 'mover' ? `${L(m.from)} → ${L(m.to)}` : m.command === 'trazer' ? `→ ${L(m.to)}` : '',
    m.undoneAt ? `desfeita em ${fmtDate(m.undoneAt)}` : STATUS[m.status] ?? m.status,
  ]);
  return (
    table(['Id', 'Quando', 'Operação', 'Sessão', 'Contas', 'Situação'], rows, { maxWidths: [40, 14, 34, 36, 40, 30] }) +
    '\n' +
    st.dim('Para desfazer: claude-sessoes desfazer <id> (mostra o plano) e depois com --confirmar.')
  );
}

export function renderUndoPlan(u, labels, st) {
  const m = u.backup.manifest;
  const L = (k) => (k ? labels.get(k) ?? k.slice(0, 8) : '—');
  const what =
    m.command === 'mover'
      ? `mover "${m.title}" de ${L(m.from)} para ${L(m.to)}`
      : m.command === 'trazer'
        ? `trazer ${m.title} para ${L(m.to)}`
        : `${m.command} ${m.of ?? ''}`;
  const out = [st.bold(`Desfazer ${u.backup.id}`), `  Operação: ${what}, em ${fmtDate(m.createdAt)}`];
  if (u.actions.length) {
    out.push('', st.bold('O que vai ser feito'));
    u.actions.forEach((a, i) => out.push(`  ${i + 1}. ${a.label}`));
  }
  out.push(...renderBlockersAndWarnings(u.blockers, [], st));
  return out.join('\n');
}

export function renderBringPlan(plan, labels, st) {
  const L = (k) => labels.get(k) ?? k;
  const out = [st.bold(`Trazer sessões para ${L(plan.target.key)}`) + st.dim('  (as sessões ativas em outras contas vêm para cá e são arquivadas lá)')];
  if (plan.brought.length) {
    out.push('', st.bold(`Trazer (${plan.brought.length})`));
    for (const b of plan.brought) {
      const extra = [b.replaced ? 'troca a cópia arquivada' : null, b.tombstoneRemoved ? 'tira a marca de apagada' : null].filter(Boolean).join(' · ');
      out.push(
        `  "${truncate(b.title, 50)}"` +
          st.dim(`  de ${L(b.from)} · ${b.turns} turnos · última ${fmtDate(b.lastActivityAt)} · arquiva em ${b.archivedIn.map(L).join(', ')}${extra ? ' · ' + extra : ''}`)
      );
      for (const w of b.warnings) out.push(`     ${st.yellow('▲')} ${w}`);
    }
  }
  if (plan.archivedOnly.length) {
    out.push('', st.bold(`Já estão aqui; arquivar as cópias das outras contas (${plan.archivedOnly.length})`));
    for (const a of plan.archivedOnly) out.push(`  "${truncate(a.title, 50)}"` + st.dim(`  arquiva em ${a.in.map(L).join(', ')}`));
  }
  const attention = plan.skipped.filter((s) => s.kind !== 'apagada');
  const deleted = plan.skipped.filter((s) => s.kind === 'apagada');
  if (attention.length) {
    out.push('', st.yellow(st.bold(`Precisam de você (${attention.length})`)));
    for (const s of attention) out.push(`  ${st.yellow("▲")} "${truncate(s.title, 50)}"` + st.dim(`  Id ${s.session.slice(6, 14)}${s.kind === "divergente" ? "" : ` em ${L(s.from)}`}: ${s.reason}`));
  }
  if (deleted.length) {
    out.push('', st.dim(`Ficam onde estão, porque você as apagou em ${L(plan.target.key)} depois do último uso (${deleted.length}):`));
    for (const s of deleted) out.push(st.dim(`  "${truncate(s.title, 50)}"  em ${L(s.from)}`));
  }
  if (!plan.actions.length) out.push('', 'Nada a fazer: as sessões ativas já estão nesta conta.');
  return out.join('\n');
}
