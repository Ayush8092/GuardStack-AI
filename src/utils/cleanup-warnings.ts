// One place for the process warnings that report a cleanup which could not finish (a leftover file or directory, a close() that failed
// after another error). Cleanup failures used to be silent; making them visible must not make them noisy, so:
//   - the same warning (code + key) is emitted at most once per process, and
//   - at most MAX_PER_CODE warnings of one code are emitted per process; after that a single notice says further ones are suppressed
//     (they are still written to GUARDSTACK_LOCK_TRACE where that applies, and the caller still gets the diagnostic hook).
// Codes: GUARDSTACK_SAFE_FILE_CLEANUP, GUARDSTACK_LOCK_CLEANUP_FAILED, GUARDSTACK_LOCK_GRAVE_PRESERVED.
const MAX_PER_CODE = 5;
const seen = new Set<string>();
const counts = new Map<string, number>();

export function cleanupWarning(code: string, key: string, message: string): void {
  const id = `${code}|${key}`;
  if (seen.has(id)) return;
  const n = counts.get(code) ?? 0;
  if (n >= MAX_PER_CODE) {
    // Past the cap nothing is remembered (the set cannot grow without bound in a long-lived process); one notice says so.
    if (n === MAX_PER_CODE) {
      counts.set(code, n + 1);
      emit(`GuardStack: further ${code} warnings are suppressed in this process.`, 'GUARDSTACK_CLEANUP_WARNINGS_SUPPRESSED');
    }
    return;
  }
  seen.add(id);
  counts.set(code, n + 1);
  emit(message, code);
}

function emit(message: string, code: string): void {
  try {
    process.emitWarning(message, { code });
  } catch {
    // a failing reporter must not change the outcome of the operation
  }
}

// For tests.
export function resetCleanupWarnings(): void {
  seen.clear();
  counts.clear();
}
