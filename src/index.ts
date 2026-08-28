#!/usr/bin/env node
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as os from "node:os";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";

const MAX_READ_BYTES = 10 * 1024 * 1024;
const MAX_SEARCH_RESULTS = 1000;

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

const rawRoot = process.argv[2];
if (!rawRoot) {
  process.stderr.write("usage: readonly-mcp <allowed-root-directory>\n");
  process.exit(1);
}

const ALLOWED_ROOT = await (async () => {
  const resolved = path.resolve(expandHome(rawRoot));
  let real: string;
  try {
    real = await fs.realpath(resolved);
  } catch {
    process.stderr.write(`error: root directory does not exist: ${resolved}\n`);
    process.exit(1);
  }
  const stat = await fs.stat(real);
  if (!stat.isDirectory()) {
    process.stderr.write(`error: root is not a directory: ${real}\n`);
    process.exit(1);
  }
  return real;
})();

class AccessDeniedError extends Error {}

function isInsideRoot(candidate: string): boolean {
  return candidate === ALLOWED_ROOT || candidate.startsWith(ALLOWED_ROOT + path.sep);
}

async function resolveWithinRoot(input: string): Promise<string> {
  if (typeof input !== "string" || input.length === 0) {
    throw new AccessDeniedError("path must be a non-empty string");
  }
  if (input.includes("\0")) {
    throw new AccessDeniedError("path contains a null byte");
  }

  const expanded = expandHome(input);
  const absolute = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(ALLOWED_ROOT, expanded);

  if (!isInsideRoot(absolute)) {
    throw new AccessDeniedError(
      `access denied: ${absolute} is outside the allowed root ${ALLOWED_ROOT}`,
    );
  }

  const real = await fs.realpath(absolute);
  if (!isInsideRoot(real)) {
    throw new AccessDeniedError(
      `access denied: ${absolute} resolves via symlink to ${real}, outside the allowed root ${ALLOWED_ROOT}`,
    );
  }
  return real;
}

function relativeToRoot(target: string): string {
  const rel = path.relative(ALLOWED_ROOT, target);
  return rel === "" ? "." : rel;
}

function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (const ch of pattern) {
    if (ch === "*") out += "[^/]*";
    else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

function makeMatcher(pattern: string): (name: string) => boolean {
  if (/[*?]/.test(pattern)) {
    const re = globToRegExp(pattern);
    return (name) => re.test(name);
  }
  const needle = pattern.toLowerCase();
  return (name) => name.toLowerCase().includes(needle);
}

async function openReadOnly(target: string): Promise<fs.FileHandle> {
  return fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
}

async function listDirectory(dirPath: string): Promise<string> {
  const target = await resolveWithinRoot(dirPath);
  const stat = await fs.stat(target);
  if (!stat.isDirectory()) {
    throw new Error(`not a directory: ${relativeToRoot(target)}`);
  }
  const entries = await fs.readdir(target, { withFileTypes: true });
  if (entries.length === 0) return `${relativeToRoot(target)} is empty`;

  const lines = entries
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const kind = entry.isDirectory()
        ? "[DIR] "
        : entry.isSymbolicLink()
          ? "[LINK]"
          : entry.isFile()
            ? "[FILE]"
            : "[OTHER]";
      return `${kind} ${entry.name}`;
    });
  return lines.join("\n");
}

async function readFileContents(filePath: string): Promise<string> {
  const target = await resolveWithinRoot(filePath);
  const handle = await openReadOnly(target);
  try {
    const stat = await handle.stat();
    if (stat.isDirectory()) {
      throw new Error(`not a file: ${relativeToRoot(target)}`);
    }
    if (!stat.isFile()) {
      throw new Error(`not a regular file: ${relativeToRoot(target)}`);
    }
    if (stat.size > MAX_READ_BYTES) {
      throw new Error(
        `file is ${stat.size} bytes, exceeding the ${MAX_READ_BYTES} byte read limit: ${relativeToRoot(target)}`,
      );
    }
    const buffer = await handle.readFile();
    return buffer.toString("utf8");
  } finally {
    await handle.close();
  }
}

async function searchFiles(rootPath: string, pattern: string): Promise<string> {
  if (typeof pattern !== "string" || pattern.length === 0) {
    throw new Error("pattern must be a non-empty string");
  }
  const start = await resolveWithinRoot(rootPath);
  const startStat = await fs.stat(start);
  if (!startStat.isDirectory()) {
    throw new Error(`not a directory: ${relativeToRoot(start)}`);
  }

  const matches: string[] = [];
  const matcher = makeMatcher(pattern);
  const queue: string[] = [start];
  let truncated = false;

  while (queue.length > 0 && !truncated) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (matcher(entry.name)) {
        matches.push(relativeToRoot(full));
        if (matches.length >= MAX_SEARCH_RESULTS) {
          truncated = true;
          break;
        }
      }
      if (entry.isDirectory()) queue.push(full);
    }
  }

  if (matches.length === 0) return `no matches for "${pattern}" under ${relativeToRoot(start)}`;
  matches.sort();
  const header = truncated ? `showing first ${MAX_SEARCH_RESULTS} matches (truncated):\n` : "";
  return header + matches.join("\n");
}

async function getFileInfo(targetPath: string): Promise<string> {
  const target = await resolveWithinRoot(targetPath);
  const stat = await fs.stat(target);
  const type = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
  return [
    `path: ${relativeToRoot(target)}`,
    `absolute: ${target}`,
    `type: ${type}`,
    `size: ${stat.size}`,
    `modified: ${stat.mtime.toISOString()}`,
    `created: ${stat.birthtime.toISOString()}`,
    `accessed: ${stat.atime.toISOString()}`,
    `permissions: ${(stat.mode & 0o777).toString(8).padStart(3, "0")}`,
  ].join("\n");
}

const TOOLS: Tool[] = [
  {
    name: "list_directory",
    description:
      "List the entries of a directory inside the allowed root. Each entry is prefixed with [DIR], [FILE], [LINK], or [OTHER].",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory path, absolute or relative to the allowed root.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "read_file",
    description:
      "Read the full UTF-8 contents of a file inside the allowed root. Opened with O_RDONLY; files larger than 10 MB are rejected.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "File path, absolute or relative to the allowed root.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "search_files",
    description:
      "Recursively find entries whose name matches a pattern, starting from a directory inside the allowed root. A pattern containing * or ? is treated as a case-insensitive glob over the entry name; otherwise it is a case-insensitive substring match. Symlinks are not followed.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Directory to search from, absolute or relative to the allowed root.",
        },
        pattern: {
          type: "string",
          description: 'Name pattern, e.g. "*.ts" or "config".',
        },
      },
      required: ["path", "pattern"],
    },
  },
  {
    name: "get_file_info",
    description:
      "Return metadata for a file or directory inside the allowed root: type, size, modified/created/accessed times, and permissions.",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Path to inspect, absolute or relative to the allowed root.",
        },
      },
      required: ["path"],
    },
  },
];

const server = new Server(
  { name: "readonly-mcp", version: "1.0.0" },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
  const { name, arguments: args } = request.params;
  const input = (args ?? {}) as Record<string, unknown>;

  try {
    let text: string;
    switch (name) {
      case "list_directory":
        text = await listDirectory(input.path as string);
        break;
      case "read_file":
        text = await readFileContents(input.path as string);
        break;
      case "search_files":
        text = await searchFiles(input.path as string, input.pattern as string);
        break;
      case "get_file_info":
        text = await getFileInfo(input.path as string);
        break;
      default:
        throw new Error(`unknown tool: ${name}`);
    }
    return { content: [{ type: "text", text }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
process.stderr.write(`readonly-mcp serving ${ALLOWED_ROOT} (read-only) on stdio\n`);
