import { Console } from "node:console";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { releaseAllComputeLeases } from "../resources/computeSession.js";

/**
 * Parses a CLI flag supporting both `--flag value` and `--flag=value`.
 * Rejects missing values when the immediately following token is another `--` option
 * (while still allowing `-` as an explicit stdin sentinel for `--file -`).
 */
export function parseCliFlag(argv: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token === flag) {
      const next = argv[i + 1];
      if (next === undefined || (next.startsWith("--") && next.length > 2)) {
        return undefined;
      }
      return next;
    }
    if (token.startsWith(prefix)) {
      const val = token.slice(prefix.length);
      return val.length > 0 ? val : undefined;
    }
  }
  return undefined;
}

export function hasCliFlag(argv: readonly string[], ...flags: string[]): boolean {
  for (const token of argv) {
    if (token === "--") break;
    if (flags.includes(token)) return true;
  }
  return false;
}

export interface StdioMcpServerLike {
  connect(transport: StdioServerTransport): Promise<void>;
  close(): Promise<void>;
}

/**
 * Canonical stdio MCP server runner shared by Gateway, Control Plane, Scoped Worker,
 * and all 4 standalone Domain MCP entrypoints.
 *
 * Guarantees:
 * - Redirects `console` to `stderr` so stdout remains pure JSON-RPC.
 * - Handles `SIGINT`, `SIGTERM`, `transport.onclose`, AND `process.stdin` `end`/`close`
 *   (closing a Windows MCP SDK gap where stdin EOF leaves child servers orphaned).
 * - Guards shutdown idempotently to avoid `server.close()` <-> `transport.onclose` recursion.
 */
export async function runStdioMcpServer(options: {
  server: StdioMcpServerLike;
  onShutdown?: () => Promise<void> | void;
  exitOnShutdown?: boolean;
}): Promise<void> {
  globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr });

  let shuttingDown = false;
  const shutdown = async (exitCode = 0) => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await Promise.all([
        options.server.close().catch(() => {}),
        releaseAllComputeLeases().catch(() => {}),
      ]);
      await options.onShutdown?.();
    } finally {
      if (options.exitOnShutdown !== false) {
        process.exit(exitCode);
      }
    }
  };

  const onSigInt = () => void shutdown(0);
  const onSigTerm = () => void shutdown(0);
  const onStdinEnd = () => void shutdown(0);

  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);
  process.stdin.on("end", onStdinEnd);
  process.stdin.on("close", onStdinEnd);

  const transport = new StdioServerTransport();
  transport.onclose = () => {
    void shutdown(0);
  };
  await options.server.connect(transport);
}
