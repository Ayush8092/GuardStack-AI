import { createRequire } from 'node:module';
import { Command } from 'commander';
import { maskSecrets } from '../core/security/masker.js';

const { version } = createRequire(import.meta.url)('../../package.json') as { version: string };

// Commands load lazily so that "guardian doctor" can still report when a native module fails to load.
const program = new Command()
  .name('guardian')
  .description('Keeps AI coding assistants inside your codebase\'s real structure')
  .version(version)
  .option('-r, --root <dir>', 'workspace root (default: current directory)');

const root = (): string | undefined => program.opts<{ root?: string }>().root;

program
  .command('init')
  .description('set up the workspace and print MCP client config')
  .action(async () => (await import('./commands/init.js')).init(root()));

program
  .command('serve')
  .description('start the MCP server on stdio')
  .action(async () => (await import('../index.js')).startServer(root()));

program
  .command('doctor')
  .description('check that native modules, parsers and git work on this machine')
  .action(async () => (await import('./commands/doctor.js')).doctor());

program
  .command('scan')
  .description('find duplicates, cycles, unused imports, orphan files, unused exports and suppressed checks')
  .option('--json', 'print the full report with the dependency graph as JSON')
  .option('--explain', 'show the evidence and a recommended action under each finding')
  .action(async (opts: { json?: boolean; explain?: boolean }) => (await import('./commands/scan.js')).scan({ root: root(), ...opts }));

program
  .command('check')
  .description('report only the problems introduced by your uncommitted git changes')
  .option('--base <ref>', 'compare against this git ref instead of HEAD')
  .option('--staged', 'analyse the git index (what the next commit would contain) instead of the working tree')
  .option('--all', 'also list pre-existing findings')
  .option('--json', 'print the result as JSON')
  .option('--fail-on <severity>', 'exit with code 1 if a new finding is at least this severe (high, medium, low)')
  .option('--fail-on-partial', 'exit with code 1 if the validation is partial (not every changed file or the base configuration could be compared)')
  .option('--config-policy <policy>', 'when the change weakens the analysis configuration: warn (report, default), fail (exit 1) or approve (accept explicitly)')
  .action(async (opts: { base?: string; staged?: boolean; all?: boolean; json?: boolean; failOn?: string; failOnPartial?: boolean; configPolicy?: string }) =>
    (await import('./commands/check.js')).check({ root: root(), ...opts }),
  );

program
  .command('guard')
  .description('apply the blocking policy to the changes you are about to commit (or to a pull request); exit 1 blocks')
  .option('--staged', 'judge the git index against HEAD (default)')
  .option('--base <ref>', 'judge the working tree against the merge base with this ref (pull-request validation in CI)')
  .option('--hook', 'run as the pre-commit hook: honours GUARDIAN_BYPASS="<reason>" for this one commit and records it')
  .option('--verbose', 'also list the new findings the policy ignores')
  .option('--json', 'print the decision as JSON')
  .action(async (opts: { staged?: boolean; base?: string; hook?: boolean; verbose?: boolean; json?: boolean }) => (await import('./commands/guard.js')).guard({ root: root(), ...opts }));

const maturity = program.command('maturity').description('show how mature the workspace is (bootstrap, growth, established) and which profile is active; set or clear an override');
maturity
  .command('show', { isDefault: true })
  .description('show the active profile, how it was chosen, the evidence and the limits of the classification')
  .option('--json', 'print the result as JSON')
  .option('--brief', 'leave out the evidence table')
  .action(async (opts: { json?: boolean; brief?: boolean }) => (await import('./commands/maturity.js')).maturityShow({ root: root(), json: opts.json, evidence: !opts.brief }));
maturity
  .command('set <profile>')
  .description('persist maturity.profile in .guardianrc: auto, bootstrap, growth or established (only that key changes)')
  .option('--dry-run', 'show what would change without writing')
  .action(async (profile: string, opts: { dryRun?: boolean }) => (await import('./commands/maturity.js')).maturitySet(profile, { root: root(), dryRun: opts.dryRun }));
maturity
  .command('auto')
  .description('return to automatic classification (maturity.profile = auto)')
  .option('--dry-run', 'show what would change without writing')
  .action(async (opts: { dryRun?: boolean }) => (await import('./commands/maturity.js')).maturitySet('auto', { root: root(), dryRun: opts.dryRun }));

// Architecture graph: export, local HTML report, schema, validation. Filters narrow the lists, never the analysis (see docs/architecture-graph.md).
const graph = program.command('graph').description('export the architecture graph as versioned JSON, or build a local interactive HTML report from the same analysis');
const graphFilters = (command: Command): Command =>
  command
    .option('--path <glob...>', 'keep only files matching these gitignore-style patterns')
    .option('--module <name...>', 'keep only these modules (as listed by the graph, e.g. core or packages/app::src)')
    .option('--rule <rule...>', 'keep only findings of these rules')
    .option('--min-severity <severity>', 'keep findings and hotspots at least this severe (high, medium, low)')
    .option('--min-certainty <certainty>', 'keep findings, cycles, functions, hotspots and no-importer leads at least this certain (confirmed, high, medium, low, unknown)')
    .option('--cycles-only', 'keep only files that take part in a load-time import cycle')
    .option('--with-findings', 'keep only files that have a finding')
    .option('--no-external', 'leave external packages out of the graph')
    .option('--complexity-threshold <n>', 'a function is "over" above this cyclomatic complexity (default 10)')
    .option('--large-function-lines <n>', 'a function with this many lines or more is "large" (default 100)')
    .option('--min-function-complexity <n>', 'list functions from this complexity up; all functions are still counted (default 5)')
    .option('--max-items <n>', 'most findings, leads, clusters, functions and hotspots per section (default 5000)');
type GraphCliOptions = Record<string, unknown>;
graphFilters(graph.command('export').description('write the architecture graph as JSON (stdout, or -o <file>)').option('-o, --output <file>', 'write to this file instead of stdout').option('--compact', 'one line instead of indented JSON')).action(
  async (opts: GraphCliOptions) => (await import('./commands/graph.js')).graphExport({ root: root(), ...opts }),
);
graphFilters(graph.command('report').description('write a self-contained interactive HTML report (default .guardian/architecture.html); it runs locally and sends nothing anywhere').option('-o, --output <file>', 'write to this file').option('--snippets', 'embed short masked source excerpts so duplicate implementations can be compared side by side').option('--editor-links <scheme>', 'add open-in-editor links (vscode, vscode-insiders, cursor); the report then contains the absolute workspace path')).action(
  async (opts: GraphCliOptions) => (await import('./commands/graph.js')).graphReport({ root: root(), ...opts }),
);
graph.command('schema').description('print the JSON Schema of the graph export').action(async () => (await import('./commands/graph.js')).graphSchema());
graph.command('validate <file>').description('check a graph JSON file against the schema; exit 1 when it is not valid').option('--json', 'print the result as JSON').action(async (file: string, opts: { json?: boolean }) => (await import('./commands/graph.js')).graphValidate(file, opts));

const hook = program.command('hook').description('manage the Git pre-commit hook that runs "guardian guard --staged"');
hook
  .command('install')
  .description('install the pre-commit hook; an existing hook is kept and still runs first')
  .option('--shared', 'allow installing into a hooks directory shared by several repositories (core.hooksPath set globally)')
  .action(async (opts: { shared?: boolean }) => (await import('./commands/hook.js')).hookInstall({ root: root(), ...opts }));
hook
  .command('status')
  .description('show whether the hook is installed, where, and what it chains')
  .action(async () => (await import('./commands/hook.js')).hookStatus({ root: root() }));
hook
  .command('uninstall')
  .description('remove the hook and restore the hook it replaced; user content is never deleted')
  .option('--force', 'remove a Guardian hook file that was edited by hand')
  .action(async (opts: { force?: boolean }) => (await import('./commands/hook.js')).hookUninstall({ root: root(), ...opts }));

const integrations = program.command('integrations').description('connect GuardStack to AI coding clients (Claude Code, Codex, Cursor, Copilot) using only their documented mechanisms; see docs/integrations.md');
const ints = async () => import('./commands/integrations.js');
integrations.command('list').description('what each client officially supports, whether it is detected, and what is configured').option('--json', 'print as JSON').action(async (o: { json?: boolean }) => (await ints()).list({ root: root(), ...o }));
integrations.command('status [client]').description('what is installed, where, and whether it is enabled in this repository').option('--json', 'print as JSON').action(async (c: string | undefined, o: { json?: boolean }) => (await ints()).status(c, { root: root(), ...o }));
integrations
  .command('setup <client>')
  .description('install the supported integration for a client; shows exactly what changes and asks before writing')
  .option('--scope <scope>', 'local (uncommitted project file), user (all projects) or project (shared file); default depends on the client')
  .option('--mode <mode>', 'automatic (hook that adds context) or manual (MCP and instructions only); default automatic where supported')
  .option('--launcher <kind>', 'path (this installation, default) or bin (the guardian command on the PATH, portable)')
  .option('--no-mcp', 'do not register the MCP server')
  .option('--instructions', 'also add a delimited block to the project instruction file (CLAUDE.md, AGENTS.md or copilot-instructions.md)')
  .option('--dry-run', 'show the plan and write nothing')
  .option('--yes', 'apply without the confirmation prompt')
  .action(async (c: string, o: Record<string, string | boolean | undefined>) => (await ints()).setup(c, { root: root(), ...o }));
integrations.command('remove <client>').description('remove only what setup added; the rest of each file stays').option('--dry-run', 'show what would change').option('--yes', 'apply without the confirmation prompt').action(async (c: string, o: { dryRun?: boolean; yes?: boolean }) => (await ints()).remove(c, { root: root(), ...o }));
integrations.command('enable [client]').description('turn the automation on for this repository (all clients, or one)').action(async (c?: string) => (await ints()).toggle(c, true, { root: root() }));
integrations.command('disable [client]').description('turn the automation off for this repository without editing any client file').action(async (c?: string) => (await ints()).toggle(c, false, { root: root() }));
integrations.command('mode <mode> [client]').description('manual or automatic, for this repository').action(async (m: string, c?: string) => (await ints()).setMode(m, c, { root: root() }));
integrations
  .command('configure')
  .description('show or change the context limits and privacy settings of this repository')
  .option('--max-tokens <n>', 'tokens of context added per prompt (100-2400)')
  .option('--max-prompt-chars <n>', 'characters of the prompt used for the lookup (200-8000)')
  .option('--min-prompt-chars <n>', 'shorter prompts get no lookup (0-500)')
  .option('--timeout-ms <n>', 'give up and add nothing after this long (500-25000)')
  .option('--privacy-level <level>', 'full (signatures and notes) or paths-only (names and locations)')
  .option('--log <mode>', 'metadata (default) or off')
  .action(async (o: Record<string, string | undefined>) => (await ints()).configure({ root: root(), ...o }));
integrations.command('context <prompt...>').description('manual context preparation: print what the hook would add for this task (local, no model)').option('--json', 'print as JSON').action(async (p: string[], o: { json?: boolean }) => (await ints()).context(p.join(' '), { root: root(), ...o }));
integrations.command('config <client>').description('print the configuration setup would write, without writing anything').action(async (c: string) => (await ints()).showConfig(c, { root: root() }));
integrations.command('log').description('show the log of automatic runs (metadata only)').option('--tail <n>', 'number of lines (default 20)').action(async (o: { tail?: string }) => (await ints()).log({ root: root(), ...o }));
integrations.command('hook <client>', { hidden: true }).description('run by the client, not by people').action(async (c: string) => (await ints()).hook(c));

program
  .command('find <query...>')
  .description('look up existing code that could be reused for a task (local, no model)')
  .option('--json', 'print the result as JSON')
  .option('--limit <n>', 'maximum number of candidates (1-50, default 8)')
  .action(async (query: string[], opts: { json?: boolean; limit?: string }) =>
    (await import('./commands/find.js')).find(query.join(' '), { root: root(), ...opts }),
  );

program
  .command('optimize [prompt]')
  .description('add codebase context to a prompt (reads stdin if no prompt is given)')
  .option('--no-llm', 'do not contact any external model')
  .option('--dry-run', 'print the exact payload that would be sent externally, then exit without sending')
  .option('--json', 'print the refined prompt and its structured plan, token estimates and index coverage as JSON')
  .action(async (prompt: string | undefined, opts: { llm: boolean; dryRun?: boolean; json?: boolean }) =>
    (await import('./commands/optimize.js')).optimize(prompt, { root: root(), llm: opts.llm, dryRun: opts.dryRun, json: opts.json }),
  );

// Exit codes, the same on every platform: 0 success, 1 the check failed a requested condition (check --fail-on, --fail-on-partial,
// --config-policy fail; doctor), 2 usage or runtime error.
const usageExit = (err: { exitCode: number }): never => process.exit(err.exitCode === 0 ? 0 : 2);
program.exitOverride(usageExit);
for (const command of program.commands) {
  command.exitOverride(usageExit);
  for (const sub of command.commands) sub.exitOverride(usageExit);
}

program.parseAsync().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Error: ${maskSecrets(message).text}`);
  process.exit(2);
});
