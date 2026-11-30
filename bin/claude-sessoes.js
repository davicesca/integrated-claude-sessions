#!/usr/bin/env node
// claude-sessoes: diagnóstico das sessões do Claude Desktop entre contas, e mover sessões entre elas.
// Só "mover", "trazer", "desfazer", "atalho" e "vigiar" com --confirmar (ou "trazer --automatico")
// gravam alguma coisa.
import { fileURLToPath } from 'node:url';
import { realpathSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { findDataDir, claudeConfigDir, toolHome } from '../src/paths.js';
import { loadSnapshot, loadAliases } from '../src/load.js';
import { diagnose, DEFAULT_LARGE_MB } from '../src/checks.js';
import {
  makeStyle,
  fmtDate,
  profileLabels,
  renderHeader,
  renderAccounts,
  renderList,
  renderProblems,
  renderMovePlan,
  renderBringPlan,
  renderBackups,
  renderUndoPlan,
  toJson,
} from '../src/report.js';
import { planMove, planUndo, listBackups, MoveError } from '../src/move.js';
import { planBring } from '../src/bring.js';
import { applyActions, markUndone, writeText, appendText, ApplyError } from '../src/apply.js';
import { desktopAppState, notify, anyClaudeProcess, processAlive } from '../src/app.js';
import { planInstall, applyInstall, readInstall, applyUninstall, windowsPlaces } from '../src/install.js';
import { watchLoop, readWatcher, startWatcher, spawnWatcher, stopWatcher, watcherStatusFile, HEARTBEAT_MS } from '../src/watch.js';

const HELP = `claude-sessoes — sessões do Claude Desktop entre contas

Uso:
  claude-sessoes [comando] [opções]

Comandos que só leem:
  diagnostico   Procura problemas nas sessões de todas as contas (padrão)
  contas        Lista as contas e quantas sessões cada uma tem
  listar        Lista as sessões, por conta, com observações

Comandos que alteram (sem --confirmar, só mostram o que fariam):
  mover <sessão> --para <conta>
                Copia uma sessão para outra conta mantendo título, modelo e configurações,
                tira a marca de "apagada" no destino e arquiva a sessão na origem.
                <sessão> é o Id do "listar" ou parte do título.
  trazer [--para <conta>]
                Traz para a conta todas as sessões ativas nas outras contas e arquiva lá.
                Sem --para, usa a conta em que o app vai abrir (a última usada).
                Respeita as sessões que você apagou nessa conta depois do último uso.
  desfazer [<id>|ultimo]
                Sem id, lista as operações feitas. Com id, volta os arquivos ao que eram.
  atalho        Cria o atalho "Claude com sessões" (Menu Iniciar e Área de Trabalho), que roda
                "trazer --automatico" e depois abre o Claude Desktop, e a vigia na
                inicialização do Windows.
  vigiar        Sem --confirmar, diz se a vigia está rodando. Com --confirmar, inicia a vigia:
                ela fica esperando você sair do Claude Desktop (Sair, no ícone perto do relógio)
                e então traz as sessões, como "trazer --automatico".

Opções:
  --conta <x>       Só a conta cujo id, organização ou apelido começa com <x> (listar)
  --arquivadas      Inclui sessões arquivadas (listar)
  --tudo            Mostra todos os itens de cada problema (diagnostico)
  --grande-mb <n>   Tamanho a partir do qual uma conversa é "grande" (padrão ${DEFAULT_LARGE_MB})
  --para <conta>    Conta de destino (mover, trazer)
  --de <conta>      Conta de origem, quando a sessão está em mais de uma (mover)
  --substituir      Troca a cópia que já existe no destino pela da origem (mover)
  --manter-origem   Não arquiva a sessão na conta de origem (mover)
  --automatico      Para o atalho: aplica sem perguntar se o app estiver fechado, grava um
                    relatório e mostra uma notificação; nunca impede o app de abrir (trazer)
  --inicializacao   Também abre pelo atalho quando você entra no Windows (atalho)
  --remover         Remove o atalho, a vigia e a cópia instalada (atalho)
  --parar           Para a vigia (vigiar --confirmar --parar)
  --confirmar       Aplica de verdade. Exige o Claude Desktop fechado (menos para atalho e vigiar)
  --ignorar-app     Não verifica se o app está aberto (só se a verificação errar)
  --json            Saída em JSON
  --dados <pasta>   Pasta de dados do Claude Desktop (detectada sozinha)
  --claude <pasta>  Pasta do Claude Code, com projects/ (padrão: ~/.claude)
  --sem-cor         Sem cores
  -h, --ajuda       Mostra esta ajuda

Apelidos para as contas: crie ~/.claude-sessoes.json com
  {"apelidos": {"1a2b3c4d": "Pessoal", "5e6f7a8b": "Empresa"}}
Cópias de segurança, relatório e log: ~/.claude-sessoes (ou $CLAUDE_SESSOES_DIR)
`;

const COMMANDS = {
  diagnostico: 'diagnostico',
  'diagnóstico': 'diagnostico',
  doctor: 'diagnostico',
  diag: 'diagnostico',
  contas: 'contas',
  accounts: 'contas',
  listar: 'listar',
  list: 'listar',
  ls: 'listar',
  mover: 'mover',
  move: 'mover',
  mv: 'mover',
  trazer: 'trazer',
  bring: 'trazer',
  desfazer: 'desfazer',
  undo: 'desfazer',
  atalho: 'atalho',
  shortcut: 'atalho',
  vigiar: 'vigiar',
  vigia: 'vigiar',
  watch: 'vigiar',
};
const TAKES_ARG = new Set(['mover', 'desfazer']);

export function parseArgs(argv) {
  const opts = { command: 'diagnostico', json: false, all: false, archived: false, color: true, largeMb: DEFAULT_LARGE_MB };
  const needValue = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new Error(`Falta o valor de ${flag}.`);
    return argv[i + 1];
  };
  const VALUE_FLAGS = { '--conta': 'account', '--dados': 'dataDir', '--claude': 'claudeDir', '--para': 'to', '--de': 'from' };
  const BOOL_FLAGS = {
    '--json': 'json',
    '--tudo': 'all',
    '--arquivadas': 'archived',
    '--confirmar': 'confirm',
    '--substituir': 'replace',
    '--manter-origem': 'keepSource',
    '--ignorar-app': 'ignoreApp',
    '--automatico': 'auto',
    '--automático': 'auto',
    '--inicializacao': 'startup',
    '--inicialização': 'startup',
    '--remover': 'remove',
    '--parar': 'stop',
    '--em-segundo-plano': 'background', // interno: é o processo da vigia
  };
  let commandSet = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '--ajuda' || a === '--help') opts.help = true;
    else if (a === '--sem-cor' || a === '--no-color') opts.color = false;
    else if (BOOL_FLAGS[a]) opts[BOOL_FLAGS[a]] = true;
    else if (VALUE_FLAGS[a]) {
      opts[VALUE_FLAGS[a]] = needValue(i, a);
      i++;
    } else if (a === '--grande-mb') {
      const n = Number(needValue(i, a));
      if (!(n > 0)) throw new Error('--grande-mb precisa ser um número maior que zero.');
      opts.largeMb = n;
      i++;
    } else if (a.startsWith('--') || /^-[a-z]$/i.test(a)) {
      throw new Error(`Opção desconhecida: ${a}`);
    } else if (!commandSet) {
      if (!COMMANDS[a]) throw new Error(`Comando desconhecido: ${a}`);
      opts.command = COMMANDS[a];
      commandSet = true;
    } else if (TAKES_ARG.has(opts.command) && opts.arg === undefined) {
      opts.arg = a;
    } else {
      throw new Error(`Argumento a mais: ${a}`);
    }
  }
  if (opts.command === 'mover' && !opts.help) {
    if (!opts.arg) throw new Error('Diga qual sessão mover: claude-sessoes mover <Id ou título> --para <conta>');
    if (!opts.to) throw new Error('Diga para qual conta: --para <conta>');
  }
  if (opts.auto && opts.command !== 'trazer') throw new Error('--automatico só vale para "trazer".');
  if ((opts.stop || opts.background) && opts.command !== 'vigiar') throw new Error('--parar e --em-segundo-plano só valem para "vigiar".');
  return opts;
}

const SELF = fileURLToPath(import.meta.url);

const stripContent = (a) => ({ type: a.type, kind: a.kind, path: a.path, label: a.label });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/**
 * @param appCheck  diz se o Claude Desktop está aberto (os testes trocam por uma falsa)
 * @param notifier  mostra a notificação do modo automático
 * @param places    consulta Área de Trabalho, Menu Iniciar e como abrir o app (atalho)
 * @param watcher   lê, inicia e para a vigia, e o laço dela (os testes trocam por falsos)
 * @param sleep     espera da vigia (os testes trocam por uma que não espera)
 */
export function run(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    appCheck = desktopAppState,
    notifier = notify,
    places = windowsPlaces,
    sourceDir = path.resolve(path.dirname(SELF), '..'),
    watcher = REAL_WATCHER,
    sleep,
    timing,
    now,
  } = {}
) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (e) {
    stderr.write(`${e.message}\n\n${HELP}`);
    return 2;
  }
  if (opts.help) {
    stdout.write(HELP);
    return 0;
  }
  const st = makeStyle(opts.color && !opts.json && stdout.isTTY === true && !env.NO_COLOR);

  if (opts.command === 'atalho') {
    try {
      return runShortcut(opts, st, { stdout, env, places, sourceDir, watcher });
    } catch (e) {
      if (e instanceof MoveError) {
        stderr.write(`${e.message}\n`);
        return 1;
      }
      throw e;
    }
  }

  const autoDeps = { env, appCheck, notifier, watcher, now };
  if (opts.command === 'vigiar') {
    if (opts.background) return runWatcherProcess(opts, { ...autoDeps, sleep, timing });
    return runWatch(opts, st, { stdout, env, watcher });
  }

  if (opts.auto) return autoOnce(opts, { ...autoDeps, trigger: 'atalho' });

  let snap;
  try {
    const dataDir = findDataDir({ dataDir: opts.dataDir });
    const claudeDir = claudeConfigDir({ claudeDir: opts.claudeDir });
    snap = loadSnapshot({ dataDir, claudeDir });
  } catch (e) {
    stderr.write(`${e.message}\n`);
    return 2;
  }

  const labels = profileLabels(snap, loadAliases());

  if (['mover', 'trazer', 'desfazer'].includes(opts.command)) {
    try {
      return runChange(opts, snap, labels, st, { stdout, stderr, env, appCheck, now });
    } catch (e) {
      if (e instanceof MoveError || e instanceof ApplyError) {
        stderr.write(`${e.message}\n`);
        return 1;
      }
      throw e;
    }
  }

  const needsProblems = opts.command !== 'contas';
  const problems = needsProblems ? diagnose(snap, { largeMb: opts.largeMb }) : [];

  if (opts.json) {
    stdout.write(JSON.stringify(toJson(snap, problems, labels), null, 2) + '\n');
  } else if (opts.command === 'contas') {
    stdout.write(renderHeader(snap, st) + '\n\n' + renderAccounts(snap, labels, st) + '\n');
  } else if (opts.command === 'listar') {
    const q = opts.account?.toLowerCase();
    const filter = q
      ? (p, label) => p.account.startsWith(q) || p.org.startsWith(q) || label.toLowerCase().startsWith(q)
      : null;
    stdout.write(renderHeader(snap, st) + '\n' + renderList(snap, labels, problems, st, { profileFilter: filter, showArchived: opts.archived }) + '\n');
  } else {
    stdout.write(
      renderHeader(snap, st) +
        '\n\n' +
        renderAccounts(snap, labels, st) +
        '\n' +
        renderProblems(problems, labels, st, { verbose: opts.all }) +
        '\n\n' +
        st.dim('Nada foi alterado: o diagnóstico só lê os arquivos.') +
        '\n'
    );
  }
  return opts.command === 'diagnostico' && problems.some((p) => p.severity === 'erro') ? 1 : 0;
}

function runChange(opts, snap, labels, st, { stdout, stderr, env, appCheck, now }) {
  const backupRoot = path.join(toolHome(env), 'copias');

  if (opts.command === 'desfazer' && !opts.arg) {
    const list = listBackups(backupRoot);
    if (opts.json) stdout.write(JSON.stringify(list.map(({ id, manifest }) => ({ id, ...manifest })), null, 2) + '\n');
    else stdout.write(renderBackups(list, labels, st) + '\n');
    return 0;
  }

  let plan;
  let meta;
  let render;
  if (opts.command === 'mover') {
    plan = planMove(snap, labels, {
      query: opts.arg,
      to: opts.to,
      from: opts.from,
      replace: opts.replace,
      keepSource: opts.keepSource,
      largeMb: opts.largeMb,
    });
    meta = {
      command: 'mover',
      shortId: plan.session.localId.slice(6, 14),
      dataDir: snap.dataDir,
      session: plan.session.localId,
      title: plan.session.title,
      from: plan.source.profile,
      to: plan.target.key,
    };
    render = () => renderMovePlan(plan, labels, st);
  } else if (opts.command === 'trazer') {
    plan = planBring(snap, labels, { to: opts.to, largeMb: opts.largeMb });
    meta = bringMeta(plan, snap);
    render = () => renderBringPlan(plan, labels, st);
  } else {
    plan = planUndo(backupRoot, opts.arg);
    meta = { command: 'desfazer', shortId: 'desfazer', of: plan.backup.id, dataDir: plan.backup.manifest.dataDir ?? snap.dataDir, title: plan.backup.manifest.title };
    render = () => renderUndoPlan(plan, labels, st);
  }
  const blockers = plan.blockers ?? [];

  if (opts.json) {
    stdout.write(JSON.stringify({ ...plan, actions: plan.actions.map(stripContent), backup: plan.backup ? { id: plan.backup.id } : undefined }, null, 2) + '\n');
  } else {
    stdout.write(render() + '\n');
  }
  if (blockers.length) return 1;
  if (!plan.actions.length) return 0;

  if (!opts.confirm) {
    if (!opts.json) {
      stdout.write(
        '\n' +
          st.dim('Simulação: nada foi alterado.') +
          '\n' +
          `Para aplicar, feche o Claude Desktop (inclusive o ícone perto do relógio) e rode o mesmo comando com ${st.bold('--confirmar')}.\n`
      );
    }
    return 0;
  }

  if (!opts.ignoreApp) {
    const app = appCheck();
    if (app.running !== false) {
      stderr.write(
        app.running
          ? '\nO Claude Desktop está aberto. Feche o app (inclusive o ícone perto do relógio) e rode de novo: com ele aberto, o app pode regravar os arquivos e desfazer a mudança.\n'
          : `\n${app.detail ?? 'Não consegui verificar se o Claude Desktop está aberto.'} Confira que ele está fechado e rode de novo com --ignorar-app.\n`
      );
      return 1;
    }
  }

  const result = applyActions(plan.actions, { backupRoot, meta, now: now ?? Date.now() });
  if (opts.command === 'desfazer') markUndone(plan.backup, { undoId: result.id, backupRoot, now: now ?? Date.now() });

  if (!opts.json) {
    stdout.write(
      '\n' +
        st.green(st.bold('Feito.')) +
        ` Cópia de segurança em ${result.dir}\n` +
        (opts.command !== 'desfazer'
          ? `Para voltar atrás: claude-sessoes desfazer ${result.id}\n` + st.dim('Fixação e grupos da barra lateral podem não ir junto.') + '\n'
          : '')
    );
  }
  return 0;
}

function bringMeta(plan, snap) {
  return {
    command: 'trazer',
    shortId: 'trazer',
    dataDir: snap.dataDir,
    to: plan.target.key,
    title: `${plural(plan.brought.length, 'sessão trazida', 'sessões trazidas')}, ${plural(plan.archivedOnly.length, 'arquivada', 'arquivadas')} nas outras contas`,
  };
}

function autoLog(env, msg) {
  try {
    const d = new Date();
    appendText(path.join(toolHome(env), 'automatico.log'), `${d.toISOString()}  ${msg}\n`);
  } catch {
    // sem log não há o que fazer; o app abre de qualquer jeito
  }
}

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const REAL_WATCHER = {
  read: readWatcher,
  start: startWatcher,
  spawn: spawnWatcher,
  stop: stopWatcher,
  loop: watchLoop,
  anyClaude: anyClaudeProcess,
  alive: processAlive,
};

/**
 * Com o atalho instalado, garante que a vigia está rodando.
 * @returns null sem atalho instalado (ou instalado pela versão sem vigia), true se está rodando ou
 *          foi iniciada, false se não deu para iniciar
 */
function ensureWatcher(env, watcher) {
  const record = readInstall(env);
  if (!record?.script) return null;
  try {
    if (watcher.read(env).running) return true;
    return watcher.start({ shortcut: record.watcherShortcut, node: record.node, script: record.script });
  } catch {
    return false;
  }
}

/**
 * Lê os dados do app e roda a arrumação automática uma vez. É o que o atalho roda antes de abrir o
 * app (trigger 'atalho') e o que a vigia roda quando você sai do Claude (trigger 'saida').
 * Nunca devolve erro.
 */
function autoOnce(opts, deps) {
  let snap;
  let labels;
  try {
    const dataDir = findDataDir({ dataDir: opts.dataDir });
    const claudeDir = claudeConfigDir({ claudeDir: opts.claudeDir });
    snap = loadSnapshot({ dataDir, claudeDir });
    labels = profileLabels(snap, loadAliases());
  } catch (e) {
    autoLog(deps.env, `${deps.trigger === 'saida' ? 'Ao sair do Claude: ' : ''}Não consegui ler os dados do app: ${e.message.split('\n')[0]}`);
    return 0;
  }
  return runBringAuto(opts, snap, labels, { ...deps, now: deps.now ?? Date.now() });
}

/**
 * A arrumação automática. Só grava se o app estiver fechado.
 * Pelo atalho, também garante a vigia; e só avisa do app aberto quando nada vai trazer as sessões depois.
 */
function runBringAuto(opts, snap, labels, { env, appCheck, notifier, watcher = REAL_WATCHER, trigger = 'atalho', now }) {
  const home = toolHome(env);
  const reportPath = path.join(home, 'relatorio.txt');
  const onQuit = trigger === 'saida';
  const prefix = onQuit ? 'Ao sair do Claude: ' : '';
  try {
    const app = appCheck();
    if (app.running !== false) {
      if (onQuit) {
        autoLog(
          env,
          prefix +
            (app.running
              ? 'ele abriu de novo antes de dar tempo (atualização?). Nada feito; fica para a próxima vez que você sair.'
              : 'não consegui ver se o app fechou. Nada feito.')
        );
        return 0;
      }
      const watching = ensureWatcher(env, watcher);
      if (app.running) {
        autoLog(env, watching ? 'O app já estava aberto: a vigia traz as sessões quando você sair do Claude.' : 'O app já estava aberto: nada feito.');
        if (watching === false) {
          notifier('Claude: sessões não trazidas', 'O Claude já estava aberto. Saia dele pelo ícone perto do relógio (botão direito, Sair) e abra pelo atalho de novo.');
        }
      } else {
        autoLog(env, 'Não consegui ver se o app estava aberto: nada feito.');
      }
      return 0;
    }
    const plan = planBring(snap, labels, { to: opts.to, largeMb: opts.largeMb });
    const result = plan.actions.length ? applyActions(plan.actions, { backupRoot: path.join(home, 'copias'), meta: { ...bringMeta(plan, snap), automatic: true }, now }) : null;

    const report = [
      `claude-sessoes, arrumação automática de ${fmtDate(now)} (${onQuit ? 'ao sair do Claude' : 'pelo atalho'})`,
      '',
      renderBringPlan(plan, labels, makeStyle(false)),
      '',
      result ? `Feito. Cópia de segurança em ${result.dir}\nPara voltar atrás: claude-sessoes desfazer ${result.id} --confirmar` : 'Nada foi alterado.',
      '',
    ].join('\n');
    writeText(reportPath, report);

    // Só avisa do que precisa de você uma vez, não a cada vez que o app abre.
    const statePath = path.join(home, 'estado.json');
    const seen = new Set(readState(statePath).attention || []);
    const attention = plan.skipped.filter((s) => s.kind !== 'apagada');
    const keys = attention.map((s) => `${s.session}|${s.kind}`);
    const fresh = keys.filter((k) => !seen.has(k));
    writeText(statePath, JSON.stringify({ attention: keys, lastRun: now }, null, 2) + '\n');

    const target = (labels.get(plan.target.key) ?? plan.target.key).replace(/ \*$/, '');
    const parts = [];
    if (plan.brought.length) parts.push(`${plural(plan.brought.length, 'sessão trazida', 'sessões trazidas')} de outras contas.`);
    if (plan.archivedOnly.length) parts.push(`${plural(plan.archivedOnly.length, 'conversa arquivada', 'conversas arquivadas')} nas outras contas.`);
    if (fresh.length) parts.push(`${plural(fresh.length, 'sessão precisa', 'sessões precisam')} de você.`);
    autoLog(env, `${prefix}Conta ${target}: ${plan.brought.length} trazidas, ${plan.archivedOnly.length} só arquivadas, ${attention.length} precisam de atenção.${result ? ` Operação ${result.id}.` : ''}`);
    if (parts.length) notifier(`Claude: sessões em ${target}`, `${parts.join(' ')} Detalhes: ${reportPath}`);
    if (!onQuit) ensureWatcher(env, watcher);
    return 0;
  } catch (e) {
    autoLog(env, `${prefix}Falhou: ${e.message.replace(/\s+/g, ' ')}`);
    try {
      notifier('Claude: arrumação das sessões falhou', `Nada foi alterado ou foi revertido. Veja ${path.join(home, 'automatico.log')}`);
    } catch {
      // ignora
    }
    return 0;
  }
}

/** "vigiar" sem o processo da vigia: mostra o estado; com --confirmar, inicia ou (--parar) para. */
function runWatch(opts, st, { stdout, env, watcher }) {
  const s = watcher.read(env);
  const describe = (w) => (w.running ? `A vigia está rodando (processo ${w.pid}, desde ${fmtDate(w.startedAt)}).` : 'A vigia não está rodando.');

  if (!opts.confirm) {
    stdout.write(
      [
        st.bold(describe(s)),
        '',
        'A vigia espera você sair do Claude Desktop (Sair, no ícone perto do relógio) e então traz para',
        'a conta em que ele vai abrir as sessões ativas nas outras contas, como "trazer --automatico".',
        `Log: ${path.join(toolHome(env), 'automatico.log')}`,
        '',
        s.running ? `Para parar: claude-sessoes vigiar --confirmar --parar` : `Para iniciar: claude-sessoes vigiar --confirmar`,
        '',
      ].join('\n')
    );
    return 0;
  }

  if (opts.stop) {
    const pid = watcher.stop(env);
    if (pid) autoLog(env, `Vigia parada (processo ${pid}).`);
    stdout.write(pid ? `Vigia parada (processo ${pid}).\n` : 'A vigia não estava rodando.\n');
    return 0;
  }
  if (s.running) {
    stdout.write(describe(s) + '\n');
    return 0;
  }
  if (process.platform !== 'win32') {
    stdout.write('A vigia só está pronta para Windows por enquanto.\n');
    return 1;
  }
  const ok = watcher.spawn({ script: SELF });
  stdout.write(ok ? 'Vigia iniciada. Ela traz as sessões quando você sair do Claude Desktop.\n' : 'Não consegui iniciar a vigia.\n');
  return ok ? 0 : 1;
}

/**
 * O processo da vigia (vigiar --confirmar --em-segundo-plano). Fica rodando até alguém parar, outra
 * vigia assumir ou o atalho ser removido. Devolve uma Promise.
 */
async function runWatcherProcess(opts, { env, appCheck, notifier, watcher, now, sleep, timing }) {
  const me = process.pid;
  const wait = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const other = watcher.read(env);
  if (other.running && other.pid !== me) return 0; // já tem uma rodando

  const startedAt = Date.now();
  const beat = () => writeText(watcherStatusFile(env), JSON.stringify({ pid: me, startedAt, heartbeatAt: Date.now(), script: SELF }, null, 2) + '\n');
  beat();
  // Duas abertas ao mesmo tempo (inicialização e atalho): fica a última que gravou.
  await wait(1000);
  if (watcher.read(env).pid !== me) return 0;

  const installedAtStart = Boolean(readInstall(env));
  autoLog(env, `Vigia iniciada (processo ${me}).`);
  const timer = setInterval(() => {
    try {
      beat();
    } catch {
      // tenta de novo no próximo
    }
  }, HEARTBEAT_MS);
  timer.unref?.();

  let stop = false;
  let lastCheck = 0;
  const stopped = () => {
    if (stop) return true;
    const t = Date.now();
    if (t - lastCheck < 30000) return false;
    lastCheck = t;
    const s = watcher.read(env);
    if (s.pid !== undefined && s.pid !== me) {
      stop = true;
      autoLog(env, `Vigia ${me} encerrada: outra vigia assumiu.`);
    } else if (installedAtStart && !readInstall(env)) {
      stop = true;
      autoLog(env, `Vigia ${me} encerrada: o atalho foi removido.`);
    }
    return stop;
  };

  try {
    await watcher.loop({
      appState: appCheck,
      alive: watcher.alive,
      anyClaude: () => watcher.anyClaude({ env }),
      onQuit: () => autoOnce(opts, { env, appCheck, notifier, watcher, now, trigger: 'saida' }),
      stopped,
      sleep: wait,
      timing,
    });
  } finally {
    clearInterval(timer);
  }
  return 0;
}

function runShortcut(opts, st, { stdout, env, places, sourceDir, watcher }) {
  if (opts.remove) {
    const record = readInstall(env);
    if (!record) {
      stdout.write('O atalho não está instalado.\n');
      return 0;
    }
    const items = [...(record.shortcuts || []), ...(record.pinned || []), ...(record.watcherShortcut ? [record.watcherShortcut] : []), record.appDir];
    stdout.write(st.bold('Remover o atalho e a vigia') + '\n' + items.map((p) => `  ${p}`).join('\n') + '\n');
    if (!opts.confirm) {
      stdout.write('\n' + st.dim('Simulação: nada foi alterado.') + `\nPara remover, rode de novo com ${st.bold('--confirmar')}.\n`);
      return 0;
    }
    const stoppedPid = watcher.stop(env);
    if (stoppedPid) autoLog(env, `Vigia parada (processo ${stoppedPid}): atalho removido.`);
    applyUninstall(record, env);
    stdout.write(st.green(st.bold('Removido.')) + ' As cópias de segurança e o relatório continuam em ' + toolHome(env) + '\n');
    return 0;
  }

  const plan = planInstall({ env, sourceDir, startup: opts.startup, places: places({ env }) });
  stdout.write(
    [
      st.bold('Atalho "Claude com sessões" e vigia'),
      `  Copia a ferramenta para ${plan.appDir}`,
      '  (assim o atalho continua funcionando mesmo se esta pasta sumir)',
      '  Cria o atalho em:',
      ...plan.shortcuts.map((p) => `    ${p}`),
      ...(plan.pinned.length ? ['  Atualiza o atalho fixado na barra de tarefas:', ...plan.pinned.map((p) => `    ${p}`)] : []),
      ...(plan.watcherShortcut ? ['  Põe a vigia na inicialização do Windows:', `    ${plan.watcherShortcut}`] : []),
      ...(plan.legacyApp ? ['  Tira a cópia da versão anterior:', `    ${plan.legacyApp}`] : []),
      '',
      'Ao sair do Claude Desktop (Sair, no ícone perto do relógio), a vigia:',
      '  traz para a conta em que ele vai abrir as sessões ativas nas outras contas e arquiva lá',
      '  (o mesmo que "trazer --confirmar"), com cópia de segurança, e mostra uma notificação se fez algo.',
      '  Depois disso, abrir o Claude de qualquer jeito já mostra as sessões.',
      '',
      'Ao abrir pelo atalho:',
      '  1. Se o Claude Desktop estiver fechado, faz a mesma arrumação.',
      '  2. Abre o Claude Desktop, mesmo que o passo 1 falhe.',
      '  3. Se a vigia parou, inicia de novo.',
      st.dim(`  Node usado: ${plan.node}`),
    ].join('\n') + '\n'
  );
  if (!opts.confirm) {
    stdout.write('\n' + st.dim('Simulação: nada foi alterado.') + `\nPara instalar, rode de novo com ${st.bold('--confirmar')}.\n`);
    return 0;
  }
  // A vigia antiga roda o código antigo e pode estar usando a cópia que vai ser trocada: para antes
  // e inicia de novo depois, pelo atalho da inicialização.
  const stoppedPid = watcher.stop(env);
  if (stoppedPid) autoLog(env, `Vigia parada (processo ${stoppedPid}) para atualizar.`);
  const record = applyInstall(plan, { env });
  const started = watcher.start({ shortcut: record.watcherShortcut, node: record.node, script: record.script });

  stdout.write(
    '\n' +
      st.green(st.bold('Instalado.')) +
      (started ? ' A vigia está iniciando.' : ' Não consegui iniciar a vigia agora; ela inicia quando você entrar no Windows ou abrir pelo atalho.') +
      '\n' +
      (plan.legacyApp && !record.legacyRemoved ? st.dim(`Não consegui tirar a cópia antiga em ${plan.legacyApp}; ela só fica sobrando.`) + '\n' : '') +
      'Para as sessões virem para a conta em que você está, saia do Claude pelo ícone perto do relógio (Sair).\n'
  );
  return 0;
}

// Executa só quando chamado direto (os testes importam run/parseArgs).
let invoked = process.argv[1];
try {
  invoked = realpathSync(invoked);
} catch {
  // mantém como veio
}
if (invoked && realpathSync(SELF) === invoked) {
  const result = run(process.argv.slice(2));
  if (result && typeof result.then === 'function') {
    result.then(
      (code) => {
        process.exitCode = code;
      },
      (e) => {
        process.stderr.write(`${e?.stack ?? e}\n`);
        process.exitCode = 2;
      }
    );
  } else {
    process.exitCode = result;
  }
}
