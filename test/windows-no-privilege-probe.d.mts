// Types for test/windows-no-privilege-probe.mjs (plain JavaScript), so the TypeScript tests can import its gate function.
export const RESULT_PREFIX: string;
export const WATCHED: string[];
export function evaluatePrivilegeRows(whoamiOk: boolean, stdout: string, requirePresent?: boolean): { check: string; rows: Array<{ name: string; state: string }>; tokenRowsSeen: number };
export function readPrivilegeGate(requirePresent?: boolean): { check: string; rows: Array<{ name: string; state: string }>; tokenRowsSeen: number };
export function main(): void;
