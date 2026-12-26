# Kiro

Run the [Kiro CLI](https://kiro.dev/docs/cli/) (V3 engine) in T3 Code with your Kiro account, custom agents, steering, hooks, and MCP config.

## Set up Kiro

1. Install the Kiro CLI on the server machine:
   - macOS / Linux: `curl -fsSL https://cli.kiro.dev/install | bash`
   - Windows 11 (PowerShell): `irm 'https://cli.kiro.dev/install.ps1' | iex`
2. Run `kiro-cli login` or, on Kiro Pro+, choose **Use API key** in Kiro’s provider settings.
3. Open **Settings → Providers**. If Kiro is missing from the list, choose **Add provider → Kiro**. Set **Command** if `kiro-cli` (typically `~/.local/bin`) isn't on `PATH`.

## Models and custom agents

Choose a model from your signed-in Kiro account. Models with adjustable effort expose the levels Kiro offers in **Reasoning**. New threads use your Kiro default model. The **Agent** selector includes active built-in, user and project agents. Refresh the provider after changing workspace configuration. The thread’s model takes precedence over the agent’s model.

## MCP Servers

An organization can disable the built-in `t3-code` server through [managed policy](managed-policy.md). Kiro then receives only independently configured MCP servers. Native Kiro questions, workflows, subagents and credit reporting continue over ACP. Agent access to T3 browser tools and T3 cross-thread orchestration requires the built-in server.

Kiro threads load the MCP servers in your Kiro configuration. Open **MCP servers** in a
conversation's Servers panel to refresh connection and authentication status. When the installed
CLI supports reconnect and a local browser can receive its callback, use **Sign in** there.
T3 stores these MCP sign-ins in this environment, separately for each Kiro provider instance
and Kiro home. It does not import or reuse MCP credentials from `kiro-cli`; existing CLI-only
sign-ins need one sign-in inside T3. Native CLI MCP sign-out does not delete T3-held credentials.
Kiro can invalidate or delete its T3-held credentials; local deletion does not revoke the grant
at the MCP provider. Dismissing a sign-in URL only cancels the local sign-in prompt.

In-app sign-in requires a supported CLI and a local callback. Remote connections without that
callback cannot complete this flow; signing in through the CLI does not populate T3's storage.
Kiro's model-account login remains managed by the native CLI, and logging out of that account
may prevent Kiro access.

## Skills

Active skills from `~/.kiro/skills` and the project's `.kiro/skills` appear in the `/` and `$`
menus. Choices are scoped to that workspace and follow Kiro's policy. Kiro runs a skill only
when it starts the message, so put the skill first. Refresh workspace configuration after adding
or removing a skill; a live session also replaces its advertised skill list.

## Specs, Powers, and Memory

Choose a project under **Settings → Providers → Kiro → Kiro workspace**. Specs reads and edits
native artifacts in `.kiro/specs`, including task checkboxes. Powers lists active native powers
and installs a catalog name or an absolute directory on the server. Kiro controls managed powers;
user-local powers can be removed when permitted.

Memory searches and edits Kiro's native account memories and supports explicit sync. Its scopes
are Kiro account scopes, even when opened from a project. The provider's **Memory mode** setting
chooses Kiro default, off, recall only, or learn and recall for conversations.

## Native sessions and saved history

Select a project in the provider's Sessions section to import and continue a native CLI session.
Sessions already owned by T3 open their existing conversation. T3 can transfer an idle session
when it is safe to close. Sessions with retained workflow state stay in their original T3 thread.
After a crash, T3
can let Kiro recover a valid local lease when its recorded process is confirmed gone. An uncertain
or foreign owner remains blocked. See the
[refinement guide](kiro-refinement.md#keep-conversations-across-updates) for a stable data directory
and access from multiple clients.

After continuing that session in the CLI, release its native lease in Kiro, then choose
**Sync from Kiro** in the provider's Sessions section. This copies a stable saved snapshot into
the existing T3 conversation without starting a native conversation or model. **Check history** checks
for updates without copying them. On mobile, press and hold the session in **Native sessions** to
open these actions. The operation runs on the selected environment.

T3 never clears native leases, including stale or uncertain ones. Older histories need a verified
native T3 turn boundary; without one, T3 keeps the timeline unchanged and reports ambiguity.
Sync requires Kiro’s session export extension and supports saved root chat-user, assistant
and reasoning text in that export. The extension prepares a temporary archive; it does not
activate the conversation. T3 validates the exported completed turns; the export can omit
malformed native records, so it is not a raw history integrity check.
Interrupted responses remain marked interrupted; API-injected user text is not copied.
Tools, attachments, internal records, workflows, rewritten or compacted histories, and unfinished
turns are not imported. A legacy catch-up starts after the verified boundary and does not fill
older gaps. A synced snapshot does not guarantee that a later CLI change is already visible.

## Automatic titles

The [text generation model](./text-generation.md) handles thread titles independently of
your chat model. When the usual text providers are unavailable, a signed-in Kiro account can
generate titles. Kiro chooses the explicit model with the lowest advertised credit multiplier.
T3 skips the request if it cannot confirm the model or its price, or if the environment
requires mandatory tools. Title requests use no tools, skills, hooks, or memory and consume
Kiro credits. See [how T3 renames Kiro sessions](./kiro-refinement.md).

## Workflows

Ask Kiro to run a native workflow. Its steps and their status appear in thread details and the
mobile Agents sheet, including parallel groups, repeated steps, and watches. Open a step to read
its conversation. The parent chat stays available while the workflow runs in the background.

**Workflow use** beside the model controls when Kiro chooses a workflow: **When asked**,
**Large tasks only**, or **Delegate all work**. The selection is saved with the thread and applies
when its Kiro agent offers that preference. Refresh Kiro in provider settings if it is missing
after upgrading the CLI.

Paused workflows remain waiting, with Kiro's reason shown. **Stop workflow** cancels that run
through Kiro without stopping another workflow or the parent chat. A server restart ends the
running provider process; the recorded workflow history remains available.

## Permission modes

- **Supervised** prompts for writes and commands, disables Kiro Autopilot, and asks you to review file changes at the end of a turn.
- **Auto (Approve for Me)** uses Kiro’s native classifier for routine actions. Uncertain actions ask for approval. The CLI must advertise support and the policy for the thread must allow it.
- **Full access** approves tool calls automatically with Autopilot on.

Switching out of Auto reopens the conversation with the classifier disabled. Kiro offers no **Auto-accept edits** mode. **Always allow** saves a workspace-wide rule and appears only when Kiro offers no one-time choice.

## Steering, forks, and compaction

- **Steering**: Text follow-ups join the running turn after the current step; messages with images restart the turn.
- **Forking**: Uses Kiro's native conversation copy up to the selected message.
- **Compaction**: Supports `/compact` as well as Kiro's automatic compaction.

## Limitations

- Kiro only supports thread titles for background text generation. Choose another provider for commit messages, PR descriptions, and branch names in **Settings → Threads → Text generation model**.
