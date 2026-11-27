// Monta dados falsos do Claude Desktop numa pasta temporária, com um caso para cada verificação.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDirName } from '../src/paths.js';

export const A = { account: 'aaaaaaaa-0000-4000-8000-000000000001', org: '11111111-0000-4000-8000-000000000001' };
export const B = { account: 'bbbbbbbb-0000-4000-8000-000000000002', org: '22222222-0000-4000-8000-000000000002' };

export const id = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const T = {
  shared: id(101),
  missing: id(102),
  divergentA: id(103),
  divergentB: id(104),
  blocked: id(105),
  zombie: id(106),
  mismatch: id(107),
  noCwd: id(108),
  otherDir: id(109),
  orphan: id(110),
  scratch: id(111),
};
export const S = {
  shared: id(1),
  missing: id(2),
  divergent: id(3),
  blocked: id(4),
  zombie: id(5),
  mismatchFile: id(6),
  mismatchInner: id(66),
  noCwd: id(7),
  otherDir: id(8),
  scratch: id(10),
};

function line(o) {
  return JSON.stringify(o) + '\n';
}

export function buildFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessoes-test-'));
  const dataDir = path.join(root, 'Claude-Data', 'claude_x');
  const claudeDir = path.join(root, '.claude');
  const workDir = path.join(root, 'repo');
  fs.mkdirSync(workDir, { recursive: true });

  const profDir = (p) => {
    const d = path.join(dataDir, 'claude-code-sessions', p.account, p.org);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };
  const dA = profDir(A);
  const dB = profDir(B);

  const session = (dir, sid, extra) =>
    fs.writeFileSync(
      path.join(dir, `local_${sid}.json`),
      JSON.stringify({
        sessionId: `local_${sid}`,
        cwd: workDir,
        title: `Sessão ${sid.slice(-3)}`,
        createdAt: 1_790_000_000_000,
        lastActivityAt: 1_790_000_000_000,
        completedTurns: 3,
        isArchived: false,
        ...extra,
      })
    );

  const projDir = path.join(claudeDir, 'projects', projectDirName(workDir));
  fs.mkdirSync(projDir, { recursive: true });
  const transcript = (tid, body, dir = projDir) => fs.writeFileSync(path.join(dir, `${tid}.jsonl`), body);

  // conversa compartilhada entre A e B, grande para o limite do teste, com um resumo no meio
  transcript(
    T.shared,
    line({ type: 'user', cwd: workDir, message: { content: 'oi' } }) +
      'x'.repeat(5000) +
      '\n' +
      line({ type: 'system', subtype: 'compact_boundary' }) +
      line({ type: 'user', message: { content: 'depois do resumo' } })
  );
  session(dA, S.shared, { cliSessionId: T.shared, title: 'Compartilhada', completedTurns: 10, lastActivityAt: 1_790_000_900_000 });
  session(dB, S.shared, { cliSessionId: T.shared, title: 'Compartilhada', completedTurns: 4 });

  // sessão cuja conversa sumiu
  session(dA, S.missing, { cliSessionId: T.missing, title: 'Sem conversa' });

  // mesma sessão, conversas diferentes
  transcript(T.divergentA, line({ type: 'user' }));
  transcript(T.divergentB, line({ type: 'user' }));
  session(dA, S.divergent, { cliSessionId: T.divergentA, title: 'Divergente' });
  session(dB, S.divergent, { cliSessionId: T.divergentB, title: 'Divergente' });

  // apagada em A, viva em B
  transcript(T.blocked, line({ type: 'user' }));
  // com campos presos à conta, um campo que a ferramenta não conhece e o ambiente salvo da conta B
  session(dB, S.blocked, {
    cliSessionId: T.blocked,
    title: 'Bloqueada',
    model: 'claude-opus-5-5',
    bridgeSessionIds: ['session_abc'],
    remoteControlUserEnabled: true,
    remoteMcpServersConfig: [{ uuid: 'u1', name: 'Slack', url: 'https://x', tools: [] }],
    connectorKeyHolders: {},
    envScopeId: 'da883700-0000-4000-8000-000000000000',
    startedFromEnvironmentId: 'da883700-0000-4000-8000-000000000000',
    campoDesconhecido: { mantido: [1, 2] },
  });
  fs.writeFileSync(path.join(dA, `deleted_${S.blocked}`), '1790000500000');

  // apagada e viva na mesma conta
  transcript(T.zombie, line({ type: 'user' }));
  session(dA, S.zombie, { cliSessionId: T.zombie, title: 'Zumbi' });
  fs.writeFileSync(path.join(dA, `deleted_${S.zombie}`), '1790000600000');

  // arquivo com nome diferente do id interno
  transcript(T.mismatch, line({ type: 'user' }));
  fs.writeFileSync(
    path.join(dB, `local_${S.mismatchFile}.json`),
    JSON.stringify({ sessionId: `local_${S.mismatchInner}`, cliSessionId: T.mismatch, cwd: workDir, title: 'Id trocado' })
  );

  // pasta de trabalho que não existe
  const goneCwd = path.join(root, 'pasta-que-sumiu');
  const goneProj = path.join(claudeDir, 'projects', projectDirName(goneCwd));
  fs.mkdirSync(goneProj, { recursive: true });
  transcript(T.noCwd, line({ type: 'user' }), goneProj);
  session(dA, S.noCwd, { cliSessionId: T.noCwd, cwd: goneCwd, title: 'Pasta sumiu' });

  // conversa guardada noutra pasta de projects/
  const elsewhere = path.join(claudeDir, 'projects', 'outra-pasta');
  fs.mkdirSync(elsewhere, { recursive: true });
  transcript(T.otherDir, line({ type: 'user' }), elsewhere);
  session(dA, S.otherDir, { cliSessionId: T.otherDir, title: 'Outra pasta' });

  // sessão na pasta temporária do app (sem pasta própria)
  const scratchCwd = path.join(dataDir, 'scratch-workspaces', A.account, A.org, 'scratch-1');
  fs.mkdirSync(scratchCwd, { recursive: true });
  const scratchProj = path.join(claudeDir, 'projects', projectDirName(scratchCwd));
  fs.mkdirSync(scratchProj, { recursive: true });
  transcript(T.scratch, line({ type: 'user' }), scratchProj);
  session(dA, S.scratch, { cliSessionId: T.scratch, cwd: scratchCwd, title: 'Sem pasta' });

  // registro ilegível
  fs.writeFileSync(path.join(dB, `local_${id(9)}.json`), '{ quebrado');

  // conversa órfã com título
  transcript(
    T.orphan,
    line({ type: 'user', cwd: workDir, entrypoint: 'cli', message: { content: 'primeira pergunta' } }) +
      line({ type: 'custom-title', customTitle: 'Conversa do terminal' })
  );
  // a sessão importada dessa conversa foi apagada em B
  fs.writeFileSync(path.join(dB, `deleted_${T.orphan}`), '1790000700000');

  // worktree de sessão apagada
  fs.writeFileSync(
    path.join(dataDir, 'git-worktrees.json'),
    JSON.stringify({
      schemaVersion: 2,
      worktrees: {
        'wt-orfao': { name: 'wt-orfao', path: path.join(root, 'wt'), leasedBy: `local_${id(999)}`, branch: 'claude/wt-orfao' },
        'wt-ok': { name: 'wt-ok', path: workDir, leasedBy: `local_${S.shared}`, branch: 'claude/wt-ok' },
      },
    })
  );

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ lastKnownAccountUuid: A.account }));

  return { root, dataDir, claudeDir, workDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Conteúdo de todos os arquivos de uma pasta (sem datas), para comparar antes e depois. */
export function contents(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[path.relative(dir, p)] = fs.readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

/** Impressão digital de todos os arquivos de uma pasta (caminho, tamanho, mtime, conteúdo). */
export function fingerprint(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        out[path.relative(dir, p)] = `${st.size}:${st.mtimeMs}:${fs.readFileSync(p).toString('base64')}`;
      }
    }
  };
  walk(dir);
  return out;
}
