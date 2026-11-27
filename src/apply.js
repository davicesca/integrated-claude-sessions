// O único módulo que grava nos dados do app. Antes de mudar qualquer arquivo, guarda uma cópia
// dele e um manifest.json que permite desfazer. Se algo falha no meio, reverte o que já fez.
import fs from 'node:fs';
import path from 'node:path';
import { sha256, fileSha } from './move.js';

export class ApplyError extends Error {}

const toBuf = (c) => (Buffer.isBuffer(c) ? c : Buffer.from(c, 'utf8'));

/** Grava num arquivo temporário ao lado e renomeia: quem lê nunca vê o arquivo pela metade. */
function atomicWrite(file, buf) {
  const tmp = path.join(path.dirname(file), `.claude-sessoes-${process.pid}-${Date.now()}.tmp`);
  try {
    fs.writeFileSync(tmp, buf, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function writeManifest(dir, manifest) {
  atomicWrite(path.join(dir, 'manifest.json'), Buffer.from(JSON.stringify(manifest, null, 2) + '\n'));
}

function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function restore(f, dir) {
  if (f.backup) atomicWrite(f.path, fs.readFileSync(path.join(dir, f.backup)));
  else fs.rmSync(f.path, { force: true });
}

/**
 * Aplica as ações de um plano (de mover ou de desfazer).
 * @param actions [{type:'write'|'remove', path, content?, expect: sha|null, label}]
 * @returns {{id, dir, manifest}}
 */
export function applyActions(actions, { backupRoot, meta, now = Date.now() }) {
  // 1. Nada pode ter mudado desde a simulação.
  const changed = actions.filter((a) => fileSha(a.path) !== a.expect);
  if (changed.length) {
    throw new ApplyError(
      `Estes arquivos mudaram desde que o plano foi montado:\n${changed.map((a) => '  ' + a.path).join('\n')}\nNada foi alterado. Rode o comando de novo.`
    );
  }

  // 2. Cópia de segurança de tudo que vai mudar.
  const base = `${stamp(now)}-${meta.shortId || 'op'}`;
  let id = base;
  for (let n = 2; fs.existsSync(path.join(backupRoot, id)); n++) id = `${base}-${n}`;
  const dir = path.join(backupRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  const files = actions.map((a, i) => {
    let backup = null;
    if (a.expect !== null) {
      const buf = fs.readFileSync(a.path);
      if (sha256(buf) !== a.expect) throw new ApplyError(`${a.path} mudou durante a cópia de segurança. Nada foi alterado.`);
      backup = `${i + 1}-${path.basename(a.path)}`;
      fs.writeFileSync(path.join(dir, backup), buf, { flag: 'wx' });
    }
    return { path: a.path, backup, before: a.expect, after: a.type === 'write' ? sha256(toBuf(a.content)) : null, label: a.label };
  });
  const manifest = { version: 1, tool: 'claude-sessoes', ...meta, createdAt: now, status: 'started', files };
  delete manifest.shortId;
  writeManifest(dir, manifest);

  // 3. Aplica; se falhar no meio, volta o que já fez.
  const done = [];
  try {
    for (const [i, a] of actions.entries()) {
      if (a.type === 'write') atomicWrite(a.path, toBuf(a.content));
      else fs.unlinkSync(a.path);
      done.push(i);
    }
  } catch (e) {
    const failedAt = actions[done.length]?.path;
    const rollbackErrors = [];
    for (const i of [...done].reverse()) {
      try {
        restore(files[i], dir);
      } catch (e2) {
        rollbackErrors.push(`${files[i].path}: ${e2.message}`);
      }
    }
    manifest.status = rollbackErrors.length ? 'failed-partial' : 'failed';
    manifest.error = e.message;
    writeManifest(dir, manifest);
    throw new ApplyError(
      `Falhou ao gravar ${failedAt}: ${e.message}\n` +
        (rollbackErrors.length
          ? `Não consegui reverter tudo:\n${rollbackErrors.map((x) => '  ' + x).join('\n')}\nAs cópias de antes estão em ${dir}.`
          : 'O que já tinha sido feito foi revertido.')
    );
  }
  manifest.status = 'done';
  writeManifest(dir, manifest);
  return { id, dir, manifest };
}

/** Marca uma operação como desfeita (ou reabre a original, quando o que se desfez foi um "desfazer"). */
export function markUndone(backup, { undoId, now = Date.now(), backupRoot }) {
  const m = { ...backup.manifest, undoneAt: now, undoneBy: undoId };
  writeManifest(backup.dir, m);
  if (m.command === 'desfazer' && m.of && backupRoot) {
    const origDir = path.join(backupRoot, m.of);
    try {
      const orig = JSON.parse(fs.readFileSync(path.join(origDir, 'manifest.json'), 'utf8'));
      delete orig.undoneAt;
      delete orig.undoneBy;
      writeManifest(origDir, orig);
    } catch {
      // a original pode ter sido apagada à mão
    }
  }
}

/** Grava um arquivo de texto da ferramenta (relatório, estado), criando a pasta se preciso. */
export function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWrite(file, Buffer.from(text, 'utf8'));
}

/** Acrescenta uma linha ao log da ferramenta. */
export function appendText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, text, 'utf8');
}
