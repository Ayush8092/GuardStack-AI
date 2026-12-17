import type { FileInfo, Sym } from '../ast/types.js';

// Stable identity of a symbol inside the context and prompt code. `file::name` alone collides when one file declares one name twice
// (overload signatures, a function and a namespace, redeclarations), and a collision merges two different symbols into one entry.
// The first declaration of a name keeps the plain `file::name` key, which is what the keys always were; later declarations of the
// same name carry their occurrence number (`file::name#1`). The number does not depend on line numbers, so it survives edits above.
export function symbolKey(file: Pick<FileInfo, 'path' | 'symbols'>, sym: Sym): string {
  let occurrence = 0;
  let found = false;
  for (const s of file.symbols) {
    if (s === sym) {
      found = true;
      break;
    }
    if (s.name === sym.name) occurrence++;
  }
  return found && occurrence > 0 ? `${file.path}::${sym.name}#${occurrence}` : `${file.path}::${sym.name}`;
}

// The name part of a key made by symbolKey (without the file and without the occurrence number).
export const nameOfKey = (key: string): string => (key.split('::')[1] ?? key).replace(/#\d+$/, '');
