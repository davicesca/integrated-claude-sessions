// Onde o Claude Desktop e o Claude Code guardam os dados em cada sistema.
// Tudo aqui só lê o disco.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SESSIONS_DIRNAME = 'claude-code-sessions';

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

export function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Pastas onde o app pode guardar dados, em ordem de preferência. */
export function candidateDataDirs({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const out = [];
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    // Instalação da Microsoft Store: %LOCALAPPDATA%\Claude-Data\claude_<id do pacote>
    const root = path.join(local, 'Claude-Data');
    for (const name of listDir(root)) {
      if (name.toLowerCase().startsWith('claude')) out.push(path.join(root, name));
    }
    out.push(path.join(roaming, 'Claude'));
  } else if (platform === 'darwin') {
    out.push(path.join(home, 'Library', 'Application Support', 'Claude'));
  } else {
    out.push(path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude'));
  }
  return out;
}

/** Devolve a pasta de dados do app que tem sessões, ou lança erro explicando onde procurou. */
export function findDataDir(opts = {}) {
  if (opts.dataDir) {
    if (!isDir(path.join(opts.dataDir, SESSIONS_DIRNAME))) {
      throw new Error(`A pasta ${opts.dataDir} não tem "${SESSIONS_DIRNAME}".`);
    }
    return opts.dataDir;
  }
  const candidates = candidateDataDirs(opts);
  const found = candidates.filter((d) => isDir(path.join(d, SESSIONS_DIRNAME)));
  if (found.length === 0) {
    throw new Error(
      'Não encontrei os dados do Claude Desktop. Procurei em:\n' +
        candidates.map((c) => '  ' + c).join('\n') +
        '\nUse --dados <pasta> para indicar o local.'
    );
  }
  // Com mais de uma instalação, fica a usada mais recentemente.
  found.sort((a, b) => mtime(path.join(b, SESSIONS_DIRNAME)) - mtime(path.join(a, SESSIONS_DIRNAME)));
  return found[0];
}

function mtime(p) {
  try {
    return fs.statSync(p).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Pasta da própria ferramenta: cópias de segurança, relatório, log, estado da vigia e a cópia
 * instalada pelo atalho. Fica no perfil do usuário e não em AppData de propósito: o que um
 * programa rodando dentro do Claude Desktop da Microsoft Store cria em AppData\Local vai para
 * uma pasta privada do app, que nada fora dele enxerga.
 */
export function toolHome(env = process.env, home = os.homedir()) {
  return env.CLAUDE_SESSOES_DIR || path.join(home, '.claude-sessoes');
}

/** Pasta do Claude Code (onde ficam as conversas em projects/). */
export function claudeConfigDir({ env = process.env, home = os.homedir(), claudeDir } = {}) {
  return claudeDir || env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
}

const MAX_PROJECT_DIRNAME = 200;

/** Nome da pasta em projects/ que o Claude Code usa para um cwd. */
export function projectDirName(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** O nome de pasta em projects/ corresponde a este cwd? */
export function projectDirMatches(dirName, cwd, platform = process.platform) {
  let expected = projectDirName(cwd);
  let actual = dirName;
  // Windows e macOS não diferenciam maiúsculas: "C--Users" e "c--Users" são a mesma pasta.
  if (platform === 'win32' || platform === 'darwin') {
    expected = expected.toLowerCase();
    actual = actual.toLowerCase();
  }
  if (expected.length > MAX_PROJECT_DIRNAME) {
    // Caminhos longos são cortados e ganham um sufixo de hash.
    return actual.startsWith(expected.slice(0, MAX_PROJECT_DIRNAME));
  }
  return actual === expected;
}
