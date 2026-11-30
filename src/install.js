// Atalho "Claude com sessões" e vigia: copia a ferramenta para uma pasta fixa, cria os atalhos que
// rodam "trazer --automatico" antes de abrir o Claude Desktop e o atalho da inicialização que deixa a
// vigia rodando. O app abre mesmo se a ferramenta falhar.
// Junto com apply.js, é o único módulo que grava no disco. Só Windows por enquanto.
import fs from 'node:fs';
import path from 'node:path';
import { runPowerShell, psQuote } from './app.js';
import { MoveError } from './move.js';
import { toolHome } from './paths.js';

export const SHORTCUT_NAME = 'Claude com sessões.lnk';
export const WATCHER_SHORTCUT_NAME = 'Claude com sessões - vigia.lnk';
const OWN_NAMES = new Set([SHORTCUT_NAME, WATCHER_SHORTCUT_NAME]);
const COPIED = ['bin', 'src', 'package.json', 'README.md'];

const PLACES_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$aumid = $null
$a = Get-StartApps | Where-Object { $_.AppID -like 'Claude_*!Claude' } | Select-Object -First 1
if ($a) { $aumid = $a.AppID }
$install = $null
$pkg = Get-AppxPackage -Name 'Claude' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($pkg) { $install = $pkg.InstallLocation }
[pscustomobject]@{
  aumid = $aumid
  appInstall = $install
  desktop = [Environment]::GetFolderPath('Desktop')
  programs = [Environment]::GetFolderPath('Programs')
  startup = [Environment]::GetFolderPath('Startup')
  taskbar = (Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar')
} | ConvertTo-Json -Compress
`;

/** Onde ficam Área de Trabalho, Menu Iniciar, Inicializar e os fixados, e como abrir o Claude Desktop. */
export function windowsPlaces({ env = process.env } = {}) {
  const r = runPowerShell(PLACES_SCRIPT, { env, timeout: 60000 });
  const line = (r.stdout || '').split(/\r?\n/).reverse().find((l) => l.trim().startsWith('{'));
  if (r.error || r.status !== 0 || !line) throw new MoveError('Não consegui consultar o Windows pelo PowerShell.');
  return JSON.parse(line);
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Onde a versão anterior instalava: %LOCALAPPDATA%\claude-sessoes. Rodando dentro do app da Store, ia parar numa pasta privada dele. */
export function legacyHome(env = process.env) {
  return env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'claude-sessoes') : null;
}

/** Plano de instalação. Não grava nada. */
export function planInstall({ env = process.env, platform = process.platform, execPath = process.execPath, sourceDir, startup = false, places }) {
  if (platform !== 'win32') throw new MoveError('O atalho só está pronto para Windows por enquanto.');
  const home = toolHome(env);
  const appDir = path.join(home, 'app');

  let launch;
  let icon = null;
  if (places.aumid) {
    launch = `shell:AppsFolder\\${places.aumid}`;
    if (places.appInstall && exists(path.join(places.appInstall, 'app', 'claude.exe'))) icon = path.join(places.appInstall, 'app', 'claude.exe');
  } else {
    const squirrel = env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'AnthropicClaude', 'claude.exe') : null;
    if (!squirrel || !exists(squirrel)) throw new MoveError('Não achei o Claude Desktop instalado.');
    launch = squirrel;
    icon = squirrel;
  }

  const script = path.join(appDir, 'bin', 'claude-sessoes.js');
  const powershell = env.SystemRoot ? path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const hidden = (command) => `-NoProfile -NonInteractive -WindowStyle Hidden -Command "${command}"`;

  // A pasta de trabalho dos atalhos fica fora de "app": no Windows não dá para apagar a pasta em que
  // um processo está, e reinstalar troca essa cópia.
  const opener = {
    target: powershell,
    args: hidden(`& ${psQuote(execPath)} ${psQuote(script)} trazer --automatico; Start-Process ${psQuote(launch)}`),
    workingDir: home,
    icon,
    description: 'Traz as sessões para a conta e abre o Claude Desktop',
  };
  const watcher = {
    target: powershell,
    args: hidden(`& ${psQuote(execPath)} ${psQuote(script)} vigiar --confirmar`),
    workingDir: home,
    icon,
    description: 'Traz as sessões para a conta quando você sai do Claude Desktop',
  };

  const dirs = [places.programs, places.desktop, ...(startup ? [places.startup] : [])].filter(Boolean);
  const shortcuts = dirs.map((d) => path.join(d, SHORTCUT_NAME));
  // O atalho fixado na barra de tarefas é uma cópia separada: atualiza se você fixou o antigo.
  const pinned = places.taskbar && exists(path.join(places.taskbar, SHORTCUT_NAME)) ? [path.join(places.taskbar, SHORTCUT_NAME)] : [];
  const watcherShortcut = places.startup ? path.join(places.startup, WATCHER_SHORTCUT_NAME) : null;

  const legacy = legacyHome(env);
  const legacyApp = legacy && path.resolve(legacy) !== path.resolve(home) && exists(path.join(legacy, 'app')) ? path.join(legacy, 'app') : null;

  return {
    home,
    appDir,
    sourceDir,
    node: execPath,
    script,
    launch,
    icon,
    shortcut: opener,
    watcher,
    shortcuts,
    pinned,
    watcherShortcut,
    legacyApp,
  };
}

function createShortcuts(specs, env) {
  if (!specs.length) return;
  const script = `
$specs = ${psQuote(JSON.stringify(specs))} | ConvertFrom-Json
$w = New-Object -ComObject WScript.Shell
foreach ($spec in $specs) {
  $s = $w.CreateShortcut($spec.path)
  $s.TargetPath = $spec.target
  $s.Arguments = $spec.args
  $s.WorkingDirectory = $spec.workingDir
  if ($spec.icon) { $s.IconLocation = $spec.icon + ',0' }
  $s.WindowStyle = 7
  $s.Description = $spec.description
  $s.Save()
}
'ok'`;
  const r = runPowerShell(script, { env });
  if (r.error || r.status !== 0 || !/ok/.test(r.stdout || '')) {
    throw new MoveError(`Não consegui criar os atalhos: ${(r.stderr || r.error?.message || '').split('\n')[0]}`);
  }
}

/** Só apaga uma pasta "app" que seja a cópia da própria ferramenta (ou que não exista). */
function assertOwnDir(dir) {
  if (!exists(dir)) return;
  let name = null;
  try {
    name = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).name;
  } catch {
    // sem package.json legível
  }
  if (path.basename(dir) !== 'app' || name !== 'claude-sessoes') {
    throw new MoveError(`Pasta inesperada, não vou apagar: ${dir}`);
  }
}

/**
 * Tira a instalação antiga de %LOCALAPPDATA%\claude-sessoes. Se não der, ela só fica sobrando.
 * Rodando dentro do app da Store, apagar ali só tira a cópia da pasta privada do app; a de verdade,
 * se houver, reaparece. Por isso confere no fim se a pasta sumiu.
 */
function removeLegacy(plan, env) {
  const legacy = legacyHome(env);
  if (!plan.legacyApp || !legacy) return false;
  try {
    assertOwnDir(plan.legacyApp);
    fs.rmSync(plan.legacyApp, { recursive: true, force: true });
    fs.rmSync(path.join(legacy, 'instalacao.json'), { force: true });
    if (!fs.readdirSync(legacy).length) fs.rmdirSync(legacy);
  } catch {
    // confere abaixo
  }
  return !exists(plan.legacyApp);
}

/** Copia a ferramenta e cria os atalhos. Rodar de novo atualiza a cópia. Não inicia a vigia. */
export function applyInstall(plan, { env = process.env } = {}) {
  assertOwnDir(plan.appDir);
  if (path.resolve(plan.sourceDir) !== path.resolve(plan.appDir)) {
    fs.rmSync(plan.appDir, { recursive: true, force: true });
    fs.mkdirSync(plan.appDir, { recursive: true });
    for (const item of COPIED) {
      const from = path.join(plan.sourceDir, item);
      if (exists(from)) fs.cpSync(from, path.join(plan.appDir, item), { recursive: true });
    }
  }
  createShortcuts(
    [
      ...[...plan.shortcuts, ...plan.pinned].map((p) => ({ path: p, ...plan.shortcut })),
      ...(plan.watcherShortcut ? [{ path: plan.watcherShortcut, ...plan.watcher }] : []),
    ],
    env
  );
  const legacyRemoved = removeLegacy(plan, env);
  const record = {
    installedAt: Date.now(),
    appDir: plan.appDir,
    node: plan.node,
    script: plan.script,
    launch: plan.launch,
    shortcuts: plan.shortcuts,
    pinned: plan.pinned,
    watcherShortcut: plan.watcherShortcut,
  };
  fs.mkdirSync(plan.home, { recursive: true });
  fs.writeFileSync(path.join(plan.home, 'instalacao.json'), JSON.stringify(record, null, 2) + '\n');
  return { ...record, legacyRemoved };
}

/** O que foi instalado antes. Procura também onde a versão anterior instalava. */
export function readInstall(env = process.env) {
  for (const home of [toolHome(env), legacyHome(env)]) {
    if (!home) continue;
    try {
      return { ...JSON.parse(fs.readFileSync(path.join(home, 'instalacao.json'), 'utf8')), home };
    } catch {
      // tenta o próximo
    }
  }
  return null;
}

/** Remove os atalhos e a cópia da ferramenta. As cópias de segurança e o relatório ficam. Não para a vigia. */
export function applyUninstall(record, env = process.env) {
  const removed = [];
  for (const p of [...(record.shortcuts || []), ...(record.pinned || []), ...(record.watcherShortcut ? [record.watcherShortcut] : [])]) {
    if (OWN_NAMES.has(path.basename(p)) && exists(p)) {
      fs.rmSync(p, { force: true });
      removed.push(p);
    }
  }
  if (record.appDir) {
    assertOwnDir(record.appDir);
    if (exists(record.appDir)) {
      fs.rmSync(record.appDir, { recursive: true, force: true });
      removed.push(record.appDir);
    }
  }
  const home = record.home || toolHome(env);
  fs.rmSync(path.join(home, 'instalacao.json'), { force: true });
  return removed;
}
