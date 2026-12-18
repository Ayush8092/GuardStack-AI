import path from 'node:path';
import { maskSecrets } from '../../core/security/masker.js';
import { UnsafeFileError, prepareOutputDirectory, removeCreatedDirectories, replaceRegularFile, type PrepareHooks, type ReplaceHooks } from '../../core/security/safe-file.js';
import { InputError } from '../../utils/errors.js';

// Writes a file the user asked for (guardian graph export -o, guardian graph report). It reuses the project's secure file layer
// (core/security/safe-file.ts) instead of checking and then writing by path:
//   - every directory below `anchor` (the workspace root) must be a real directory: a symbolic link or Windows junction anywhere in
//     the chain is refused, and missing directories are created one at a time so no step can follow a link. Outside the workspace the
//     directory the user typed is resolved once and pinned (the repository cannot have planted it);
//   - the destination is never opened. The text is written to a new file next to it and renamed over it, so an existing ordinary
//     file is replaced in one step, and a symbolic link, directory, device or hard-linked file at the destination is refused;
//   - on any failure only what this call created (the staged file, directories it made that are still empty) is removed.
// The text is masked exactly like terminal output, so a secret-looking string in a path or message never reaches the file.
// `hooks` are test seams (they run at exact points so a test can swap something there); production callers never pass them.
export function writeOutput(target: string, text: string, anchor?: string, hooks: ReplaceHooks & PrepareHooks = {}): string {
  const file = path.resolve(target);
  const name = path.basename(file);
  if (name === '' || file === path.parse(file).root) throw new InputError(`${target} is not a file path`, 'invalid_path');
  // ':' would name an alternate data stream on NTFS; the other characters are not valid in a Windows file name.
  if (process.platform === 'win32' && /[:*?"<>|]/.test(name)) throw new InputError(`${target}: ${name} is not a valid file name on Windows`, 'invalid_path');
  try {
    const plan = prepareOutputDirectory(anchor, path.dirname(file), hooks);
    try {
      replaceRegularFile(plan.dir, name, maskSecrets(text).text, 0o644, plan, hooks);
    } catch (error) {
      removeCreatedDirectories(plan.created);
      throw error;
    }
  } catch (error) {
    if (error instanceof UnsafeFileError) throw new InputError(`Cannot write ${target}: ${error.message}`, 'unsafe_output');
    throw error;
  }
  return file;
}
