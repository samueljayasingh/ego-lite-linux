import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/**
 * Stand-in for the native `globalThis.ego` that Ego Lite injects, backed by a
 * stock Chromium/Chrome reached over the DevTools WebSocket. Set
 * EGO_CHROMIUM_URL (default http://127.0.0.1:9222) to attach to a running
 * browser; if nothing answers, one is launched with remote debugging on.
 *
 * ponytail: task spaces are just named records in a JSON file (all tabs share
 * one Chromium window, no isolation/ownership handoff), and snapshot() is a
 * plain accessibility-tree dump. Add real spaces (browser contexts) if needed.
 */

const BROWSERS = [
  "chromium",
  "chromium-browser",
  "google-chrome",
  "google-chrome-stable",
  "chrome",
];

type Space = { id: number; name: string; ownership: "agent" };

export function createChromiumEgo(env = process.env) {
  const base = env.EGO_CHROMIUM_URL || "http://127.0.0.1:9222";
  const stateDir =
    env.EGO_BROWSER_STATE_DIR || join(homedir(), ".ego-browser", "state");
  const spacesFile = join(stateDir, "chromium-spaces.json");

  let ws: WebSocket | undefined;
  let ready: Promise<void> | undefined;
  let nextId = 1_000_000_000; // clear of the runtime's own message ids
  const waiters = new Map<number, (m: any) => void>();
  const outbox: string[] = [];
  let lastActive: string | undefined;
  // Targets the shim itself is attached to; their attach/detach events must not
  // reach the runtime, which would adopt (then lose) the session.
  const muted = new Set<string>();

  const ego: Record<string, any> = {
    onCDPMessage: undefined,
    onSendCDPMessageError: undefined,

    sendCDPMessage(payload: string) {
      payload = adaptForChromium(payload, (reply) => ego.onCDPMessage?.(reply));
      if (!payload) return;
      void connect().catch((error) =>
        ego.onSendCDPMessageError?.(String(error?.message ?? error)),
      );
      if (ws?.readyState === WebSocket.OPEN) ws.send(payload);
      else outbox.push(payload);
    },

    async listTabs() {
      const { targetInfos } = await browser("Target.getTargets");
      const pages = targetInfos.filter((t: any) => t.type === "page");
      return {
        tabs: pages.map((t: any, index: number) => ({
          targetId: t.targetId,
          title: t.title,
          url: t.url,
          index,
          active: t.targetId === (lastActive ?? pages.at(-1)?.targetId),
        })),
      };
    },

    async createTab(url = "about:blank") {
      const { targetId } = await browser("Target.createTarget", { url });
      lastActive = targetId;
      return { targetId };
    },

    async snapshot(options: { maxResultLength?: number } = {}) {
      const { tabs } = await ego.listTabs();
      const tab = tabs.find((t: any) => t.active) ?? tabs[0];
      if (!tab) return { error: "no tab", error_code: "EGO_OPERATION_FAILED" };
      muted.add(tab.targetId);
      const { sessionId } = await browser("Target.attachToTarget", {
        targetId: tab.targetId,
        flatten: true,
      });
      try {
        const { nodes } = await browser(
          "Accessibility.getFullAXTree",
          {},
          sessionId,
        );
        return renderTree(nodes, options.maxResultLength);
      } finally {
        await browser("Target.detachFromTarget", { sessionId }).catch(() => {});
        setTimeout(() => muted.delete(tab.targetId), 200);
      }
    },

    async listProfiles() {
      return {
        profiles: [{ id: "default", name: "Default", isDefault: true }],
      };
    },

    async listTaskSpaces() {
      return { taskSpaces: readSpaces() };
    },
    async createTaskSpace(name: string) {
      const spaces = readSpaces();
      const space: Space = {
        id: Math.max(0, ...spaces.map((s) => s.id)) + 1,
        name,
        ownership: "agent",
      };
      writeSpaces([...spaces, space]);
      return space;
    },
    async claimTaskSpace(id: number) {
      return readSpaces().find((s) => s.id === id);
    },
    async closeTaskSpace() {
      return {};
    },
    async useTaskSpace() {
      return {};
    },
    async completeTaskSpace() {
      return {};
    },
    async handOffTaskSpace() {
      return {};
    },
    async takeOverTaskSpace() {
      return {};
    },
    async setAgentTaskState() {
      return {};
    },
  };

  function readSpaces(): Space[] {
    try {
      return JSON.parse(readFileSync(spacesFile, "utf8"));
    } catch {
      return [];
    }
  }
  function writeSpaces(spaces: Space[]) {
    mkdirSync(dirname(spacesFile), { recursive: true });
    writeFileSync(spacesFile, JSON.stringify(spaces));
  }

  function connect() {
    ready ??= open();
    return ready;
  }

  async function open() {
    const wsUrl = await browserWsUrl();
    const socket = new WebSocket(wsUrl);
    ws = socket;
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = () => reject(new Error(`cannot connect to ${wsUrl}`));
    });
    socket.onmessage = (event) => {
      const data = String(event.data);
      // Replies to our own browser() calls are consumed here; everything else
      // (the runtime's replies and all events) goes to the runtime callback.
      let message: any;
      try {
        message = JSON.parse(data);
      } catch {}
      const waiter =
        message?.id === undefined ? undefined : waiters.get(message.id);
      if (waiter) return waiter(message);
      if (
        /^Target\.(attachedTo|detachedFrom)Target$/.test(message?.method) &&
        muted.has(
          message.params.targetInfo?.targetId ?? message.params.targetId,
        )
      ) {
        return;
      }
      ego.onCDPMessage?.(data);
    };
    socket.onclose = () =>
      ego.onSendCDPMessageError?.("Chromium connection closed");
    for (const payload of outbox.splice(0)) socket.send(payload);
  }

  async function browser(
    method: string,
    params: object = {},
    sessionId?: string,
  ) {
    await connect();
    const id = nextId++;
    const reply = new Promise<any>((resolve) => waiters.set(id, resolve));
    ws!.send(JSON.stringify({ id, method, params, sessionId }));
    const message = await reply;
    waiters.delete(id);
    if (message.error) throw new Error(`${method}: ${message.error.message}`);
    return message.result;
  }

  async function browserWsUrl(): Promise<string> {
    const probe = async () => {
      const res = await fetch(`${base}/json/version`, {
        signal: AbortSignal.timeout(1000),
      });
      return (await res.json()).webSocketDebuggerUrl as string;
    };
    try {
      return await probe();
    } catch {}
    const bin = env.EGO_CHROMIUM_BIN || BROWSERS.find(onPath);
    if (!bin) {
      throw new Error(
        `no Chromium reachable at ${base} and none found on PATH; start one with --remote-debugging-port=9222 or set EGO_CHROMIUM_BIN`,
      );
    }
    const port = new URL(base).port || "9222";
    spawn(
      bin,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${join(homedir(), ".ego-browser", "chromium-profile")}`,
        "--no-first-run",
        "about:blank",
      ],
      { detached: true, stdio: "ignore" },
    ).unref();
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 200));
      try {
        return await probe();
      } catch {}
    }
    throw new Error(`launched ${bin} but ${base} never answered`);
  }

  function onPath(bin: string) {
    return (env.PATH ?? "")
      .split(":")
      .some((dir) => dir && existsSync(join(dir, bin)));
  }

  return ego;
}

/**
 * Ego-only CDP methods are answered locally, and auto-attach is narrowed to
 * iframes: Chromium would otherwise also attach (and pause) the page itself,
 * which the runtime then detaches, losing its session.
 */
function adaptForChromium(payload: string, reply: (m: string) => void) {
  const msg = JSON.parse(payload);
  if (msg.method?.startsWith("egoAutomated.")) {
    reply(JSON.stringify({ id: msg.id, result: {}, sessionId: msg.sessionId }));
    return "";
  }
  if (msg.method === "Target.setAutoAttach") {
    msg.params = {
      autoAttach: true,
      flatten: true,
      waitForDebuggerOnStart: false,
      filter: [{ type: "iframe" }],
    };
    return JSON.stringify(msg);
  }
  return payload;
}

const SKIP_ROLES = new Set(["none", "generic", "InlineTextBox", "LineBreak"]);
const INTERACTIVE = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "checkbox",
  "radio",
  "switch",
  "tab",
  "menuitem",
  "option",
  "slider",
  "spinbutton",
]);

/** Render CDP AX nodes as the indented `root` tree with `[ref=eN]` marks. */
function renderTree(nodes: any[], maxLength = 200_000) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const refs: any[] = [];
  const lines = ["root"];
  const walk = (node: any, depth: number) => {
    const role = node.role?.value ?? "unknown";
    const name = String(node.name?.value ?? "")
      .replace(/\s+/g, " ")
      .trim();
    let childDepth = depth;
    if (
      !node.ignored &&
      !SKIP_ROLES.has(role) &&
      (name || INTERACTIVE.has(role))
    ) {
      let line = `${"  ".repeat(depth)}${role}${name ? ` ${JSON.stringify(name)}` : ""}`;
      if (INTERACTIVE.has(role) && node.backendDOMNodeId !== undefined) {
        const refId = `e${refs.length + 1}`;
        refs.push({ refId, backendNodeId: node.backendDOMNodeId, role, name });
        line += ` [ref=${refId}]`;
      }
      lines.push(line);
      childDepth = depth + 1;
    }
    for (const id of node.childIds ?? []) {
      const child = byId.get(id);
      if (child) walk(child, childDepth);
    }
  };
  if (nodes[0]) walk(nodes[0], 1);
  return { content: lines.join("\n").slice(0, maxLength), refs };
}
