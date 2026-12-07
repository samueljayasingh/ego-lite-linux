# ego lite for Linux

An unofficial Linux port of ego lite, the browser where you and your AI agents work in parallel.

Based on [citrolabs/ego-lite](https://github.com/citrolabs/ego-lite) (MIT). This port runs the `ego-browser` CLI against a stock Chromium or Google Chrome instead of the Ego browser, which is not available for Linux.

## Install

```sh
sudo apt install ./ego-browser_0.2.0_all.deb   # needs nodejs >= 22
```

Recommended: `chromium` or `google-chrome-stable`, and one of `xclip`, `xsel`, `wl-clipboard` (for `page.keyboard.paste`).

## Usage

```sh
ego-browser <<'JS'
const task = await taskSpace('demo')
const page = task.page('p1')
await page.goto('https://example.com')
console.log(await page.snapshot())
JS
```

If no browser answers on `EGO_CHROMIUM_URL` (default `http://127.0.0.1:9222`), one is launched with remote debugging enabled.

| Variable | Purpose |
| --- | --- |
| `EGO_CHROMIUM_URL` | DevTools endpoint to attach to |
| `EGO_CHROMIUM_BIN` | Browser binary to launch if none is running |
| `EGO_BROWSER_STATE_DIR` | State directory (default `~/.ego-browser/state`) |

## Use with Claude Code / opencode

The package ships the agent skill. Copy it where your agent looks for skills, then restart the agent:

```sh
# Claude Code
mkdir -p ~/.claude/skills && cp -r /usr/lib/ego-browser/agent-skills/ego-browser ~/.claude/skills/

# opencode
mkdir -p ~/.config/opencode/skills && cp -r /usr/lib/ego-browser/agent-skills/ego-browser ~/.config/opencode/skills/
```

The agent then runs `ego-browser` through the shell, so it needs permission to run shell commands. The skill was written for the Ego browser; features that depend on it may not work on stock Chromium (see Limitations).

## Build

```sh
cd package/ego-browser
npm ci && npm test    # Node >= 22
```

## Limitations

- Task spaces are named records sharing one browser window: no isolation, no user/agent hand-off.
- `snapshot()` is a plain accessibility-tree dump, not Ego's native snapshot.
- Clipboard paste is plain text only.

## License

MIT, see [LICENSE](LICENSE). Not affiliated with CitroLabs.
