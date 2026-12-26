# iany's JS Widgets — Ulanzi Deck Plugin

A collection of JavaScript widgets that share one Ulanzi Deck plugin service.
Includes Clash Traffic, AI Usage, Agent Status, SoundSwitch sound controls, and
an Amphetamine session key, with one shared service.

## Widgets

### Clash Traffic

Shows real-time Clash up/down traffic as a line chart on a Ulanzi Deck key.

- Connects to the Clash external controller WebSocket at `ws://127.0.0.1:9090/traffic`.
- Renders a 12-point line chart of recent up/down speeds directly on the key icon.
- Shows the current up/down speed in human-readable units (`B`, `K`, `M`, `G`, `T`).
- Auto-reconnects with exponential backoff (1s → 30s) when the Clash service is unavailable.
- Falls back to a bundled offline icon when the WebSocket is not reachable.
- Opens a configurable URL when pressed, with separate online and offline targets.

Open the Clash Traffic property inspector to configure:

| Field | Description | Default |
|------|-------------|---------|
| **WebSocket URL** | Clash traffic endpoint | `ws://127.0.0.1:9090/traffic` |
| **API Token** | Clash external controller token (optional) | _empty_ |
| **Online Press URL** | URL opened on key press while connected | _empty_ |
| **Offline Press URL** | URL opened on key press while offline | _empty_ |

## Installation

Copy the entire `me.iany.js.ulanziPlugin` folder into your Ulanzi Studio plugins
directory and restart Ulanzi Studio (or refresh the plugin list in the simulator).
When using [mise](https://mise.jdx.dev/), run `mise run install` from the repository
root to install the collection.

### AI Usage

Shows Claude, Codex, Gemini, xAI (Grok), Kimi Code, or Pi Radius **remaining** usage percentage, Moonshot or Google One AI credit balance, or an Aliyun savings plan's remaining balance.
Matches the reference layout: label at top left, provider icon at top right,
large value in the center, and reset duration or balance decimals at the bottom. Add separate keys for the 5-hour and 7-day windows.
Claude and Codex 7-day keys also show one pip per banked limit reset below the percentage
(more than three collapse to `●×N`). Each pip is red when that reset expires within 3 days,
yellow within 7 days, and white otherwise.
Claude also supports `seven_day_fable` and `seven_day_sonnet` when returned
by your plan. Missing limits/accounts show unavailable, never 100%.

Follows the direct API integration in
[ulanzi-studio-niri](https://github.com/doitian/ulanzi-studio-niri/blob/8ff9e2544294e6d4542275d6c737a27ee48b29d8/src/ulanzi_niri/ai_usage.py).
No `aistat` installation is needed. The plugin's Node.js service reads CLI credentials and calls providers over HTTPS.
Ulanzi Studio launches this service from `plugin/main.js`; it starts one shared
HTTP server for all widgets and renders their icons using Canvas. The property
inspectors remain HTML.

1. Install Node.js 18+ and sign in with your provider's CLI (`codex login`,
   `agy login`, `grok login`, `/login` inside Claude Code or Kimi CLI, or `/login radius` inside pi). The helper uses the active CLI account only.
2. Run `mise run install` (Windows or macOS), then restart Ulanzi Studio. The host
   starts the plugin and its shared server automatically. Installation removes the
   old Windows Startup shortcut and stops the legacy standalone server. No sign-in
   registration or separate manual server launch is required.

   Node.js 18+ and npm are needed to prepare the plugin's pinned `ws` and
   `@napi-rs/canvas` dependencies during installation; the copied package includes
   those dependencies. Ulanzi uses its bundled Node runtime to run the plugin.
   The native Canvas package must match the destination OS and architecture.

   The operating system allocates an available port automatically; the plugin
   passes its address directly to all widgets. No server URL or port settings
   are needed. URLs saved by older plugin versions are ignored.
   Configure credential environment overrides for the Ulanzi Studio process
   and restart it to apply them. `mise run bridge` remains available for
   standalone HTML development (port 18765 by default).
3. Install/reload the plugin and drag **AI Usage** onto a key. Choose the provider,
   usage window, and optionally a custom label.

Set **Press URL** to override the page opened by that key; leave it blank for
the provider default (the `url` setting). On Windows, when Edge is the default
browser for that URL, the plugin also restores and focuses the most recently
raised Edge window after opening the page. This is best-effort: Windows focus
restrictions, multiple browser windows/profiles, or disabled PowerShell can
prevent the intended window from receiving focus. Other browsers and the HTML
preview retain the host's normal URL-opening behavior.
Presses work even when usage is offline and also request a forced usage refresh. Refreshes share the existing
90-second throttle and any in-flight request across all keys. Defaults follow ulanzi-studio-niri:

| Provider | Default press URL |
| --- | --- |
| Claude | `https://claude.ai/new#settings/usage` |
| Codex | `https://chatgpt.com/#settings/Usage` |
| Gemini | `https://one.google.com/ai/activity` |
| OpenCode Go | `https://opencode.ai/go` |
| Kimi Code | `https://www.kimi.com/code/console` |
| Radius | The organization's billing page on `https://radius.earendil.com/` |
| xAI (Grok) | `https://grok.com/?_s=usage` |
| Moonshot / Moonshot China | `https://platform.kimi.com/console/account` |
| Aliyun Savings Plan | `https://usercenter2.aliyun.com/` |

Percentage colors match the reference: green at 60% or more, yellow from 30%,
and red below 30%; missing data is gray. Errors display a red code. Retained
stale readings are gray with a small stale marker. Reset durations use `1h2m`,
`3d4h`, `<1m`, or `now`.

For **Gemini**, select **5 hours**, **7 days**, or **Balance**. The helper runs
the Antigravity CLI (`agy usage --json` for `gemini-5h` and `gemini-weekly`, plus
`agy -p /credits --output-format json` for personal Google One AI credits) using
`agy` on `PATH` or the standard installer location (`~/.local/bin/agy` on
macOS/Linux, `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows; set `ULANZI_AGY` to
override the executable path). When the shared **HTTP proxy** option is set, the
helper runs `agy --no-server` with `HTTP_PROXY`/`HTTPS_PROXY` pointed at that
proxy. **5 hours** and **7 days** show the numeric quota buckets returned by
`agy usage --json`, while **Balance** shows Google One AI credits on personal
Google Accounts (administrator-managed Workspace plans skip `/credits` and show
`n/a` for unavailable windows).

For **xAI (Grok)**, select **Weekly**. Credentials come from `grok login` in
`~/.grok/auth.json` (`GROK_HOME` is respected). Set `ULANZI_GROK_CREDENTIALS`
to override the exact file path. The helper calls
`https://cli-chat-proxy.grok.com/v1/billing?format=credits` and shows the remaining
percentage and reset time for the current SuperGrok week. Near-expiry access tokens
are refreshed with the Grok CLI refresh token.

For **Kimi Code**, select **5 hours** or **Monthly**. The helper calls
`https://api.kimi.com/coding/v1/usages` (override with `KIMI_CODE_BASE_URL`) and shows
the remaining percentage and reset time of the plan's 5-hour and monthly quotas plus
any windowed limits returned for it. Credentials are resolved in order:

1. Kimi CLI OAuth tokens from `/login` inside Kimi CLI, stored in
   `~/.kimi/credentials/kimi-code.json` (`KIMI_SHARE_DIR` is respected; set
   `ULANZI_KIMI_CODE_CREDENTIALS` to override the exact file path).
2. pi's `kimi-coding` OAuth entry in `~/.pi/agent/auth.json` (`PI_CODING_AGENT_DIR`
   is respected; set `ULANZI_PI_AUTH` to override the exact file path).
3. A `kimi-code-plan-cn` or `kimi-code-plan-global` API key saved by OpenCode
   `/connect`, resolved like the other OpenCode credentials below. The global
   entry calls `https://api.kimi.ai/coding/v1` instead.

Near-expiry OAuth tokens are refreshed against `https://auth.kimi.com/api/oauth/token`
(sending the `~/.kimi/device_id` header when present for Kimi CLI credentials) and
written back atomically, preserving unrelated entries in the same file. API-key
credentials cannot be refreshed; rotate them in OpenCode when they expire.

For **Radius**, select **Monthly** or **Balance**. Radius is the gateway built for pi
by Earendil Works, so the helper reads pi's own login: the `radius` OAuth entry in
`~/.pi/agent/auth.json` (`PI_CODING_AGENT_DIR` is respected; set `ULANZI_PI_AUTH`
to override the exact file path). Sign in once with `/login radius` inside pi.
Near-expiry access tokens are refreshed against `<gateway>/v1/oauth/token` with the
`pi-gateway` client and written back atomically, preserving pi's other provider
logins. The helper takes the same `auth.json.lock` directory that pi uses, so a
widget refresh cannot rotate the tokens while pi is refreshing them.
`RADIUS_API_KEY` in the helper environment uses an organization API key instead,
and `PI_RADIUS_GATEWAY` points the helper at a custom gateway (the public
`https://radius.pi.dev` gateway is the default).

**Monthly** shows the remaining share of your membership seat's monthly allowance.
The helper resolves the selected organization and principal through `/v1/context`,
reads the seat's `allowance` and `used` USD amounts from
`/v1/organizations/<org>/billing/membership`, and resets at the membership period
end. **Balance** shows the available prepaid credit from
`/v1/organizations/<org>/billing/balance` for pay-as-you-go overflow. Pressing a
Radius key opens that organization's billing page on the public console; set
**Press URL** to override it; custom gateways fall back to the console home page.

For **OpenCode Go**, select **Rolling (5 hours)**, **Weekly**, or **Monthly**.
When you sign in to an OpenCode Console account in `opencode`, the helper uses
that OAuth login from the v2 SQLite store (`opencode.db`, `credential` table),
refreshing near-expiry tokens against the console and writing the rotated tokens
back, and calls `https://opencode.ai/inference/go/v1/usage`. Otherwise — or if
the console request fails — it falls back to the `opencode-go` API key created
by OpenCode `/connect` against `https://opencode.ai/zen/go/v1/usage`. Set the
`OPENCODE_GO_API_KEY` user environment variable to always use a specific key.
The helper shows the remaining percentage and reset duration using the same
colors as Claude/Codex.

For **Aliyun Savings Plan**, enter **Instance ID**, **Access Key ID**, and
**Access Key Secret** in the widget settings. The only usage window is **Monthly**.
The helper signs a read-only `QuerySavingsPlansInstance` request (BssOpenApi
`2017-12-14`) to `https://business.aliyuncs.com/` and selects the exact instance.
Grant the RAM user permission for this operation. No environment variables or
CLI login are required. Keys are saved in the host's per-widget settings
(the secret field is masked, not encrypted); avoid sharing settings exports.
They are sent only in a local POST body, never a URL, usage response, or log.

The balance is `RestPoolValue`, with the currency reported by the API. The key
shows the whole-number balance in the center and the reset countdown at the bottom,
instead of balance decimals.
Resets follow calendar-month anniversaries of `StartTime` in China time (UTC+8),
not fixed 30-day intervals. Short months clamp to their last day without shifting
subsequent anniversaries. For example, a September 26 10:00 start resets on
October 26 10:00, November 26 10:00, and so on. Optional side bars compare the
balance against `CurrentPoolValue` (falling back to `PoolValue`) and use the
actual calendar-month duration for time remaining. Missing instances or invalid
balances show an error, never a fabricated balance.

Aliyun keys with identical credentials and instance ID share their own cache;
different configurations are isolated. They follow the same 30-minute cache and
90-second refresh throttle and use the shared HTTP proxy. Changing instance or
credentials immediately switches to a separate reading, without retaining the
old instance's balance.

For **Moonshot China (CNY)**, choose **Balance**. It reads the `moonshotai-cn`
API entry from OpenCode, or `MOONSHOT_CN_API_KEY`. It also accepts the existing
`MOONSHOT_API_KEY` override when `MOONSHOT_BASE_URL` explicitly selects
`https://api.moonshot.cn/v1`. This provider always calls the China endpoint and
shows CNY. It never uses the international OpenCode credential. You can display
China and international balances on separate keys.

OpenCode credentials for Go, Moonshot, and Kimi Code resolve in this order: the
v2 SQLite store (`opencode.db`, `credential` table; `OPENCODE_DB` is respected),
the early-v2 `account.json`, then the legacy v1 `auth.json` — v2 imports
`auth.json` once and never writes it back. All three default to
`$XDG_DATA_HOME/opencode` (`~/.local/share/opencode`). Set `ULANZI_OPENCODE_DB`,
`ULANZI_OPENCODE_ACCOUNT`, or `ULANZI_OPENCODE_AUTH` to override the exact
location. SQLite access uses the built-in `node:sqlite` when available;
Ulanzi's bundled Node 20 lacks it, so the bridge then runs the queries through
the `node` found on `PATH` (set `ULANZI_NODE` to pick a specific binary) —
without either, the v2 store is skipped and only `account.json`/`auth.json`
are read. After setting persistent user environment variables, restart the
shared bridge (or sign out and back in) for it to inherit them. After OpenCode
`/connect`, the next automatic refresh reads the updated store without
restarting the server.

For **Moonshot (Kimi API)**, select the **Balance** window. Set `MOONSHOT_API_KEY`
in the helper's user environment; it uses USD at `https://api.moonshot.ai/v1`.
Set `MOONSHOT_BASE_URL=https://api.moonshot.cn/v1` for CNY. Alternatively, the
helper reads `moonshotai` / `moonshotai-cn` API credentials from OpenCode, in
the order described above.
Balances show `¥123` at the center and `.45` below; large values use `¥12K`
and `.345`. CNY is green from ¥70, yellow from ¥36, otherwise red; USD is green
from $12, yellow from $6, otherwise red. Negative balances display as zero.

Credential files default to `~/.codex/auth.json`,
`~/.claude/.credentials.json`, `~/.grok/auth.json`, `~/.kimi/credentials/kimi-code.json`,
and `~/.pi/agent/auth.json` (Radius, plus the Kimi Code fallback) (`~` is your user directory, including on Windows).
On macOS, when `~/.claude/.credentials.json` is absent, Claude credentials are
read from the login keychain (`Claude Code-credentials`), where Claude Code
stores them, and refreshed tokens are written back there.
`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, and `KIMI_SHARE_DIR` are respected. Set
`ULANZI_CODEX_CREDENTIALS`, `ULANZI_CLAUDE_CREDENTIALS`, `ULANZI_GROK_CREDENTIALS`, or `ULANZI_KIMI_CODE_CREDENTIALS` in the helper environment
to override the exact file path; `ULANZI_CLAUDE_CREDENTIALS` also disables the
keychain fallback. Existing account-email settings act
as an optional match against the active Codex account, not an account switch.
Claude does not report an email, so its single active account is used.

The helper calls `https://chatgpt.com/backend-api/wham/usage` and
`https://api.anthropic.com/api/oauth/usage?cedar_ember=1`. Banked resets come from the
Claude `cedar_ember` block (which requires a `claude-cli/<version> (external, cli)`
User-Agent) and the Codex `rate_limit_reset_credits` count; when Codex reports any,
`/backend-api/wham/rate-limit-reset-credits` adds their expiries. Redemption IDs are
never kept. Near-expiry access tokens are
refreshed using the CLI refresh token. Rotated credentials are saved by atomic
file replacement (or a keychain update for macOS Claude logins), preserving
unrelated fields and checking for intervening CLI
changes before replacement. A usage HTTP 401 triggers one token refresh and
retry; HTTP 403 and 429 are not retried immediately. Credentials stay in the
helper and never enter widget settings, local HTTP responses, or logs
(except Aliyun access keys, which are explicitly configured in widget settings).

CLI/environment-backed keys share a 30-minute cache; the widget checks the helper every minute.
Pressing a key opens its usage page in your browser and requests an earlier fetch. Providers
are fetched concurrently, and one provider's failure does not hide the other's
usage. Failed providers are displayed as unavailable with a login, rate-limit,
or API error message. Provider errors are also cached until the next scheduled
refresh. If the helper becomes unreachable, retained readings are
marked **Stale**. **Reset due** means a new reading is needed; it does not assume
the allowance has been restored.

If you see **Helper offline**, restart Ulanzi Studio to relaunch the shared service.
**CLI login required** or **Login expired** means you should sign in again using
the provider CLI, then wait for the next refresh or restart Ulanzi Studio. **No limit data** means that
window was not returned for the selected plan.
The shared service also ignores Node 20.12.2's `Readable.toWeb` teardown error
(`ERR_INVALID_STATE: Controller is already closed`), so one cancelled response body
cannot take every key down; any other unexpected error still stops the service.

Run automated widget, local-helper, and direct-API fixture tests with
`node --test tests/*.test.cjs` from the
repository root. Tests use synthetic credentials and mocked provider responses;
live readings require CLI credentials and Ulanzi Studio.

### Agent Status

Shows how many coding agent sessions are in each state, as tracked by
agent-berth. It mirrors the badges of `tc002 watch agents` in ulanzi-tc002 on a
144×144 key: the label at top left, the agent icon at top right, the most urgent
status as a large glyph next to its session count across the middle, and a bar
along the bottom with one segment per status.

`agent-berth` owns hooks, session tracking, and pruning; this widget only reads
its snapshots. Run `agent-berth setup` once to install the provider hooks. The
plugin's shared service runs `agent-berth stats --json`, so the executable must
be on the Ulanzi Studio process PATH; set `ULANZI_AGENT_BERTH` to its exact path
otherwise, and restart Ulanzi Studio to apply it.

Open the Agent Status property inspector to configure:

| Field | Description | Default |
| --- | --- | --- |
| **Agent** | Which agent to show (Claude, Codex, OpenCode, Grok, pi, Antigravity `agy`, or Oh My Pi `omp`), or **All agents** to sum every provider | All agents |
| **Label** | Overrides the name shown at the top left | _empty_ |
| **Press URL** | URL opened on key press; blank only refreshes the counts | _empty_ |

**All agents** also sums providers this plugin has no icon for, so a new
agent-berth provider is counted before the widget knows its name.

The center number is the count of the highest-priority non-empty status
(**waiting > running > done > idle**) and takes that status's color: waiting is
orange, running yellow, done blue, and idle green. The glyph beside it names
that status without a caption: a bang for waiting, a play triangle for running,
a check for done, and a pause for idle. The bottom bar lights the segment of
every status that has sessions, in the same order and colors. A selected agent
with no sessions shows a green pause and `0`.

| agent-berth status | Meaning |
| --- | --- |
| `waiting` | Permission, question, or elicitation needs input |
| `running` | Running a turn or known background work |
| `done` | The tracked turn finished |
| `idle` | Discovered presence without a running turn |

All keys share one reading, refreshed every two seconds; pressing a key requests
an immediate one. A failure keeps the last counts and marks them **stale** in
gray. When no reading has arrived yet, `n/a` **NO CLI** means `agent-berth` was
not found, `Err` **AGENT-BERTH** means it failed or returned an unusable
payload, `TO` means it did not answer within five seconds, and `Err` **HELPER**
means the plugin's shared service is unreachable — restart Ulanzi Studio.

### Sound Controls (SoundSwitch)

Four Windows keys driven by [SoundSwitch](https://soundswitch.aaflalo.me/) and
its `SoundSwitch.CLI.exe`, keeping the deck in sync with the real audio state.
Each key shows its icon filling the key with the live state as a label along
the bottom (rendered with a CJK-capable font stack, so Chinese device names
display correctly):

- **Switch Playback** — press to cycle to the next playback device; the label
  shows the current default output.
- **Switch Recording** — the same for recording/input devices.
- **Mic Mute** — press to toggle the default microphone mute; the label shows
  **LIVE** or **MUTED** with the microphone name, and a corner dot is green
  while live and red while muted.
- **Sound Profile** — press to activate the configured SoundSwitch profile; a
  corner dot is green while it is the active profile and gray otherwise. The
  profile is chosen from a dropdown built from `SoundSwitch.CLI.exe profile
  --list --json`, and the key's icon can be switched between the profile,
  playback, recording, and microphone glyphs.

Device names can be long or noisy on a 144px key. **Device aliases** in the
playback, recording, and mic-mute inspectors map a device name to a shorter
alias once; every Sound key reads the same shared map and shows the alias
instead of the raw name. Aliases are stored outside the plugin folder (under
`%APPDATA%\Ulanzi\UlanziDeck\me.iany.js.ulanziPlugin\`) so reinstalling the
plugin keeps them.

The CLI is resolved per key: an explicit path configured in the property
inspector wins (type it or use **Browse...**); otherwise the plugin auto-detects
`SoundSwitch.CLI.exe` on the Ulanzi Studio process `PATH`, then in the scoop
install at `%SCOOP%\apps\soundswitch\current` and `~\scoop\apps\soundswitch\current`. SoundSwitch must be running for
switches, mutes, and profile activations to take effect.

Open any sound key's property inspector to configure:

| Field | Description | Default |
| --- | --- | --- |
| **Profile** (Sound Profile only) | Profile to activate; dropdown from the CLI | _empty_ |
| **Icon** (Sound Profile only) | Glyph drawn on the key | Profile |
| **Label** | Prefixes the state text shown along the bottom | _empty_ |
| **Device aliases** (playback, recording, mic mute) | Shared `device = alias` list applied to every Sound key | _empty_ |
| **SoundSwitch CLI** | Explicit path to `SoundSwitch.CLI.exe`; blank auto-detects | _empty_ |

All keys poll their state every five seconds and refresh right after a press.
Until a reading arrives the label shows an error instead: **NO CLI** means the
executable was not found, **BAD PATH** means the configured path does not
exist, **TIMEOUT** means the CLI did not answer in time, and **CLI
ERROR**/**HELPER ERROR** mean the CLI or the plugin's shared service failed —
check that SoundSwitch is running and restart Ulanzi Studio.

### Amphetamine (macOS)

Shows whether an Amphetamine session is active and toggles it on press. The key
draws Amphetamine's coffee cup: a cup filled with purple coffee while a session
is running, and an empty gray outline when it is off. The label shows
the remaining time (`1h30m`, `∞` for an infinite session, `TRIGGER` for a
Trigger session, or `TIMED` for app/date-based sessions) or `OFF`. Requires
[Amphetamine](https://apps.apple.com/app/amphetamine/id937984704) installed in
`/Applications`.

Press to start a session when idle (Amphetamine's default duration and display
sleep preferences apply) or to end the active session. macOS asks once for
permission for Ulanzi Studio to control Amphetamine; approve it under System
Settings → Privacy & Security → Automation → Ulanzi Studio → Amphetamine. The
widget uses Amphetamine's AppleScript commands (`session is active`, `session
time remaining`, `start new session`, `end session`) through the shared service
and never launches Amphetamine just to read its state. Ending a Trigger-based
session may let the trigger restart it immediately.

Open the Amphetamine property inspector to configure:

| Field | Description | Default |
| --- | --- | --- |
| **Label** | Prefix shown before the session time | _empty_ |

Status refreshes every three seconds and after each press. Error labels:
`NO APP` means Amphetamine is not installed in `/Applications`, `PERMIT` means
Automation permission was denied or has not been granted, and `TIMEOUT`,
`ERROR`, or `HELPER` mean the AppleScript call, Amphetamine, or the shared
service failed. `MAC ONLY` appears on other platforms.

## Configured AI Usage instances API

`GET /usage/fetch` on the running plugin's bridge returns the AI Usage buttons
reported by Ulanzi, including inactive buttons. Cleared buttons are removed.
This does not enumerate saved profiles that Ulanzi has not loaded. The standalone
`mise run bridge` server returns an empty list because it has no Ulanzi instances.

Use the port from the startup log (`Widget bridge listening on http://127.0.0.1:<port>`):

```powershell
Invoke-RestMethod "http://127.0.0.1:<port>/usage/fetch" -Headers @{ 'X-Ulanzi-Bridge' = '1' } |
    ConvertTo-Json -Depth 10
```

Example response:

```json
{
  "instances": [
    {
      "context": "me.iany.ulanzistudio.js.aiUsage___key1___action1",
      "active": true,
      "settings": { "provider": "codex", "limit": "five_hour", "account": "", "label": "" },
      "usage": {
        "remaining_percent": 73,
        "resets_at": "2026-09-18T12:00:00.000Z",
        "reset_credits": 1,
        "reset_expiries": ["2026-10-22T16:00:00.000Z"]
      },
      "fetchedAt": 1789732800000,
      "stale": false,
      "error": null
    }
  ]
}
```

The endpoint reads the same cached usage and account/window selection as each
button; calling it does not trigger a provider request. Settings include effective
provider/window defaults, the account filter (blank selects the active account),
and the custom label. Balance windows return `remaining_amount` and `currency`
instead of percentage fields; Aliyun monthly balances also include `resets_at`.
Access keys and secrets are excluded from instance snapshots. `reset_credits` is the account's number of
banked limit resets (Claude and Codex; `0` elsewhere) for every window, and
`reset_expiries` lists the known expiries earliest first; it can be shorter than
the count when an expiry is unknown. In `GET /usage`, Claude and Codex accounts with
banked resets carry the same `reset_credits` and `reset_expiries` fields. Unavailable readings return `usage.error`,
including `Loading...` before the first fetch. `fetchedAt` is Unix milliseconds
or `null` before data arrives; unknown reset times are `null`. `stale` indicates
a helper error or data older than 35 minutes. The top-level per-instance `error`
reports a helper failure while any previous reading remains in `usage`.
An empty configuration returns `{ "instances": [] }`.

### Refresh AI usage

`POST /usage/refresh` requests fresh usage from CLI/environment-backed providers and returns the same
sanitized `{ "providers": { ... }, "fetchedAt": ... }` response as `GET /usage`.
No request body is needed. Aliyun widgets instead POST their per-widget
configuration to `/usage/aliyun` (with `?refresh=1` for a forced refresh).
It bypasses the 30-minute cache while respecting the
shared 90-second throttle: requests within that interval return the cached data
or the previous helper error. Concurrent refreshes share one in-flight request.
Helper failures return HTTP 503; individual provider errors appear in `providers`.
Buttons and `/usage/fetch` pick up the result on the next widget poll (within
one minute). The existing `GET /usage?refresh=1` remains supported.

```powershell
Invoke-RestMethod "http://127.0.0.1:<port>/usage/refresh" -Method Post -Headers @{ 'X-Ulanzi-Bridge' = '1' } |
    ConvertTo-Json -Depth 10
```

## Adding another widget

Add its action to `manifest.json`, load its isolated runtime module from
`plugin/node-runtime.cjs` (and `plugin/app.html` for previews), and register its action UUID in `plugin/app.js`. The shared
service owns Ulanzi events and routes each key context to its widget instance.

Widgets that need local filesystem or API access share **one** HTTP server in
`bridge/server.cjs`. Add a route factory to `bridge/` and register its handler in
`createRoutes()`, for example `['/system-stats', createSystemStatsRoute()]`.
Handlers receive the request URL and return JSON data (or a promise for it).
Each factory owns its widget type's cache; the server handles routing, CORS,
request validation, and errors on the same port. Widget modules do not call
`listen()` or create HTTP servers. AI Usage is registered at `/usage` and Agent
Status at `/agents`; Amphetamine uses `/amphetamine/status` and
`/amphetamine/toggle`.

Browser clients send `X-Ulanzi-Bridge: 1`. The old `X-Ulanzi-Usage: 1` header is
accepted only for `/usage` for compatibility. `plugin/main.js` starts the shared server once per plugin process and closes it
when the Ulanzi connection closes. Individual widget instances never spawn a
server. For standalone development, use `mise run bridge` (`mise run ai-usage`
is an alias), for the standalone HTML preview.

The official Node SDK is vendored under `libs/node-sdk` with its Apache-2.0
license, from [UlanziTechnology/plugin-common-node](https://github.com/UlanziTechnology/plugin-common-node).
`plugin/node-runtime.cjs` provides Canvas/Image and timers for the existing
widget modules, keeping the HTML preview usable as well.

## Identifiers

- Plugin package: `me.iany.js.ulanziPlugin`
- Plugin UUID: `me.iany.ulanzistudio.js`
- Clash Traffic action UUID: `me.iany.ulanzistudio.js.clashTraffic`
- AI Usage action UUID: `me.iany.ulanzistudio.js.aiUsage`
- Agent Status action UUID: `me.iany.ulanzistudio.js.agentStatus`
- Amphetamine action UUID: `me.iany.ulanzistudio.js.amphetamine`
