# Security policy

agy-mcp runs a coding agent inside a bubblewrap sandbox and inspects its output with git on the host. Bugs that weaken that boundary are security issues.

## Reporting a vulnerability

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue or pull request for it.

Please include:

- the agy-mcp commit you tested,
- your distribution, kernel, bubblewrap, xdg-dbus-proxy, git and agy versions,
- the smallest steps or script that reproduce the problem,
- what you expected and what happened.

You should get a first answer within a week. Fixes are released on `main`; only the latest commit is supported.

## In scope

- A process inside the sandbox writing outside the task worktree and its own agy home, or reading files from the host home directory.
- A process inside the sandbox replacing the read-only agy configuration seeds.
- Code running on the host because of content written in the worktree (for example through git configuration, attributes or hooks).
- Reaching D-Bus services other than `org.freedesktop.secrets`.
- Tool inputs that inject agy or git flags, escape `AGY_MCP_ALLOWED_ROOTS`, or reach `--dangerously-skip-permissions`.

## Out of scope

The limits listed under "Remaining risks" in the README: shared network access, the agy process's access to the Secret Service keyring, running untrusted worktree code yourself outside the sandbox, and agy instruction files inside a task's own home.
