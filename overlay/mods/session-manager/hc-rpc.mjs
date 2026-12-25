// Fast zero-dependency Herdr Core JSON-RPC 2.0 Unix-socket client with transparent CLI fallback.
// Connects directly to `${XDG_STATE_HOME:-$HOME/.local/state}/herdr-core/${HC_SESSION:-default}/${HC_SESSION:-default}.sock`
// for ~0.2ms local terminal RPCs (vs ~7ms per `hc` subprocess spawn), and falls back cleanly to `execFile(hc)`
// on Windows, when mock binaries are active, for non-RPC subcommands (`hc exec`), or on socket failure.

import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const HC_CALLER_ENV_KEYS = ["HC_TERMINAL_ID", "HC_SCOPE", "HC_TERMINAL_SOCKET"];

export function sanitizeHcEnv(envObj) {
  const out = { ...(envObj || {}) };
  for (const k of HC_CALLER_ENV_KEYS) delete out[k];
  return out;
}

export function buildSafeEnv(homeDir = os.homedir(), baseEnv = process.env) {
  const dirs = process.platform === "win32"
    ? [
      path.join(homeDir, "AppData", "Local", "Programs", "herdr-core"),
      path.join(homeDir, "AppData", "Local", "Programs", "nodejs"),
      path.join(homeDir, ".cargo", "bin"),
      path.join(homeDir, ".local", "bin"),
    ]
    : ["/opt/homebrew/bin", "/usr/local/bin", `${homeDir}/.cargo/bin`, `${homeDir}/.local/bin`, "/usr/bin", "/bin"];
  const extra = dirs.join(path.delimiter);
  const cur = baseEnv?.PATH || baseEnv?.Path || "";
  return sanitizeHcEnv({ ...baseEnv, PATH: cur ? `${cur}${path.delimiter}${extra}` : extra });
}

export function resolveHerdrCoreSocketPath({
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  if (platform === "win32") return "";
  const stateHome = String(env?.XDG_STATE_HOME || "").trim() || path.join(homeDir, ".local", "state");
  const session = String(env?.HC_SESSION || "").trim() || "default";
  const sockPath = path.join(stateHome, "herdr-core", session, `${session}.sock`);
  try {
    return fs.existsSync(sockPath) ? sockPath : "";
  } catch {
    return "";
  }
}

class RpcTransportError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = "RpcTransportError";
    this.isTransport = true;
    if (cause) this.cause = cause;
  }
}

class RpcMethodError extends Error {
  constructor(rpcError) {
    super(String(rpcError?.message || "JSON-RPC error"));
    this.name = "RpcMethodError";
    this.rpcError = rpcError || { message: "JSON-RPC error" };
  }
}

class PersistentJsonRpcSocket {
  constructor(socketPath) {
    this.socketPath = socketPath;
    this.sock = null;
    this.buf = "";
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
  }

  _updateRef() {
    if (!this.sock || this.sock.destroyed) return;
    if (this.pending.size > 0) {
      if (typeof this.sock.ref === "function") this.sock.ref();
    } else if (typeof this.sock.unref === "function") {
      this.sock.unref();
    }
  }

  _failAll(err) {
    const sock = this.sock;
    this.sock = null;
    this.buf = "";
    if (sock && !sock.destroyed) {
      try { sock.destroy(); } catch {}
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(err);
    }
    this.pending.clear();
  }

  _onData(chunk) {
    this.buf += chunk.toString("utf8");
    let nl;
    while ((nl = this.buf.indexOf("\n")) !== -1) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (!msg || typeof msg !== "object" || msg.id === undefined) continue;
      const entry = this.pending.get(msg.id);
      if (!entry) continue;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      this._updateRef();
      if (msg.error) entry.reject(new RpcMethodError(msg.error));
      else entry.resolve(msg.result);
    }
  }

  _ensureSocket() {
    if (this.sock && !this.sock.destroyed && this.sock.writable) return this.sock;
    const sock = net.createConnection(this.socketPath);
    sock.setNoDelay(true);
    sock.on("data", (chunk) => this._onData(chunk));
    sock.on("error", (err) => this._failAll(new RpcTransportError(`socket error: ${err?.message || err}`, err)));
    sock.on("close", () => {
      if (this.sock === sock) {
        this._failAll(new RpcTransportError("socket closed"));
      }
    });
    this.sock = sock;
    this._updateRef();
    return sock;
  }

  call(method, params, timeoutMs = 4500) {
    if (this.closed) return Promise.reject(new RpcTransportError("rpc client closed"));
    return new Promise((resolve, reject) => {
      let sock;
      try {
        sock = this._ensureSocket();
      } catch (err) {
        reject(new RpcTransportError(`socket connect failed: ${err?.message || err}`, err));
        return;
      }
      const id = this.nextId++;
      const ms = Math.max(200, Number(timeoutMs) || 4500);
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        this._updateRef();
        reject(Object.assign(new RpcTransportError(`rpc timeout (${ms}ms) on ${method}`), { timedOut: true }));
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
      this.pending.set(id, { resolve, reject, timer });
      this._updateRef();
      try {
        sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        this._updateRef();
        reject(new RpcTransportError(`socket write failed: ${err?.message || err}`, err));
      }
    });
  }

  close() {
    this.closed = true;
    this._failAll(new RpcTransportError("rpc client closed"));
  }
}

function parseReadArgs(args) {
  // Supports: ["read", addr], ["read", addr, "--lines", N], ["read", addr, "-n", N], ["read", "--lines", N, addr]
  let addr = "";
  let lines = 45;
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i] ?? "");
    if ((a === "--lines" || a === "-n") && i + 1 < args.length) {
      const n = Number(args[++i]);
      if (Number.isFinite(n) && n > 0) lines = Math.floor(n);
    } else if (a.startsWith("--lines=")) {
      const n = Number(a.slice(8));
      if (Number.isFinite(n) && n > 0) lines = Math.floor(n);
    } else if (!a.startsWith("-") && !addr) {
      addr = a;
    } else {
      return null;
    }
  }
  return addr ? { terminal: addr, lines } : null;
}

function parseSendArgs(args) {
  // Supports: ["send", "--force", addr, text] and ["send", addr, text].
  // Any other flags (--wait, --if, --timeout) fall back to CLI.
  let force = false;
  const positional = [];
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i] ?? "");
    if (a === "--force" || a === "-f") {
      force = true;
    } else if (a === "--") {
      for (let j = i + 1; j < args.length; j++) positional.push(String(args[j] ?? ""));
      break;
    } else if (a.startsWith("-")) {
      return null;
    } else {
      positional.push(a);
    }
  }
  if (positional.length !== 2 || !positional[0]) return null;
  return { terminal: positional[0], text: positional[1], force };
}

function parseRpcCommand(args) {
  if (!Array.isArray(args) || args.length < 2) return null;
  const cmd = String(args[0] ?? "");
  if (cmd === "get") {
    if (args.length === 3 && args[2] === "--json" && args[1]) {
      return { method: "terminal.get", params: { terminal: String(args[1]) }, mode: "json" };
    }
    return null;
  }
  if (cmd === "read") {
    const parsed = parseReadArgs(args);
    return parsed ? { method: "terminal.read", params: parsed, mode: "read" } : null;
  }
  if (cmd === "keys") {
    const terminal = String(args[1] ?? "");
    const keys = args.slice(2).map(String).filter(Boolean);
    if (!terminal || !keys.length) return null;
    return { method: "terminal.keys", params: { terminal, keys }, mode: "json" };
  }
  if (cmd === "send") {
    const parsed = parseSendArgs(args);
    return parsed ? { method: "terminal.send", params: parsed, mode: "json" } : null;
  }
  if (cmd === "kill") {
    if (args.length === 2 && args[1] && !String(args[1]).startsWith("-")) {
      return { method: "terminal.kill", params: { terminal: String(args[1]) }, mode: "json" };
    }
    return null;
  }
  if (cmd === "keep") {
    if (args.length === 2 && args[1] && !String(args[1]).startsWith("-")) {
      return { method: "terminal.keep", params: { terminal: String(args[1]), keep: true }, mode: "json" };
    }
    return null;
  }
  if (cmd === "rm") {
    if (args.length === 2 && args[1] && !String(args[1]).startsWith("-")) {
      return { method: "terminal.rm", params: { terminal: String(args[1]) }, mode: "json" };
    }
    return null;
  }
  return null;
}

export function createFastHcRunner({
  hcBin = "hc",
  env = process.env,
  mockBinDir = "",
  homeDir = os.homedir(),
  resolveBinFn = null,
  socketPath = null,
} = {}) {
  const cleanEnv = sanitizeHcEnv(env);
  const bin = resolveBinFn
    ? resolveBinFn(hcBin, mockBinDir)
    : (mockBinDir ? path.join(mockBinDir, hcBin) : hcBin);

  const canUseRpc = !mockBinDir && (Boolean(socketPath) || hcBin === "hc");
  const resolvedSock = canUseRpc
    ? (typeof socketPath === "string" && socketPath ? socketPath : resolveHerdrCoreSocketPath({ homeDir, env: cleanEnv }))
    : "";
  const client = resolvedSock ? new PersistentJsonRpcSocket(resolvedSock) : null;

  const cliExec = async (args, timeoutMs = 4500) => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        encoding: "utf8",
        timeout: Math.max(200, Number(timeoutMs) || 4500),
        env: cleanEnv,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      return { code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
    } catch (e) {
      return {
        code: typeof e?.code === "number" ? e.code : (e?.code === "ENOENT" ? 127 : 1),
        stdout: String(e?.stdout ?? ""),
        stderr: String(e?.stderr ?? e?.message ?? ""),
      };
    }
  };

  const rpcErrStderr = (err) => {
    const payload = {
      error: {
        kind: err?.rpcError?.data?.kind || "rpc_error",
        message: err?.rpcError?.message || err?.message || "rpc error",
        code: err?.rpcError?.code,
      },
    };
    return JSON.stringify(payload);
  };

  const hcExec = async (args, timeoutMs = 4500) => {
    if (client) {
      const spec = parseRpcCommand(args);
      if (spec) {
        // The core answers one connection's requests in turn, and a send can take seconds. One it still holds because
        // the person has unsent text there is typed behind that text later, unless its connection is closed.
        const conn = spec.method === "terminal.send" ? new PersistentJsonRpcSocket(resolvedSock) : client;
        try {
          const result = await conn.call(spec.method, spec.params, timeoutMs);
          if (spec.mode === "read") {
            const text = typeof result === "string" ? result : (typeof result?.text === "string" ? result.text : "");
            return { code: 0, stdout: text, stderr: "" };
          }
          return { code: 0, stdout: result !== undefined ? JSON.stringify(result) : "", stderr: "" };
        } catch (err) {
          if (err instanceof RpcMethodError) {
            return { code: 1, stdout: "", stderr: rpcErrStderr(err) };
          }
          // Typed already, only the answer is late: typing it again would go to whatever runs there by now.
          if (err.timedOut && (spec.method === "terminal.send" || spec.method === "terminal.keys")) return { code: 1, stdout: "", stderr: err.message };
          // Transport/socket failure: transparently fall back to CLI.
        } finally {
          if (conn !== client) conn.close();
        }
      }
    }
    return cliExec(args, timeoutMs);
  };

  const hcGet = async (addr) => {
    const isRem = String(addr ?? "").includes("/");
    const timeoutMs = isRem ? 10000 : 4000;
    if (client) {
      try {
        return await client.call("terminal.get", { terminal: String(addr) }, timeoutMs);
      } catch (err) {
        if (err instanceof RpcMethodError) {
          return err.rpcError?.data?.kind === "not_found" ? { state: "missing" } : null;
        }
        // Transport error: fall through to CLI.
      }
    }
    const r = await cliExec(["get", String(addr), "--json"], timeoutMs);
    if (r.code !== 0) {
      try {
        if (JSON.parse(r.stderr)?.error?.kind === "not_found") return { state: "missing" };
      } catch {}
      return null;
    }
    try {
      return JSON.parse(r.stdout);
    } catch {
      return null;
    }
  };

  const hcRead = async (addr, lines = 45) => {
    const isRem = String(addr ?? "").includes("/");
    const timeoutMs = isRem ? 10000 : 4000;
    const lineCount = Math.max(1, Number(lines) || 45);
    if (client) {
      try {
        const res = await client.call("terminal.read", { terminal: String(addr), lines: lineCount }, timeoutMs);
        return typeof res === "string" ? res : (typeof res?.text === "string" ? res.text : "");
      } catch (err) {
        if (err instanceof RpcMethodError) return "";
        // Transport error: fall through to CLI.
      }
    }
    const r = await cliExec(["read", String(addr), "--lines", String(lineCount)], timeoutMs);
    return r.code === 0 ? r.stdout : "";
  };

  const hcKill = async (addr) => {
    const isRem = String(addr ?? "").includes("/");
    const timeoutMs = isRem ? 10000 : 4500;
    if (client) {
      try {
        const res = await client.call("terminal.kill", { terminal: String(addr) }, timeoutMs);
        return { code: 0, stdout: JSON.stringify(res ?? {}), stderr: "", result: res, viaRpc: true };
      } catch (err) {
        if (err instanceof RpcMethodError) {
          if (err.rpcError?.data?.kind === "not_found" || err.rpcError?.data?.kind === "finished") {
            return { code: 0, stdout: "", stderr: "", alreadyGone: true, viaRpc: true };
          }
          return { code: 1, stdout: "", stderr: rpcErrStderr(err), viaRpc: true };
        }
        // Transport error: fall through to CLI.
      }
    }
    const r = await cliExec(["kill", String(addr)], timeoutMs);
    return { ...r, viaRpc: false };
  };

  const close = () => {
    if (client) client.close();
  };

  return {
    hcExec,
    hcGet,
    hcRead,
    hcKill,
    close,
    get isRpcEnabled() {
      return Boolean(client);
    },
    get socketPath() {
      return resolvedSock;
    },
  };
}
