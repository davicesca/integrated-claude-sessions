import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { buildFixture, A, B, S, T, id } from './fixture.js';
import { loadSnapshot } from '../src/load.js';
import { diagnose } from '../src/checks.js';

let fx;
let problems;
const keyA = `${A.account}/${A.org}`;
const keyB = `${B.account}/${B.org}`;

before(() => {
  fx = buildFixture();
  const snap = loadSnapshot({ dataDir: fx.dataDir, claudeDir: fx.claudeDir });
  problems = diagnose(snap, { largeMb: 0.004 }); // ~4 KB, para a conversa de teste contar como grande
});
after(() => fx.cleanup());

const find = (code) => problems.find((p) => p.code === code);

test('carrega contas e marca a conta atual', () => {
  const snap = loadSnapshot({ dataDir: fx.dataDir, claudeDir: fx.claudeDir });
  assert.deepEqual(
    snap.profiles.map((p) => [p.key, p.current]),
    [
      [keyA, true],
      [keyB, false],
    ]
  );
});

test('registro ilegível vira erro', () => {
  const p = find('registro-invalido');
  assert.equal(p.severity, 'erro');
  assert.deepEqual(p.items.map((i) => i.file), [`local_${id(9)}.json`]);
});

test('sessão sem conversa vira erro', () => {
  const p = find('sem-conversa');
  assert.equal(p.severity, 'erro');
  assert.deepEqual(p.items.map((i) => i.session), [`local_${S.missing}`]);
});

test('nome de arquivo diferente do id interno', () => {
  assert.deepEqual(find('registro-inconsistente').items.map((i) => i.session), [`local_${S.mismatchInner}`]);
});

test('conversa em pasta diferente da sessão', () => {
  assert.deepEqual(find('conversa-em-outra-pasta').items.map((i) => i.session), [`local_${S.otherDir}`]);
});

test('pasta de trabalho inexistente', () => {
  assert.deepEqual(find('pasta-inexistente').items.map((i) => i.session), [`local_${S.noCwd}`]);
});

test('conversa grande mede o trecho desde o último resumo', () => {
  const it = find('conversa-grande').items.find((i) => i.transcript === T.shared);
  assert.ok(it, 'a conversa compartilhada deveria contar como grande');
  assert.ok(it.size > 5000);
  assert.ok(it.sinceCompaction > 0 && it.sinceCompaction < 200, `sinceCompaction=${it.sinceCompaction}`);
  assert.deepEqual(it.profiles.sort(), [keyA, keyB]);
});

test('mesma conversa em duas contas, mais recente primeiro', () => {
  const items = find('conversa-compartilhada').items;
  assert.equal(items.length, 1);
  assert.equal(items[0].transcript, T.shared);
  assert.deepEqual(items[0].copies.map((c) => [c.profile, c.turns]), [
    [keyA, 10],
    [keyB, 4],
  ]);
});

test('mesma sessão com conversas diferentes', () => {
  const items = find('copia-divergente').items;
  assert.equal(items.length, 1);
  assert.equal(items[0].session, `local_${S.divergent}`);
  assert.deepEqual(items[0].copies.map((c) => c.transcript).sort(), [T.divergentA, T.divergentB]);
});

test('marca de exclusão numa conta com a sessão viva em outra', () => {
  const items = find('reimportacao-bloqueada').items;
  assert.deepEqual(items.map((i) => [i.profile, i.session, i.aliveIn]), [[keyA, `local_${S.blocked}`, [keyB]]]);
  assert.equal(items[0].deletedAt, 1790000500000);
});

test('marca de exclusão com a sessão viva na mesma conta', () => {
  assert.deepEqual(find('apagada-e-viva').items.map((i) => i.session), [`local_${S.zombie}`]);
});

test('conversa órfã com título e origem', () => {
  const items = find('conversa-orfa').items;
  assert.deepEqual(items.map((i) => i.transcript), [T.orphan]);
  assert.equal(items[0].title, 'Conversa do terminal');
  assert.equal(items[0].entrypoint, 'cli');
  assert.deepEqual(items[0].deletedIn, [{ profile: keyB, deletedAt: 1790000700000 }]);
});

test('worktree de sessão que não existe mais', () => {
  const items = find('worktree-sem-sessao').items;
  assert.deepEqual(items.map((i) => i.title), ['wt-orfao']);
  assert.match(items[0].detail, /pasta não existe mais/);
});

test('problemas saem ordenados por gravidade', () => {
  const order = { erro: 0, aviso: 1, info: 2 };
  const sev = problems.map((p) => order[p.severity]);
  assert.deepEqual(sev, [...sev].sort((a, b) => a - b));
});
