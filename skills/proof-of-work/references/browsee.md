# Browsee

Honor the user's browser choice. Otherwise prefer a connected Browsee MCP when its tools fit the task. Keep work in that browser when it depends on its signed-in session.

## Connect

- Look for Browsee in the host's available MCP tools first. If connected, use the server's initialization instructions and discover current tools and schemas through the host or MCP `tools/list`. Installation, server registration, and tab access are separate checks.
- On macOS, check `/Applications/browsee.app/Contents/Helpers/browsee-mcp` and `~/Applications/browsee.app/Contents/Helpers/browsee-mcp`. On Windows, look for `browsee-mcp.exe` next to the installed `browsee.exe`. Use the absolute path to the installed stdio helper.
- When the user requests setup, check existing registrations with `claude mcp get browsee` or `codex mcp get browsee`. For a missing entry, use `claude mcp add --scope user browsee -- '<absolute helper path>'` or `codex mcp add browsee -- '<absolute helper path>'`. A new client session may be needed to load its tools. Run the Browsee app before connecting. Use direct registration if a launcher resolves `Contents/MacOS/browsee-mcp` and the installed helper lives under `Contents/Helpers`.
- External sessions need **Settings → Agents → Let other apps control my tabs** in Browsee. If access is off, name the setting and let the user decide. Browser installation grants no approval to alter settings, access a signed-in tab, or perform a sensitive action. An outside `--session` ID can scope tab visibility and does not grant additional authority.
- If a registered helper fails with `Connection closed`, check from the host that owns the MCP registration. On macOS, a sandboxed shell can receive `Operation not permitted` when it tries to connect to the local socket even though the same registration works from the desktop host. Use the host's normal permissions and connection checks. The Claude `tester` and `browser` agents use their own Chrome when Chrome is installed and fall back to Browsee's tools under a guard hook when it is not, so with Chrome installed use Browsee's tools in the calling session.
- When Browsee is absent or disconnected, use an available authorized alternative for work that can move browsers. Explain the connection blocker when the user asked for Browsee or the task needs its signed-in tab.

## Choose tools from the live catalog

The installed server is the source of truth for names, parameters, platform support, and entry points. Recheck its catalog when a workflow needs a capability beyond the examples below. A listed tool can still require a particular tab, authenticated chat or routine, permission, or native confirmation.

| Work | Where to start |
| --- | --- |
| Tabs and navigation | Use `tab_open` for a task tab and `tabs_list` to recover it on a follow-up. Use `navigate` on an authorized tab, including for localhost. |
| Read and interact | Use `find_element` for a known control, `snapshot` to discover controls, `read_page` for text, and `query_page` for repeated elements. Use handles with `click`, `type_text`, `press_key`, and `select_option`. Inspect action receipts for navigation, changed controls, and console errors. |
| Visual and network QA | Use `wait_for` for visible readiness, scroll to the target, then take a `screenshot`. Use `network_start`, `network_read`, and `network_stop` on a task-owned tab when request data is needed. Keep captures scoped to the task. |
| Coordinate operations | Use `batch` for known built-in steps with the same approvals. Use `run_script` only when built-in tools cannot express the authorized check and native policy allows it. Use `fetch_url` for signed-out public HTTP(S) reads. |
| Signed-in work and handoff | Use authorized tabs and the native `login`, `ask_user`, or `hand_to_user` flows when available. Keep credentials and private results out of reports. Verify important edits with specific readback before reporting success or retrying an uncertain write. |
| Other Browsee capabilities | Discover extensions, settings, chats, routines, memory, skills, and document tools when relevant. In a session authorized for Browsee's built-in skills, use `skills_list` and `skill_load` to read the relevant app guidance. Follow the advertised platform, session, and permission requirements. |

For a local smoke test, open a task tab, verify the route and visible feature, exercise the happy path with test data, and capture the resulting state. A new tab can share the existing profile's cookies and storage. When the test requires clean state, use a disposable profile or a configured isolated browser. Report what ran, the result, and any blocker. Keep native approvals in effect for writes and clean up only what the run created.
