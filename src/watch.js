// Vigia: espera o Claude Desktop fechar de verdade (Sair, no ícone perto do relógio) e então roda a
// mesma arrumação do atalho. Este módulo só decide quando e abre/para o processo da vigia; quem
// grava é a linha de comando, por apply.js. Só Windows por enquanto.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { toolHome } from './paths.js';
import { processAlive } from './app.js';

export const WATCH_TIMING = {
  pollMs: 2000, // o processo principal ainda existe? (barato: não abre outro programa)
  idleMs: 30000, // app fechado: de quanto em quanto tempo procura um claude.exe (tasklist leva ~1 s)
  idleSlowMs: 120000, // há claude.exe que não é o app (Claude Code no terminal): espera mais
  unknownMs: 60000, // não deu para ver a lista de processos
  closeWaitMs: 60000, // depois que o principal fecha, quanto espera os processos auxiliares
  settleMs: 5000, // folga antes de mexer: se o app reabrir logo (atualização), não mexe
};

/** A vigia grava que está viva a cada HEARTBEAT_MS; sem sinal por STALE_MS, conta como parada. */
export const HEARTBEAT_MS = 2 * 60 * 1000;
export const STALE_MS = 5 * 60 * 1000;

const sleepReal = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * O laço da vigia. Chama onQuit uma vez cada vez que o app fecha por inteiro.
 * @param appState  () => {running: true|false|null, mainPid?}
 * @param anyClaude () => boolean, pergunta barata usada enquanto o app está fechado
 */
export async function watchLoop({ appState, alive = processAlive, anyClaude, onQuit, stopped = () => false, sleep = sleepReal, timing = WATCH_TIMING }) {
  let falseAlarm = false;
  while (!stopped()) {
    const st = appState();
    if (st.running === true && st.mainPid) {
      falseAlarm = false;
      while (!stopped() && alive(st.mainPid)) await sleep(timing.pollMs);
      if (stopped()) break;
      if (!(await waitAllClosed({ appState, sleep, timing, stopped }))) continue;
      await sleep(timing.settleMs);
      if (stopped()) break;
      await onQuit();
      continue;
    }
    if (st.running === false) {
      // Fechado: só volta a perguntar ao PowerShell quando aparecer algum claude.exe.
      if (falseAlarm) await sleep(timing.idleSlowMs);
      while (!stopped()) {
        await sleep(timing.idleMs);
        if (anyClaude()) break;
      }
      falseAlarm = true; // se na volta o app não estiver aberto, era outro claude.exe
      continue;
    }
    // Não deu para ver, ou só sobraram processos auxiliares: tenta de novo daqui a pouco.
    await sleep(timing.unknownMs);
  }
}

/** Depois do principal fechar: true quando nenhum processo do app sobrou, false se reabriu ou demorou. */
async function waitAllClosed({ appState, sleep, timing, stopped }) {
  for (let waited = 0; waited <= timing.closeWaitMs && !stopped(); waited += timing.pollMs) {
    const st = appState();
    if (st.running === false) return true;
    if (st.running === true && st.mainPid) return false; // abriu de novo: acompanha o novo processo
    await sleep(timing.pollMs);
  }
  return false;
}

export function watcherStatusFile(env = process.env) {
  return path.join(toolHome(env), 'vigia.json');
}

/** Estado da vigia pelo arquivo que ela mantém. Sem sinal recente ou com o processo morto, está parada. */
export function readWatcher(env = process.env, { now = Date.now(), alive = processAlive } = {}) {
  let s;
  try {
    s = JSON.parse(fs.readFileSync(watcherStatusFile(env), 'utf8'));
  } catch {
    return { running: false };
  }
  const fresh = typeof s.heartbeatAt === 'number' && now - s.heartbeatAt < STALE_MS;
  return { ...s, running: Boolean(fresh && alive(s.pid)) };
}

/** Linha de comando do processo da vigia (o que fica rodando). */
export function watcherArgs(script) {
  return [script, 'vigiar', '--confirmar', '--em-segundo-plano'];
}

/**
 * Abre o processo da vigia, solto, sem janela. A pasta de trabalho fica fora da cópia instalada:
 * no Windows não dá para apagar a pasta em que um processo está, e reinstalar troca essa cópia.
 */
export function spawnWatcher({ node = process.execPath, script, cwd = path.dirname(path.dirname(path.dirname(script))) }) {
  try {
    const child = spawn(node, watcherArgs(script), { cwd, detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Inicia a vigia pelo atalho da inicialização, aberto pelo Explorer. Assim ela roda fora do Claude
 * Desktop mesmo quando quem pede está dentro dele (o terminal do app, por exemplo): um processo
 * filho do app da Store enxerga uma AppData própria e pode ser encerrado junto com o app.
 * Sem o atalho, abre direto.
 */
export function startWatcher({ shortcut, node = process.execPath, script } = {}) {
  if (shortcut && fs.existsSync(shortcut)) {
    try {
      const child = spawn('explorer.exe', [shortcut], { detached: true, stdio: 'ignore', windowsHide: true });
      child.on('error', () => {});
      child.unref();
      return true;
    } catch {
      // tenta direto
    }
  }
  return script ? spawnWatcher({ node, script }) : false;
}

const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Para a vigia que estiver rodando e espera o processo sumir (até timeoutMs). @returns o pid parado, ou null */
export function stopWatcher(env = process.env, { timeoutMs = 5000 } = {}) {
  const s = readWatcher(env);
  if (!s.running) return null;
  try {
    process.kill(s.pid);
  } catch {
    return null;
  }
  for (let waited = 0; waited < timeoutMs && processAlive(s.pid); waited += 100) pause(100);
  return s.pid;
}
