import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const [command, ...args] = process.argv.slice(2);
const repo = process.cwd();
const git = (argv) => execFileSync("git.exe", [
  "-c", `safe.directory=${repo.replaceAll("\\", "/")}`, ...argv,
], { stdio: ["ignore", "pipe", "pipe"] });
const hash = (data) => createHash("sha256").update(data).digest("hex");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const splitPaths = (data) => data.toString("utf8").split("\0").filter(Boolean);

async function provision(root, npmModules, cacheDirectory) {
  const require = createRequire(path.join(npmModules, "npm", "package.json"));
  const registry = "https://registry.npmjs.org/";
  const load = (url) => require("cacache").get(path.join(cacheDirectory, "_cacache"), `make-fetch-happen:request-cache:${registry}${url}`);
  // Pinned from the registry metadata verified during the initial offline recovery.
  const packages = [
    ["node", "node-win-x64", "24.23.0", "package/bin/node.exe", "XvtON1naumAOLoJkgvvQoBjdYdnqBMubeP+KxQoSjLH+ax6mDEAbRlx1+Eb4wa3nXiFuO2RZtB8qk2R09AVIpw=="],
    ["pnpm", "pnpm", "11.7.0", "package/bin/pnpm.cjs", "GcyFLBIMcSV2DyRD7mvgyltA+fUFmN4aCaHxd1A+AQ5Xwjx3ZG4B52HeWb+HT7IqM5jDOrlpH8E+uUa28PTWIA=="],
    ["postgresql", "@embedded-postgres/windows-x64", "17.12.0-beta.19", "package/native/bin/postgres.exe", "BAbR0nRsyJZs/4wO7b5fyF3HsrhTevEo74zUr5nmFS+zX1s7MbrIOVSos0fGQoLNmpP1Ljj+Jik0B3JDz6xx9w=="],
  ];
  const archiveRoot = path.join(root, "cache");
  fs.mkdirSync(archiveRoot, { recursive: true });
  for (const [directory, name, version, executable, sha512] of packages) {
    const destination = path.join(root, directory);
    if (fs.existsSync(path.join(destination, executable))) continue;
    if (fs.existsSync(destination)) throw new Error(`Inspect incomplete tool directory ${destination}.`);
    const archiveFile = path.join(archiveRoot, `${directory}-${version}.tgz`);
    const saved = fs.existsSync(archiveFile);
    const tarball = `${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
    const archive = saved ? fs.readFileSync(archiveFile) : (await load(tarball)).data;
    if (sha512 !== createHash("sha512").update(archive).digest("base64")) {
      throw new Error(`Archive integrity mismatch for ${name}@${version}.`);
    }
    if (!saved) fs.writeFileSync(archiveFile, archive, { flag: "wx" });
    const staging = fs.mkdtempSync(path.join(archiveRoot, `${directory}-extract-`));
    execFileSync("tar.exe", ["-xf", archiveFile, "-C", staging], { stdio: "inherit" });
    fs.accessSync(path.join(staging, executable));
    fs.writeFileSync(path.join(staging, "archive-integrity.txt"), `sha512-${sha512}  ${path.basename(archiveFile)}\n`);
    fs.renameSync(staging, destination);
    console.log(`Verified and recovered ${name}@${version}.`);
  }
  const shim = path.join(root, "pnpm", "pnpm.cmd");
  if (!fs.existsSync(shim)) {
    fs.writeFileSync(shim, '@echo off\r\n"%~dp0..\\node\\package\\bin\\node.exe" "%~dp0package\\bin\\pnpm.cjs" %*\r\n', { flag: "wx" });
  }
}

function dependencies() {
  const workspaces = [".", ...["apps", "packages"].flatMap((group) => fs.readdirSync(group, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(group, entry.name, "package.json")))
    .map((entry) => path.join(group, entry.name)))];
  const links = [];
  for (const workspace of workspaces) {
    const manifest = readJson(path.join(workspace, "package.json"));
    const required = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]);
    for (const name of [...required].sort()) {
      const file = path.join(workspace, "node_modules", name, "package.json");
      if (!fs.existsSync(file) || readJson(file).name !== name) throw new Error(`Missing or broken dependency ${workspace}: ${name}.`);
      links.push([workspace, name, fs.realpathSync(file)]);
    }
  }
  console.log(`Dependency links: ${links.length} across ${workspaces.length} manifests, SHA-256 ${hash(JSON.stringify(links))}`);
}

function snapshot(root) {
  const baseline = git(["rev-parse", "HEAD"]).toString().trim();
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"]).toString().trim();
  const entries = [];
  const backup = fs.mkdtempSync(path.join(root, `snapshot-${new Date().toISOString().replace(/[:.]/g, "-")}-`));
  const eligible = (name) => !name.split("/").some((part) => /^(?:\.git|node_modules$|\.next$|dist$)/i.test(part)
    || (/^\.env/i.test(part) && ![".env.example", ".env.migrations.example"].includes(part)))
    && !/\.(?:pem|key|p12|pfx|log)$/i.test(name);
  const save = (layer, name, bytes, mode) => {
    if (!eligible(name)) throw new Error(`Snapshot refused sensitive or generated path ${name}.`);
    if (bytes === null) {
      entries.push({ layer, path: name, deleted: true });
      return;
    }
    const target = path.join(backup, layer, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: "wx" });
    const sha256 = hash(bytes);
    if (hash(fs.readFileSync(target)) !== sha256) throw new Error(`Snapshot read-back mismatch for ${name}.`);
    entries.push({ layer, path: name, sha256, mode });
  };
  const staged = splitPaths(git(["diff", "--cached", "--name-only", "--no-renames", "-z", baseline]));
  for (const name of staged) {
    const item = git(["ls-files", "--stage", "-z", "--", name]).toString();
    if (item && !/^100(?:644|755) [a-f0-9]+ 0\t/.test(item)) throw new Error(`Unsupported index entry for ${name}.`);
    const [mode, blob] = item.split(" ");
    save("index", name, item ? git(["cat-file", "blob", blob]) : null, mode);
  }
  const working = new Set([
    ...splitPaths(git(["diff", "--name-only", "--no-renames", "-z"])),
    ...splitPaths(git(["ls-files", "--others", "--exclude-standard", "-z"])),
  ]);
  for (const name of working) {
    const file = fs.lstatSync(name, { throwIfNoEntry: false });
    if (file && (!file.isFile() || path.relative(repo, fs.realpathSync(name)).startsWith(`..${path.sep}`))) {
      throw new Error(`Snapshot requires an ordinary checkout file at ${name}.`);
    }
    save("working", name, file ? fs.readFileSync(name) : null);
  }
  fs.writeFileSync(path.join(backup, "manifest.json"), JSON.stringify({ branch, baseline, entries }, null, 2) + "\n", { flag: "wx" });
  console.log(`Verified ${entries.length} recovery entries at ${backup}`);
}

function migrations(baseline, output) {
  const revision = git(["rev-parse", "--verify", "--end-of-options", `${baseline}^{commit}`]).toString().trim();
  const folder = "packages/db/migrations";
  const normalize = (bytes) => bytes.toString("utf8").replaceAll("\r\n", "\n");
  const previous = splitPaths(git(["ls-tree", "-r", "--name-only", "-z", revision, "--", folder]));
  const manifest = {};
  for (const stream of ["control", "tenant"]) {
    for (const file of fs.readdirSync(path.join(folder, stream)).filter((name) => name.endsWith(".sql")).sort()) {
      const name = `${folder}/${stream}/${file}`;
      manifest[name] = hash(normalize(fs.readFileSync(name)));
    }
  }
  for (const name of previous.filter((file) => file.endsWith(".sql"))) {
    if (manifest[name] !== hash(normalize(git(["show", `${revision}:${name}`])))) {
      throw new Error(`Existing migration differs from ${baseline}: ${name}.`);
    }
  }
  fs.writeFileSync(output, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Migration integrity: ${Object.keys(manifest).length} SQL files hashed, historical SQL matches ${revision}.`);
}

function copyStoppedCluster(source, target) {
  function check(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const name = path.join(directory, entry.name);
      if (entry.isDirectory()) check(name);
      else if (!entry.isFile()) throw new Error(`Disposable cluster contains a non-regular entry: ${name}.`);
    }
  }
  if (fs.existsSync(path.join(source, "postmaster.pid"))) throw new Error("The primary must be stopped before seeding the standby.");
  check(source);
  fs.cpSync(source, target, { recursive: true, force: false, errorOnExist: true });
}

async function databaseHealth(expectedDirectory, expectedPort, role, requireStreaming) {
  const { Client } = createRequire(path.join(repo, "packages/db/package.json"))("pg");
  const password = fs.readFileSync(process.env.MARKETING_TEST_PASSWORD_FILE, "ascii").trim();
  const client = new Client({ host: "127.0.0.1", port: Number(expectedPort), user: "postgres", database: "postgres",
    password, ssl: false, connectionTimeoutMillis: 1000, query_timeout: 2000 });
  try {
    await client.connect();
    const { rows: [state] } = await client.query(`select current_setting('data_directory') as directory,
      current_setting('listen_addresses') as listen, current_setting('port') as port, pg_is_in_recovery() as recovery`);
    if (path.resolve(state.directory).toLowerCase() !== path.resolve(expectedDirectory).toLowerCase()
      || state.listen !== "127.0.0.1" || state.port !== expectedPort || state.recovery !== (role === "standby")) {
      throw new Error("Unexpected disposable PostgreSQL identity, listener or recovery role.");
    }
    if (requireStreaming === "required") {
      const { rows } = await client.query(role === "standby"
        ? "select 1 from pg_stat_wal_receiver where status = 'streaming' and sender_host = '127.0.0.1' and sender_port = 55481"
        : "select 1 from pg_stat_replication where state = 'streaming' and application_name = 'marketing_dev_standby' and client_addr = '127.0.0.1'");
      if (rows.length !== 1) throw new Error(`PostgreSQL ${role} streaming is pending.`);
    }
  } finally {
    await client.end();
  }
}

try {
  switch (command) {
    case "provision": await provision(...args); break;
    case "dependencies": dependencies(); break;
    case "snapshot": snapshot(...args); break;
    case "migrations": migrations(...args); break;
    case "seed-standby": copyStoppedCluster(...args); break;
    case "database-health": await databaseHealth(...args); break;
    default: throw new Error("Unknown development helper action.");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
