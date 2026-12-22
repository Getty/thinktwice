export type Env = Readonly<Record<string, string | undefined>>;

/** The shell tool a command is for; a command of Claude Code's Monitor tool counts as Bash. */
export type ShellTool = "Bash" | "PowerShell";

export interface RuleExamples {
  hit?: string[];
  miss?: string[];
}

export interface Rule {
  id: string;
  why: string;
  check?: string;
  /** ack, block, ask or a handler name; absent: the configuration's default. */
  action?: string;
  examples?: RuleExamples;
  /** The file the rule came from. */
  source: string;
  matchers: RegExp[];
  /** The same with `commands` in their wide form (PowerShell, and Bash on Windows); `pattern` as in `matchers`. */
  wideMatchers: RegExp[];
  unless?: RegExp;
  /** `pattern` and `unless` as written in the file, for the warning of `slowPatterns`. */
  pattern?: string;
  unlessPattern?: string;
  /** Keys of the rule's object that thinktwice does not know (a typo such as 'actoin'). */
  unknown?: string[];
}

export interface Handler {
  type: "http" | "mcp";
  url?: string;
  headers?: Record<string, string>;
  /** http: the request body, with placeholders, in place of the payload. */
  body?: unknown;
  /** mcp: the name of a server in .mcp.json or ~/.claude.json. */
  server?: string;
  command?: string | string[];
  args?: string[];
  env?: Record<string, string>;
  tool?: string;
  /** mcp: the tool arguments, with placeholders, in place of the payload. */
  arguments?: unknown;
  /** Seconds. */
  timeout: number;
  /** Seconds a verdict is kept for the same command in the same session; 0: never. */
  cache: number;
  onError: "ack" | "block" | "allow";
  mayAllow: boolean;
  reasonPath?: string;
  decisionPath?: string;
  /** "json": the value at reasonPath/decisionPath is a direct answer, as JSON text or object. */
  parse?: "json";
}

export interface Config {
  rules: Rule[];
  handlers: Record<string, Handler>;
  defaultAction: string;
  sources: string[];
}

/** A configuration file that was skipped whole, and why. */
export interface BrokenFile {
  path: string;
  error: string;
}

/** What `loadConfig` read: the valid files merged, and the files it skipped. */
export interface LoadedConfig extends Config {
  broken: BrokenFile[];
}

export interface Verdict {
  decision: "ack" | "deny" | "ask" | "allow";
  reason: string;
  error?: string;
  cached?: boolean;
}

/** Where a command comes from and where thinktwice keeps its files. */
export interface Context {
  /** The tool the command is for; absent: Bash. */
  tool?: ShellTool;
  /** The platform the command runs on; absent: process.platform. */
  platform?: NodeJS.Platform;
  env: Env;
  home: string;
  /** The folder the session started in: CLAUDE_PROJECT_DIR, else the working directory. */
  start: string;
  /** Where the project files are, found from `start` by findProject. */
  project: string;
  cwd?: string;
  sessionId?: string;
  agentType?: string;
  permissionMode?: string;
}

export type Assess = (
  name: string,
  handler: Handler,
  rules: Rule[],
  command: string,
  text: string,
  acks: Record<string, string>,
  context: Context,
) => Promise<Verdict>;
