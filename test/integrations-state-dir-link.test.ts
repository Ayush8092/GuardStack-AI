import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { readConfig } from '../src/integrations/config-files.js';
import { DEFAULT_PRIVACY, LOG_FILE, STATE_DIR, appendLog, defaultState, findStateRoot, loadState, readLog, type LogEntry } from '../src/integrations/state.js';
import { cleanup, createDirectoryLink, directoryLinksWork, workspace } from './helpers.js';

// `.guardian` holds the record and the log. The writers (prepareOutputDirectory) refuse it when it is a link; the readers used to follow it, so a
// repository could point `.guardian` at a directory elsewhere and have its integrations.json / integrations.log honoured. The readers now refuse it
// too (readRegularFileBounded with plainDirectory), both in findStateRoot and, atomically with the read, in loadState and readLog.
// Ancestors ABOVE the workspace may be links (a workspace reached through a link is normal), and client configuration directories are not judged at
// all (people keep ~/.claude and friends behind links). Runs on every platform that can create a directory link; on Windows it runs twice, once with
// whatever createDirectoryLink makes (a directory symbolic link where the account may create one, otherwise a junction) and once with an explicit
// JUNCTION, which needs no privilege and is what a hostile repository can plant on any Windows account (Node reports a junction as a symbolic link in lstat).
// A skip here means the machine could not create the link: an environment limit, not evidence (the Windows evidence gate requires the junction tests).

after(cleanup);
const skip = { skip: directoryLinksWork }; // directoryLinksWork is already the skip reason (false when directory links can be created here)

// The kinds of directory link to test. A junction is explicit only on Windows (elsewhere a 'junction' is an ordinary symbolic link: a duplicate).
const KINDS: { name: string; link: (target: string, at: string) => void }[] = [
  { name: 'directory link', link: (target, at) => createDirectoryLink(target, at) },
  ...(process.platform === 'win32' ? [{ name: 'junction', link: (target: string, at: string) => fs.symlinkSync(target, at, 'junction') }] : []),
];
let link: (target: string, at: string) => void = createDirectoryLink;

const marker = (n: number): string => `${JSON.stringify({ ts: 't', client: 'cli', event: 'e', action: n === 0 ? 'FROM-ELSEWHERE' : `l${n}` })}\n`;
const entry: LogEntry = { ts: 't', client: 'cli', event: 'e', action: 'WRITTEN' };

// A repository whose .guardian is a link to `elsewhere`, a directory outside it that holds a valid record (limits.maxContextTokens 777) and a log.
function linked(): { root: string; elsewhere: string } {
  const base = workspace();
  const root = path.join(base, 'repo');
  const elsewhere = path.join(base, 'elsewhere');
  fs.mkdirSync(root);
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere, 'integrations.json'), JSON.stringify({ ...defaultState(), limits: { maxContextTokens: 777 } }));
  fs.writeFileSync(path.join(elsewhere, LOG_FILE), marker(0));
  link(elsewhere, path.join(root, STATE_DIR));
  return { root, elsewhere };
}

for (const kind of KINDS) {
  describe(`${kind.name}`, () => {
    before(() => {
      link = kind.link;
    });
    // Every name carries the kind of link, so the two Windows runs (directory link, junction) have distinct names in the TAP output.
    const t = (name: string, opts: { skip: string | false }, fn: () => void): void => void test(`${kind.name}: ${name}`, opts, fn);

    describe('a .guardian that is a symbolic link is not honoured by any reader', () => {
      t('findStateRoot does not report it as a state root', skip, () => {
        const { root } = linked();
        assert.equal(findStateRoot(root), null);
      });

      t('findStateRoot skips it and keeps looking upwards for a real one', skip, () => {
        const { root } = linked();
        const outer = path.dirname(root);
        fs.mkdirSync(path.join(outer, STATE_DIR));
        fs.writeFileSync(path.join(outer, STATE_DIR, 'integrations.json'), JSON.stringify(defaultState()));
        assert.equal(findStateRoot(root), outer);
      });

      t('loadState refuses it (invalid, so the hook stays inert) and does not return the linked record', skip, () => {
        const { root } = linked();
        const loaded = loadState(root);
        assert.ok(loaded !== null && !loaded.ok);
        assert.match(loaded.problem, /symbolic link/);
      });

      t('readLog shows nothing from it', skip, () => {
        const { root } = linked();
        assert.deepEqual(readLog(root, 10), []);
      });

      t('appendLog writes nothing through it', skip, () => {
        const { root, elsewhere } = linked();
        const before = fs.readFileSync(path.join(elsewhere, LOG_FILE), 'utf8');
        assert.equal(appendLog(root, DEFAULT_PRIVACY, entry), false);
        assert.equal(fs.readFileSync(path.join(elsewhere, LOG_FILE), 'utf8'), before);
      });

      t('a link to a directory is refused at once, never retried', skip, () => {
        const { root } = linked();
        let inspected = 0;
        const loaded = loadState(root, { afterInspect: () => void inspected++ });
        assert.ok(loaded !== null && !loaded.ok);
        assert.equal(inspected, 0, 'refused before any read');
      });
    });

    describe('.guardian swapped for a link while the record is being read', () => {
      t('the linked record is never returned', skip, () => {
        const base = workspace();
        const root = path.join(base, 'repo');
        const elsewhere = path.join(base, 'elsewhere');
        fs.mkdirSync(path.join(root, STATE_DIR), { recursive: true });
        fs.mkdirSync(elsewhere);
        fs.writeFileSync(path.join(root, STATE_DIR, 'integrations.json'), JSON.stringify(defaultState()));
        fs.writeFileSync(path.join(elsewhere, 'integrations.json'), JSON.stringify({ ...defaultState(), limits: { maxContextTokens: 777 } }));
        let swapped = false;
        const loaded = loadState(root, {
          afterInspect: () => {
            if (swapped) return;
            swapped = true;
            fs.renameSync(path.join(root, STATE_DIR), path.join(root, 'moved'));
            link(elsewhere, path.join(root, STATE_DIR));
          },
        });
        assert.ok(swapped);
        assert.ok(loaded !== null && !loaded.ok, 'refused, not read');
      });
    });

    describe('what is still allowed', () => {
      t('a workspace reached through a link (an ancestor above .guardian) still works', skip, () => {
        const base = workspace();
        const real = path.join(base, 'real');
        fs.mkdirSync(path.join(real, STATE_DIR), { recursive: true });
        fs.writeFileSync(path.join(real, STATE_DIR, 'integrations.json'), JSON.stringify(defaultState()));
        fs.writeFileSync(path.join(real, STATE_DIR, LOG_FILE), marker(1));
        const via = path.join(base, 'via');
        link(real, via);
        assert.equal(findStateRoot(via), via);
        const loaded = loadState(via);
        assert.ok(loaded?.ok);
        assert.equal(readLog(via, 5).length, 1);
      });

      t('a client configuration file behind a linked directory is still read (the check is opt-in)', skip, () => {
        const base = workspace();
        const real = path.join(base, 'dotfiles');
        fs.mkdirSync(real);
        fs.writeFileSync(path.join(real, 'settings.json'), '{"a":1}\n');
        const via = path.join(base, '.claude');
        link(real, via);
        assert.equal(readConfig(path.join(via, 'settings.json')), '{"a":1}\n');
      });
    });
  });
}
