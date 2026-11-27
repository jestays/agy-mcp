import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { EFFORTS } from "./agy.js";
import { loadConfig } from "./config.js";
import { Delegator, type CleanupInput, type FollowUpInput, type StartTaskInput, type TaskOutcome } from "./delegate.js";
import { formatOutcome } from "./format.js";

export interface DelegatorLike {
  startTask(input: StartTaskInput): Promise<TaskOutcome>;
  followUp(input: FollowUpInput): Promise<TaskOutcome>;
  cleanup(input: CleanupInput): Promise<void>;
}

async function toolResult(action: () => Promise<string>) {
  try {
    return { content: [{ type: "text" as const, text: await action() }] };
  } catch (err) {
    return { content: [{ type: "text" as const, text: `Error: ${(err as Error).message}` }], isError: true };
  }
}

const model = z
  .string()
  .optional()
  .describe("agy model id, e.g. gemini-4-neon-medium. Run `agy models` to list them. Omit for the configured default.");
const effort = z
  .enum(EFFORTS)
  .optional()
  .describe(
    "Reasoning effort for this run. For a model id that ends in a level it selects that model's variant: high with gemini-4-neon-medium runs gemini-4-neon-high.",
  );

export function createServer(delegator: DelegatorLike): McpServer {
  const server = new McpServer({ name: "agy-mcp", version: "0.1.0" });

  server.registerTool(
    "agy_task",
    {
      description:
        "Delegate a coding task to Antigravity (agy). Creates a new git worktree on branch agy/<task_id> from `base`, " +
        "runs agy there inside a bubblewrap sandbox with file edits allowed and terminal commands denied, and returns " +
        "agy's response, denied actions and the diff (truncated beyond AGY_MCP_MAX_DIFF_CHARS; embedded repositories are " +
        "listed, not diffed). agy never commits; review the diff, run checks yourself, " +
        "then commit and merge the branch or discard it with agy_cleanup.",
      inputSchema: {
        repo: z.string().describe("Absolute path of the git repository (must be inside AGY_MCP_ALLOWED_ROOTS)."),
        task: z.string().min(1).describe("Self-contained brief: goal, files involved, constraints, acceptance criteria."),
        base: z.string().optional().describe("Commit-ish to branch from. Defaults to HEAD."),
        model,
        effort,
      },
    },
    async (args) => toolResult(async () => formatOutcome(await delegator.startTask(args))),
  );

  server.registerTool(
    "agy_follow_up",
    {
      description:
        "Continue an existing agy task in the same worktree and conversation, e.g. to fix review findings or failing " +
        "tests. Returns the new response and the cumulative diff against the task's base commit.",
      inputSchema: {
        task_id: z.string().describe("task_id returned by agy_task."),
        message: z.string().min(1).describe("Feedback or next instruction for agy."),
        model,
        effort,
      },
    },
    async ({ task_id, message, model: m, effort: e }) =>
      toolResult(async () => formatOutcome(await delegator.followUp({ taskId: task_id, message, model: m, effort: e }))),
  );

  server.registerTool(
    "agy_cleanup",
    {
      description:
        "Remove a task's worktree and its record. The agy/<task_id> branch is kept unless delete_branch is true, " +
        "so merge or cherry-pick it first if you want to keep the work.",
      inputSchema: {
        task_id: z.string().describe("task_id returned by agy_task."),
        delete_branch: z.boolean().optional().describe("Also delete the agy/<task_id> branch. Defaults to false."),
      },
    },
    async ({ task_id, delete_branch }) =>
      toolResult(async () => {
        await delegator.cleanup({ taskId: task_id, deleteBranch: delete_branch ?? false });
        return `Removed the worktree of task ${task_id}${delete_branch ? " and deleted its branch" : "; its branch was kept"}.`;
      }),
  );

  return server;
}

export async function startServer(): Promise<void> {
  const delegator = new Delegator(loadConfig());
  const server = createServer(delegator);
  let stopping = false;
  const stop = async (reason: string) => {
    if (stopping) return;
    stopping = true;
    console.error(`[agy-mcp] ${reason}; stopping running agy tasks`);
    await delegator.shutdown();
    process.exit(0);
  };
  server.server.onclose = () => void stop("client disconnected");
  process.stdin.once("end", () => void stop("stdin closed"));
  process.once("SIGINT", () => void stop("SIGINT received"));
  process.once("SIGTERM", () => void stop("SIGTERM received"));
  await server.connect(new StdioServerTransport());
  console.error("[agy-mcp] ready on stdio");
}
