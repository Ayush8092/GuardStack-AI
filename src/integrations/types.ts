// Shared types of the client-integration layer (Milestone 6). Nothing here imports the analysis engine: the core MCP tools and
// every existing command work without this directory, and the adapters only describe files and commands.

export type ClientId = 'claude-code' | 'codex' | 'cursor' | 'copilot' | 'chatgpt';
export type Scope = 'local' | 'user' | 'project';
export type Mode = 'manual' | 'automatic';
export type Launcher = 'path' | 'bin';

// What a client officially lets GuardStack do on its own, as verified against the client's documentation.
//   per-prompt    the client runs a documented hook on every submitted prompt and adds the hook's text to the model context
//   session-start the client runs a documented hook once per session; the text cannot depend on the task
//   none          no documented mechanism: the model only sees GuardStack when it chooses to call an MCP tool or follows instructions
export type Automation = 'per-prompt' | 'session-start' | 'none';

export type ClientCapability = {
  id: ClientId;
  name: string;
  automation: Automation;
  mcp: { supported: boolean; transport: string; files: string[]; note?: string };
  hooks: { supported: boolean; files: string[]; events: string; trust: string };
  instructions: { file: string | null };
  limitations: string[];
  sources: string[];
  verified: string;
};

export type Transform = { ok: true; text: string } | { ok: false; problem: string };

export type EditKind = 'hook' | 'mcp' | 'instructions';

// One planned change to one client file. Adapters only describe it; the engine reads, backs up and writes (see engine.ts).
export type Edit = {
  id: string;
  kind: EditKind;
  scope: Scope;
  file: string;
  // The workspace root when the file lies inside it (every directory below it must then be a real directory), else undefined.
  anchor: string | undefined;
  summary: string;
  install(current: string | null): Transform;
  // Removes only what this tool added. `text` is null when nothing of ours is in the file.
  remove(current: string): Transform;
  isInstalled(current: string | null): boolean;
  // The path of the GuardStack launcher recorded in an installed entry, so status can notice that it no longer exists.
  recordedLauncher(current: string | null): string | null;
  // A message when the file holds an entry that looks like GuardStack's but is not exactly what GuardStack writes (extra or changed
  // settings). Such an entry is never claimed, changed or removed: ownership cannot be established. null when there is none.
  uncertain(current: string | null): string | null;
  // True when the file is a configuration the user (or another tool) may share through version control.
  shared: boolean;
};

export type Env = {
  platform: NodeJS.Platform;
  home: string;
  root: string;
  // Absolute path of bin/cli.js of this installation.
  cli: string;
  pathEnv: string;
  exists(file: string): boolean;
};

export type SetupOptions = {
  scope: Scope;
  mode: Mode;
  launcher: Launcher;
  mcp: boolean;
  instructions: boolean;
};

export type Detection = { found: boolean; evidence: string[] };

export interface ClientAdapter {
  readonly id: ClientId;
  readonly capability: ClientCapability;
  // The scope used when the user does not choose one. Scopes a client does not have are refused by plan().
  readonly defaultScope: Scope;
  // Best effort and read-only: looks for the client's configuration directory or executable name. It never starts the client.
  detect(env: Env): Detection;
  // Pure: the changes `setup` would make. Throws UnsupportedError when the client or the requested combination is not supported.
  plan(options: SetupOptions, env: Env): Edit[];
  // Every file this adapter could have written, in every scope. Used by status and remove, so removal works without any state.
  candidates(env: Env): Edit[];
  // Text for the user after a successful setup.
  nextSteps(options: SetupOptions, env: Env): string[];
  // What the automation sends and where it goes, shown before anything is enabled.
  disclosure(options: SetupOptions): string[];
}

export class UnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsupportedError';
  }
}
