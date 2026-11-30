// Verifica se o Claude Desktop está aberto. Só lê a lista de processos.
import { spawn, spawnSync } from 'node:child_process';
import path from 'node:path';

// O app grava os registros das sessões enquanto está aberto e pode desfazer o que a ferramenta mudou.
// No Windows a lista já vem filtrada por claude.exe; "--type=" são os processos auxiliares do Electron.
// O Claude Code (terminal) também se chama claude.exe, mas fica em outra pasta e não tem "--type=".
const DESKTOP = {
  win32: /\\WindowsApps\\Claude_[^\\]*\\app\\claude\.exe|\\AnthropicClaude\\app-[^\\]*\\claude\.exe|\s--type=/i,
  darwin: /\/Claude\.app\/Contents\/MacOS\/Claude(\s|$)/,
  linux: /(^|\/)claude-desktop(\s|$)|\/opt\/Claude\/claude(\s|$)/i,
};

/** Esta linha (caminho + linha de comando) é um processo do Claude Desktop? */
export function isDesktopProcess(line, platform = process.platform) {
  return (DESKTOP[platform] ?? DESKTOP.linux).test(line);
}

// Cada linha: id do processo, tab, caminho e linha de comando.
const PS_SCRIPT =
  "Get-CimInstance Win32_Process -Filter \"Name='claude.exe'\" | ForEach-Object { [string]$_.ProcessId + [char]9 + [string]$_.ExecutablePath + ' ' + [string]$_.CommandLine }";

/**
 * Lê a lista de processos. O processo principal é o do app sem "--type=": a vigia espera ele fechar.
 * @returns {{running: boolean, mainPid: number|null}}
 */
export function parseProcessList(stdout, platform = process.platform) {
  let running = false;
  let mainPid = null;
  for (const raw of stdout.split(/\r?\n/)) {
    const l = raw.trim();
    if (!l) continue;
    const tab = l.indexOf('\t');
    const pid = tab > 0 ? Number(l.slice(0, tab)) : NaN;
    const rest = tab > 0 ? l.slice(tab + 1) : l;
    if (!isDesktopProcess(rest, platform)) continue;
    running = true;
    if (mainPid === null && Number.isInteger(pid) && pid > 0 && !/\s--type=/.test(rest)) mainPid = pid;
  }
  return { running, mainPid };
}

/** @returns {{running: boolean|null, mainPid?: number|null, detail?: string}} running null quando não deu para verificar */
export function desktopAppState({ platform = process.platform, env = process.env } = {}) {
  let r;
  if (platform === 'win32') {
    const encoded = Buffer.from(PS_SCRIPT, 'utf16le').toString('base64');
    r = spawnSync(powershellPath(env), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: 30000, windowsHide: true });
  } else {
    r = spawnSync('ps', ['-axo', 'command='], { encoding: 'utf8', timeout: 10000 });
  }
  if (r.error || r.status !== 0) return { running: null, detail: 'Não consegui ver a lista de processos.' };
  return parseProcessList(r.stdout, platform);
}

/**
 * Há algum claude.exe rodando? Pergunta barata (tasklist, sem PowerShell) que a vigia usa enquanto
 * o app está fechado. Pode dar sim para o Claude Code; quem decide é desktopAppState.
 */
export function anyClaudeProcess({ platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return true;
  const exe = env.SystemRoot ? path.join(env.SystemRoot, 'System32', 'tasklist.exe') : 'tasklist.exe';
  const r = spawnSync(exe, ['/FI', 'IMAGENAME eq claude.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  if (r.error || r.status !== 0) return true; // na dúvida, a verificação completa decide
  return r.stdout.split(/\r?\n/).some((l) => /^"claude\.exe"/i.test(l.trim()));
}

/** O processo ainda existe? Não abre outro programa. */
export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // existe, mas é de outro usuário
  }
}

function powershellPath(env) {
  return env.SystemRoot ? path.join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
}

/** Texto entre aspas simples do PowerShell. */
export function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

/** Roda um script do PowerShell e devolve a saída (Windows). */
export function runPowerShell(script, { env = process.env, timeout = 30000 } = {}) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return spawnSync(powershellPath(env), ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { encoding: 'utf8', timeout, windowsHide: true });
}

/**
 * Mostra uma notificação do Windows sem esperar por ela (o processo do aviso fica alguns segundos
 * vivo para a notificação aparecer). Em outros sistemas não faz nada.
 */
export function notify(title, body, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return false;
  const script = [
    'Add-Type -AssemblyName System.Windows.Forms',
    'Add-Type -AssemblyName System.Drawing',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    `$n.BalloonTipTitle = ${psQuote(title.slice(0, 60))}`,
    `$n.BalloonTipText = ${psQuote(body.slice(0, 250))}`,
    '$n.Visible = $true',
    '$n.ShowBalloonTip(15000)',
    'Start-Sleep -Seconds 12',
    '$n.Dispose()',
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  try {
    const child = spawn(powershellPath(env), ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
