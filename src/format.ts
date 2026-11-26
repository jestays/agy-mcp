import type { TaskOutcome } from "./delegate.js";

export function formatOutcome(outcome: TaskOutcome): string {
  const { task, agy, error, changes } = outcome;
  const lines = [
    ...outcome.warnings.map((warning) => `warning: ${warning}`),
    `task_id: ${task.id}`,
    `branch: ${task.branch}`,
    `worktree: ${task.worktreePath}`,
    `base_commit: ${task.baseCommit}`,
    `conversation_id: ${task.conversationId ?? "(none)"}`,
    `model: ${task.model ?? "(agy default)"}`,
  ];

  if (agy) {
    lines.push(`agy_status: ${agy.status}`);
    if (agy.error) lines.push(`agy_error: ${agy.error}`);
    if (agy.status !== "SUCCESS" && outcome.stderrTail.trim()) {
      lines.push("agy stderr (tail):", outcome.stderrTail.trim());
    }
    if (agy.numTurns !== undefined) lines.push(`turns: ${agy.numTurns}`);
    if (agy.usage !== undefined) lines.push(`usage: ${JSON.stringify(agy.usage)}`);
    if (agy.deniedActions.length > 0) {
      const denied = agy.deniedActions.map((d) => (d.displayName ? `${d.action} (${d.displayName})` : d.action));
      lines.push(`denied_actions: ${denied.join(", ")}`);
    }
    lines.push("", "response:");
    lines.push(
      agy.response.trim() ||
        "(agy returned no final response. It usually stops right after a denied action; review the diff to see what it did.)",
    );
  } else {
    lines.push(`agy_error: ${error ?? "unknown"}`);
    if (outcome.stderrTail.trim()) lines.push("", "agy stderr (tail):", outcome.stderrTail.trim());
  }

  lines.push("", `changes: ${changes.files.length} file(s)`);
  for (const file of changes.files) lines.push(`${file.status} ${file.path}`);
  if (changes.ignored.length > 0) lines.push(`ignored files written: ${changes.ignored.join(", ")}`);
  if (changes.embedded.length > 0) {
    lines.push(
      `embedded git repositories (excluded from the diff and never inspected; check them by hand before running anything): ${changes.embedded.join(", ")}`,
    );
  }
  if (changes.stat) lines.push("", changes.stat);
  if (changes.diff) lines.push("", "```diff", changes.diff, "```");

  lines.push(
    "",
    "next: review the diff before running anything from the worktree; run tests yourself; use agy_follow_up to ask for fixes;",
    `commit in the worktree and merge ${task.branch} when satisfied; then call agy_cleanup.`,
  );
  return lines.join("\n");
}
