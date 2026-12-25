# Managed policy

A managed policy lets an administrator set defaults, lock settings, and restrict capabilities (such as maximum permission mode, allowed providers, or remote access) for every user on a machine. The T3 Code server enforces the policy for all connected clients (desktop, web, and mobile).

## Roll out a policy

1. Author a JSON policy (see [Write a policy](#write-a-policy)). Do **not** include secrets—all local users can read the policy.
2. Validate it: `t3 policy check policy.json`.
3. Deploy via MDM/GPO or a file to [one supported location](#where-the-policy-goes).
4. Restart T3 Code on the machine (policies load at startup only).
5. Verify with `t3 policy show`.

## Write a policy

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "supportUrl": "https://it.example.com/t3",
  "settings": {
    "defaultRuntimeMode": { "value": "approval-required", "locked": false },
    "enableAgentBrowserAccess": { "value": false, "locked": true }
  },
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop", "local-browser"],
    "t3McpServer": false,
    "telemetry": false
  }
}
```

`schemaVersion` and `organization` are required. Locked controls display your organization name and optional `supportUrl` in Settings.

For editor completion, set `$schema` to the `schema/policy.json` from this fork’s marketing build or your organization’s hosted copy. Validate the finished file with `t3 policy check`.

## Where the policy goes

Use **one** source per machine (having both a native policy and a policy file prevents T3 Code from starting):

| OS          | Native policy                                                                     | Policy file (admin-writable only)                 |
| ----------- | --------------------------------------------------------------------------------- | ------------------------------------------------- |
| **macOS**   | Device configuration profile for `com.t3tools.t3code`                             | `/Library/Application Support/T3Code/policy.json` |
| **Windows** | GPO template or `Policy` (`REG_SZ`) under `HKLM\SOFTWARE\Policies\T3Tools\T3Code` | `C:\Program Files\T3Code\policy.json`             |
| **Linux**   | —                                                                                 | `/etc/t3code/policy.json`                         |

- **macOS profile**: Generate `macos/t3code.mobileconfig` with `t3 policy templates <dir> --policy policy.json` (or `plutil -convert xml1 -o com.t3tools.t3code.plist policy.json`). Deploy as a single device profile (profiles cannot represent `null`; use a policy file if needed).
- **Windows GPO**: Generate `windows/t3code.admx` and `windows/en-US/t3code.adml` with `t3 policy templates <dir>`, import into `PolicyDefinitions`/Intune under **Computer Configuration → Administrative Templates → T3 Code**, set **Organization**, run `gpupdate /target:computer /force`, and restart T3 Code.
- **Windows registry**: Set `Policy` (`REG_SZ`) to single-line JSON (do not mix with GPO template values).

## Host the policy remotely

Deploy a pointer once, then change the policy by replacing one file on a web server:

1. Create a signing key: `openssl genpkey -algorithm ed25519 -out key.pem`, then `openssl pkey -in key.pem -pubout`. Keep `key.pem` private.
2. Sign the policy and publish the result at an `https` URL that needs no sign-in and does not redirect: `t3 policy sign policy.json --key key.pem --url https://it.example.com/t3.jwt > t3.jwt`.
3. Deploy this pointer in any location above, except the Windows GPO template: use the registry `Policy` value or the policy file there. It cannot hold `settings` or `limits` of its own. `t3 policy check` on the pointer confirms that the published policy works.

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "remote": {
    "url": "https://it.example.com/t3.jwt",
    "publicKeys": ["-----BEGIN PUBLIC KEY-----\n...\n-----END PUBLIC KEY-----"]
  }
}
```

T3 Code downloads the policy every time it starts. If it cannot download or use it, it applies the last copy that worked. With no such copy, it **refuses to start**, so make sure each machine can reach the URL the first time.

To start without restrictions in that case instead, add `"required": false` to `remote`. Do not use this when the policy is a security control: the saved copy is in the user's home folder, so a user who deletes it and blocks the URL gets around the policy.

T3 Code also accepts any earlier policy you signed for the same URL. To retire one, sign with a new key and remove the old key from the pointer.

To change the signing key, deploy both public keys in `publicKeys`, publish a policy signed with the new key, then remove the old one. Versions without remote policy support refuse to start with a pointer, so update T3 Code first.

## Check what the server loaded

Run `t3 policy show` as the user running T3 Code to inspect the installed policy, fingerprint, and whether the running server has loaded it. After any policy change or removal, restart the desktop app or run `t3 service restart`. Removing a policy restores the user's own saved settings.

Device management scripts can run `t3 policy show --json` and compare `installed.fingerprint` with the expected policy. Check the exit code before reading the output. The `server.status` field reports `current`, `restart-required`, `not-running`, or `unknown`.

> Note: T3 Code **refuses to start** if a policy is unreadable, invalid, uses unknown keys from a newer version, or conflicts with another policy source. Always validate with `t3 policy check` and upgrade T3 Code before deploying newer keys.

## Settings

Run `t3 policy settings` to list every manageable path from `settings.json` and its default.

- `"locked": false` sets a default (users can override).
- `"locked": true` enforces the value across Settings and project overrides.

Key constraints:

- Lock `worktreeCleanup` together with `storageCleanup` worktree rules.
- `observability` (OTLP endpoints) cannot be managed by policy.
- Manage `idleCompaction` (not legacy `compactIdleThreads`).
- Lock `providerInstances.<id>` as a whole, or pin per-driver fields under [`limits.providers.instances`](#providers).
- A locked object also locks the fields you leave out, at their defaults. This includes fields a later version adds.

## Limits

```json
{
  "schemaVersion": 1,
  "organization": "Example Corp",
  "limits": {
    "maxRuntimeMode": "auto-accept-edits",
    "clients": ["desktop"],
    "connect": false,
    "webhookTasks": false,
    "browserCookieImport": false,
    "previewTunnel": false,
    "worktreeLayoutCommands": false,
    "telemetry": false,
    "providers": {
      "allowedDrivers": ["claudeAgent", "codex"],
      "instances": {
        "claudeAgent": {
          "locked": true,
          "environment": [{ "name": "CLAUDE_CODE_USE_BEDROCK", "value": "1" }]
        }
      }
    },
    "updates": { "mode": "auto", "feedUrl": "https://updates.example.com/t3code/" }
  }
}
```

### Permission modes

`maxRuntimeMode` caps all threads (`approval-required`, `auto-accept-edits`, `auto`, or `full-access`). Threads above the cap cannot run until lowered.

When `maxRuntimeMode` is set, users cannot modify provider launch settings (`binaryPath`, `launchArgs`, config home, or env vars)—pin required values (including absolute `binaryPath`s so user `PATH` entries can't shadow them) in `providers.instances`. Use `providers.allowedAcpAgents` to restrict the available ACP Registry agents.

### Clients and T3 Connect

`clients` allows any subset of `desktop`, `local-browser`, and `remote` (keep `desktop` on desktop machines).

- Omitting `remote` restricts the server to loopback, revokes paired devices, disables LAN/Tailscale Serve/T3 Connect, and refuses startup if a Tailscale Serve route still forwards to T3 Code (or if a legacy service has LAN enabled—run `t3 up --no-lan`).
- Set `"connect": false` to disable T3 Connect while allowing LAN/Tailscale remote access.

### Other capabilities

- `t3McpServer: false` turns off the built-in MCP server for every client of this host, including provider sessions and external MCP clients. Kiro receives no built-in server entry or T3 system instructions. Kiro-managed servers and directly configured MCP servers remain available. The MCP gateway for T3-managed server sign-ins also turns off because it uses built-in MCP session credentials. T3 operations that use a linked environment’s MCP connection, including cross-environment thread reads and pairing through a saved peer link, are unavailable while the policy applies. Deploy the policy to each server host and restart it. To restore the integration, remove the limit and restart again. A resumed Kiro conversation can still contain instructions from earlier turns. Start a new thread for a history free of those instructions.
- `scheduledTasks: false` stops timer, manual and webhook runs of scheduled tasks. Existing tasks can still be disabled, edited or deleted.
- `snapShot: false` turns off desktop SnapShots. Removing the limit restores the user’s saved preference.
- `webhookTasks: false`: Disables scheduled-task and workflow webhooks.
- `browserCookieImport: false`: Disables importing cookies from other browsers.
- `previewTunnel: false`: Disables remote `localhost` tunneling and port forwarding (streams tabs instead).
- `worktreeLayoutCommands: false`: Disables `t3.json` `worktreeLayout` `create`/`remove` commands.
- `linkedEnvironments: false`: Disables [linked environments](remote-access.md), including existing links: T3 Code stops reading, waiting on, or interrupting threads through them and stops checking whether linked machines are reachable. Users can still unlink and revoke access. Policies that lock the older `linkedEnvironmentsEnabled` setting to `false` keep working and mean the same.
- `mcpGateway: false`: Leaves [MCP](tools.md) sign-in to the agents, and starts T3 Code's command servers with every Claude session. Policies that lock the older `mcpGatewayEnabled` setting to `false` keep working and mean the same.
- `telemetry: false`: Disables product usage data and relay tracing for the server, desktop app, and server-opened browsers (does not control `app.t3.codes` or mobile).

### Providers

- `providers.allowedDrivers`: Allowlist of driver IDs (`codex`, `claudeAgent`, `cursor`, `opencode`, `githubCopilot`, `antigravity`, `fx`, `kiro`, `pi`, `muse`, `acpRegistry`). Use `cursor` for Grok Build. The `grok` ID belongs to the retired ACP integration.
- `providers.instances`: Sets or locks (`"locked": true`) fields across all instances of a driver (e.g., Bedrock/gateway env vars, `binaryPath`, `launchArgs`). Locking `codex` (or using `maxRuntimeMode`) disables ChatGPT-managed Codex; locking `opencode` disables external `serverUrl`.

- `providers.installs: false` prevents T3 from installing or updating provider software, including ACP Registry agents. Existing provider sign-in stays available. Prepare registry agents before enabling this restriction so T3 can reuse their installed launch metadata.
- `providers.allowedAcpAgents` lists permitted registry IDs. Use a nonempty list of registry IDs, such as `["devin"]`. Local commands and executable overrides cannot run under this limit.

### Updates

- `mode`: `"auto"` or `"off"` (when updates are managed externally).
- `feedUrl`: Custom update mirror matching GitHub Release layout (`latest*.yml` and installers at root; `t3-*` archives and `SHA256SUMS` under `v<version>/`).
- `allowNightly: false`: Disables the nightly channel.

## What a policy does not cover

- **Provider CLIs**: Restrict underlying CLIs with their own managed settings (e.g., Claude Code managed settings).
- **WSL**: Managed Windows desktop disables its WSL environment; a server started manually inside WSL reads `/etc/t3code/policy.json` in that distro.
- **Local admins / port forwarding**: Administrators can modify policies or T3 Code binaries, and users can still port-forward loopback sockets with external tools. Use OS/MDM controls for binary integrity and network isolation.
