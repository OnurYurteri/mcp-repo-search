#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { execSync, execFileSync } from "child_process";
import { readdirSync, statSync, readFileSync } from "fs";
import { join, resolve } from "path";
import { homedir } from "os";

// --- Configuration via environment variables ---
const ROOT = resolve(process.env.REPO_SEARCH_ROOT || process.cwd());
const IGNORE_DIRS = (process.env.REPO_SEARCH_IGNORE || "node_modules,.git,target,.svn,dist,build").split(",");
const MAX_DEPTH = parseInt(process.env.REPO_SEARCH_DEPTH || "2", 10);

// Find ripgrep binary
function findRg() {
  const candidates = [
    process.env.REPO_SEARCH_RG,
    "/opt/homebrew/bin/rg",
    "/usr/local/bin/rg",
    "/usr/bin/rg",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      statSync(candidate);
      return candidate;
    } catch {
      // not found
    }
  }

  // Fallback: let the OS find it
  try {
    return execSync("which rg", { encoding: "utf-8" }).trim();
  } catch {
    console.error("ripgrep (rg) not found. Install it: https://github.com/BurntSushi/ripgrep#installation");
    process.exit(1);
  }
}

const RG = findRg();

// Auto-discover repos: any subdirectory under ROOT
function discoverRepos() {
  const repos = {};
  for (const entry of readdirSync(ROOT)) {
    const full = join(ROOT, entry);
    try {
      if (statSync(full).isDirectory() && !entry.startsWith(".")) {
        repos[entry] = full;
      }
    } catch {
      // skip
    }
  }
  return repos;
}

function relativePath(filePath) {
  return filePath.startsWith(ROOT) ? filePath.substring(ROOT.length + 1) : filePath;
}

const server = new McpServer({
  name: "repo-search",
  version: "1.0.0",
});

// Tool 1: Search file contents across repos
server.tool(
  "search_code",
  "Search for a regex pattern in file contents across all repositories under the workspace root. Returns matching lines with file paths and line numbers.",
  {
    pattern: z.string().describe("Regex pattern to search for (ripgrep syntax)"),
    filetype: z
      .string()
      .optional()
      .describe("File type filter: java, ts, js, svelte, css, html, json, xml, sql, py, md"),
    glob: z
      .string()
      .optional()
      .describe("Glob filter for file paths, e.g. '*.controller.ts' or '**/lambda/**'"),
    repos: z
      .array(z.string())
      .optional()
      .describe(
        "Limit search to specific repo folder names. Omit to search all."
      ),
    case_sensitive: z.boolean().optional().default(true).describe("Case sensitive search (default true)"),
    max_results: z.number().optional().default(50).describe("Max results per repo (default 50)"),
  },
  async ({ pattern, filetype, glob, repos, case_sensitive, max_results }) => {
    const allRepos = discoverRepos();
    const targetRepos = repos
      ? Object.entries(allRepos).filter(([k]) => repos.includes(k))
      : Object.entries(allRepos);

    if (targetRepos.length === 0) {
      const available = Object.keys(allRepos).join(", ");
      return { content: [{ type: "text", text: `No matching repos. Available: ${available}` }] };
    }

    let output = "";
    for (const [name, path] of targetRepos) {
      const args = ["-n", "--no-heading", "--color", "never", "-m", String(max_results)];
      if (!case_sensitive) args.push("-i");
      if (filetype) args.push("--type", filetype);
      if (glob) args.push("--glob", glob);
      args.push(pattern, path);

      try {
        const result = execFileSync(RG, args, {
          encoding: "utf-8",
          timeout: 15000,
          maxBuffer: 1024 * 1024,
        }).trim();

        if (result) {
          const lines = result.split("\n").map((line) => relativePath(line));
          output += `=== ${name} (${lines.length} matches) ===\n${lines.join("\n")}\n\n`;
        }
      } catch {
        // no matches or timeout
      }
    }

    return {
      content: [
        {
          type: "text",
          text: output || `No matches for "${pattern}" across ${targetRepos.length} repos.`,
        },
      ],
    };
  }
);

// Tool 2: Find files by name
server.tool(
  "find_files",
  "Find files by name/glob pattern across all repositories under the workspace root.",
  {
    pattern: z.string().describe("Glob pattern for file names, e.g. '*Controller*.java' or '*.svelte'"),
    repos: z.array(z.string()).optional().describe("Limit to specific repo folder names. Omit to search all."),
    max_results: z.number().optional().default(50).describe("Max results per repo (default 50)"),
  },
  async ({ pattern, repos, max_results }) => {
    const allRepos = discoverRepos();
    const targetRepos = repos
      ? Object.entries(allRepos).filter(([k]) => repos.includes(k))
      : Object.entries(allRepos);

    let output = "";
    for (const [name, path] of targetRepos) {
      const args = ["--files", "--glob", pattern, "--color", "never", path];

      try {
        const result = execFileSync(RG, args, {
          encoding: "utf-8",
          timeout: 10000,
          maxBuffer: 1024 * 1024,
        }).trim();

        if (result) {
          const lines = result
            .split("\n")
            .slice(0, max_results)
            .map((line) => relativePath(line));
          output += `=== ${name} (${lines.length} files) ===\n${lines.join("\n")}\n\n`;
        }
      } catch {
        // no matches
      }
    }

    return {
      content: [{ type: "text", text: output || `No files matching "${pattern}".` }],
    };
  }
);

// Tool 3: Read a file (with optional line range)
server.tool(
  "read_file",
  "Read contents of a file. Paths can be relative to the workspace root or absolute.",
  {
    path: z.string().describe("File path, relative to workspace root or absolute"),
    start_line: z.number().optional().describe("Start line (1-based). Omit to read from beginning."),
    end_line: z.number().optional().describe("End line (1-based). Omit to read to end (max 500 lines)."),
  },
  async ({ path, start_line, end_line }) => {
    const fullPath = path.startsWith("/") ? path : join(ROOT, path);
    try {
      const content = readFileSync(fullPath, "utf-8");
      const lines = content.split("\n");
      const start = (start_line || 1) - 1;
      const end = end_line || Math.min(lines.length, start + 500);
      const slice = lines.slice(start, end);
      const numbered = slice.map((line, i) => `${start + i + 1}\t${line}`).join("\n");

      return {
        content: [
          {
            type: "text",
            text: `${relativePath(fullPath)} (lines ${start + 1}-${end} of ${lines.length})\n\n${numbered}`,
          },
        ],
      };
    } catch (e) {
      return { content: [{ type: "text", text: `Error reading ${fullPath}: ${e.message}` }] };
    }
  }
);

// Tool 4: List repos
server.tool(
  "list_repos",
  "List all available repositories and their top-level contents.",
  {},
  async () => {
    const allRepos = discoverRepos();
    let output = `${Object.keys(allRepos).length} repositories under ${ROOT}:\n\n`;

    for (const [name, path] of Object.entries(allRepos)) {
      const entries = readdirSync(path)
        .filter((e) => !e.startsWith("."))
        .slice(0, 15);
      output += `${name}/\n  ${entries.join(", ")}\n\n`;
    }

    return { content: [{ type: "text", text: output }] };
  }
);

// Tool 5: Get project context
server.tool(
  "repo_overview",
  "Get a quick overview of a specific repo: directory structure and key config files.",
  {
    repo: z.string().describe("Repo folder name"),
    depth: z.number().optional().default(MAX_DEPTH).describe("Directory tree depth (default from REPO_SEARCH_DEPTH or 2)"),
  },
  async ({ repo, depth }) => {
    const allRepos = discoverRepos();
    const path = allRepos[repo];
    if (!path) {
      return {
        content: [
          {
            type: "text",
            text: `Repo "${repo}" not found. Available: ${Object.keys(allRepos).join(", ")}`,
          },
        ],
      };
    }

    let output = `=== ${repo} ===\n\n`;

    // Directory tree using ripgrep --files + filtering
    try {
      const ignoreArgs = IGNORE_DIRS.flatMap((d) => ["--glob", `!${d}`]);
      const result = execFileSync(RG, ["--files", "--color", "never", ...ignoreArgs, path], {
        encoding: "utf-8",
        timeout: 10000,
        maxBuffer: 1024 * 1024,
      }).trim();

      if (result) {
        const dirs = new Set();
        for (const line of result.split("\n")) {
          const rel = relativePath(line);
          const parts = rel.split("/");
          // Collect directories up to the requested depth
          for (let i = 1; i <= Math.min(parts.length - 1, depth + 1); i++) {
            dirs.add(parts.slice(0, i).join("/"));
          }
        }
        const sorted = [...dirs].sort();
        output += `Directory structure (depth ${depth}):\n${sorted.slice(0, 80).join("\n")}\n\n`;
      }
    } catch {
      output += "Could not read directory tree.\n\n";
    }

    // Key config files
    const configFiles = [
      "package.json",
      "pom.xml",
      "tsconfig.json",
      "angular.json",
      "rollup.config.js",
      "rollup.config.mjs",
      "webpack.config.js",
      "Cargo.toml",
      "go.mod",
      "requirements.txt",
      "pyproject.toml",
    ];
    for (const cfg of configFiles) {
      const cfgPath = join(path, cfg);
      try {
        const content = readFileSync(cfgPath, "utf-8");
        const lines = content.split("\n").slice(0, 30).join("\n");
        output += `--- ${cfg} (first 30 lines) ---\n${lines}\n\n`;
      } catch {
        // file doesn't exist
      }
    }

    return { content: [{ type: "text", text: output }] };
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
