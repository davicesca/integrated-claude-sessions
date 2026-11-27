import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixture, contents, fingerprint, A, B, S } from './fixture.js';
import { run, parseArgs } from '../bin/claude-sessoes.js';
import { loadSnapshot } from '../src/load.js';
import { diagnose } from '../src/checks.js';
import { applyActions, ApplyError } from '../src/apply.js';
import { listBackups, fileSha, sha256 } from '../src/move.js';
import { isDesktopProcess } from '../src/app.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const dirA = (fx) => path.join(fx.dataDir, 'claude-code-sessions', A.account, A.org);
const dirB = (fx) => path.join(fx.dataDir, 'claude-code-sessions', B.account, B.org);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const toolDir = (fx) => path.join(fx.root, 'ferramenta');
const sessionsDir = (fx) => path.join(fx.dataDir, 'claude-code-sessions');

function capture() {
  let out = '';
  return { write: (s) => (out += s), get text() { return out; }, isTTY: false };
}

function cli(fx, args, { app = { running: false } } = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = run([...args, '--dados', fx.dataDir, '--claude', fx.claudeDir], {
    stdout,
    stderr,
    env: { CLAUDE_SESSOES_DIR: toolDir(fx) },
    appCheck: () => app,
  });
  return { code, out: stdout.text, err: stderr.text };
}

function withFixture(fn) {
  return () => {
    const fx = buildFixture();
    try {
      fn(fx);
    } finally {
      fx.cleanup();
    }
  };
}

test(
  'simulação mostra o plano e não altera nada',
  withFixture((fx) => {
    const before = fingerprint(fx.root);
    const r = cli(fx, ['mover', S.blocked, '--para', 'aaaa']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Criar a sessão em aaaaaaaa/);
    assert.match(r.out, /Tirar a marca de "apagada"/);
    assert.match(r.out, /Arquivar a sessão em bbbbbbbb/);
    assert.match(r.out, /Remote Control/);
    assert.match(r.out, /conectores da conta/);
    assert.match(r.out, /ambiente salvo/);
    assert.match(r.out, /Simulação: nada foi alterado/);
    assert.deepEqual(fingerprint(fx.root), before);
  })
);

test(
  'com o app aberto, ou sem saber se está, não aplica',
  withFixture((fx) => {
    const before = fingerprint(fx.root);
    let r = cli(fx, ['mover', S.blocked, '--para', 'aaaa', '--confirmar'], { app: { running: true } });
    assert.equal(r.code, 1);
    assert.match(r.err, /está aberto/);
    r = cli(fx, ['mover', S.blocked, '--para', 'aaaa', '--confirmar'], { app: { running: null } });
    assert.equal(r.code, 1);
    assert.match(r.err, /--ignorar-app/);
    assert.deepEqual(fingerprint(fx.root), before);
  })
);

test(
  'mover copia o registro, limpa o que é da conta, tira a marca de exclusão e arquiva a origem',
  withFixture((fx) => {
    const srcPath = path.join(dirB(fx), `local_${S.blocked}.json`);
    const original = readJson(srcPath);
    const r = cli(fx, ['mover', S.blocked, '--para', 'aaaa', '--confirmar']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Feito\./);

    const copy = readJson(path.join(dirA(fx), `local_${S.blocked}.json`));
    const removed = ['bridgeSessionIds', 'remoteControlUserEnabled', 'remoteMcpServersConfig', 'connectorKeyHolders', 'envScopeId', 'startedFromEnvironmentId'];
    for (const f of removed) assert.ok(!(f in copy), `${f} deveria ter saído`);
    // o resto fica igual, na mesma ordem, inclusive o que a ferramenta não conhece
    const expected = Object.fromEntries(Object.entries(original).filter(([k]) => !removed.includes(k)));
    assert.deepEqual(copy, expected);
    assert.deepEqual(Object.keys(copy), Object.keys(expected));

    assert.ok(!fs.existsSync(path.join(dirA(fx), `deleted_${S.blocked}`)));
    assert.deepEqual(readJson(srcPath), { ...original, isArchived: true });

    const [b] = listBackups(path.join(toolDir(fx), 'copias'));
    assert.equal(b.manifest.status, 'done');
    assert.equal(b.manifest.files.length, 3);
    assert.equal(b.manifest.from, `${B.account}/${B.org}`);

    // o diagnóstico deixa de apontar a marca de exclusão
    const problems = diagnose(loadSnapshot({ dataDir: fx.dataDir, claudeDir: fx.claudeDir }), { largeMb: 0.004 });
    const blocked = problems.find((p) => p.code === 'reimportacao-bloqueada');
    assert.ok(!blocked || blocked.items.every((i) => i.session !== `local_${S.blocked}`));
  })
);

test(
  '--manter-origem não arquiva a sessão na origem',
  withFixture((fx) => {
    const srcPath = path.join(dirB(fx), `local_${S.blocked}.json`);
    const before = fs.readFileSync(srcPath, 'utf8');
    const r = cli(fx, ['mover', S.blocked, '--para', 'aaaa', '--manter-origem', '--confirmar']);
    assert.equal(r.code, 0, r.err);
    assert.equal(fs.readFileSync(srcPath, 'utf8'), before);
    assert.ok(fs.existsSync(path.join(dirA(fx), `local_${S.blocked}.json`)));
  })
);

test(
  'desfazer volta os arquivos exatamente como eram',
  withFixture((fx) => {
    const before = contents(sessionsDir(fx));
    assert.equal(cli(fx, ['mover', S.blocked, '--para', 'aaaa', '--confirmar']).code, 0);
    assert.notDeepEqual(contents(sessionsDir(fx)), before);

    const list = cli(fx, ['desfazer']);
    assert.equal(list.code, 0);
    assert.match(list.out, /Bloqueada/);

    const sim = cli(fx, ['desfazer', 'ultimo']);
    assert.equal(sim.code, 0, sim.err);
    assert.match(sim.out, /Restaurar/);
    assert.match(sim.out, /Remover .*que a operação criou/);

    const r = cli(fx, ['desfazer', 'ultimo', '--confirmar']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(contents(sessionsDir(fx)), before);

    const backups = listBackups(path.join(toolDir(fx), 'copias'));
    const move = backups.find((b) => b.manifest.command === 'mover');
    assert.ok(move.manifest.undoneAt);
    // "ultimo" não pega o próprio desfazer
    const again = cli(fx, ['desfazer', 'ultimo']);
    assert.equal(again.code, 1);
  })
);

test(
  'desfazer recusa sobrescrever um arquivo que mudou depois',
  withFixture((fx) => {
    assert.equal(cli(fx, ['mover', S.blocked, '--para', 'aaaa', '--confirmar']).code, 0);
    const copyPath = path.join(dirA(fx), `local_${S.blocked}.json`);
    fs.writeFileSync(copyPath, JSON.stringify({ ...readJson(copyPath), completedTurns: 99 }));
    const before = fingerprint(sessionsDir(fx));
    const r = cli(fx, ['desfazer', 'ultimo', '--confirmar']);
    assert.equal(r.code, 1);
    assert.match(r.out, /mudou depois da operação/);
    assert.deepEqual(fingerprint(sessionsDir(fx)), before);
  })
);

test(
  'recusa sessão sem pasta própria e sessão sem conversa',
  withFixture((fx) => {
    const before = fingerprint(fx.root);
    let r = cli(fx, ['mover', S.scratch, '--para', 'bbbb', '--confirmar']);
    assert.equal(r.code, 1);
    assert.match(r.out, /pasta temporária/);
    r = cli(fx, ['mover', S.missing, '--para', 'bbbb', '--confirmar']);
    assert.equal(r.code, 1);
    assert.match(r.out, /não existe mais no disco/);
    assert.deepEqual(fingerprint(fx.root), before);
  })
);

test(
  'sessão que já existe no destino só é trocada com --substituir',
  withFixture((fx) => {
    const targetPath = path.join(dirB(fx), `local_${S.shared}.json`);
    const old = fs.readFileSync(targetPath);
    let r = cli(fx, ['mover', S.shared, '--para', 'bbbb', '--confirmar']);
    assert.equal(r.code, 1);
    assert.match(r.out, /já tem esta sessão/);
    assert.match(r.out, /worktree "wt-ok"/);

    r = cli(fx, ['mover', S.shared, '--para', 'bbbb', '--substituir', '--confirmar']);
    assert.equal(r.code, 0, r.err);
    assert.equal(readJson(targetPath).completedTurns, 10);
    const [b] = listBackups(path.join(toolDir(fx), 'copias'));
    const saved = b.manifest.files.find((f) => f.path === targetPath);
    assert.equal(fs.readFileSync(path.join(b.dir, saved.backup)).toString(), old.toString());
  })
);

test(
  'escolha de sessão e de conta: ambiguidades e nomes errados',
  withFixture((fx) => {
    let r = cli(fx, ['mover', 'pasta', '--para', 'bbbb']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Mais de uma sessão corresponde/);
    r = cli(fx, ['mover', '00000000', '--para', 'bbbb']);
    assert.match(r.err, /Mais de uma sessão corresponde/);
    r = cli(fx, ['mover', 'nao-existe-isso', '--para', 'bbbb']);
    assert.match(r.err, /Nenhuma sessão corresponde/);
    r = cli(fx, ['mover', 'Bloqueada', '--para', 'zzzz']);
    assert.match(r.err, /Nenhuma conta corresponde/);
    r = cli(fx, ['mover', 'Zumbi', '--para', 'aaaa']);
    assert.match(r.err, /já está só na conta/);
    r = cli(fx, ['mover', 'Bloqueada', '--para', 'aaaa', '--de', 'aaaa']);
    assert.match(r.err, /mesma/);
    // pelo título, sem diferenciar maiúsculas
    r = cli(fx, ['mover', 'bloqueada', '--para', 'aaaa']);
    assert.equal(r.code, 0, r.err);
  })
);

test('argumentos de mover e desfazer', () => {
  assert.throws(() => parseArgs(['mover']), /qual sessão/);
  assert.throws(() => parseArgs(['mover', 'x']), /--para/);
  const o = parseArgs(['mover', 'Minha sessão', '--para', '1a2', '--de', '5e6', '--substituir', '--confirmar']);
  assert.deepEqual([o.command, o.arg, o.to, o.from, o.replace, o.confirm], ['mover', 'Minha sessão', '1a2', '5e6', true, true]);
  assert.equal(parseArgs(['desfazer']).arg, undefined);
  assert.equal(parseArgs(['undo', 'ultimo']).arg, 'ultimo');
  assert.throws(() => parseArgs(['listar', 'x']), /Argumento a mais/);
});

test(
  'aplicar recusa se um arquivo mudou desde o plano, e reverte se falhar no meio',
  withFixture((fx) => {
    const backupRoot = path.join(toolDir(fx), 'copias');
    const f = path.join(fx.root, 'a.txt');
    fs.writeFileSync(f, 'antes');
    assert.throws(
      () => applyActions([{ type: 'write', path: f, content: 'depois', expect: 'outro-hash' }], { backupRoot, meta: { command: 'teste' } }),
      (e) => e instanceof ApplyError && /mudaram/.test(e.message)
    );
    assert.equal(fs.readFileSync(f, 'utf8'), 'antes');
    assert.ok(!fs.existsSync(backupRoot), 'não deveria ter criado cópia de segurança');

    const impossible = path.join(fx.root, 'pasta-que-nao-existe', 'b.txt');
    assert.throws(
      () =>
        applyActions(
          [
            { type: 'write', path: f, content: 'depois', expect: sha256(Buffer.from('antes')) },
            { type: 'write', path: impossible, content: 'x', expect: null },
          ],
          { backupRoot, meta: { command: 'teste' } }
        ),
      (e) => e instanceof ApplyError && /revertido/.test(e.message)
    );
    assert.equal(fs.readFileSync(f, 'utf8'), 'antes');
    assert.equal(fileSha(impossible), null);
    assert.equal(listBackups(backupRoot)[0].manifest.status, 'failed');
    // nenhum arquivo temporário ficou para trás
    assert.deepEqual(fs.readdirSync(fx.root).filter((n) => n.endsWith('.tmp')), []);
  })
);

test('reconhece o processo do Claude Desktop e ignora o Claude Code', () => {
  const store = 'C:\\Program Files\\WindowsApps\\Claude_6.28899.6.0_x64__pzs8sxrjxfjjc\\app\\claude.exe "C:\\Program Files\\WindowsApps\\Claude_6.28899.6.0_x64__pzs8sxrjxfjjc\\app\\claude.exe"';
  const squirrel = 'C:\\Users\\x\\AppData\\Local\\AnthropicClaude\\app-1.2.3\\claude.exe ';
  const helper = 'C:\\algum\\lugar\\claude.exe C:\\algum\\lugar\\claude.exe --type=renderer --lang=pt-BR';
  const cliBundled = 'C:\\Users\\x\\AppData\\Local\\Claude-Data\\claude_abc\\claude-code\\2.1.330\\9424\\claude.exe claude.exe --output-format stream-json';
  const cliLocal = 'C:\\Users\\x\\.local\\bin\\claude.exe claude';
  assert.ok(isDesktopProcess(store, 'win32'));
  assert.ok(isDesktopProcess(squirrel, 'win32'));
  assert.ok(isDesktopProcess(helper, 'win32'));
  assert.ok(!isDesktopProcess(cliBundled, 'win32'));
  assert.ok(!isDesktopProcess(cliLocal, 'win32'));
  assert.ok(isDesktopProcess('/Applications/Claude.app/Contents/MacOS/Claude', 'darwin'));
  assert.ok(!isDesktopProcess('/opt/homebrew/bin/claude --resume', 'darwin'));
});

test('só a linha de comando importa os módulos que gravam', () => {
  for (const dir of ['../src', '../bin']) {
    for (const f of fs.readdirSync(path.join(here, dir))) {
      const src = fs.readFileSync(path.join(here, dir, f), 'utf8');
      const importsWriter = /from ['"][./]*(src\/)?(apply|install)\.js['"]/.test(src);
      assert.equal(importsWriter, dir === '../bin', `${dir}/${f}`);
    }
  }
});

test('o Id da sessão tem prioridade sobre o id da conversa', async () => {
  const { findSessions } = await import('../src/move.js');
  const s = (localId, cliSessionId, title) => ({ localId, cliSessionId, title, error: null });
  const snap = {
    sessions: [
      s('local_3f9c2a1b-1111-4000-8000-000000000001', '8d7e6c5b-0000-4000-8000-000000000001', 'Relatório mensal'),
      s('local_c4d5e6f7-2222-4000-8000-000000000002', '3f9c2a1b-1111-4000-8000-000000000001', 'Relatório mensal'),
    ],
  };
  assert.deepEqual(findSessions(snap, '3f9c2a1b').map((x) => x.localId), ['local_3f9c2a1b-1111-4000-8000-000000000001']);
  // sem Id de sessão que comece assim, vale o id da conversa
  assert.deepEqual(findSessions(snap, '8d7e6c5b').map((x) => x.localId), ['local_3f9c2a1b-1111-4000-8000-000000000001']);
});
