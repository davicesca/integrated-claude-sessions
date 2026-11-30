import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { watchLoop, readWatcher, watcherStatusFile, WATCH_TIMING, STALE_MS } from '../src/watch.js';
import { parseProcessList } from '../src/app.js';

/**
 * Roda o laço com respostas prontas. Quando um roteiro acaba, o laço para.
 * states: respostas de appState; alive: respostas de alive; claude: respostas de anyClaude.
 */
async function script({ states, alive = [], claude = [] }) {
  let done = false;
  const quits = [];
  const sleeps = [];
  const take = (list, ifEmpty) => {
    if (!list.length) {
      done = true;
      return ifEmpty;
    }
    return list.shift();
  };
  await watchLoop({
    appState: () => take(states, { running: null }),
    alive: () => take(alive, false),
    anyClaude: () => take(claude, false),
    onQuit: async () => quits.push(states.length),
    stopped: () => done,
    sleep: async (ms) => sleeps.push(ms),
  });
  return { quits: quits.length, sleeps };
}

const open = (pid) => ({ running: true, mainPid: pid });
const helpersOnly = { running: true, mainPid: null };
const closed = { running: false };

test('vigia: quando o app fecha por inteiro, arruma uma vez', async () => {
  const r = await script({
    states: [open(10), helpersOnly, closed, closed],
    alive: [true, true, false],
    claude: [false, false],
  });
  assert.equal(r.quits, 1);
  assert.ok(r.sleeps.includes(WATCH_TIMING.settleMs));
});

test('vigia: se o app reabre enquanto fecha (atualização), acompanha o novo e só arruma quando ele fecha', async () => {
  const r = await script({
    // o 1º open(20) é visto enquanto espera o 10 fechar; o 2º, na volta do laço
    states: [open(10), open(20), open(20), closed, closed],
    alive: [false, true, false],
    claude: [false],
  });
  assert.equal(r.quits, 1);
});

test('vigia: com o app fechado não arruma; um claude.exe que não é o app só faz esperar mais', async () => {
  const r = await script({
    states: [closed, closed],
    claude: [false, true, false],
  });
  assert.equal(r.quits, 0);
  assert.ok(r.sleeps.includes(WATCH_TIMING.idleSlowMs));
  assert.ok(r.sleeps.every((ms) => ms !== WATCH_TIMING.settleMs));
});

test('vigia: sem conseguir ver os processos, espera e tenta de novo', async () => {
  const r = await script({ states: [{ running: null }, { running: null }] });
  assert.equal(r.quits, 0);
  assert.deepEqual(r.sleeps.slice(0, 2), [WATCH_TIMING.unknownMs, WATCH_TIMING.unknownMs]);
});

test('vigia: se os processos auxiliares não fecham, não arruma', async () => {
  const states = [open(10), ...Array(Math.ceil(WATCH_TIMING.closeWaitMs / WATCH_TIMING.pollMs) + 2).fill(helpersOnly)];
  const r = await script({ states, alive: [false] });
  assert.equal(r.quits, 0);
});

test('lista de processos: acha o principal e ignora o Claude Code', () => {
  const store = 'C:\\Program Files\\WindowsApps\\Claude_6.28899.6.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe';
  const out = [
    `7000\tC:\\Users\\x\\AppData\\Local\\Claude-Data\\claude_abc\\claude-code\\2.1\\claude.exe claude.exe --output-format stream-json`,
    `61900\t${store} "${store}" --type=crashpad-handler --user-data-dir=C:\\x`,
    `61544\t${store} "${store}" `,
    `7460\t${store} "${store}" --type=renderer`,
  ].join('\r\n');
  assert.deepEqual(parseProcessList(out, 'win32'), { running: true, mainPid: 61544 });
  assert.deepEqual(parseProcessList(out.split('\r\n')[1], 'win32'), { running: true, mainPid: null });
  assert.deepEqual(parseProcessList(out.split('\r\n')[0], 'win32'), { running: false, mainPid: null });
  assert.deepEqual(parseProcessList('', 'win32'), { running: false, mainPid: null });
});

test('estado da vigia: rodando só com sinal recente e processo vivo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sessoes-vigia-'));
  const env = { CLAUDE_SESSOES_DIR: dir };
  try {
    assert.equal(readWatcher(env).running, false);
    const now = 1_800_000_000_000;
    const write = (o) => fs.writeFileSync(watcherStatusFile(env), JSON.stringify(o));
    write({ pid: 4242, startedAt: now - 1000, heartbeatAt: now - 1000 });
    assert.equal(readWatcher(env, { now, alive: () => true }).running, true);
    assert.equal(readWatcher(env, { now, alive: () => false }).running, false);
    assert.equal(readWatcher(env, { now: now + STALE_MS, alive: () => true }).running, false);
    fs.writeFileSync(watcherStatusFile(env), 'não é json');
    assert.equal(readWatcher(env, { now, alive: () => true }).running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
