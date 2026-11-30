import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildFixture, contents, fingerprint, A, B, S, id } from './fixture.js';
import { run, parseArgs } from '../bin/claude-sessoes.js';
import { projectDirName } from '../src/paths.js';
import { planInstall, applyInstall, applyUninstall, readInstall, SHORTCUT_NAME, WATCHER_SHORTCUT_NAME } from '../src/install.js';
import { runPowerShell } from '../src/app.js';
import { readWatcher } from '../src/watch.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirOf = (fx, p) => path.join(fx.dataDir, 'claude-code-sessions', p.account, p.org);
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const toolDir = (fx) => path.join(fx.root, 'ferramenta');
const sessionsDir = (fx) => path.join(fx.dataDir, 'claude-code-sessions');

// Casos extras para o "trazer", com a conta A (a atual) como destino.
const X = {
  onlyB: id(201), // só em B: vem para A
  archivedHere: id(202), // arquivada em A, ativa em B: troca a cópia de A
  reborn: id(203), // apagada em A antes do último uso em B: volta
};

function addScenarios(fx) {
  const proj = path.join(fx.claudeDir, 'projects', projectDirName(fx.workDir));
  const session = (p, sid, extra) =>
    fs.writeFileSync(
      path.join(dirOf(fx, p), `local_${sid}.json`),
      JSON.stringify({ sessionId: `local_${sid}`, cwd: fx.workDir, createdAt: 1_790_000_000_000, completedTurns: 2, isArchived: false, ...extra })
    );
  const cli = (sid) => `9${sid.slice(1)}`; // id de conversa diferente do id da sessão
  for (const sid of Object.values(X)) fs.writeFileSync(path.join(proj, `${cli(sid)}.jsonl`), '{"type":"user"}\n');
  session(B, X.onlyB, { cliSessionId: cli(X.onlyB), title: 'Só em B', lastActivityAt: 1_790_000_300_000, bridgeSessionIds: ['session_x'] });
  session(A, X.archivedHere, { cliSessionId: cli(X.archivedHere), title: 'Arquivada aqui', isArchived: true, completedTurns: 1, lastActivityAt: 1_790_000_100_000 });
  session(B, X.archivedHere, { cliSessionId: cli(X.archivedHere), title: 'Arquivada aqui', completedTurns: 8, lastActivityAt: 1_790_000_400_000 });
  session(B, X.reborn, { cliSessionId: cli(X.reborn), title: 'Renascida', lastActivityAt: 1_790_000_200_000 });
  fs.writeFileSync(path.join(dirOf(fx, A), `deleted_${X.reborn}`), '1790000100000');
}

function capture() {
  let out = '';
  return { write: (s) => (out += s), get text() { return out; }, isTTY: false };
}

function cli(fx, args, { app = { running: false }, notes = [] } = {}) {
  const stdout = capture();
  const stderr = capture();
  const code = run([...args, '--dados', fx.dataDir, '--claude', fx.claudeDir], {
    stdout,
    stderr,
    env: { CLAUDE_SESSOES_DIR: toolDir(fx) },
    appCheck: typeof app === 'function' ? app : () => app,
    notifier: (title, body) => notes.push({ title, body }),
  });
  return { code, out: stdout.text, err: stderr.text };
}

function withFixture(fn) {
  return () => {
    const fx = buildFixture();
    addScenarios(fx);
    try {
      fn(fx);
    } finally {
      fx.cleanup();
    }
  };
}

test(
  'trazer simula: o que vem, o que só arquiva, o que respeita e o que precisa de você',
  withFixture((fx) => {
    const before = fingerprint(fx.root);
    const r = cli(fx, ['trazer']);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Trazer \(3\)/);
    assert.match(r.out, /"Só em B"/);
    assert.match(r.out, /"Arquivada aqui".*troca a cópia arquivada/);
    assert.match(r.out, /"Renascida".*tira a marca de apagada/);
    assert.match(r.out, /arquivar as cópias das outras contas \(1\)/);
    assert.match(r.out, /"Compartilhada"/);
    assert.match(r.out, /Precisam de você \(2\)/); // divergente e id trocado
    assert.match(r.out, /"Bloqueada"/); // apagada em A depois do último uso: fica
    assert.match(r.out, /Simulação/);
    assert.deepEqual(fingerprint(fx.root), before);
  })
);

test(
  'trazer --confirmar aplica, e desfazer volta tudo',
  withFixture((fx) => {
    const before = contents(sessionsDir(fx));
    const r = cli(fx, ['trazer', '--confirmar']);
    assert.equal(r.code, 0, r.err);

    const onlyB = readJson(path.join(dirOf(fx, A), `local_${X.onlyB}.json`));
    assert.equal(onlyB.title, 'Só em B');
    assert.ok(!('bridgeSessionIds' in onlyB));
    assert.equal(readJson(path.join(dirOf(fx, B), `local_${X.onlyB}.json`)).isArchived, true);

    const replaced = readJson(path.join(dirOf(fx, A), `local_${X.archivedHere}.json`));
    assert.equal(replaced.completedTurns, 8);
    assert.equal(replaced.isArchived, false);

    assert.ok(fs.existsSync(path.join(dirOf(fx, A), `local_${X.reborn}.json`)));
    assert.ok(!fs.existsSync(path.join(dirOf(fx, A), `deleted_${X.reborn}`)));

    assert.equal(readJson(path.join(dirOf(fx, B), `local_${S.shared}.json`)).isArchived, true);
    assert.equal(readJson(path.join(dirOf(fx, A), `local_${S.shared}.json`)).isArchived, false);
    // apagada em A depois do último uso: nada muda
    assert.ok(fs.existsSync(path.join(dirOf(fx, A), `deleted_${S.blocked}`)));
    assert.ok(!fs.existsSync(path.join(dirOf(fx, A), `local_${S.blocked}.json`)));

    // de novo: nada a fazer
    const again = cli(fx, ['trazer', '--confirmar']);
    assert.equal(again.code, 0);
    assert.match(again.out, /Nada a fazer/);

    assert.equal(cli(fx, ['desfazer', 'ultimo', '--confirmar']).code, 0);
    assert.deepEqual(contents(sessionsDir(fx)), before);
  })
);

test(
  'automático com o app aberto não mexe em nada nem avisa',
  withFixture((fx) => {
    const before = fingerprint(sessionsDir(fx));
    const notes = [];
    const r = cli(fx, ['trazer', '--automatico'], { app: { running: true }, notes });
    assert.equal(r.code, 0);
    assert.deepEqual(fingerprint(sessionsDir(fx)), before);
    assert.deepEqual(notes, []);
    assert.match(fs.readFileSync(path.join(toolDir(fx), 'automatico.log'), 'utf8'), /já estava aberto/);
  })
);

test(
  'automático aplica, grava relatório, avisa uma vez e não repete o aviso',
  withFixture((fx) => {
    const notes = [];
    assert.equal(cli(fx, ['trazer', '--automatico'], { notes }).code, 0);
    assert.ok(fs.existsSync(path.join(dirOf(fx, A), `local_${X.onlyB}.json`)));
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /sessões em aaaaaaaa/);
    assert.match(notes[0].body, /3 sessões trazidas/);
    assert.match(notes[0].body, /2 sessões precisam de você/);
    const report = fs.readFileSync(path.join(toolDir(fx), 'relatorio.txt'), 'utf8');
    assert.match(report, /Feito\. Cópia de segurança/);
    assert.doesNotMatch(report, /\x1b\[/); // sem códigos de cor

    // segunda abertura: nada novo, nenhum aviso
    assert.equal(cli(fx, ['trazer', '--automatico'], { notes }).code, 0);
    assert.equal(notes.length, 1);
    assert.match(fs.readFileSync(path.join(toolDir(fx), 'relatorio.txt'), 'utf8'), /Nada foi alterado/);
    const log = fs.readFileSync(path.join(toolDir(fx), 'automatico.log'), 'utf8').trim().split('\n');
    assert.equal(log.length, 2);
  })
);

test(
  'automático nunca falha: erro vira log e aviso, sem mudar nada',
  withFixture((fx) => {
    const before = fingerprint(sessionsDir(fx));
    const notes = [];
    const boom = () => {
      throw new Error('falha de teste');
    };
    assert.equal(cli(fx, ['trazer', '--automatico'], { app: boom, notes }).code, 0);
    assert.deepEqual(fingerprint(sessionsDir(fx)), before);
    assert.match(notes[0].title, /falhou/);
    assert.match(fs.readFileSync(path.join(toolDir(fx), 'automatico.log'), 'utf8'), /falha de teste/);

    // sem a pasta de dados do app também sai com 0
    const stdout = capture();
    const code = run(['trazer', '--automatico', '--dados', path.join(fx.root, 'nao-existe')], {
      stdout,
      stderr: capture(),
      env: { CLAUDE_SESSOES_DIR: toolDir(fx) },
      appCheck: () => ({ running: false }),
      notifier: () => {},
    });
    assert.equal(code, 0);
  })
);

test('--automatico só vale para trazer', () => {
  assert.throws(() => parseArgs(['mover', 'x', '--para', 'y', '--automatico']), /só vale para "trazer"/);
  assert.equal(parseArgs(['trazer', '--automatico']).auto, true);
  assert.equal(parseArgs(['atalho', '--inicializacao', '--confirmar']).startup, true);
});

test('--parar e --em-segundo-plano só valem para vigiar', () => {
  assert.throws(() => parseArgs(['trazer', '--parar']), /só valem para "vigiar"/);
  assert.throws(() => parseArgs(['atalho', '--em-segundo-plano']), /só valem para "vigiar"/);
  const o = parseArgs(['vigiar', '--confirmar', '--parar']);
  assert.equal(o.command, 'vigiar');
  assert.equal(o.stop, true);
});

// Vigia falsa: diz se está rodando e anota os pedidos para iniciar. Nunca abre processo.
function fakeWatcher({ running = false, startOk = true, loop } = {}) {
  const starts = [];
  return {
    starts,
    read: (env) => (running ? { running: true, pid: 1, startedAt: 1 } : readWatcher(env)),
    start: (o) => {
      starts.push(o);
      return startOk;
    },
    spawn: () => true,
    stop: () => null,
    loop: loop ?? (async () => {}),
    anyClaude: () => false,
    alive: () => false,
  };
}

const writeRecord = (fx) =>
  fs.writeFileSync(path.join(toolDir(fx), 'instalacao.json'), JSON.stringify({ script: 'x\\claude-sessoes.js', node: 'node.exe', watcherShortcut: 'vigia.lnk' }));

function cliW(fx, args, { app = { running: false }, notes = [], watcher }) {
  const stdout = capture();
  const stderr = capture();
  const code = run([...args, '--dados', fx.dataDir, '--claude', fx.claudeDir], {
    stdout,
    stderr,
    env: { CLAUDE_SESSOES_DIR: toolDir(fx) },
    appCheck: typeof app === 'function' ? app : () => app,
    notifier: (title, body) => notes.push({ title, body }),
    watcher,
    sleep: async () => {},
  });
  return { code, out: stdout.text, err: stderr.text };
}

test(
  'pelo atalho com o app aberto: com a vigia rodando só registra; parada, inicia; se não der, avisa',
  withFixture((fx) => {
    fs.mkdirSync(toolDir(fx), { recursive: true });
    writeRecord(fx);
    const before = fingerprint(sessionsDir(fx));
    const open = { running: true, mainPid: 10 };
    const log = () => fs.readFileSync(path.join(toolDir(fx), 'automatico.log'), 'utf8');

    let notes = [];
    let w = fakeWatcher({ running: true });
    assert.equal(cliW(fx, ['trazer', '--automatico'], { app: open, notes, watcher: w }).code, 0);
    assert.deepEqual(w.starts, []);
    assert.deepEqual(notes, []);
    assert.match(log(), /a vigia traz as sessões quando você sair/);

    w = fakeWatcher({ running: false });
    assert.equal(cliW(fx, ['trazer', '--automatico'], { app: open, notes, watcher: w }).code, 0);
    assert.deepEqual(w.starts, [{ shortcut: 'vigia.lnk', node: 'node.exe', script: 'x\\claude-sessoes.js' }]);
    assert.deepEqual(notes, []);

    w = fakeWatcher({ running: false, startOk: false });
    assert.equal(cliW(fx, ['trazer', '--automatico'], { app: open, notes, watcher: w }).code, 0);
    assert.equal(notes.length, 1);
    assert.match(notes[0].title, /não trazidas/);
    assert.match(notes[0].body, /Sair/);

    assert.deepEqual(fingerprint(sessionsDir(fx)), before);
  })
);

test(
  'pelo atalho com o app fechado: aplica e garante a vigia',
  withFixture((fx) => {
    fs.mkdirSync(toolDir(fx), { recursive: true });
    writeRecord(fx);
    const w = fakeWatcher({ running: false });
    assert.equal(cliW(fx, ['trazer', '--automatico'], { watcher: w }).code, 0);
    assert.ok(fs.existsSync(path.join(dirOf(fx, A), `local_${X.onlyB}.json`)));
    assert.equal(w.starts.length, 1);
    assert.match(fs.readFileSync(path.join(toolDir(fx), 'relatorio.txt'), 'utf8'), /\(pelo atalho\)/);
  })
);

test('vigia: ao sair do Claude traz as sessões; se o app reabriu antes, não mexe', async () => {
  const fx = buildFixture();
  addScenarios(fx);
  try {
    const log = () => fs.readFileSync(path.join(toolDir(fx), 'automatico.log'), 'utf8');
    const quitOnce = async ({ onQuit }) => {
      await onQuit();
    };

    // reabriu antes de dar tempo: nada muda
    const before = fingerprint(sessionsDir(fx));
    let r = cliW(fx, ['vigiar', '--confirmar', '--em-segundo-plano'], { app: { running: true, mainPid: 20 }, watcher: fakeWatcher({ loop: quitOnce }) });
    assert.equal(await r.code, 0);
    assert.deepEqual(fingerprint(sessionsDir(fx)), before);
    assert.match(log(), /Vigia iniciada \(processo \d+\)/);
    assert.match(log(), /Ao sair do Claude: ele abriu de novo/);

    // fechou de verdade: traz
    const notes = [];
    r = cliW(fx, ['vigiar', '--confirmar', '--em-segundo-plano'], { app: { running: false }, notes, watcher: fakeWatcher({ loop: quitOnce }) });
    assert.equal(await r.code, 0);
    assert.ok(fs.existsSync(path.join(dirOf(fx, A), `local_${X.onlyB}.json`)));
    assert.match(log(), /Ao sair do Claude: Conta aaaaaaaa/);
    assert.match(fs.readFileSync(path.join(toolDir(fx), 'relatorio.txt'), 'utf8'), /\(ao sair do Claude\)/);
    assert.equal(notes.length, 1);
    const status = readJson(path.join(toolDir(fx), 'vigia.json'));
    assert.equal(status.pid, process.pid);
    assert.equal(typeof status.heartbeatAt, 'number');
  } finally {
    fx.cleanup();
  }
});

test(
  'vigiar sem --confirmar só mostra o estado',
  withFixture((fx) => {
    const before = fingerprint(fx.root);
    const r = cliW(fx, ['vigiar'], { watcher: fakeWatcher() });
    assert.equal(r.code, 0);
    assert.match(r.out, /não está rodando/);
    assert.match(r.out, /vigiar --confirmar/);
    assert.deepEqual(fingerprint(fx.root), before);
  })
);

const placesIn = (fx) => ({
  aumid: 'Claude_teste!Claude',
  appInstall: null,
  desktop: path.join(fx.root, 'Desktop'),
  programs: path.join(fx.root, 'Programs'),
  startup: path.join(fx.root, 'Startup'),
  taskbar: path.join(fx.root, 'TaskBar'),
});

test(
  'atalho: simulação não cria nada',
  withFixture((fx) => {
    const local = path.join(fx.root, 'LocalAppData');
    const home = path.join(fx.root, 'ferramenta');
    const stdout = capture();
    const code = run(['atalho', '--inicializacao'], {
      stdout,
      stderr: capture(),
      env: { LOCALAPPDATA: local, CLAUDE_SESSOES_DIR: home, SystemRoot: process.env.SystemRoot },
      places: () => placesIn(fx),
      watcher: fakeWatcher(),
    });
    assert.equal(code, process.platform === 'win32' ? 0 : 1);
    if (process.platform === 'win32') {
      assert.match(stdout.text, /Claude com sessões/);
      assert.match(stdout.text, /Startup/);
      assert.match(stdout.text, /vigia na inicialização/);
      assert.ok(stdout.text.includes(path.join(home, 'app')));
    }
    assert.ok(!fs.existsSync(local));
    assert.ok(!fs.existsSync(home));
  })
);

const readLnk = (lnk) => {
  const r = runPowerShell(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}'); $s.TargetPath; $s.Arguments; 'pasta=' + $s.WorkingDirectory`);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test(
  'atalho: instala fora de AppData com a vigia, atualiza o fixado, tira a versão anterior e remove',
  { skip: process.platform !== 'win32' && 'só no Windows' },
  withFixture((fx) => {
    const local = path.join(fx.root, 'LocalAppData');
    const home = path.join(fx.root, 'ferramenta');
    const env = { LOCALAPPDATA: local, CLAUDE_SESSOES_DIR: home, SystemRoot: process.env.SystemRoot };
    const places = placesIn(fx);
    for (const d of [places.desktop, places.programs, places.startup, places.taskbar]) fs.mkdirSync(d, { recursive: true });

    // a versão anterior: cópia em %LOCALAPPDATA%\claude-sessoes e um atalho fixado na barra de tarefas
    const legacyApp = path.join(local, 'claude-sessoes', 'app');
    fs.mkdirSync(path.join(legacyApp, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(legacyApp, 'package.json'), JSON.stringify({ name: 'claude-sessoes' }));
    fs.writeFileSync(path.join(local, 'claude-sessoes', 'instalacao.json'), '{}');
    const pinned = path.join(places.taskbar, SHORTCUT_NAME);
    const mk = runPowerShell(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${pinned.replace(/'/g, "''")}'); $s.TargetPath = 'C:\\Windows\\notepad.exe'; $s.Save()`);
    assert.equal(mk.status, 0, mk.stderr);

    const plan = planInstall({ env, platform: 'win32', sourceDir: projectRoot, startup: false, places });
    assert.equal(plan.appDir, path.join(home, 'app'));
    const record = applyInstall(plan, { env });

    assert.ok(fs.existsSync(path.join(plan.appDir, 'bin', 'claude-sessoes.js')));
    assert.ok(fs.existsSync(path.join(plan.appDir, 'src', 'watch.js')));
    assert.ok(!fs.existsSync(path.join(plan.appDir, 'test')));
    assert.deepEqual(record.shortcuts.sort(), [path.join(places.desktop, SHORTCUT_NAME), path.join(places.programs, SHORTCUT_NAME)].sort());
    assert.ok(!fs.existsSync(path.join(places.startup, SHORTCUT_NAME)));
    assert.equal(record.watcherShortcut, path.join(places.startup, WATCHER_SHORTCUT_NAME));
    assert.deepEqual(record.pinned, [pinned]);
    assert.equal(record.legacyRemoved, true);
    assert.ok(!fs.existsSync(path.join(local, 'claude-sessoes')));
    assert.equal(readInstall(env).script, plan.script);

    // lê os atalhos de volta pelo próprio Windows
    const lnk = path.join(places.desktop, SHORTCUT_NAME);
    const opener = readLnk(lnk);
    assert.match(opener, /powershell\.exe/i);
    assert.match(opener, /trazer --automatico; Start-Process 'shell:AppsFolder\\Claude_teste!Claude'/);
    assert.ok(opener.includes(plan.script));
    assert.match(readLnk(pinned), /trazer --automatico/);
    const watcherLnk = readLnk(record.watcherShortcut);
    assert.match(watcherLnk, /claude-sessoes\.js' vigiar --confirmar"/);
    // fora de "app": não dá para apagar no Windows a pasta em que um processo está
    for (const out of [opener, watcherLnk]) assert.ok(out.includes(`pasta=${home}`), out);

    // o comando do atalho roda de verdade com o Node instalado: só a parte da ferramenta, com dados falsos
    const installed = spawnSync(process.execPath, [plan.script, 'contas', '--dados', fx.dataDir, '--claude', fx.claudeDir], { encoding: 'utf8' });
    assert.equal(installed.status, 0, installed.stderr);
    assert.match(installed.stdout, /aaaaaaaa/);

    applyUninstall(record, env);
    for (const p of [lnk, pinned, record.watcherShortcut, plan.appDir, path.join(home, 'instalacao.json')]) assert.ok(!fs.existsSync(p), p);
  })
);

test(
  'atalho: não apaga uma pasta "app" que não é da ferramenta',
  { skip: process.platform !== 'win32' && 'só no Windows' },
  withFixture((fx) => {
    const home = path.join(fx.root, 'ferramenta');
    const env = { LOCALAPPDATA: path.join(fx.root, 'LocalAppData'), CLAUDE_SESSOES_DIR: home, SystemRoot: process.env.SystemRoot };
    fs.mkdirSync(path.join(home, 'app'), { recursive: true });
    fs.writeFileSync(path.join(home, 'app', 'importante.txt'), 'não apague');
    const plan = planInstall({ env, platform: 'win32', sourceDir: projectRoot, places: placesIn(fx) });
    assert.throws(() => applyInstall(plan, { env }), /Pasta inesperada/);
    assert.ok(fs.existsSync(path.join(home, 'app', 'importante.txt')));
  })
);
