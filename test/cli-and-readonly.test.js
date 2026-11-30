import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildFixture, fingerprint, A, S } from './fixture.js';
import { run, parseArgs } from '../bin/claude-sessoes.js';
import { projectDirMatches, projectDirName } from '../src/paths.js';
import { bytesSinceLastCompaction } from '../src/load.js';

const here = path.dirname(fileURLToPath(import.meta.url));
let fx;
before(() => {
  fx = buildFixture();
});
after(() => fx.cleanup());

function capture() {
  let out = '';
  return { write: (s) => (out += s), get text() { return out; }, isTTY: false };
}

function runCli(args) {
  const stdout = capture();
  const stderr = capture();
  const env = { CLAUDE_SESSOES_DIR: path.join(fx.root, 'ferramenta') };
  const code = run([...args, '--dados', fx.dataDir, '--claude', fx.claudeDir], { stdout, stderr, env, appCheck: () => ({ running: false }) });
  return { code, out: stdout.text, err: stderr.text };
}

test('sem --confirmar, nenhum comando altera os arquivos', () => {
  const beforeFp = fingerprint(fx.root);
  const cmds = [
    [],
    ['contas'],
    ['listar', '--arquivadas'],
    ['diagnostico', '--tudo'],
    ['--json'],
    ['mover', S.blocked, '--para', 'aaaa'],
    ['mover', S.blocked, '--para', 'aaaa', '--json'],
    ['desfazer'],
    ['trazer'],
    ['trazer', '--json'],
    ['vigiar'],
  ];
  for (const args of cmds) runCli(args);
  assert.deepEqual(fingerprint(fx.root), beforeFp);
});

test('só src/apply.js e src/install.js usam APIs de escrita no disco', () => {
  // chamadas de método do fs que gravam, movem ou apagam; e openSync em modo de escrita
  const forbidden =
    /\.(writeFile|appendFile|rename|unlink|rm|rmdir|mkdir|mkdtemp|copyFile|cp|truncate|ftruncate|createWriteStream|symlink|link|chmod|chown|utimes)(Sync)?\s*\(|openSync\([^)]*['"][wa+]/;
  for (const dir of ['../src', '../bin']) {
    for (const f of fs.readdirSync(path.join(here, dir))) {
      if (dir === '../src' && (f === 'apply.js' || f === 'install.js')) continue;
      const src = fs.readFileSync(path.join(here, dir, f), 'utf8');
      const hit = src.match(forbidden);
      assert.equal(hit, null, `${dir}/${f} usa uma API de escrita: ${hit?.[0]}`);
    }
  }
});

test('diagnóstico sai com 1 quando há erros e mostra a conta atual', () => {
  const { code, out } = runCli([]);
  assert.equal(code, 1);
  assert.match(out, /ERROS/);
  assert.match(out, new RegExp(`${A.account.slice(0, 8)} \\*`));
  assert.match(out, /só lê os arquivos/);
});

test('saída JSON é válida e traz os problemas', () => {
  const { code, out } = runCli(['--json']);
  assert.equal(code, 1);
  const j = JSON.parse(out);
  assert.equal(j.accounts.length, 2);
  assert.ok(j.problems.some((p) => p.code === 'sem-conversa'));
  assert.ok(j.sessions.every((s) => !('path' in s)));
});

test('listar filtra por conta', () => {
  const { code, out } = runCli(['listar', '--conta', 'bbbb']);
  assert.equal(code, 0);
  assert.match(out, /Conta bbbbbbbb/);
  assert.doesNotMatch(out, /Conta aaaaaaaa/);
});

test('argumentos inválidos saem com 2', () => {
  assert.equal(runCli(['nada']).code, 2);
  assert.throws(() => parseArgs(['--conta']), /Falta o valor/);
  assert.throws(() => parseArgs(['--grande-mb', '0']), /maior que zero/);
  assert.equal(parseArgs(['doctor']).command, 'diagnostico');
});

test('pasta de dados inexistente explica onde procurou', () => {
  const stderr = capture();
  const code = run(['--dados', path.join(fx.root, 'nao-existe')], { stdout: capture(), stderr, env: {} });
  assert.equal(code, 2);
  assert.match(stderr.text, /claude-code-sessions/);
});

test('nome da pasta em projects/ ignora maiúsculas no Windows e no macOS', () => {
  const cwd = 'C:\\Users\\usuario\\Source\\Repos\\Meu.Projeto';
  assert.equal(projectDirName(cwd), 'C--Users-usuario-Source-Repos-Meu-Projeto');
  assert.ok(projectDirMatches('c--Users-usuario-Source-Repos-Meu-Projeto', cwd, 'win32'));
  assert.ok(projectDirMatches('c--Users-usuario-Source-Repos-Meu-Projeto', cwd, 'darwin'));
  assert.ok(!projectDirMatches('c--Users-usuario-Source-Repos-Meu-Projeto', cwd, 'linux'));
  const long = '/x/' + 'a'.repeat(300);
  assert.ok(projectDirMatches(projectDirName(long).slice(0, 200) + '-abc123', long, 'linux'));
});

test('trecho desde o último resumo atravessa a divisão em blocos', () => {
  const f = path.join(fx.root, 'grande.jsonl');
  const tail = '{"type":"user"}\n';
  // o marcador fica perto do limite de um bloco de 4 MB lido de trás para frente
  const body = 'a'.repeat(1024) + '\n{"type":"system","subtype":"compact_boundary"}\n' + 'b'.repeat(4 * 1024 * 1024 - 20) + '\n' + tail;
  fs.writeFileSync(f, body);
  const size = fs.statSync(f).size;
  const since = bytesSinceLastCompaction(f, size);
  assert.equal(since, size - 1025);
  fs.writeFileSync(f, 'sem resumo\n');
  assert.equal(bytesSinceLastCompaction(f, fs.statSync(f).size), 11);
});
