export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

const FORBIDDEN_FLAGS = ["--dangerously-skip-permissions"];
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._@:-]{0,99}$/;
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9-]{0,99}$/;

export interface AgyArgsOptions {
  prompt: string;
  workspace: string;
  timeoutSec: number;
  model?: string;
  effort?: Effort;
  conversationId?: string;
}

export interface DeniedAction {
  action: string;
  displayName?: string;
}

export interface AgyResult {
  conversationId?: string;
  status: string;
  response: string;
  durationSeconds?: number;
  numTurns?: number;
  usage?: unknown;
  error?: string;
  finishedReason?: string;
  deniedActions: DeniedAction[];
}

export function buildBrief(text: string, workspace: string, kind: "task" | "follow_up" = "task"): string {
  return [
    `You are working inside an isolated git worktree at ${workspace}. A reviewer will inspect your changes before they are merged.`,
    "Rules:",
    `- Edit files only inside ${workspace}.`,
    "- Terminal commands are disabled and will be denied. Do not run any (no tests, builds, installs or git); say what should be run instead.",
    "- Do not commit. Leave your changes in the working tree.",
    "- When you finish, reply with a short summary: the files you changed, why, and what you could not verify.",
    "",
    kind === "task" ? "Task:" : "Follow-up from the reviewer:",
    text,
  ].join("\n");
}

export function validateAgyOptions(opts: { model?: string; effort?: string; conversationId?: string }): void {
  if (opts.model !== undefined && !MODEL.test(opts.model)) throw new Error(`Invalid model "${opts.model}".`);
  if (opts.effort !== undefined && !(EFFORTS as readonly string[]).includes(opts.effort)) {
    throw new Error(`Invalid effort "${opts.effort}". Use one of ${EFFORTS.join(", ")}.`);
  }
  if (opts.conversationId !== undefined && !CONVERSATION.test(opts.conversationId)) {
    throw new Error(`Invalid conversation id "${opts.conversationId}".`);
  }
}

export function modelEffort(model: string | undefined): Effort | undefined {
  return model === undefined ? undefined : EFFORTS.find((level) => model.endsWith(`-${level}`));
}

export function selectModel(model: string | undefined, effort: Effort | undefined): { model?: string; effort?: Effort } {
  const level = modelEffort(model);
  if (model === undefined || level === undefined) return { model, effort };
  return { model: effort ? `${model.slice(0, -level.length)}${effort}` : model };
}

export function buildAgyArgs(opts: AgyArgsOptions): string[] {
  if (opts.prompt.startsWith("-")) throw new Error("The agy prompt must not start with '-'.");
  validateAgyOptions(opts);

  const args = [
    "--mode",
    "accept-edits",
    "--output-format",
    "json",
    "--disable-slash-commands",
    "--add-dir",
    opts.workspace,
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort);
  if (opts.conversationId) args.push("--conversation", opts.conversationId);
  args.push("--print-timeout", `${opts.timeoutSec}s`, "-p", opts.prompt);

  const forbidden = args.find((arg) => FORBIDDEN_FLAGS.includes(arg));
  if (forbidden) throw new Error(`Refusing to pass ${forbidden} to agy.`);
  return args;
}

function toResult(raw: Record<string, unknown>): AgyResult {
  const denied = Array.isArray(raw.denied_actions) ? raw.denied_actions : [];
  return {
    conversationId:
      typeof raw.conversation_id === "string" && CONVERSATION.test(raw.conversation_id) ? raw.conversation_id : undefined,
    status: String(raw.status),
    response: typeof raw.response === "string" ? raw.response : "",
    durationSeconds: typeof raw.duration_seconds === "number" ? raw.duration_seconds : undefined,
    numTurns: typeof raw.num_turns === "number" ? raw.num_turns : undefined,
    usage: raw.usage,
    ...(typeof raw.error === "string" && raw.error ? { error: raw.error } : {}),
    ...(typeof raw.finished_reason === "string" && raw.finished_reason ? { finishedReason: raw.finished_reason } : {}),
    deniedActions: denied.map((entry) => {
      const item = (entry ?? {}) as Record<string, unknown>;
      return {
        action: String(item.action ?? "unknown"),
        ...(typeof item.display_name === "string" ? { displayName: item.display_name } : {}),
      };
    }),
  };
}

function tryParse(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value) && "status" in value) {
      return value as Record<string, unknown>;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export function parseEnvelope(stdout: string): AgyResult {
  const whole = tryParse(stdout.trim());
  if (whole) return toResult(whole);
  const lines = stdout.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    const parsed = tryParse(lines.slice(i).join("\n").trim());
    if (parsed) return toResult(parsed);
  }
  throw new Error(`agy did not return a JSON result. Output: ${stdout.trim().slice(0, 500) || "(empty)"}`);
}
