// Atalho "Claude com sessões": copia a ferramenta para uma pasta fixa e cria atalhos que rodam
// "trazer --automatico" antes de abrir o Claude Desktop. O app abre mesmo se a ferramenta falhar.
// Junto com apply.js, é o único módulo que grava no disco. Só Windows por enquanto.
import fs from 'node:fs';
import path from 'node:path';
import { runPowerShell, psQuote } from './app.js';
import { MoveError } from './move.js';

export const SHORTCUT_NAME = 'Claude com sessões.lnk';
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
} | ConvertTo-Json -Compress
`;

/** Onde ficam Área de Trabalho, Menu Iniciar e Inicializar, e como abrir o Claude Desktop. */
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

/** Plano de instalação. Não grava nada. */
export function planInstall({ env = process.env, platform = process.platform, execPath = process.execPath, sourceDir, startup = false, places }) {
  if (platform !== 'win32') throw new MoveError('O atalho só está pronto para Windows por enquanto.');
  if (!env.LOCALAPPDATA) throw new MoveError('A variável LOCALAPPDATA não está definida.');
  const home = path.join(env.LOCALAPPDATA, 'claude-sessoes');
  const appDir = path.join(home, 'app');

  let launch;
  let icon = null;
  if (places.aumid) {
    launch = `shell:AppsFolder\\${places.aumid}`;
    if (places.appInstall && exists(path.join(places.appInstall, 'app', 'claude.exe'))) icon = path.join(places.appInstall, 'app', 'claude.exe');
  } else {
    const squirrel = path.join(env.LOCALAPPDATA, 'AnthropicClaude', 'claude.exe');
    if (!exists(squirrel)) throw new MoveError('Não achei o Claude Desktop instalado.');
    launch = squirrel;
    icon = squirrel;
  }

  const script = path.join(appDir, 'bin', 'claude-sessoes.js');
  const command = `& ${psQuote(execPath)} ${psQuote(script)} trazer --automatico; Start-Process ${psQuote(launch)}`;
  const powershell = env.SystemRoot ? path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
  const dirs = [places.programs, places.desktop, ...(startup ? [places.startup] : [])].filter(Boolean);
  return {
    home,
    appDir,
    sourceDir,
    node: execPath,
    launch,
    icon,
    shortcut: {
      target: powershell,
      args: `-NoProfile -NonInteractive -WindowStyle Hidden -Command "${command}"`,
      workingDir: appDir,
    },
    shortcuts: dirs.map((d) => path.join(d, SHORTCUT_NAME)),
  };
}

function createShortcuts(plan, env) {
  const spec = JSON.stringify({ paths: plan.shortcuts, ...plan.shortcut, icon: plan.icon });
  const script = `
$spec = ${psQuote(spec)} | ConvertFrom-Json
$w = New-Object -ComObject WScript.Shell
foreach ($p in $spec.paths) {
  $s = $w.CreateShortcut($p)
  $s.TargetPath = $spec.target
  $s.Arguments = $spec.args
  $s.WorkingDirectory = $spec.workingDir
  if ($spec.icon) { $s.IconLocation = $spec.icon + ',0' }
  $s.WindowStyle = 7
  $s.Description = 'Traz as sessões para a conta e abre o Claude Desktop'
  $s.Save()
}
'ok'`;
  const r = runPowerShell(script, { env });
  if (r.error || r.status !== 0 || !/ok/.test(r.stdout || '')) {
    throw new MoveError(`Não consegui criar os atalhos: ${(r.stderr || r.error?.message || '').split('\n')[0]}`);
  }
}

function assertOwnDir(dir) {
  // Só apaga a pasta que a própria ferramenta criou.
  if (path.basename(dir) !== 'app' || path.basename(path.dirname(dir)) !== 'claude-sessoes') {
    throw new MoveError(`Pasta inesperada, não vou apagar: ${dir}`);
  }
}

/** Copia a ferramenta e cria os atalhos. Rodar de novo atualiza a cópia. */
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
  createShortcuts(plan, env);
  const record = { installedAt: Date.now(), appDir: plan.appDir, node: plan.node, launch: plan.launch, shortcuts: plan.shortcuts };
  fs.writeFileSync(path.join(plan.home, 'instalacao.json'), JSON.stringify(record, null, 2) + '\n');
  return record;
}

/** O que foi instalado antes (para remover). */
export function readInstall(env = process.env) {
  if (!env.LOCALAPPDATA) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(env.LOCALAPPDATA, 'claude-sessoes', 'instalacao.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** Remove os atalhos e a cópia da ferramenta. As cópias de segurança e o relatório ficam. */
export function applyUninstall(record, env = process.env) {
  const removed = [];
  for (const p of record.shortcuts || []) {
    if (path.basename(p) === SHORTCUT_NAME && exists(p)) {
      fs.rmSync(p, { force: true });
      removed.push(p);
    }
  }
  if (record.appDir) {
    assertOwnDir(record.appDir);
    fs.rmSync(record.appDir, { recursive: true, force: true });
    removed.push(record.appDir);
  }
  fs.rmSync(path.join(env.LOCALAPPDATA, 'claude-sessoes', 'instalacao.json'), { force: true });
  return removed;
}
