#!/usr/bin/env node
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const extensionDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(extensionDir, "..");
const runtimeDir = path.join(extensionDir, "runtime");
const skillsOutDir = path.join(extensionDir, "skills");
const defaultsOutDir = path.join(extensionDir, "defaults");

function copyPyFilesOnly(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing source directory: ${srcDir}`);
  }
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (
      entry.name === "__pycache__" ||
      entry.name === "tests" ||
      entry.name === "fixtures"
    ) {
      continue;
    }
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      count += copyPyFilesOnly(srcPath, dstPath);
      continue;
    }
    if (entry.isFile() && entry.name.endsWith(".py")) {
      fs.copyFileSync(srcPath, dstPath);
      count += 1;
    }
  }
  return count;
}

function copyRuntimeExecutors(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing source directory: ${srcDir}`);
  }
  const runtimeFiles = ["invoke_codex.ps1", "invoke_codex.js", "invoke_agy.ps1"];
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const name of runtimeFiles) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(dstDir, name);
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      throw new Error(`Missing runtime executor file: ${srcPath}`);
    }
    fs.copyFileSync(srcPath, dstPath);
    count += 1;
  }
  return count;
}

function copyExplicitFiles(srcDir, dstDir, relPaths) {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`Missing source directory: ${srcDir}`);
  }
  fs.rmSync(dstDir, { recursive: true, force: true });
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const rel of relPaths) {
    const srcPath = path.join(srcDir, ...rel.split("/"));
    const dstPath = path.join(dstDir, ...rel.split("/"));
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      throw new Error(`Missing required asset file: ${srcPath}`);
    }
    fs.mkdirSync(path.dirname(dstPath), { recursive: true });
    fs.copyFileSync(srcPath, dstPath);
    count += 1;
  }
  return count;
}

function readSchemaMetadata(schemaPath) {
  const raw = fs.readFileSync(schemaPath, "utf8");
  const verMatch = raw.match(/^CORE_VERSION\s*=\s*"([^"]+)"/m);
  const schemaMatch = raw.match(/^SCHEMA_VERSION\s*=\s*(\d+)/m);
  if (!verMatch || !schemaMatch) {
    throw new Error(`Failed to parse CORE_VERSION/SCHEMA_VERSION from ${schemaPath}`);
  }
  return {
    coreVersion: verMatch[1].trim(),
    schemaVersion: Number.parseInt(schemaMatch[1], 10),
  };
}

function collectStagedRuntimeFiles(baseDir, relPrefix = "", out = []) {
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const fullPath = path.join(baseDir, entry.name);
    if (entry.isDirectory()) {
      collectStagedRuntimeFiles(fullPath, rel, out);
    } else if (entry.isFile() && rel !== "manifest.json") {
      out.push({ rel, fullPath });
    }
  }
  return out;
}

function writeRuntimeManifest(rtDir, schemaMeta) {
  const stagedFiles = collectStagedRuntimeFiles(rtDir).sort((a, b) =>
    a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0
  );
  const filesMap = {};
  const treeLines = [];
  for (const item of stagedFiles) {
    const raw = fs.readFileSync(item.fullPath);
    const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
    filesMap[item.rel] = {
      sha256,
      size: raw.length,
      size_bytes: raw.length,
    };
    treeLines.push(`${item.rel}:${sha256}\n`);
  }
  const treeSha256 = crypto
    .createHash("sha256")
    .update(treeLines.join(""), "utf8")
    .digest("hex");
  const manifest = {
    manifest_version: 1,
    core_version: schemaMeta.coreVersion,
    schema_version: schemaMeta.schemaVersion,
    file_count: stagedFiles.length,
    tree_sha256: treeSha256,
    files: filesMap,
  };
  const manifestPath = path.join(rtDir, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  return manifest;
}

function main() {
  const hubSrc = path.join(repoRoot, "core", "hub.py");
  const statuslineRelaySrc = path.join(repoRoot, "core", "_statusline_relay.py");
  const pkgSrc = path.join(repoRoot, "core", "lordofagent");
  const hooksSrc = path.join(repoRoot, "hooks");
  const executorsSrc = path.join(repoRoot, "executors");
  const skillsSrc = path.join(repoRoot, "skills");
  const defaultsSrc = path.join(repoRoot, "defaults");
  const licenseSrc = path.join(repoRoot, "LICENSE");
  const licenseDst = path.join(extensionDir, "LICENSE");

  if (!fs.existsSync(hubSrc)) {
    throw new Error(`Missing core hub entrypoint: ${hubSrc}`);
  }
  if (!fs.existsSync(statuslineRelaySrc)) {
    throw new Error(`Missing core statusline relay module: ${statuslineRelaySrc}`);
  }

  fs.rmSync(runtimeDir, { recursive: true, force: true });
  const coreDst = path.join(runtimeDir, "core");
  const pkgDst = path.join(coreDst, "lordofagent");
  const hooksDst = path.join(runtimeDir, "hooks");
  const executorsDst = path.join(runtimeDir, "executors");

  fs.mkdirSync(coreDst, { recursive: true });
  fs.copyFileSync(hubSrc, path.join(coreDst, "hub.py"));
  fs.copyFileSync(statuslineRelaySrc, path.join(coreDst, "_statusline_relay.py"));

  const pkgCount = copyPyFilesOnly(pkgSrc, pkgDst);
  const hooksCount = copyPyFilesOnly(hooksSrc, hooksDst);
  const executorsCount = copyRuntimeExecutors(executorsSrc, executorsDst);
  const totalRuntimeCount = 2 + pkgCount + hooksCount + executorsCount;

  const skillsCount = copyExplicitFiles(skillsSrc, skillsOutDir, [
    "commander/SKILL.md",
    "delegate-to-others/SKILL.md",
    "read-conversation/SKILL.md",
    "roundtable/SKILL.md",
  ]);
  const defaultsCount = copyExplicitFiles(defaultsSrc, defaultsOutDir, [
    "profile.json",
    "roster.json",
    "policy.json",
    "pricing.json",
  ]);

  if (!fs.existsSync(licenseSrc) || !fs.statSync(licenseSrc).isFile()) {
    throw new Error(`Missing required root LICENSE file: ${licenseSrc}`);
  }
  fs.copyFileSync(licenseSrc, licenseDst);

  const schemaMeta = readSchemaMetadata(path.join(pkgSrc, "schema.py"));
  const manifest = writeRuntimeManifest(runtimeDir, schemaMeta);

  const requiredFiles = [
    path.join(coreDst, "hub.py"),
    path.join(coreDst, "_statusline_relay.py"),
    path.join(pkgDst, "__init__.py"),
    path.join(pkgDst, "accounts.py"),
    path.join(pkgDst, "cli.py"),
    path.join(pkgDst, "cleanup.py"),
    path.join(pkgDst, "doctor.py"),
    path.join(pkgDst, "execution.py"),
    path.join(pkgDst, "hooks_manage.py"),
    path.join(pkgDst, "policy.py"),
    path.join(pkgDst, "skills_install.py"),
    path.join(pkgDst, "titles.py"),
    path.join(pkgDst, "terminal_backend.py"),
    path.join(pkgDst, "usage.py"),
    path.join(pkgDst, "platform", "__init__.py"),
    path.join(pkgDst, "platform", "base.py"),
    path.join(pkgDst, "platform", "darwin.py"),
    path.join(pkgDst, "platform", "win32.py"),
    path.join(hooksDst, "_fast_entry.py"),
    path.join(hooksDst, "claude_hook.py"),
    path.join(hooksDst, "codex_hook.py"),
    path.join(hooksDst, "agy_hook.py"),
    path.join(executorsDst, "invoke_codex.ps1"),
    path.join(executorsDst, "invoke_codex.js"),
    path.join(executorsDst, "invoke_agy.ps1"),
    path.join(runtimeDir, "manifest.json"),
    path.join(skillsOutDir, "commander", "SKILL.md"),
    path.join(skillsOutDir, "delegate-to-others", "SKILL.md"),
    path.join(defaultsOutDir, "profile.json"),
    path.join(defaultsOutDir, "roster.json"),
    path.join(defaultsOutDir, "policy.json"),
    path.join(defaultsOutDir, "pricing.json"),
    licenseDst,
  ];
  for (const req of requiredFiles) {
    if (!fs.existsSync(req)) {
      throw new Error(`Staged bundle missing required file: ${req}`);
    }
  }

  console.log(
    `[stageRuntime] Staged ${totalRuntimeCount} runtime files (${executorsCount} executors, manifest file_count=${manifest.file_count}, core_version=${manifest.core_version}), ${skillsCount} skills, ${defaultsCount} defaults into ${extensionDir}`
  );
}

main();
