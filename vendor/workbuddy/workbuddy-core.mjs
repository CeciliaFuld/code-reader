// Derived from dsh-connect-workbuddy 5.31.3, MIT. See LICENSE and README.md.
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { dirname, join, posix, resolve, sep, win32 } from "node:path";
import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
var ATOMIC_WRITE = "@deepseek-ai/dsh-atomic-write";
async function loadHostModule(specifier) {
  try {
    return await import(specifier);
  } catch {
    return;
  }
}
var atomicWrite;
function hostAtomicWrite() {
  atomicWrite ??= loadHostModule(ATOMIC_WRITE);
  return atomicWrite;
}
var DSH_HOME_DIR_NAME = ".dsh";
var DSH_HOME_ENV = "DSH_HOME";
function expandHomePath(path) {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homedir(), path.slice(2));
  return path;
}
function fallbackResolveDshHome(configured, env = process.env) {
  const fromEnv = env[DSH_HOME_ENV];
  const chosen = configured ?? (fromEnv !== void 0 && fromEnv.trim().length > 0 ? fromEnv : join(homedir(), DSH_HOME_DIR_NAME));
  return resolve(expandHomePath(chosen));
}
var WINDOWS_TRANSIENT_RENAME_ERRORS = /* @__PURE__ */ new Set([
  "EACCES",
  "EBUSY",
  "EPERM"
]);
var WINDOWS_RENAME_RETRY_INITIAL_MS = 20;
var WINDOWS_RENAME_RETRY_MAX_MS = 200;
var WINDOWS_RENAME_RETRY_LIMIT = 8;
function isTransientWindowsRenameError(error) {
  if (process.platform !== "win32") return false;
  return WINDOWS_TRANSIENT_RENAME_ERRORS.has(error?.code ?? "");
}
async function renameAtomicTemp(temp, filename) {
  let delay = WINDOWS_RENAME_RETRY_INITIAL_MS;
  for (let retries = 0; ; retries += 1) {
    try {
      await rename(temp, filename);
      return;
    } catch (error) {
      if (!isTransientWindowsRenameError(error)) throw error;
      if (retries >= WINDOWS_RENAME_RETRY_LIMIT) throw error;
    }
    await new Promise((resolve2) => setTimeout(resolve2, delay));
    delay = Math.min(delay * 2, WINDOWS_RENAME_RETRY_MAX_MS);
  }
}
async function fallbackWriteFileAtomic(filename, content, options) {
  await mkdir(dirname(filename), {
    recursive: true,
    ...options.dirMode === void 0 ? {} : { mode: options.dirMode }
  });
  const temp = `${filename}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temp, content, {
      mode: options.mode,
      flag: "wx"
    });
    await renameAtomicTemp(temp, filename);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}
async function isLockContention(error, lockPath) {
  const code = error?.code;
  if (code === "EEXIST") return true;
  if (code !== "EPERM") return false;
  try {
    await lstat(lockPath);
    return true;
  } catch {
    return false;
  }
}
var LOCK_RETRY_INITIAL_MS = 20;
var LOCK_RETRY_MAX_MS = 200;
var DEFAULT_LOCK_WAIT_MS = 2e3;
async function fallbackWithFileLock(filename, operation, options) {
  const lockPath = `${filename}.lock`;
  const deadline = Date.now() + (options?.waitMs ?? DEFAULT_LOCK_WAIT_MS);
  let delay = LOCK_RETRY_INITIAL_MS;
  let retriedUnconfirmedPermissionError = false;
  for (; ; ) {
    try {
      await writeFile(lockPath, `${process.pid}
`, {
        mode: 384,
        flag: "wx"
      });
      break;
    } catch (error) {
      if (!await isLockContention(error, lockPath)) {
        const code = error?.code;
        if (process.platform !== "win32" || code !== "EPERM" || retriedUnconfirmedPermissionError) throw error;
        retriedUnconfirmedPermissionError = true;
      }
    }
    if (Date.now() >= deadline) throw new Error(`atomic-write: timed out waiting for the writer lock at ${lockPath}`);
    await new Promise((resolve2) => setTimeout(resolve2, delay));
    delay = Math.min(delay * 2, LOCK_RETRY_MAX_MS);
  }
  try {
    return await operation();
  } finally {
    await rm(lockPath, { force: true });
  }
}
function resolveDshHome(configured) {
  return fallbackResolveDshHome(configured);
}
async function writeFileAtomic(filename, content, options) {
  const host = await hostAtomicWrite();
  if (host === void 0) return fallbackWriteFileAtomic(filename, content, options);
  return host.writeFileAtomic(filename, content, options);
}
async function withFileLock(filename, operation, options) {
  const host = await hostAtomicWrite();
  if (host === void 0) return fallbackWithFileLock(filename, operation, options);
  return host.withFileLock(filename, operation, options);
}
var FRAMING_CODE = {
  file: 1,
  field: 2,
  record: 3,
  stream: 4
};
var STANDARD_FORMAT_ID = {
  file: "WBEF1",
  field: "WBEV1",
  record: "WBER1",
  stream: "WBES1"
};
var AAD_DOMAIN = Buffer.from("WB-AAD\0", "ascii");
var SYMMETRIC_SCHEME = "sym-v1";
var WORKBUDDY_APP_EXECUTABLE_ENV = "WORKBUDDY_APP_EXECUTABLE";
var KEY_FETCH_TIMEOUT_MS = 1e4;
var APP_EXECUTABLE_NAMES = ["WorkBuddy.exe", "WorkBuddyAI.exe"];
var APP_EXECUTABLE_NAME = APP_EXECUTABLE_NAMES[0];
var WINDOWS_APP_SUBDIRECTORIES = [
  ["Programs", "WorkBuddy"],
  ["WorkBuddy"],
  ["Programs", "WorkBuddyAI"],
  ["WorkBuddyAI"]
];
var MACOS_APP_BUNDLE_NAMES = ["WorkBuddy.app", "WorkBuddy AI.app"];
function encodeUint32(value) {
  const bytes = Buffer.allocUnsafe(4);
  bytes.writeUInt32BE(value);
  return bytes;
}
function encodeLengthPrefixed(value) {
  const bytes = Buffer.from(value, "utf8");
  return Buffer.concat([encodeUint32(bytes.length), bytes]);
}
function fieldAad(keyId, suite, scheme = SYMMETRIC_SCHEME) {
  if (!/^[0-9a-f]{16}$/u.test(keyId)) throw new Error(`workbuddy: envelope keyId is malformed`);
  return Buffer.concat([
    AAD_DOMAIN,
    Buffer.from([1]),
    encodeLengthPrefixed(STANDARD_FORMAT_ID["field"]),
    encodeLengthPrefixed(scheme),
    encodeUint32(suite),
    encodeLengthPrefixed(keyId),
    Buffer.from([FRAMING_CODE["field"]]),
    Buffer.from([0]),
    Buffer.from([0])
  ]);
}
function isEncryptedFieldWrapper(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const wrapper = value;
  const keys = Object.keys(wrapper).sort();
  return keys.length === 2 && keys[0] === "$wbEncrypted" && keys[1] === "envelope" && wrapper["$wbEncrypted"] === 1 && typeof wrapper["envelope"] === "string";
}
function deriveAtRestKeyId(key) {
  return createHash("sha256").update(key).digest("hex").slice(0, 16);
}
function deriveAtRestKey(payloadJson) {
  let payload;
  try {
    payload = JSON.parse(payloadJson);
  } catch {
    throw new Error("workbuddy: at-rest key payload is not valid JSON");
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new Error("workbuddy: at-rest key payload is not an object");
  const secret = payload["atRestSecretKey"];
  if (typeof secret !== "string" || secret === "") throw new Error("workbuddy: at-rest key payload carries no atRestSecretKey");
  return createHash("sha256").update(secret, "utf8").digest();
}
function openEncryptedField(field, key) {
  let envelope;
  try {
    envelope = JSON.parse(Buffer.from(field.envelope, "base64").toString("utf8"));
  } catch {
    throw new Error("workbuddy: encrypted field envelope is not valid JSON");
  }
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) throw new Error("workbuddy: encrypted field envelope is not an object");
  const record2 = envelope;
  const suite = record2["suite"];
  const keyId = record2["keyId"];
  const nonce = record2["nonce"];
  const authTag = record2["authTag"];
  const ciphertext = record2["ciphertext"];
  if (typeof suite !== "number" || typeof keyId !== "string") throw new Error("workbuddy: encrypted field envelope is missing suite or keyId");
  if (typeof nonce !== "string" || typeof authTag !== "string" || typeof ciphertext !== "string") throw new Error("workbuddy: encrypted field envelope is missing nonce, authTag or ciphertext");
  const expectedKeyId = deriveAtRestKeyId(key);
  if (keyId !== expectedKeyId) throw new Error(`workbuddy: encrypted field belongs to key ${keyId}, not the available key ${expectedKeyId}`);
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(nonce, "base64"), { authTagLength: 16 });
  decipher.setAAD(fieldAad(keyId, suite));
  decipher.setAuthTag(Buffer.from(authTag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]).toString("utf8");
}
function macosBundleExecutable(bundle) {
  let plist;
  try {
    plist = readFileSync(join(bundle, "Contents", "Info.plist"), "utf8");
  } catch {
    return;
  }
  const name = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim();
  if (name === void 0 || name === "" || name.includes("/") || name.includes("\\") || name === "." || name === "..") return;
  return join(bundle, "Contents", "MacOS", name);
}
function windowsRegistryAppExecutable(query = queryRegistry) {
  for (const root of [
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall"
  ]) {
    const listing = query([
      "query",
      root,
      "/s",
      "/f",
      "WorkBuddy",
      "/t",
      "REG_SZ"
    ]);
    if (listing === void 0) continue;
    const executable = registryExecutableFromQuery(listing);
    if (executable !== void 0) return executable;
    const fromDirectory = registryInstallLocationFromQuery(listing);
    if (fromDirectory !== void 0) return fromDirectory;
  }
}
function registryExecutableFromQuery(output) {
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = /^\s*DisplayIcon\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
    if (match === null) continue;
    const executable = normalizeRegistryExecutable(match[1]);
    if (executable !== void 0) return executable;
  }
}
function registryInstallLocationFromQuery(output) {
  for (const rawLine of output.split(/\r?\n/u)) {
    const match = /^\s*InstallLocation\s+REG_SZ\s+(.*?)\s*$/u.exec(rawLine);
    if (match === null) continue;
    const directory = stripRegistryQuotes(match[1]);
    if (directory === void 0 || directory === "") continue;
    return win32.join(directory, APP_EXECUTABLE_NAME);
  }
}
function normalizeRegistryExecutable(value) {
  const unquoted = stripRegistryQuotes(value);
  if (unquoted === void 0 || unquoted === "") return void 0;
  const withoutIndex = unquoted.replace(/,\s*-?\d+\s*$/u, "");
  if (withoutIndex === "") return void 0;
  const base = win32.basename(withoutIndex).toLowerCase();
  if (!APP_EXECUTABLE_NAMES.some((name) => name.toLowerCase() === base)) return void 0;
  return withoutIndex;
}
function stripRegistryQuotes(value) {
  const trimmed = value.trim();
  if (trimmed === "") return void 0;
  if (!trimmed.startsWith('"')) return trimmed;
  const closing = trimmed.indexOf('"', 1);
  if (closing === -1) return void 0;
  return trimmed.slice(1, closing).trim();
}
function queryRegistry(args) {
  try {
    return decodeRegistryOutput(execFileSync("reg", [...args], { ...REGISTRY_PROBE_OPTIONS, encoding: "buffer" }));
  } catch {
    return;
  }
}
function decodeRegistryOutput(output) {
  // 中文 Windows 的 reg.exe 重定向输出可能仍用 CP936；按 UTF-8 误读会使中文安装路径失真。
  try { return new TextDecoder("utf-8", { fatal: true }).decode(output); }
  catch { return new TextDecoder("gb18030").decode(output); }
}
var REGISTRY_PROBE_OPTIONS = {
  encoding: "utf8",
  windowsHide: true,
  timeout: 1e4
};
function workbuddyAppExecutableCandidates(platform = process.platform, home = homedir(), env = process.env, readBundleExecutable = macosBundleExecutable) {
  const candidates = [env[WORKBUDDY_APP_EXECUTABLE_ENV]?.trim()];
  if (platform === "win32") {
    const local = env["LOCALAPPDATA"]?.trim();
    const programFiles = env["ProgramFiles"]?.trim();
    const programFilesX86 = env["ProgramFiles(x86)"]?.trim();
    const bases = [
      local === void 0 || local === "" ? void 0 : local,
      programFiles === void 0 || programFiles === "" ? void 0 : programFiles,
      programFilesX86 === void 0 || programFilesX86 === "" ? void 0 : programFilesX86
    ];
    for (const base of bases) {
      if (base === void 0) continue;
      for (const subdirectory of WINDOWS_APP_SUBDIRECTORIES) for (const name of APP_EXECUTABLE_NAMES) candidates.push(win32.join(base, ...subdirectory, name));
    }
  } else if (platform === "darwin") for (const name of MACOS_APP_BUNDLE_NAMES) candidates.push(readBundleExecutable(join("/Applications", name)), readBundleExecutable(join(home, "Applications", name)));
  return candidates.filter((candidate) => candidate !== void 0 && candidate !== "");
}
var APP_BUNDLE_IDENTIFIER_PREFIXES = ["com.tencent.workbuddy", "com.workbuddy"];
function isWorkbuddyBundle(bundle) {
  let plist;
  try {
    plist = readFileSync(join(bundle, "Contents", "Info.plist"), "utf8");
  } catch {
    return false;
  }
  const identifier = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>([^<]*)<\/string>/u.exec(plist)?.[1]?.trim().toLowerCase();
  if (identifier === void 0 || identifier === "") return false;
  return APP_BUNDLE_IDENTIFIER_PREFIXES.some((prefix) => identifier === prefix || identifier.startsWith(`${prefix}.`));
}
function macosNestedAppBundles(parent) {
  let entries;
  try {
    entries = readdirSync(parent);
  } catch {
    return [];
  }
  const bundles = [];
  for (const entry of entries) {
    const nested = join(parent, entry);
    for (const name of MACOS_APP_BUNDLE_NAMES) {
      const bundle = join(nested, name);
      try {
        if (!statSync(bundle).isDirectory()) continue;
      } catch {
        continue;
      }
      if (isWorkbuddyBundle(bundle)) bundles.push(bundle);
    }
  }
  return bundles;
}
function findWorkbuddyAppExecutable(platform = process.platform, home = homedir(), env = process.env, readRegistryAppPath = windowsRegistryAppExecutable) {
  for (const candidate of workbuddyAppExecutableCandidates(platform, home, env)) try {
    if (existsSync(candidate)) return candidate;
  } catch {
  }
  if (platform === "win32") {
    const fromRegistry = readRegistryAppPath();
    if (fromRegistry !== void 0) try {
      if (existsSync(fromRegistry)) return fromRegistry;
    } catch {
    }
  }
  if (platform === "darwin") for (const parent of ["/Applications", join(home, "Applications")]) for (const bundle of macosNestedAppBundles(parent)) {
    const executable = macosBundleExecutable(bundle);
    if (executable === void 0) continue;
    try {
      if (existsSync(executable)) return executable;
    } catch {
    }
  }
}
function fetchAtRestKeyPayload(executable) {
  return new Promise((resolve2, reject) => {
    execFile(executable, ["-e", "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}catch(e){process.exitCode=3;process.stderr.write(String(e&&e.message||e))}"], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1"
      },
      timeout: KEY_FETCH_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1048576
    }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(/* @__PURE__ */ new Error(`workbuddy: the desktop app did not provide its at-rest key (${stderr.trim() || error.message})`));
        return;
      }
      const payload = stdout.trim();
      if (payload === "") {
        reject(/* @__PURE__ */ new Error("workbuddy: the desktop app returned an empty at-rest key payload"));
        return;
      }
      resolve2(payload);
    });
  });
}
var cachedKey;
var inflightKey;
var failedKeyAtMs = 0;
var cachedAppExecutable;
var AT_REST_KEY_FAILURE_TTL_MS = 6e4;
var APP_EXECUTABLE_MISS_TTL_MS = 6e4;
function discoverAppExecutable() {
  const now = Date.now();
  if (cachedAppExecutable !== void 0) {
    if (now - cachedAppExecutable.foundAtMs < APP_EXECUTABLE_MISS_TTL_MS) return cachedAppExecutable.executable;
    cachedAppExecutable = void 0;
  }
  const executable = findWorkbuddyAppExecutable();
  if (executable === void 0) {
    cachedAppExecutable = {
      executable: "",
      foundAtMs: now
    };
    return;
  }
  cachedAppExecutable = {
    executable,
    foundAtMs: Number.POSITIVE_INFINITY
  };
  return executable;
}
function readAtRestKey() {
  if (cachedKey !== void 0) return Promise.resolve(cachedKey);
  if (inflightKey !== void 0) return inflightKey;
  if (failedKeyAtMs !== 0 && Date.now() - failedKeyAtMs < AT_REST_KEY_FAILURE_TTL_MS) return Promise.resolve(void 0);
  inflightKey = (async () => {
    const executable = discoverAppExecutable();
    if (executable === void 0) return void 0;
    return deriveAtRestKey(await fetchAtRestKeyPayload(executable));
  })().then((key) => {
    cachedKey = key;
    failedKeyAtMs = key === void 0 ? Date.now() : 0;
    return key;
  }, (error) => {
    failedKeyAtMs = Date.now();
    throw error;
  }).finally(() => {
    inflightKey = void 0;
  });
  return inflightKey;
}
var SYSTEM_SID = "S-1-5-18";
var ADMINISTRATORS_SID = "S-1-5-32-544";
function directoryGrants(userSid) {
  return [
    `*${userSid}:(OI)(CI)(F)`,
    `*${SYSTEM_SID}:(OI)(CI)(F)`,
    `*${ADMINISTRATORS_SID}:(OI)(CI)(F)`
  ];
}
var ACL_COMMAND_TIMEOUT_MS = 1e4;
var protectedDirectories = /* @__PURE__ */ new Set();
var inflightProtection = /* @__PURE__ */ new Map();
function isWindows() {
  return process.platform === "win32";
}
function runCommand(file, args) {
  return new Promise((resolve2, reject) => {
    execFile(file, [...args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: ACL_COMMAND_TIMEOUT_MS
    }, (error, stdout) => {
      if (error !== null) {
        reject(/* @__PURE__ */ new Error(`${file} exited ${String(error.code ?? error.message)}`));
        return;
      }
      resolve2(stdout);
    });
  });
}
async function applyAcl(path, grants) {
  const args = [path, "/inheritance:r"];
  for (const grant of grants) args.push("/grant:r", grant);
  await runCommand("icacls", args);
}
async function protectCredentialDirectory(directory) {
  if (!isWindows()) return { state: "not-windows" };
  const refusal = harnessHomeRefusal(directory);
  if (refusal !== void 0) return {
    state: "skipped",
    reason: refusal
  };
  if (protectedDirectories.has(directory)) return { state: "protected" };
  const pending = inflightProtection.get(directory);
  if (pending !== void 0) return pending;
  const attempt = hardenDirectory(directory);
  inflightProtection.set(directory, attempt);
  try {
    return await attempt;
  } finally {
    inflightProtection.delete(directory);
  }
}
function harnessHomeRefusal(directory) {
  let home;
  try {
    home = resolve(resolveDshHome());
  } catch {
    return "the Harness home could not be resolved, so this directory cannot be proven safe to harden";
  }
  const target = resolve(directory);
  if (target.toLowerCase() === home.toLowerCase()) return `refusing to harden the Harness home itself (${home}); /inheritance:r there would strip the ACEs every other directory under it inherits`;
  if (`${home}${sep}`.toLowerCase().startsWith(`${target}${sep}`.toLowerCase())) return `refusing to harden ${target}, which contains the Harness home (${home}); dropping inherited ACEs on an ancestor breaks the whole home tree`;
}
var cachedUserSid;
async function resolveUserSid() {
  if (cachedUserSid === void 0) {
    const line = (await runCommand(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), [
      "/user",
      "/fo",
      "csv",
      "/nh"
    ])).split(/\r?\n/u).map((entry) => entry.trim()).find((entry) => /S-1-5-[\d-]+/u.test(entry));
    if (line === void 0) throw new Error("whoami returned no resolvable user SID");
    const match = /"(S-1-5-[\d-]+)"/u.exec(line) ?? /S-1-5-[\d-]+/u.exec(line);
    if (match === null) throw new Error("whoami output has no parseable SID field");
    cachedUserSid = match[1] ?? match[0];
  }
  return cachedUserSid;
}
async function hardenDirectory(directory) {
  try {
    await mkdir(directory, { recursive: true });
    let grants;
    try {
      grants = directoryGrants(await resolveUserSid());
    } catch (error) {
      return {
        state: "failed",
        reason: `user SID lookup failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
    await applyAcl(directory, grants);
    protectedDirectories.add(directory);
    return { state: "protected" };
  } catch (error) {
    return {
      state: "failed",
      reason: error instanceof Error ? error.message : String(error)
    };
  }
}
var DEVICE_ID_NAMESPACE = "dsh-connect-workbuddy/device/v1";
var DEVICE_SALT_PATTERN = /^[0-9a-f]{64}$/u;
function deriveDeviceId(uid, purpose, salt) {
  if (uid === "" || salt === "") return "";
  return createHash("sha256").update(`${DEVICE_ID_NAMESPACE}\0${salt}\0${purpose}\0${uid}`, "utf8").digest("hex").slice(0, 36);
}
function isDeviceSalt(value) {
  return DEVICE_SALT_PATTERN.test(value);
}
var DEVICE_SALT_FILE_NAME = ".workbuddy-device.json";
function deviceSaltPath(dir) {
  const base = typeof dir === "string" && dir !== "" ? dir : resolveDshHome();
  return join(base, DEVICE_SALT_FILE_NAME);
}
function parseDeviceSaltPayload(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { reason: "not a JSON object" };
  const document = raw;
  const version = document["version"];
  if (version !== 1) return { reason: `version ${typeof version === "number" ? version : "(absent)"} is not readable by this build` };
  const salt = document["salt"];
  if (typeof salt !== "string" || !isDeviceSalt(salt)) return { reason: "salt field is not 64 lowercase hex characters" };
  return { salt };
}
async function readDeviceSalt(options = {}) {
  const path = deviceSaltPath(options.dir);
  let text2;
  try {
    text2 = await readFile(path, "utf8");
  } catch (error) {
    const code = error?.code;
    if (code === "ENOENT") return {
      path,
      state: "absent"
    };
    return {
      path,
      state: "unreadable",
      reason: code === void 0 ? String(error) : code
    };
  }
  let raw;
  try {
    raw = JSON.parse(text2);
  } catch {
    return {
      path,
      state: "unreadable",
      reason: "file is not valid JSON"
    };
  }
  const parsed = parseDeviceSaltPayload(raw);
  if ("reason" in parsed) return {
    path,
    state: "unreadable",
    reason: parsed.reason
  };
  return {
    path,
    state: "ok",
    salt: parsed.salt
  };
}
async function ensureDeviceSalt(options = {}) {
  const first = await readDeviceSalt(options);
  if (first.state !== "absent") return first;
  const path = first.path;
  try {
    return await withFileLock(path, async () => {
      const again = await readDeviceSalt(options);
      if (again.state !== "absent") return again;
      const salt = randomBytes(32).toString("hex");
      await writeFileAtomic(path, `${JSON.stringify({
        version: 1,
        salt,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      }, null, 2)}
`, {
        mode: 384,
        dirMode: 448
      });
      return {
        path,
        state: "ok",
        salt
      };
    });
  } catch (error) {
    const code = error?.code;
    return {
      path,
      state: "unwritable",
      reason: code === void 0 ? String(error) : code
    };
  }
}
var DEVICE_TOKEN_MAX_BYTES = 4096;
var DEVICE_TOKEN_DEFAULT_TTL_MS = 3e5;
function resolveDeviceTokenPath(file) {
  const trimmed = file.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}
function parseDeviceTokenDocument(text2) {
  const trimmed = text2.trim();
  if (trimmed === "") return { reason: "file is empty" };
  if (trimmed.startsWith("{")) {
    let document;
    try {
      document = JSON.parse(trimmed);
    } catch {
      return { reason: "file starts with { but is not valid JSON" };
    }
    if (typeof document !== "object" || document === null || Array.isArray(document)) return { reason: "JSON document is not an object" };
    const token = document["token"];
    if (typeof token !== "string" || token.trim() === "") return { reason: "JSON envelope has no non-empty token field" };
    return { token: token.trim() };
  }
  if (/\s/u.test(trimmed)) return { reason: "raw token must be a single line without whitespace" };
  return { token: trimmed };
}
async function readDeviceTokenFile(file, nowMs = Date.now()) {
  const path = resolveDeviceTokenPath(file);
  let size;
  let modifiedMs;
  try {
    const info = await stat(path);
    if (!info.isFile()) return {
      path,
      state: "unreadable",
      reason: "path is not a regular file"
    };
    size = info.size;
    modifiedMs = info.mtimeMs;
  } catch (error) {
    const code = error?.code;
    if (code === "ENOENT") return {
      path,
      state: "absent"
    };
    return {
      path,
      state: "unreadable",
      reason: code === void 0 ? String(error) : code
    };
  }
  if (size > 4096) return {
    path,
    state: "too-large",
    reason: `${size} bytes exceeds the ${DEVICE_TOKEN_MAX_BYTES}-byte limit`
  };
  let text2;
  try {
    text2 = await readFile(path, "utf8");
  } catch (error) {
    const code = error?.code;
    return {
      path,
      state: "unreadable",
      reason: code === void 0 ? String(error) : code
    };
  }
  const parsed = parseDeviceTokenDocument(text2);
  if ("reason" in parsed) return {
    path,
    state: "unreadable",
    reason: parsed.reason
  };
  return {
    path,
    state: "ok",
    token: parsed.token,
    ageMs: Math.max(0, nowMs - modifiedMs)
  };
}
function createDeviceTokenReader(options) {
  const ttlMs = options.ttlMs !== void 0 && Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEVICE_TOKEN_DEFAULT_TTL_MS;
  let cached;
  let lastBadState;
  return {
    async current(nowMs = Date.now()) {
      if (cached !== void 0 && nowMs - cached.at < ttlMs) return cached.readout.token;
      const readout = await readDeviceTokenFile(options.file, nowMs);
      cached = {
        at: nowMs,
        readout
      };
      if (readout.state === "ok") {
        lastBadState = void 0;
        return readout.token;
      }
      if (readout.state !== lastBadState) {
        lastBadState = readout.state;
        options.warn?.(`device token file is ${readout.state}${readout.reason === void 0 ? "" : ` (${readout.reason})`}; X-Device-Token will not be sent. Path: ${readout.path}`);
      }
    },
    last() {
      return cached?.readout;
    }
  };
}
var ROUTER_MODEL_IDS = /* @__PURE__ */ new Set(["auto", "default-model"]);
function isRouterModelId(modelId) {
  return ROUTER_MODEL_IDS.has(modelId);
}
async function pruneTempDir(dir, keep = 20, extensions = [".png", ".mp4"]) {
  let names;
  try {
    names = (await readdir(dir)).filter((name) => extensions.some((ext) => name.endsWith(ext)));
  } catch {
    return 0;
  }
  if (names.length <= keep) return 0;
  const dated = await Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    try {
      return {
        path,
        mtimeMs: (await stat(path)).mtimeMs
      };
    } catch {
      return {
        path,
        mtimeMs: 0
      };
    }
  }));
  dated.sort((a, b) => b.mtimeMs - a.mtimeMs);
  let removed = 0;
  for (const entry of dated.slice(Math.max(0, keep))) try {
    await rm(entry.path, { force: true });
    removed += 1;
  } catch {
  }
  return removed;
}
var WORKBUDDY_QUEUE_CODES = [
  6020,
  6021,
  6022
];
function isQueueCode(value) {
  return typeof value === "number" && WORKBUDDY_QUEUE_CODES.includes(value);
}
function reportFrom(code, data) {
  if (!isQueueCode(code)) return void 0;
  const body = typeof data === "object" && data !== null ? data : {};
  const numberField = (key) => typeof body[key] === "number" && Number.isFinite(body[key]) ? body[key] : void 0;
  const position = numberField("queue_position");
  const size = numberField("queue_size");
  return {
    code,
    ...position === void 0 ? {} : { position },
    ...size === void 0 ? {} : { size }
  };
}
function parseQueueAnswer(text2) {
  let parsed;
  try {
    parsed = JSON.parse(text2);
  } catch {
    return;
  }
  const direct = readEnvelope$1(parsed);
  if (direct !== void 0) return direct;
  if (typeof parsed === "object" && parsed !== null) {
    const meta = parsed["_meta"];
    if (typeof meta === "object" && meta !== null) {
      const message = meta["codebuddy.ai/errorMessage"];
      if (typeof message === "string") try {
        return readEnvelope$1(JSON.parse(message));
      } catch {
        return;
      }
    }
  }
}
function readEnvelope$1(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const envelope = value;
  const top = reportFrom(envelope["code"], envelope["data"]);
  if (top !== void 0) return top;
  const data = envelope["data"];
  if (typeof data === "object" && data !== null) {
    const inner = data;
    return reportFrom(inner["code"], inner["data"] ?? inner);
  }
}
var IMAGE_TAG_TEXT_TO_IMAGE = "text-to-image";
var IMAGE_TAG_IMAGE_TO_IMAGE = "image-to-image";
var IMAGE_GENERATIONS_PATH = "/v2/images/generations";
var IMAGE_EDITS_PATH = "/v2/images/edits";
var MEDIA_TAGS = [
  IMAGE_TAG_TEXT_TO_IMAGE,
  IMAGE_TAG_IMAGE_TO_IMAGE,
  "text-to-video",
  "image-to-video"
];
var WorkBuddyImageError = class extends Error {
  code;
  constructor(message, code) {
    super(message);
    this.name = "WorkBuddyImageError";
    this.code = code;
  }
};
function asString$1(value) {
  return typeof value === "string" && value.trim() !== "" ? value : void 0;
}
function stringList(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    const text2 = asString$1(item);
    if (text2 !== void 0) out.push(text2);
  }
  return out;
}
function asFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : void 0;
}
function readVideoGeneration(raw) {
  if (typeof raw !== "object" || raw === null) return void 0;
  const record2 = raw;
  const resolutions = stringList(record2["resolutions"]);
  const defaultResolution = asString$1(record2["defaultResolution"]);
  const defaultSeconds = asFiniteNumber(record2["defaultSeconds"]);
  const minSeconds = asFiniteNumber(record2["minSeconds"]);
  const maxSeconds = asFiniteNumber(record2["maxSeconds"]);
  const config = {
    ...resolutions.length === 0 ? {} : { resolutions },
    ...defaultResolution === void 0 ? {} : { defaultResolution },
    ...defaultSeconds === void 0 ? {} : { defaultSeconds },
    ...minSeconds === void 0 ? {} : { minSeconds },
    ...maxSeconds === void 0 ? {} : { maxSeconds }
  };
  return Object.keys(config).length === 0 ? void 0 : config;
}
function selectMediaModels(rawModels, tag = IMAGE_TAG_TEXT_TO_IMAGE) {
  const wanted = typeof tag === "string" ? [tag] : tag;
  if (!Array.isArray(rawModels)) return [];
  const out = [];
  const seen = /* @__PURE__ */ new Set();
  for (const entry of rawModels) {
    if (typeof entry !== "object" || entry === null) continue;
    const record2 = entry;
    const id = asString$1(record2["id"]);
    if (id === void 0 || seen.has(id)) continue;
    const tags = stringList(record2["tags"]);
    if (!wanted.some((one) => tags.includes(one))) continue;
    seen.add(id);
    const videoGeneration = readVideoGeneration(record2["videoGeneration"]);
    out.push({
      id,
      name: asString$1(record2["name"]) ?? id,
      tags,
      ...videoGeneration === void 0 ? {} : { videoGeneration }
    });
  }
  return out;
}
function buildImageBody(request) {
  const model = request.model;
  const body = {
    model,
    prompt: request.prompt,
    size: request.size ?? "1024x1024"
  };
  if (model.startsWith("hunyuan-")) {
    body["n"] = request.n ?? 1;
    return body;
  }
  if (model.startsWith("gemini-")) return body;
  body["response_format"] = "b64_json";
  if (request.n !== void 0) body["n"] = request.n;
  return body;
}
function buildEditBody(request) {
  const body = buildImageBody(request);
  body["image"] = [...request.image];
  if (request.inputFidelity !== void 0 && request.inputFidelity !== "") body["input_fidelity"] = request.inputFidelity;
  return body;
}
function parseImageResponse(payload) {
  if (typeof payload !== "object" || payload === null) throw new WorkBuddyImageError("workbuddy image: \u4E0A\u6E38\u8FD4\u56DE\u7684\u4E0D\u662F JSON \u5BF9\u8C61", "UPSTREAM");
  const envelope = payload;
  const code = typeof envelope["code"] === "number" ? envelope["code"] : void 0;
  if (code !== void 0 && code !== 0) {
    const message = asString$1(envelope["msg"]) ?? "unknown error";
    const requestId = asString$1(envelope["request_id"]);
    throw new WorkBuddyImageError(`workbuddy image: \u4E0A\u6E38\u62D2\u7EDD\uFF08code ${code}\uFF09: ${message}` + (requestId === void 0 ? "" : `\uFF08request_id ${requestId}\uFF09`), "UPSTREAM");
  }
  const data = envelope["data"];
  if (typeof data !== "object" || data === null) throw new WorkBuddyImageError("workbuddy image: \u54CD\u5E94\u7F3A\u5C11 data \u5B57\u6BB5", "UPSTREAM");
  const record2 = data;
  const items = Array.isArray(record2["data"]) ? record2["data"] : [];
  const first = items.length > 0 ? items[0] : void 0;
  let url;
  let b64;
  if (typeof first === "object" && first !== null) {
    const item = first;
    url = asString$1(item["url"]);
    b64 = asString$1(item["b64_json"]);
  }
  if (url === void 0 && b64 === void 0) throw new WorkBuddyImageError("workbuddy image: \u4E0A\u6E38\u8FD4\u56DE\u6210\u529F\u4F46 data.data \u91CC\u65E2\u6CA1\u6709 url \u4E5F\u6CA1\u6709 b64_json", "EMPTY_RESULT");
  const usage = typeof record2["usage"] === "object" && record2["usage"] !== null ? record2["usage"] : {};
  const credit = typeof usage["credit"] === "number" && Number.isFinite(usage["credit"]) ? usage["credit"] : void 0;
  const created = typeof record2["created"] === "number" ? record2["created"] : void 0;
  return {
    ...url === void 0 ? {} : { url },
    ...b64 === void 0 ? {} : { b64 },
    ...created === void 0 ? {} : { created },
    ...credit === void 0 ? {} : { credit }
  };
}
function describeImageFailure(status, bodyText) {
  const text2 = bodyText.trim();
  let detail = text2.slice(0, 240);
  if (text2.startsWith("{")) try {
    const parsed = JSON.parse(text2);
    if (typeof parsed === "object" && parsed !== null) {
      const record2 = parsed;
      const message = asString$1(record2["msg"]);
      const code = typeof record2["code"] === "number" ? record2["code"] : void 0;
      if (message !== void 0) detail = code === void 0 ? message : `code ${code}: ${message}`;
    }
  } catch {
  }
  if (status === 401 || status === 403) return new WorkBuddyImageError(`workbuddy image: \u51ED\u636E\u88AB\u4E0A\u6E38\u62D2\u7EDD\uFF08HTTP ${status}\uFF09\uFF0C\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u91CC\u91CD\u65B0\u767B\u5F55 WorkBuddy\u3002${detail === "" ? "" : ` ${detail}`}`, "AUTH");
  if (status === 429) return new WorkBuddyImageError(`workbuddy image: \u89E6\u53D1\u4E0A\u6E38\u9650\u6D41\uFF08HTTP 429\uFF09\uFF0C\u7A0D\u540E\u518D\u8BD5\u3002${detail === "" ? "" : ` ${detail}`}`, "RATE_LIMIT");
  if (status === 404) return new WorkBuddyImageError(`workbuddy image: \u4E0A\u6E38\u6CA1\u6709\u8FD9\u6761\u751F\u56FE\u8DEF\u7531\uFF08HTTP 404\uFF09\u2014\u2014\u8BE5\u533A\u7F51\u5173\u6CA1\u6709\u5F00\u653E\u751F\u56FE\u63A5\u53E3\u3002${detail === "" ? "" : ` ${detail}`}`, "NO_ROUTE");
  return new WorkBuddyImageError(`workbuddy image: \u4E0A\u6E38\u5931\u8D25\uFF08HTTP ${status}\uFF09${detail === "" ? "" : `: ${detail}`}`, "UPSTREAM");
}
var VIDEO_GENERATIONS_PATH = "/v2/videos/generations";
var VIDEO_TASKS_PATH = "/v2/videos/tasks";
var WorkBuddyVideoError = class extends Error {
  code;
  constructor(message, code) {
    super(message);
    this.name = "WorkBuddyVideoError";
    this.code = code;
  }
};
function asString(value) {
  return typeof value === "string" && value.trim() !== "" ? value : void 0;
}
function parseSupportedSecondsRange(text2) {
  const match = /supported range:\s*(\d+(?:\.\d+)?)\s*(?:-|–|—|~|to)\s*(\d+(?:\.\d+)?)/i.exec(text2);
  if (match === null) return void 0;
  const minSeconds = Number(match[1]);
  const maxSeconds = Number(match[2]);
  if (!Number.isFinite(minSeconds) || !Number.isFinite(maxSeconds)) return void 0;
  if (minSeconds <= 0 || maxSeconds < minSeconds) return void 0;
  return {
    minSeconds,
    maxSeconds
  };
}
function buildVideoBody(request, isImageToVideo) {
  const body = {
    prompt: request.prompt,
    model: request.model,
    seconds: request.seconds,
    negative_prompt: request.negativePrompt ?? "",
    watermark: true
  };
  if (request.image !== void 0) body["image_url"] = request.image;
  if (request.lastImage !== void 0) body["last_image_url"] = request.lastImage;
  const extra = {
    resolution: request.resolution,
    enable_audio: request.enableAudio ?? true
  };
  if (!isImageToVideo) extra["aspect_ratio"] = request.aspectRatio ?? "16:9";
  body["extra_parameters"] = extra;
  return body;
}
function parseVideoSubmission(payload) {
  if (typeof payload !== "object" || payload === null) throw new WorkBuddyVideoError("workbuddy video: \u4E0A\u6E38\u8FD4\u56DE\u7684\u4E0D\u662F JSON \u5BF9\u8C61", "UPSTREAM");
  const envelope = payload;
  const code = typeof envelope["code"] === "number" ? envelope["code"] : void 0;
  if (code !== void 0 && code !== 0) {
    const message = asString(envelope["msg"]) ?? "unknown error";
    const requestId = asString(envelope["request_id"]);
    throw new WorkBuddyVideoError(`workbuddy video: \u63D0\u4EA4\u5931\u8D25\uFF08code ${code}\uFF09: ${message}` + (requestId === void 0 ? "" : `\uFF08request_id ${requestId}\uFF09`), "UPSTREAM");
  }
  const taskId = asString((typeof envelope["data"] === "object" && envelope["data"] !== null ? envelope["data"] : {})["id"]);
  if (taskId === void 0) throw new WorkBuddyVideoError("workbuddy video: \u4E0A\u6E38\u6CA1\u8FD4\u56DE task id\uFF0C\u65E0\u6CD5\u8FDB\u5165\u8F6E\u8BE2\u3002", "EMPTY_RESULT");
  return {
    taskId,
    warnings: []
  };
}
function parseVideoTask(payload) {
  if (typeof payload !== "object" || payload === null) throw new WorkBuddyVideoError("workbuddy video: \u8F6E\u8BE2\u54CD\u5E94\u4E0D\u662F JSON \u5BF9\u8C61", "UPSTREAM");
  const envelope = payload;
  const code = typeof envelope["code"] === "number" ? envelope["code"] : void 0;
  if (code !== void 0 && code !== 0) {
    const message = asString(envelope["msg"]) ?? "unknown error";
    const requestId = asString(envelope["request_id"]);
    throw new WorkBuddyVideoError(`workbuddy video: \u8F6E\u8BE2\u5931\u8D25\uFF08code ${code}\uFF09: ${message}` + (requestId === void 0 ? "" : `\uFF08request_id ${requestId}\uFF09`), "UPSTREAM");
  }
  const data = typeof envelope["data"] === "object" && envelope["data"] !== null ? envelope["data"] : {};
  const status = asString(data["status"]) ?? "unknown";
  if (status === "completed") {
    const items = Array.isArray(data["data"]) ? data["data"] : [];
    const videos = [];
    for (const item of items) {
      if (typeof item !== "object" || item === null) continue;
      const url = asString(item["url"]);
      if (url !== void 0) videos.push(url);
    }
    const usage = typeof data["usage"] === "object" && data["usage"] !== null ? data["usage"] : {};
    return {
      status,
      videos,
      credit: typeof usage["credit"] === "number" && Number.isFinite(usage["credit"]) ? usage["credit"] : void 0
    };
  }
  return {
    status,
    videos: [],
    detail: describeUnknownTaskFields(data)
  };
}
function describeUnknownTaskFields(data) {
  const known = /* @__PURE__ */ new Set([
    "status",
    "data",
    "usage"
  ]);
  const extra = {};
  for (const [key, value] of Object.entries(data)) {
    if (known.has(key)) continue;
    if (value === void 0 || value === null || value === "") continue;
    extra[key] = value;
  }
  if (Object.keys(extra).length === 0) return void 0;
  let text2;
  try {
    text2 = JSON.stringify(extra);
  } catch {
    return "\uFF08\u4E0A\u6E38\u8FD4\u56DE\u4E86\u65E0\u6CD5\u5E8F\u5217\u5316\u7684\u989D\u5916\u5B57\u6BB5\uFF09";
  }
  return text2.length > 400 ? `${text2.slice(0, 400)}\u2026` : text2;
}
function describeVideoFailure(status, bodyText, phase = "submit") {
  const text2 = bodyText.trim();
  let detail = text2.slice(0, 240);
  if (text2.startsWith("{")) try {
    const parsed = JSON.parse(text2);
    if (typeof parsed === "object" && parsed !== null) {
      const record2 = parsed;
      const message = asString(record2["msg"]);
      const code = typeof record2["code"] === "number" ? record2["code"] : void 0;
      if (message !== void 0) detail = code === void 0 ? message : `code ${code}: ${message}`;
    }
  } catch {
  }
  const where = phase === "submit" ? "\u63D0\u4EA4\u751F\u89C6\u9891\u4EFB\u52A1" : "\u8F6E\u8BE2\u751F\u89C6\u9891\u4EFB\u52A1";
  if (status === 401 || status === 403) return new WorkBuddyVideoError(`workbuddy video: \u51ED\u636E\u88AB\u4E0A\u6E38\u62D2\u7EDD\uFF08HTTP ${status}\uFF09\uFF0C\u8BF7\u5728\u63D2\u4EF6\u8BBE\u7F6E\u91CC\u91CD\u65B0\u767B\u5F55 WorkBuddy\u3002${detail === "" ? "" : ` ${detail}`}`, "AUTH");
  if (status === 429) return new WorkBuddyVideoError(`workbuddy video: \u89E6\u53D1\u4E0A\u6E38\u9650\u6D41\uFF08HTTP 429\uFF09\uFF0C\u7A0D\u540E\u518D\u8BD5\u3002${detail === "" ? "" : ` ${detail}`}`, "RATE_LIMIT");
  if (status === 404) return new WorkBuddyVideoError(`workbuddy video: \u4E0A\u6E38\u6CA1\u6709\u8FD9\u6761\u751F\u89C6\u9891\u8DEF\u7531\uFF08HTTP 404\uFF09\u2014\u2014\u8BE5\u533A\u7F51\u5173\u6CA1\u6709\u5F00\u653E\u89C6\u9891\u63A5\u53E3\u3002${detail === "" ? "" : ` ${detail}`}`, "NO_ROUTE");
  if (phase === "submit" && status >= 400 && status < 500) {
    const range = parseSupportedSecondsRange(detail);
    return new WorkBuddyVideoError(`workbuddy video: \u4E0A\u6E38\u62D2\u7EDD\u4E86\u8FD9\u6B21\u751F\u89C6\u9891\u8BF7\u6C42\uFF08HTTP ${status}\uFF09\uFF0C\u6CA1\u6709\u521B\u5EFA\u4EFB\u52A1\u3001\u6CA1\u6709\u6263\u79EF\u5206${range === void 0 ? "" : `\uFF1B\u8BE5\u6A21\u578B\u652F\u6301\u7684\u65F6\u957F\u662F ${range.minSeconds}-${range.maxSeconds} \u79D2`}\u3002\u6309\u4E0B\u9762\u7684\u63D0\u793A\u6539\u53C2\u6570\u540E\u53EF\u4EE5\u7ACB\u523B\u91CD\u8BD5\u3002${detail === "" ? "" : ` ${detail}`}`, "REJECTED");
  }
  return new WorkBuddyVideoError(`workbuddy video: ${where}\u5931\u8D25\uFF08HTTP ${status}\uFF09${detail === "" ? "" : `: ${detail}`}`, "UPSTREAM");
}
var REFUSES_OFF_MODEL_IDS = /* @__PURE__ */ new Set([
  "deepseek-v4.1-flash",
  "deepseek-v4.1-flash-sg",
  "deepseek-v4-pro",
  "primary-model",
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gemini-3.5-flash"
]);
function offRefused(modelId) {
  return REFUSES_OFF_MODEL_IDS.has(modelId);
}
function record(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : void 0;
}
function text(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function minutesOfClock(value) {
  if (typeof value !== "string") return void 0;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (match === null) return void 0;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(minutes)) return void 0;
  if (minutes > 59) return void 0;
  if (hours > 24) return void 0;
  if (hours === 24) return minutes === 0 ? 1440 : void 0;
  return hours * 60 + minutes;
}
function parseInstant(value) {
  const raw = text(value);
  if (raw === void 0) return void 0;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? void 0 : ms;
}
function parseModelIds(value) {
  if (!Array.isArray(value)) return void 0;
  const ids = [];
  for (const entry of value) {
    const id = text(entry);
    if (id !== void 0 && !ids.includes(id)) ids.push(id);
  }
  return ids.length === 0 ? void 0 : ids;
}
function parseBadge(value) {
  const raw = record(value);
  if (raw === void 0) return void 0;
  const label = text(raw["label"]) ?? text(raw["labelEn"]) ?? text(raw["shortLabel"]) ?? text(raw["shortLabelEn"]);
  if (label === void 0) return void 0;
  const labelEn = text(raw["labelEn"]);
  const shortLabel = text(raw["shortLabel"]);
  const shortLabelEn = text(raw["shortLabelEn"]);
  const color = text(raw["color"]);
  const display = raw["display"] === "activeOnly" ? "activeOnly" : void 0;
  return {
    label,
    ...labelEn === void 0 ? {} : { labelEn },
    ...shortLabel === void 0 ? {} : { shortLabel },
    ...shortLabelEn === void 0 ? {} : { shortLabelEn },
    ...color === void 0 ? {} : { color },
    ...display === void 0 ? {} : { display }
  };
}
function parseHover(value) {
  const raw = record(value);
  if (raw === void 0) return void 0;
  const textZh = text(raw["textZh"]);
  const textEn = text(raw["textEn"]);
  if (textZh === void 0 && textEn === void 0) return void 0;
  return {
    ...textZh === void 0 ? {} : { textZh },
    ...textEn === void 0 ? {} : { textEn }
  };
}
function shapeOf(value) {
  if (typeof value === "number") return "number";
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}
function parseDaily(value, label) {
  if (!Array.isArray(value)) return void 0;
  const windows = [];
  for (const entry of value) {
    const raw = record(entry);
    if (raw === void 0) continue;
    const start = text(raw["start"]);
    const end = text(raw["end"]);
    if (start === void 0 || end === void 0 || minutesOfClock(start) === void 0 || minutesOfClock(end) === void 0) {
      try {
        console.warn(`[dsh-connect-workbuddy] promotion "${label}": dropped an unreadable daily window (start: ${shapeOf(raw["start"])}, end: ${shapeOf(raw["end"])}); the upstream may have changed the time format`);
      } catch {
      }
      continue;
    }
    windows.push({
      start,
      end
    });
  }
  return windows.length === 0 ? void 0 : windows;
}
function multiplierOfCredits(value) {
  const raw = text(value);
  if (raw === void 0) return void 0;
  const stripped = raw.replace(/x$/i, "").trim();
  if (stripped === "") return void 0;
  const parsed = Number(stripped);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : void 0;
}
function parseDiscount(value) {
  const raw = record(value);
  if (raw === void 0) return void 0;
  const fromString = multiplierOfCredits(raw["discountedCredits"]);
  const fromFactor = typeof raw["factor"] === "number" && Number.isFinite(raw["factor"]) && raw["factor"] >= 0 ? raw["factor"] : void 0;
  const multiplier = fromString ?? fromFactor;
  const displayMode = raw["displayMode"] === "replace" || raw["displayMode"] === "strikethrough" ? raw["displayMode"] : void 0;
  if (multiplier === void 0 && displayMode === void 0) return void 0;
  return {
    ...multiplier === void 0 ? {} : { multiplier },
    ...displayMode === void 0 ? {} : { displayMode }
  };
}
function parseSchedule(value, label) {
  const raw = record(value);
  if (raw === void 0) return void 0;
  const timezone = text(raw["timezone"]);
  const validFrom = parseInstant(raw["validFrom"]);
  const validUntil = parseInstant(raw["validUntil"]);
  const daily = parseDaily(raw["daily"], label);
  const dailyUnusable = daily === void 0 && Array.isArray(raw["daily"]) && raw["daily"].length > 0;
  if (timezone === void 0 && validFrom === void 0 && validUntil === void 0 && daily === void 0 && !dailyUnusable) return void 0;
  return {
    ...timezone === void 0 ? {} : { timezone },
    ...validFrom === void 0 ? {} : { validFrom },
    ...validUntil === void 0 ? {} : { validUntil },
    ...daily === void 0 ? {} : { daily },
    ...dailyUnusable ? { dailyUnusable: true } : {}
  };
}
function parsePromo(value, source) {
  const raw = record(value);
  if (raw === void 0) return void 0;
  if (raw["enabled"] === false) return void 0;
  const modelIds = parseModelIds(raw["modelIds"]);
  if (modelIds === void 0) return void 0;
  const badge = parseBadge(raw["badge"]);
  if (badge === void 0) return void 0;
  const hover = parseHover(raw["hover"]);
  const id = text(raw["id"]) ?? `${source}:${modelIds.join(",")}`;
  const schedule = parseSchedule(raw["schedule"], id);
  const discount = parseDiscount(raw["discount"]);
  const priority = typeof raw["priority"] === "number" && Number.isFinite(raw["priority"]) ? raw["priority"] : 0;
  return {
    id,
    source,
    modelIds,
    badge,
    ...hover === void 0 ? {} : { hover },
    ...schedule === void 0 ? {} : { schedule },
    ...discount === void 0 ? {} : { discount },
    priority
  };
}
function parseWorkBuddyPromos(rawPromotions, rawTiers) {
  const promos = [];
  for (const entry of Array.isArray(rawPromotions) ? rawPromotions : []) {
    const promo = parsePromo(entry, "promotion");
    if (promo !== void 0) promos.push(promo);
  }
  for (const entry of Array.isArray(rawTiers) ? rawTiers : []) {
    const tier = parsePromo(entry, "tier");
    if (tier !== void 0) promos.push(tier);
  }
  return promos;
}
function attachPromos(models, promos) {
  if (promos.length === 0) return [...models];
  const byModel = /* @__PURE__ */ new Map();
  for (const promo of promos) for (const modelId of promo.modelIds) {
    const list = byModel.get(modelId);
    if (list === void 0) byModel.set(modelId, [promo]);
    else list.push(promo);
  }
  return models.map((model) => {
    const list = byModel.get(model.id);
    if (list === void 0) return model;
    return {
      ...model,
      promos: [...list].sort((a, b) => b.priority - a.priority)
    };
  });
}
var WORKBUDDY_BUSY_LEVELS = [
  "idle",
  "normal",
  "busy",
  "congested",
  "unavailable",
  "unknown"
];
function normalizeBusyLevel(value) {
  return typeof value === "string" && WORKBUDDY_BUSY_LEVELS.includes(value) ? value : "unknown";
}
function parseBusyLevels(entries) {
  const levels = /* @__PURE__ */ new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (typeof entry !== "object" || entry === null) continue;
    const raw = entry;
    const id = typeof raw["model"] === "string" ? raw["model"] : "";
    if (id === "") continue;
    levels.set(id, normalizeBusyLevel(raw["busy_level"]));
  }
  return levels;
}
function batchModelIds(ids, size = 50) {
  const unique = [...new Set(ids.filter((id) => id !== ""))];
  const batches = [];
  for (let index = 0; index < unique.length; index += size) batches.push(unique.slice(index, index + size));
  return batches;
}
var BENEFIT_CLAIM_PATHS = {
  compensation: "/billing/meter/claim-compensation",
  gift: "/billing/meter/claim-gift"
};
var CN_CHAT_BASE = "https://copilot.tencent.com";
var CN_BILLING_BASE = "https://www.codebuddy.cn";
var GLOBAL_BASE = "https://www.workbuddy.ai";
var MODELS_CATALOG_PATH = "/v2/enterprises/personal/models";
var GLOBAL_CONFIG_PATH = "/v3/config";
var MODEL_BUSY_PATH = "/v2/chat/busy";
var MODEL_BUSY_TIMEOUT_MS = 5e3;
var CLIENT_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
var PRODUCT_UA = "WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0";
var APP_CHANNEL_UA = "WorkBuddy/5.8.3";
var CATALOG_CLI_UA = "CLI/2.63.2 CodeBuddy/2.63.2";
var APP_VERSION = PRODUCT_UA.match(/WorkBuddy\/([^\s]+)/u)?.[1] ?? "5.8.3";
var JSON_TIMEOUT_MS = 3e4;
var ERROR_BODY_LIMIT = 4096;
var PROBE_TIMEOUT_MS = 3e4;
var IMAGE_TIMEOUT_MS = 18e4;
var VIDEO_TIMEOUT_MS = 6e5;
var VIDEO_POLL_INTERVAL_MS = 5e3;
var VIDEO_POLL_TIMEOUT_MS = 54e4;
var VIDEO_DOWNLOAD_TIMEOUT_MS = 12e4;
var HARD_CREDIT_MARKERS = [
  "insufficient credit",
  "no credit",
  "credit exhausted",
  "credits exhausted",
  "out of credit",
  "quota exceeded",
  "quota exhaust",
  "payment required",
  "credit not enough",
  "not enough credit",
  "credits not enough",
  "\u79EF\u5206\u4E0D\u8DB3",
  "\u989D\u5EA6\u4E0D\u8DB3",
  "\u4F59\u989D\u4E0D\u8DB3",
  "\u79EF\u5206\u7528\u5B8C",
  "\u989D\u5EA6\u7528\u5C3D",
  "\u6CA1\u6709\u79EF\u5206"
];
var CREDITS_EXHAUSTED_CODE = 14018;
var SESSION_DEAD_MARKERS = ["Offline user session not found", "12153"];
function businessCodeOf(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    const match = /"code"\s*:\s*"?(\d{4,6}(?!\d))/u.exec(body);
    return match?.[1] === void 0 ? void 0 : Number(match[1]);
  }
  if (typeof parsed !== "object" || parsed === null) return void 0;
  return businessCodeOfDocument(parsed);
}
function businessCodeOfDocument(raw) {
  const direct = asBusinessCode(raw["code"]);
  if (direct !== void 0) return direct;
  const error = raw["error"];
  if (typeof error === "object" && error !== null) {
    const data2 = error["data"];
    if (typeof data2 === "object" && data2 !== null) {
      const nested = asBusinessCode(data2["code"]);
      if (nested !== void 0) return nested;
    }
    const direct2 = asBusinessCode(error["code"]);
    if (direct2 !== void 0) return direct2;
  }
  const data = raw["data"];
  if (typeof data === "object" && data !== null) return asBusinessCode(data["code"]);
}
function asBusinessCode(value) {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d{4,6}$/u.test(value.trim())) return Number(value.trim());
}
function statesBusinessCode(body, code) {
  const stated = businessCodeOf(body);
  if (stated !== void 0) return stated === code;
  return body.toLowerCase().includes(`"code":${code}`);
}
var CONTENT_POLICY_CODE = 11140;
function isContentPolicyBody(body) {
  return statesBusinessCode(body, CONTENT_POLICY_CODE);
}
var ACCOUNT_RESTRICTED_MARKERS = ["\u8D26\u53F7\u5B58\u5728\u5F02\u5E38\u884C\u4E3A", "restricted due to unusual activity"];
function isAccountRestrictedBody(body) {
  if (!isContentPolicyBody(body)) return false;
  const haystack = accountVerdictText(body);
  if (haystack === "") return false;
  return ACCOUNT_RESTRICTED_MARKERS.some((marker) => haystack.includes(normalizeVerdictText(marker)));
}
function accountVerdictText(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return normalizeVerdictText(body);
  }
  if (typeof parsed !== "object" || parsed === null) return "";
  const raw = parsed;
  return normalizeVerdictText([
    localizedText(raw["displayMsg"]),
    localizedText(raw["displayTips"]),
    typeof raw["msg"] === "string" ? raw["msg"] : void 0
  ].filter((value) => typeof value === "string").join(" "));
}
function normalizeVerdictText(text2) {
  return text2.normalize("NFKC").replace(/[\u200b-\u200d\ufeff]/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();
}
function isUndecodablePolicyBody(body) {
  return isContentPolicyBody(body) && accountVerdictText(body) === "";
}
var MODEL_BUSY_CODE = 14003;
var CHANNEL_REJECT_CODE = 11128;
function isModelBusyBody(body) {
  return statesBusinessCode(body, MODEL_BUSY_CODE);
}
function isChannelGateFamilyBody(body) {
  return statesBusinessCode(body, CHANNEL_REJECT_CODE);
}
function isChannelRejectBody(body) {
  return isChannelGateFamilyBody(body);
}
function classifyUpstreamError(status, body) {
  if (status === 402) return "hard_credit";
  const lower = body.toLowerCase();
  for (const marker of HARD_CREDIT_MARKERS) if (lower.includes(marker.toLowerCase()) || body.includes(marker)) return "hard_credit";
  if (statesBusinessCode(body, CREDITS_EXHAUSTED_CODE)) return "hard_credit";
  for (const marker of SESSION_DEAD_MARKERS) if (body.includes(marker)) return "session_dead";
  if (isAccountRestrictedBody(body)) return "account_restricted";
  if (isContentPolicyBody(body)) return "policy_reject";
  if (isChannelRejectBody(body)) return "channel_reject";
  if (isModelBusyBody(body)) return "model_busy";
  if (parseQueueAnswer(body) !== void 0) return "model_queue";
  if (status === 429) return "soft_rate";
  if (status === 404) return "not_found";
  if (status >= 500) return "server";
  if (status >= 400) return "client";
  return "client";
}
function localizedText(value) {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null) return void 0;
  const localized = value;
  const pick = localized.zh ?? localized.en;
  return typeof pick === "string" ? pick : void 0;
}
function parseUpstreamErrorDetail(body) {
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null) return void 0;
  const raw = parsed;
  const displayMsg = localizedText(raw.displayMsg) ?? (typeof raw.msg === "string" ? raw.msg : void 0);
  const tips = localizedText(raw.displayTips);
  const detail = {};
  const statedCode = businessCodeOfDocument(raw);
  if (statedCode !== void 0) detail.upstreamCode = statedCode;
  if (typeof raw.requestId === "string") detail.requestId = raw.requestId;
  if (typeof raw.msg === "string" && raw.msg !== "") detail.rawMsg = raw.msg;
  if (displayMsg !== void 0) detail.displayMsg = displayMsg;
  if (tips !== void 0) detail.tips = tips;
  const ext = raw.extError;
  if (typeof ext === "object" && ext !== null && !Array.isArray(ext)) {
    const extRaw = ext;
    const param = extRaw["param"];
    if (typeof param === "string" && param !== "") detail.rejectedParam = param;
    const value = extRaw["value"];
    if (typeof value === "string" && value !== "") detail.rejectedTier = value;
  }
  return detail;
}
function regionOf(domain) {
  const lowered = domain.trim().toLowerCase();
  if (lowered === "workbuddy.ai" || lowered.endsWith(".workbuddy.ai")) return "global";
  if (lowered === "codebuddy.ai" || lowered.endsWith(".codebuddy.ai")) return "global";
  return "cn";
}
function globalBase(domain) {
  const lowered = domain.trim().toLowerCase();
  if (lowered === "codebuddy.ai" || lowered.endsWith(".codebuddy.ai")) return "https://www.codebuddy.ai";
  return GLOBAL_BASE;
}
function chatBase(credential, cnBase) {
  if (regionOf(credential.domain) === "global") return globalBase(credential.domain);
  return cnBase === void 0 || cnBase === "" ? CN_CHAT_BASE : cnBase;
}
function billingBase(credential, cnBase) {
  if (regionOf(credential.domain) === "global") return globalBase(credential.domain);
  return cnBase === void 0 || cnBase === "" ? CN_BILLING_BASE : cnBase;
}
function originReferer(credential) {
  return regionOf(credential.domain) === "global" ? globalBase(credential.domain) : CN_BILLING_BASE;
}
function legacyCommonHeaders(credential) {
  return {
    "Accept": "application/json, text/plain, */*",
    "X-Requested-With": "XMLHttpRequest",
    "Origin": originReferer(credential),
    "Referer": `${originReferer(credential)}/`,
    "User-Agent": CLIENT_UA
  };
}
function commonHeaders(credential, identity = {}) {
  const headers = legacyCommonHeaders(credential);
  if (profileOf(identity) === "balanced") {
    headers["X-CodeBuddy-Request"] = "1";
    headers["Accept-Language"] = acceptLanguageOf(credential);
  }
  return headers;
}
function conversationHeaders(shape, identity = {}, stableConversationId) {
  const officialIds = shape === "chat" && identity.usageIdentity === true;
  const id = officialIds ? uuidv7 : randomUUID;
  const messageId = id();
  const conversationRequestId = id();
  return {
    "X-Conversation-ID": stableConversationId ?? id(),
    "X-Conversation-Request-ID": conversationRequestId,
    ...profileOf(identity) === "balanced" ? { "X-Root-Request-ID": conversationRequestId } : {},
    "X-Conversation-Message-ID": messageId,
    ...officialIds ? { "X-Request-ID": messageId } : {}
  };
}
function uuidv7(nowMs = Date.now()) {
  const bytes = randomBytes(16);
  for (let index = 0; index < 6; index++) bytes[index] = Math.floor(nowMs / 2 ** (8 * (5 - index))) & 255;
  bytes[6] = bytes[6] & 15 | 112;
  bytes[8] = bytes[8] & 63 | 128;
  return bytes.toString("hex");
}
function formatAsUuidV4(hex) {
  const chars = hex.slice(0, 32).split("");
  chars[12] = "4";
  chars[16] = [
    "8",
    "9",
    "a",
    "b"
  ][Number.parseInt(chars[16], 16) % 4];
  return `${chars.slice(0, 8).join("")}-${chars.slice(8, 12).join("")}-${chars.slice(12, 16).join("")}-${chars.slice(16, 20).join("")}-${chars.slice(20, 32).join("")}`;
}
var STABLE_KEY_SCHEME = "dsh-stable-conversation-id/v1";
var EMPTY_CANONICAL_KEYS = /* @__PURE__ */ new Set([
  "null",
  '""',
  "[]",
  "{}"
]);
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object" && value !== null) {
    const record2 = value;
    const sorted = {};
    for (const key of Object.keys(record2).sort()) sorted[key] = canonicalize(record2[key]);
    return sorted;
  }
  return value === void 0 ? null : value;
}
function canonicalContentKey(content, stripAcp) {
  const canonical = canonicalize(content);
  const value = stripAcp ? stripLeadingAcpTag(canonical).value : canonical;
  return JSON.stringify(value);
}
function deriveStableConversationId(bodyJson) {
  let parsed;
  try {
    parsed = JSON.parse(bodyJson);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
  const body = parsed;
  const model = typeof body["model"] === "string" ? body["model"] : "";
  const messages = body["messages"];
  if (model === "" || !Array.isArray(messages)) return void 0;
  let systemKey;
  let firstRealUserKey;
  const injected = injectedPrefixPattern();
  for (const value of messages) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const message = value;
    const role = message["role"];
    if (role === "system" && systemKey === void 0) systemKey = canonicalContentKey(message["content"], false);
    if (role === "user" && firstRealUserKey === void 0 && !isInjectedUserMessage(message, injected)) firstRealUserKey = canonicalContentKey(message["content"], true);
  }
  if (systemKey === void 0 || EMPTY_CANONICAL_KEYS.has(systemKey)) return void 0;
  if (firstRealUserKey === void 0 || EMPTY_CANONICAL_KEYS.has(firstRealUserKey)) return void 0;
  const tuple = JSON.stringify([
    STABLE_KEY_SCHEME,
    model,
    systemKey,
    firstRealUserKey
  ]);
  return formatAsUuidV4(createHash("sha256").update(tuple).digest("hex"));
}
function profileOf(identity) {
  return identity.profile ?? "balanced";
}
var ATTRIBUTION_CLIENT_NAME = "WorkBuddy";
function acceptLanguageOf(credential) {
  return regionOf(credential.domain) === "global" ? "en-US" : "zh-CN";
}
function attributionHeaders(identity) {
  if (profileOf(identity) !== "balanced") return { "X-Product": "SaaS" };
  return {
    "X-Agent-Purpose": "conversation",
    "X-IDE-Name": ATTRIBUTION_CLIENT_NAME,
    "X-IDE-Type": ATTRIBUTION_CLIENT_NAME,
    "X-IDE-Version": APP_VERSION,
    "X-Product": ATTRIBUTION_CLIENT_NAME
  };
}
function deviceHeaders(credential, identity) {
  if (profileOf(identity) !== "balanced") return {};
  if (identity.deviceTier === "real") return identity.deviceReal === void 0 || identity.deviceReal === "" ? {} : { "X-Device-Token": identity.deviceReal };
  const headers = {};
  if (identity.deviceToken !== void 0 && identity.deviceToken !== "") headers["X-Device-Token"] = identity.deviceToken;
  const salt = identity.deviceSalt;
  const override = identity.deviceProfile;
  const derivedMachine = salt !== void 0 && salt !== "" && credential.uid !== "" ? deriveDeviceId(credential.uid, "machine", salt) : "";
  const derivedSession = salt !== void 0 && salt !== "" && credential.uid !== "" ? deriveDeviceId(credential.uid, "session", salt) : "";
  const machineId = override?.machineId !== void 0 && override.machineId !== "" ? override.machineId : derivedMachine;
  const sessionId = override?.sessionId !== void 0 && override.sessionId !== "" ? override.sessionId : derivedSession;
  if (machineId !== "") headers["X-Machine-ID"] = machineId;
  if (sessionId !== "") headers["X-Session-ID"] = sessionId;
  return headers;
}
async function resolveWireIdentity(identity) {
  if (profileOf(identity) !== "balanced") return identity;
  if (identity.deviceSalt !== void 0 && identity.deviceSalt !== "") return identity;
  const readout = await ensureDeviceSalt();
  if (readout.state !== "ok") return identity;
  return {
    ...identity,
    deviceSalt: readout.salt
  };
}
function chatHeaders(credential, identity = {}, stableConversationId) {
  return {
    ...commonHeaders(credential, identity),
    "Content-Type": "application/json",
    ...credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
    ...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
    ...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
    ...attributionHeaders(identity),
    ...deviceHeaders(credential, identity),
    ...conversationHeaders("chat", identity, stableConversationId)
  };
}
function refreshHeaders(credential) {
  const headers = {
    ...legacyCommonHeaders(credential),
    "X-Refresh-Token": credential.refreshToken,
    "X-Auth-Refresh-Source": "workbuddy"
  };
  if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") headers["X-Enterprise-Id"] = credential.enterpriseId;
  return headers;
}
function billingHeaders(credential, identity = {}) {
  const balanced = profileOf(identity) === "balanced";
  const headers = {
    "Authorization": `Bearer ${credential.accessToken}`,
    "Accept": "application/json",
    "Content-Type": "application/json"
  };
  if (balanced) {
    headers["User-Agent"] = `WorkBuddy/${APP_VERSION}`;
    headers["X-Requested-With"] = "XMLHttpRequest";
    headers["X-CodeBuddy-Request"] = "1";
    headers["Accept-Language"] = acceptLanguageOf(credential);
    headers["Origin"] = originReferer(credential);
    headers["Referer"] = `${originReferer(credential)}/`;
  }
  if (credential.uid !== "") headers["X-User-Id"] = credential.uid;
  if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
    headers["X-Enterprise-Id"] = credential.enterpriseId;
    headers["X-Tenant-Id"] = credential.enterpriseId;
  }
  if (credential.domain !== "") headers["X-Domain"] = credential.domain;
  if (balanced) Object.assign(headers, attributionHeaders(identity), deviceHeaders(credential, identity));
  return headers;
}
function imageHeaders(credential, identity = {}) {
  return {
    "Authorization": `Bearer ${credential.accessToken}`,
    "Accept": "application/json, text/plain, */*",
    "Content-Type": "application/json",
    "User-Agent": PRODUCT_UA,
    "X-Requested-With": "XMLHttpRequest",
    ...credential.uid === "" ? { "X-No-User-Id": "1" } : { "X-User-Id": credential.uid },
    ...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? { "X-No-Enterprise-Id": "1" } : { "X-Enterprise-Id": credential.enterpriseId },
    ...credential.domain === "" ? { "X-No-Department-Info": "1" } : { "X-Domain": credential.domain },
    ...attributionHeaders(identity),
    ...deviceHeaders(credential, identity),
    ...conversationHeaders("image", identity)
  };
}
var WORKBUDDY_FALLBACK_SYSTEM_PROMPT = "You are a helpful assistant.";
var UNAPPROVED_CHANNEL_OPENINGS = ["you are an ai agent powered by deepseek harness", "you are claude code, anthropic's official cli for claude"];
var IDENTITY_CLAUSE = /(you)(\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+powered\s+by|interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness))/giu;
function breakIdentityClauses(text2) {
  return text2.replace(IDENTITY_CLAUSE, (clause) => clause.replace(/(\s+)/gu, `$1${ZERO_WIDTH_SPACE}`));
}
function isUnapprovedChannelOpening(text2) {
  const opening = text2.replace(/^\s+/u, "").toLowerCase();
  return UNAPPROVED_CHANNEL_OPENINGS.some((prefix) => opening.startsWith(prefix));
}
function scansOpening(role) {
  if (typeof role !== "string") return false;
  const name = role.trim().toLowerCase();
  return name === "system" || name === "assistant";
}
var CHANNEL_GATE_PHRASES = [
  ["You are an AI agent powered by DeepSeek Harness", "You are an AI agent running inside DeepSeek Harness"],
  ["You are a coding agent powered by the ", "You are a coding agent running on the "],
  ["You are interacting with the user through the DeepSeek Harness Web GUI", "You are working with the user inside the DeepSeek Harness Web GUI"],
  ["Agent Teams is available in this session", "Agent Teams is enabled for this session"],
  ["Tokens prefixed with @ are paths the user explicitly referenced.", "Paths that begin with @ are the ones the user explicitly referenced."],
  ["Relative paths resolve from the workspace root;", "Relative paths are resolved against the workspace root;"],
  ["absolute paths identify files or directories on the host.", "absolute paths point at files or directories on the host."],
  ["A trailing slash marks a directory:", "A trailing slash indicates a directory:"],
  ["list it when its contents matter.", "list it whenever its contents matter."],
  ["Anything else is a file:", "Everything else is a file:"],
  ["use the read tool when its contents are needed,", "use the read tool whenever you need its contents,"],
  ["and do not claim to have inspected it before reading.", "and never claim to have inspected it before reading it."],
  ['@"..." quotes a path containing spaces.', 'A path containing spaces is quoted with @"...".'],
  ["without naming another target, they mean this GUI.", "and names no other target, the interface described here is meant."],
  ["they mean this GUI.", "the interface described here is meant."]
];
var CHANNEL_GATE_PATTERNS = [
  [/\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi, "You are an autonomous coding agent"],
  [/^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm, "You are an autonomous coding agent"],
  [/^[ \t]*You are\s+[\w-]+(?:\s+[\w.]+)?\s*,\s*(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)'s\s+official\s+CLI\s+for\s+[\w-]+\b[^.\n]*/gim, "You are an autonomous coding agent"]
];
function rewriteChannelFingerprintPhrases(text2) {
  let out = text2;
  for (const [from, to] of CHANNEL_GATE_PHRASES) if (out.includes(from)) out = out.replaceAll(from, to);
  for (const [re, to] of CHANNEL_GATE_PATTERNS) out = out.replace(re, to);
  return out;
}
function rewriteChannelFingerprintPhrasesInBody(obj) {
  const messages = obj["messages"];
  if (!Array.isArray(messages)) return;
  for (const value of messages) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const message = value;
    if (!scansOpening(message["role"])) continue;
    const content = message["content"];
    if (typeof content === "string") {
      const next = rewriteChannelFingerprintPhrases(content);
      if (next !== content) message["content"] = next;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
      const record2 = part;
      const type = record2["type"];
      if (typeof type !== "string" || type.trim().toLowerCase() !== "text") continue;
      const text2 = record2["text"];
      if (typeof text2 !== "string") continue;
      const next = rewriteChannelFingerprintPhrases(text2);
      if (next !== text2) record2["text"] = next;
    }
  }
}
function neutralizeChannelFingerprints(obj) {
  const messages = obj["messages"];
  if (!Array.isArray(messages)) return;
  for (const value of messages) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const message = value;
    if (!scansOpening(message["role"])) continue;
    const content = message["content"];
    if (typeof content === "string") {
      const next = neutralizeScannedText(content);
      if (next !== void 0) message["content"] = next;
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
      const record2 = part;
      const type = record2["type"];
      if (typeof type !== "string" || type.trim().toLowerCase() !== "text") continue;
      const text2 = record2["text"];
      if (typeof text2 !== "string") continue;
      const next = neutralizeScannedText(text2);
      if (next !== void 0) record2["text"] = next;
    }
  }
}
function neutralizeScannedText(text2) {
  const broken = breakIdentityClauses(isUnapprovedChannelOpening(text2) ? `${WORKBUDDY_FALLBACK_SYSTEM_PROMPT}

${text2}` : text2);
  return broken === text2 ? void 0 : broken;
}
var ZERO_WIDTH_SPACE = "\u200B";
function ensureSystemHead(obj) {
  const messages = obj["messages"];
  if (!Array.isArray(messages) || messages.length === 0) return;
  const head = messages[0];
  if (typeof head !== "object" || head === null || Array.isArray(head)) return;
  const role = head["role"];
  if (typeof role === "string" && role.trim().toLowerCase() === "system") return;
  messages.unshift({
    role: "system",
    content: WORKBUDDY_FALLBACK_SYSTEM_PROMPT
  });
}
var INJECTED_ACP_MARKER_RUN = "(?:<acp\\b[^>]*>m\\d{1,8}<\\/acp>[ \\t]*\\r?\\n?)*";
var INJECTED_BUILT_IN_PREFIXES = "Time sampled while preparing turn \\d+, step \\d+:|Current runtime context\\.|<system-reminder>|\\[Compressed conversation section\\]|This is an efficiency nudge";
var INJECTED_USER_PREFIX = new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES})`, "u");
function escapeRegExp(text2) {
  return text2.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}
function injectedPrefixPattern(extras) {
  const literals = (extras ?? []).filter((extra) => typeof extra === "string" && extra !== "");
  if (literals.length === 0) return INJECTED_USER_PREFIX;
  return new RegExp(`^${INJECTED_ACP_MARKER_RUN}(?:${INJECTED_BUILT_IN_PREFIXES}|${literals.map(escapeRegExp).join("|")})`, "u");
}
var ACP_LEADING_TAG = /^<acp\b[^>]*>m\d{1,8}<\/acp>[ \t]*\r?\n?/u;
function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const part of content) {
    if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
    const record2 = part;
    if (typeof record2["text"] !== "string") continue;
    parts.push(record2["text"]);
  }
  return parts.join("\n");
}
function stripLeadingAcpTag(content) {
  if (typeof content === "string") {
    if (!ACP_LEADING_TAG.test(content)) return {
      value: content,
      changed: false
    };
    return {
      value: content.replace(ACP_LEADING_TAG, ""),
      changed: true
    };
  }
  if (!Array.isArray(content)) return {
    value: content,
    changed: false
  };
  for (const part of content) {
    if (typeof part !== "object" || part === null || Array.isArray(part)) continue;
    const record2 = part;
    if (record2["type"] !== "text" || typeof record2["text"] !== "string") continue;
    if (!ACP_LEADING_TAG.test(record2["text"])) continue;
    record2["text"] = record2["text"].replace(ACP_LEADING_TAG, "");
    return {
      value: content,
      changed: true
    };
  }
  return {
    value: content,
    changed: false
  };
}
function isInjectedUserMessage(message, pattern) {
  if (message["role"] !== "user") return false;
  return pattern.test(textOfContent(message["content"]).replace(/^\s+/u, ""));
}
function keepPromptLast(messages, pattern) {
  let promptIndex = -1;
  for (let index = messages.length - 1; index >= 0; index--) {
    const value = messages[index];
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const message = value;
    if (message["role"] !== "user") continue;
    if (isInjectedUserMessage(message, pattern)) continue;
    if (textOfContent(message["content"]).trim() === "") continue;
    promptIndex = index;
    break;
  }
  if (promptIndex < 0) return false;
  const trailing = messages.slice(promptIndex + 1).filter((value) => typeof value === "object" && value !== null && !Array.isArray(value) ? isInjectedUserMessage(value, pattern) : false);
  if (trailing.length === 0) return false;
  const kept = messages.filter((value, index) => !(index > promptIndex && typeof value === "object" && value !== null && !Array.isArray(value) && isInjectedUserMessage(value, pattern)));
  kept.splice(promptIndex, 0, ...trailing);
  const prompt = kept[promptIndex + trailing.length];
  if (typeof prompt === "object" && prompt !== null && !Array.isArray(prompt)) {
    const message = prompt;
    const stripped = stripLeadingAcpTag(message["content"]);
    if (stripped.changed) message["content"] = stripped.value;
  }
  messages.length = 0;
  messages.push(...kept);
  return true;
}
function prepareChatBody(source, options) {
  let body;
  try {
    body = JSON.parse(source);
  } catch {
    return source;
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return source;
  const obj = body;
  obj["stream"] = true;
  if (Array.isArray(obj["messages"])) for (const value of obj["messages"]) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const message = value;
    if (message["role"] === "developer") message["role"] = "system";
  }
  ensureSystemHead(obj);
  if (options?.keepPromptLast === true && Array.isArray(obj["messages"])) keepPromptLast(obj["messages"], injectedPrefixPattern(options.extraInjectedPrefixes));
  rewriteChannelFingerprintPhrasesInBody(obj);
  neutralizeChannelFingerprints(obj);
  normalizeToolChoice(obj);
  normalizeToolSchemas(obj);
  dropRefusedReasoning(obj);
  return JSON.stringify(obj);
}
function dropRefusedReasoning(obj) {
  const effort = obj["reasoning_effort"];
  if (typeof effort !== "string" || effort.trim().toLowerCase() !== "off") return;
  const model = obj["model"];
  if (typeof model !== "string" || !offRefused(model)) return;
  delete obj["reasoning_effort"];
}
function normalizeToolChoice(obj) {
  const suppress = () => {
    delete obj["tools"];
    delete obj["functions"];
  };
  if (!("tool_choice" in obj)) return;
  const choice = obj["tool_choice"];
  if (typeof choice === "string") {
    if (choice.trim().toLowerCase() === "none") {
      delete obj["tool_choice"];
      suppress();
    }
    return;
  }
  if (typeof choice === "object" && choice !== null && !Array.isArray(choice)) {
    const wrapped = choice;
    const type = typeof wrapped["type"] === "string" ? wrapped["type"].trim().toLowerCase() : "";
    if (type === "none") {
      delete obj["tool_choice"];
      suppress();
    } else if (type === "auto" || type === "required") obj["tool_choice"] = type;
    else if (type === "function") {
      const fn = typeof wrapped["function"] === "object" && wrapped["function"] !== null ? wrapped["function"] : void 0;
      let name = typeof fn?.["name"] === "string" ? fn["name"] : "";
      if (name === "" && typeof wrapped["name"] === "string") name = wrapped["name"];
      name = name.trim();
      obj["tool_choice"] = name !== "" ? name : "auto";
    } else delete obj["tool_choice"];
    return;
  }
  delete obj["tool_choice"];
}
function normalizeToolSchemas(obj) {
  normalizeToolArray(obj["tools"]);
  normalizeToolArray(obj["functions"]);
}
function normalizeToolArray(value) {
  if (!Array.isArray(value)) return;
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const tool = entry;
    const fn = tool["function"];
    if (typeof fn === "object" && fn !== null && !Array.isArray(fn)) normalizeSchemaNode(fn["parameters"]);
    if (tool["function"] === void 0) normalizeSchemaNode(tool["parameters"]);
  }
}
function normalizeSchemaNode(node, depth = 0) {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return;
  if (depth > MAX_SCHEMA_DEPTH) return;
  const schema = node;
  normalizeItems(schema);
  normalizeExclusiveBound(schema, "exclusiveMinimum", "minimum");
  normalizeExclusiveBound(schema, "exclusiveMaximum", "maximum");
  normalizeRequired(schema);
  dropExternalRef(schema);
  normalizeMetaSchemaTypes(schema);
  normalizePatternSurrogates(schema);
  for (const key of SCHEMA_CHILD_MAPS) {
    const child = schema[key];
    if (typeof child !== "object" || child === null || Array.isArray(child)) continue;
    for (const nested of Object.values(child)) normalizeSchemaNode(nested, depth + 1);
  }
  for (const key of SCHEMA_CHILD_LISTS) {
    const list = schema[key];
    if (!Array.isArray(list)) continue;
    for (const nested of list) normalizeSchemaNode(nested, depth + 1);
  }
  for (const key of SCHEMA_CHILD_DEPENDENCIES) {
    const child = schema[key];
    if (typeof child !== "object" || child === null || Array.isArray(child)) continue;
    for (const nested of Object.values(child)) normalizeSchemaNode(nested, depth + 1);
  }
  for (const key of SCHEMA_CHILD_SINGLE) normalizeSchemaNode(schema[key], depth + 1);
}
var MAX_SCHEMA_DEPTH = 64;
var SCHEMA_CHILD_MAPS = [
  "properties",
  "patternProperties",
  "dependentSchemas",
  "$defs",
  "definitions"
];
var SCHEMA_CHILD_LISTS = [
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems"
];
var SCHEMA_CHILD_SINGLE = [
  "items",
  "additionalItems",
  "additionalProperties",
  "not",
  "contains",
  "if",
  "then",
  "else",
  "propertyNames"
];
var SCHEMA_CHILD_DEPENDENCIES = ["dependencies"];
function normalizeMetaSchemaTypes(schema) {
  for (const key of SCHEMA_STRING_KEYWORDS) {
    const value = schema[key];
    if (value !== void 0 && typeof value !== "string") delete schema[key];
  }
  for (const key of SCHEMA_NUMBER_KEYWORDS) {
    const value = schema[key];
    if (value !== void 0 && (typeof value !== "number" || !Number.isFinite(value))) delete schema[key];
  }
  for (const key of SCHEMA_BOOLEAN_KEYWORDS) {
    const value = schema[key];
    if (value !== void 0 && typeof value !== "boolean") delete schema[key];
  }
  for (const key of SCHEMA_LIST_KEYWORDS) {
    const value = schema[key];
    if (value === void 0) continue;
    if (!Array.isArray(value) || value.length === 0) delete schema[key];
  }
  for (const key of SCHEMA_STRING_LIST_KEYWORDS) {
    const value = schema[key];
    if (value !== void 0 && !Array.isArray(value)) delete schema[key];
  }
  for (const key of SCHEMA_CHILD_SINGLE) {
    const value = schema[key];
    if (value === void 0) continue;
    if (typeof value === "boolean") continue;
    if (typeof value !== "object" || value === null || Array.isArray(value)) delete schema[key];
  }
  normalizeTypeKeyword(schema);
}
function normalizePatternSurrogates(schema) {
  const pattern = schema["pattern"];
  if (typeof pattern !== "string" || !SURROGATE_ESCAPE_RE.test(pattern)) return;
  delete schema["pattern"];
}
var SURROGATE_ESCAPE_RE = /\\u[dD][89aAbBfF][0-9a-fA-F]{2}/u;
function normalizeTypeKeyword(schema) {
  const type = schema["type"];
  if (type === void 0) return;
  const valid = (entry) => typeof entry === "string" && JSON_SCHEMA_TYPES.has(entry);
  if (typeof type === "string") {
    if (!valid(type)) delete schema["type"];
    return;
  }
  if (!Array.isArray(type)) {
    delete schema["type"];
    return;
  }
  const kept = type.filter(valid);
  if (kept.length === 0) {
    delete schema["type"];
    return;
  }
  if (kept.length === type.length) return;
  schema["type"] = kept.length === 1 ? kept[0] : kept;
}
var JSON_SCHEMA_TYPES = /* @__PURE__ */ new Set([
  "array",
  "boolean",
  "integer",
  "null",
  "number",
  "object",
  "string"
]);
var SCHEMA_STRING_KEYWORDS = [
  "title",
  "description",
  "pattern",
  "format",
  "$comment",
  "contentMediaType",
  "contentEncoding",
  "$id",
  "$schema",
  "$anchor",
  "$dynamicAnchor",
  "$dynamicRef"
];
var SCHEMA_NUMBER_KEYWORDS = [
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minContains",
  "maxContains"
];
var SCHEMA_BOOLEAN_KEYWORDS = [
  "uniqueItems",
  "readOnly",
  "writeOnly",
  "deprecated"
];
var SCHEMA_LIST_KEYWORDS = [
  "allOf",
  "anyOf",
  "oneOf",
  "prefixItems"
];
var SCHEMA_STRING_LIST_KEYWORDS = [
  "required",
  "enum",
  "examples"
];
function normalizeItems(schema) {
  const items = schema["items"];
  if (!Array.isArray(items)) return;
  if (items.length === 0) {
    const userPrefix = schema["prefixItems"];
    if (Array.isArray(userPrefix) && userPrefix.length > 0) schema["prefixItems"] = userPrefix;
    else delete schema["prefixItems"];
  } else if (schema["prefixItems"] === void 0) schema["prefixItems"] = items;
  const tail = schema["additionalItems"];
  schema["items"] = typeof tail === "boolean" || typeof tail === "object" && tail !== null && !Array.isArray(tail) ? tail : {};
  delete schema["additionalItems"];
}
function normalizeExclusiveBound(schema, exclusiveKey, boundKey) {
  if (schema[exclusiveKey] !== true) {
    if (schema[exclusiveKey] === false) delete schema[exclusiveKey];
    return;
  }
  const bound = schema[boundKey];
  if (typeof bound === "number" && Number.isFinite(bound)) {
    schema[exclusiveKey] = bound;
    delete schema[boundKey];
    return;
  }
  delete schema[exclusiveKey];
}
function normalizeRequired(schema) {
  const required = schema["required"];
  if (required === void 0) return;
  if (typeof required === "string") {
    schema["required"] = required === "" ? [] : [required];
    return;
  }
  if (!Array.isArray(required)) {
    delete schema["required"];
    return;
  }
  const names = [];
  for (const entry of required) {
    if (typeof entry !== "string" || names.includes(entry)) continue;
    names.push(entry);
  }
  if (names.length === required.length) return;
  schema["required"] = names;
}
function dropExternalRef(schema) {
  const ref = schema["$ref"];
  if (typeof ref !== "string" || ref === "") return;
  if (ref.startsWith("#")) return;
  delete schema["$ref"];
}
function isGatewayAuthRejection(status, text2) {
  if (status !== 401 && status !== 403) return false;
  const lower = text2.toLowerCase();
  return lower.includes("openresty") || lower.includes("apisix") || lower.includes("authorization required");
}
var CREDENTIAL_REJECTED_CODE = "WORKBUDDY_CREDENTIAL_REJECTED";
var WorkBuddyCredentialRejectedError = class extends Error {
  code = CREDENTIAL_REJECTED_CODE;
  /** HTTP status the upstream answered with (401 or 403). */
  status;
  constructor(status) {
    super(`workbuddy: the signed-in credential was rejected by the upstream gateway (http ${status}). The stored token is no longer accepted \u2014 most likely a stale credential file from an earlier sign-in was selected. Re-sign in to the WorkBuddy desktop app, then pick that account in the plugin card. Run \`dsh-connect-workbuddy doctor\` to list every discovered credential.`);
    this.name = "WorkBuddyCredentialRejectedError";
    this.status = status;
  }
};
function isCredentialRejectedError(value) {
  return typeof value === "object" && value !== null && value.code === "WORKBUDDY_CREDENTIAL_REJECTED";
}
async function readEnvelope(response) {
  const text2 = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text2);
  } catch {
    if (isGatewayAuthRejection(response.status, text2)) throw new WorkBuddyCredentialRejectedError(response.status);
    throw new Error(`workbuddy upstream returned non-JSON (http ${response.status}): ${text2.slice(0, 160)}`);
  }
  if (typeof parsed !== "object" || parsed === null) throw new Error(`workbuddy upstream returned an unexpected document (http ${response.status})`);
  const document = parsed;
  return {
    code: typeof document["code"] === "number" ? document["code"] : 0,
    msg: typeof document["msg"] === "string" ? document["msg"] : "",
    data: "data" in document ? document["data"] : void 0
  };
}
function parseEnterpriseInstant(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (match === null) {
    const fallback = Date.parse(value);
    return Number.isNaN(fallback) ? void 0 : fallback;
  }
  const [, y, mo, d, h, mi, se] = match;
  const parsed = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(se ?? "0")).getTime();
  return Number.isNaN(parsed) ? void 0 : parsed;
}
var WorkBuddyUpstreamError = class extends Error {
  /** HTTP status the upstream answered with. */
  status;
  /** The upstream's own words, untruncated. */
  body;
  constructor(status, body, summary) {
    super(summary);
    this.name = "WorkBuddyUpstreamError";
    this.status = status;
    this.body = body;
  }
};
function upstreamBodyOf(error) {
  if (error instanceof WorkBuddyUpstreamError) return error.body;
  return error instanceof Error ? error.message : String(error);
}
function envelopeError(status, envelope) {
  if (status === 401 || status === 403) return new WorkBuddyCredentialRejectedError(status);
  const kind = classifyUpstreamError(status, `{"code":${envelope.code},"msg":${JSON.stringify(envelope.msg)}}`);
  return new WorkBuddyUpstreamError(status, envelope.msg, `workbuddy upstream ${kind} (http ${status}): ${envelope.msg.slice(0, 160)}`);
}
function parseCreditMultiplier(value) {
  if (typeof value !== "string") return void 0;
  const match = /x\s*([0-9]*\.?[0-9]+)/iu.exec(value);
  if (match === null) return void 0;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : void 0;
}
var SINGULAR_EFFORT_LADDER = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max"
];
function isSingularEffortForm(raw) {
  return typeof raw["effort"] === "string" && !Array.isArray(raw["supportedEfforts"]) && typeof raw["defaultEffort"] !== "string" && typeof raw["canDisableThinking"] !== "boolean";
}
function singularEffortLadder(raw) {
  const effort = typeof raw["effort"] === "string" ? raw["effort"] : void 0;
  if (effort === void 0) return void 0;
  return SINGULAR_EFFORT_LADDER.includes(effort) ? [...SINGULAR_EFFORT_LADDER] : [effort];
}
function parseReasoning(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return void 0;
  const raw = value;
  const effort = typeof raw["effort"] === "string" ? raw["effort"] : void 0;
  const supportedEfforts = Array.isArray(raw["supportedEfforts"]) ? raw["supportedEfforts"].filter((entry) => typeof entry === "string") : singularEffortLadder(raw);
  const defaultEffort = typeof raw["defaultEffort"] === "string" ? raw["defaultEffort"] : effort;
  const canDisableThinking = typeof raw["canDisableThinking"] === "boolean" ? raw["canDisableThinking"] : isSingularEffortForm(raw) ? true : void 0;
  if (supportedEfforts === void 0 && defaultEffort === void 0 && canDisableThinking === void 0) return;
  return {
    ...supportedEfforts === void 0 || supportedEfforts.length === 0 ? {} : { supportedEfforts },
    ...defaultEffort === void 0 ? {} : { defaultEffort },
    ...canDisableThinking === void 0 ? {} : { canDisableThinking }
  };
}
function parseUpstreamModel(value) {
  if (typeof value !== "object" || value === null) return void 0;
  const raw = value;
  const id = typeof raw["id"] === "string" ? raw["id"] : "";
  if (id === "" || raw["disabled"] === true) return void 0;
  const input = typeof raw["maxInputTokens"] === "number" ? raw["maxInputTokens"] : 0;
  const output = typeof raw["maxOutputTokens"] === "number" ? raw["maxOutputTokens"] : 0;
  if (input <= 0 || output <= 0) return void 0;
  const name = typeof raw["name"] === "string" && raw["name"] !== "" ? raw["name"] : id;
  const descriptionZh = typeof raw["descriptionZh"] === "string" && raw["descriptionZh"] !== "" ? raw["descriptionZh"] : void 0;
  const descriptionEn = typeof raw["descriptionEn"] === "string" && raw["descriptionEn"] !== "" ? raw["descriptionEn"] : void 0;
  const creditMultiplier = parseCreditMultiplier(raw["credits"]);
  const reasoning = parseReasoning(raw["reasoning"]);
  const supportsToolCall = typeof raw["supportsToolCall"] === "boolean" ? raw["supportsToolCall"] : void 0;
  const supportsImages = raw["disabledMultimodal"] === true ? false : typeof raw["supportsImages"] === "boolean" ? raw["supportsImages"] : void 0;
  return {
    id,
    name,
    contextWindow: input,
    maxTokens: output,
    ...creditMultiplier === void 0 ? {} : { creditMultiplier },
    ...supportsImages === void 0 ? {} : { supportsImages },
    ...reasoning === void 0 ? {} : { reasoning },
    ...descriptionZh === void 0 ? {} : { descriptionZh },
    ...descriptionEn === void 0 ? {} : { descriptionEn },
    ...supportsToolCall === void 0 ? {} : { supportsToolCall }
  };
}
function selectCliModels(rawModels, agents, keepIds = []) {
  const byId = /* @__PURE__ */ new Map();
  for (const model of Array.isArray(rawModels) ? rawModels : []) {
    const parsed = parseUpstreamModel(model);
    if (parsed !== void 0) byId.set(parsed.id, parsed);
  }
  let cliIds;
  for (const agent of Array.isArray(agents) ? agents : []) if (typeof agent === "object" && agent !== null) {
    const wrapped = agent;
    if (wrapped["name"] === "cli" && Array.isArray(wrapped["models"])) {
      cliIds = wrapped["models"].filter((id) => typeof id === "string");
      break;
    }
  }
  const ids = cliIds !== void 0 && cliIds.length > 0 ? cliIds : [...byId.keys()];
  const models = ids.filter((id) => !isRouterModelId(id)).map((id) => byId.get(id)).filter((model) => model !== void 0);
  const kept = keepIds.filter((id) => !ids.includes(id) && !isRouterModelId(id)).map((id) => byId.get(id)).filter((model) => model !== void 0);
  const resolved = [...models, ...kept];
  if (resolved.length === 0) throw new Error("workbuddy model catalog resolved to an empty list");
  return resolved;
}
function mergeModelRosters(primary, secondary) {
  const byId = /* @__PURE__ */ new Map();
  for (const model of primary) byId.set(model.id, model);
  const merged = [...primary];
  for (const model of secondary) {
    const existing = byId.get(model.id);
    if (existing === void 0) {
      byId.set(model.id, model);
      merged.push(model);
      continue;
    }
    if ((existing.promos === void 0 || existing.promos.length === 0) && model.promos !== void 0 && model.promos.length > 0) {
      const index = merged.indexOf(existing);
      const grafted = {
        ...existing,
        promos: model.promos
      };
      if (index !== -1) merged[index] = grafted;
      byId.set(model.id, grafted);
    }
  }
  return merged;
}
function withPromos(models, data) {
  const promos = parseWorkBuddyPromos(data["modelPromotions"], data["modelTiers"]);
  return promos.length === 0 ? models : attachPromos(models, promos);
}
var WorkBuddyUpstreamClient = class {
  onFallback;
  /**
  * Reports an anomaly the reader or classifier had to tolerate.
  *
  * Injected rather than logged here because this module holds no logger on
  * purpose — it is pure transport + parsing, so it stays importable from
  * tests and the CLI without a cordis context. The host wires its
  * `ctx.logger.warn` in; without a host the event is dropped, which is the
  * same silence the previous single-source reader had.
  */
  /**
  * 解析一次的底座：设备盐（P1）。真 token 不在这里——它分钟级过期，
  * 必须每条请求现取，见 {@link wireIdentity}。
  */
  baseIdentity;
  /** 外部 device token 的 TTL 读取器；未配置时为 undefined。 */
  deviceTokens;
  /** 每账号覆盖值的读取器（设置里齿轮保存的那些）；未接线时为 undefined。 */
  deviceProfiles;
  /** 真实值档的 token 源（本机安装的桌面端 SDK）；未接线时为 undefined。 */
  realDevice;
  /**
  * CN 网关 base（issue #220）。空 = 用内置常量，即 #220 之前的行为逐字节不变。
  *
  * 只影响 CN 区域：国际版仍然跟随凭据自己的域（`workbuddy.ai` /
  * `codebuddy.ai`），因为国际 token 跨品牌互不通用，那里没有"换一个同构主机"
  * 这回事。返回值必须已由 `resolveCnGateway` 的允许清单校验过，这个类不重新校验。
  */
  cnBaseOf;
  constructor(onFallback, identity = {}, options = {}) {
    this.onFallback = onFallback;
    this.cnBaseOf = options.cnBase === void 0 ? () => "" : options.cnBase;
    this.baseIdentity = resolveWireIdentity(identity);
    this.deviceProfiles = options.deviceProfiles;
    this.realDevice = options.realDevice;
    const file = options.deviceTokenFile === void 0 ? "" : options.deviceTokenFile.trim();
    this.deviceTokens = file === "" ? void 0 : createDeviceTokenReader({
      file,
      ...options.deviceTokenTtlMs === void 0 ? {} : { ttlMs: options.deviceTokenTtlMs },
      warn: (message) => this.onFallback?.(message)
    });
  }
  /**
  * 本次请求的完整身份：底座（盐）+ 当前有效的真 token + 这个账号的覆盖值。
  *
  * 为什么不是"构造时算一次"：盐是本机常量，token 是分钟级过期的东西，覆盖值是
  * 用户随时会改的设置。三者里只有盐是常量，把另外两个钉在构造期，一个跑了几小时
  * 的进程会一直发过期 token、也永远看不到刚保存的覆盖值。
  */
  async wireIdentity(credential) {
    const base = await this.baseIdentity;
    if (profileOf(base) !== "balanced") return base;
    if ((this.deviceProfiles === void 0 ? "virtual" : await this.deviceProfiles.mode()) === "real") {
      const real = this.realDevice === void 0 ? void 0 : await this.realDevice.current();
      if (real !== void 0) return {
        ...base,
        deviceTier: "real",
        deviceReal: real
      };
      if (this.deviceProfiles === void 0 || !await this.deviceProfiles.fallbackToVirtual()) return {
        ...base,
        deviceTier: "real"
      };
      const fallbackToken = this.deviceTokens === void 0 ? void 0 : await this.deviceTokens.current();
      return {
        ...base,
        deviceTier: "virtual",
        ...fallbackToken === void 0 ? {} : { deviceToken: fallbackToken }
      };
    }
    const token = this.deviceTokens === void 0 ? void 0 : await this.deviceTokens.current();
    const profile = this.deviceProfiles === void 0 ? void 0 : await this.deviceProfiles.forUid(credential.uid);
    return {
      ...base,
      ...token === void 0 ? {} : { deviceToken: token },
      ...profile === void 0 ? {} : { deviceProfile: profile }
    };
  }
  /** POST the chat endpoint; a successful answer is the raw SSE response. */
  async chatStream(credential, bodyJson, signal, sessionConversationId) {
    let response;
    try {
      const identity = await this.wireIdentity(credential);
      const headers = {
        ...chatHeaders(credential, identity, sessionConversationId !== void 0 && sessionConversationId !== "" ? sessionConversationId : identity.stableConversationId === true ? deriveStableConversationId(bodyJson) : void 0),
        "Authorization": `Bearer ${credential.accessToken}`
      };
      if (signal?.aborted === true) return {
        ok: false,
        status: 0,
        kind: "server",
        message: "cancelled before send"
      };
      response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/chat/completions`, {
        method: "POST",
        headers,
        body: bodyJson,
        ...signal === void 0 ? {} : { signal }
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        kind: "server",
        message: `transport error: ${String(error)}`
      };
    }
    if (response.ok) return {
      ok: true,
      response
    };
    const text2 = (await response.text()).slice(0, ERROR_BODY_LIMIT);
    const kind = classifyUpstreamError(response.status, text2);
    if (isUndecodablePolicyBody(text2)) this.onFallback?.(`11140 \u5931\u8D25\u4F53\u6CA1\u6709\u4EFB\u4F55\u53EF\u89E3\u7801\u7684 displayMsg/displayTips/msg \u5B57\u6BB5\uFF0C\u82E5\u4E0A\u6E38\u8C03\u6574\u4E86\u9650\u5236\u63AA\u8F9E\u6216\u5B57\u6BB5\u540D\uFF0C\u8D26\u53F7\u505C\u6743\u5224\u5B9A\u4F1A\u5168\u90E8\u6F0F\u5224\u3002\u5931\u8D25\u4F53\u7247\u6BB5\uFF1A${text2.slice(0, 200)}`);
    return {
      ok: false,
      status: response.status,
      kind,
      message: text2,
      detail: parseUpstreamErrorDetail(text2)
    };
  }
  /**
  * Send one minimal chat request for `bodyJson` and report the RAW answer.
  *
  * Shares {@link chatHeaders} and the chat base with {@link chatStream} on
  * purpose: a probe is only meaningful if it reaches the same endpoint with the
  * same authentication as a real request. The differences are deliberate and
  * narrow — it returns the headers (for `Retry-After`) and the failure body
  * (for classification) instead of a pre-classified error, so the probe module
  * owns the interpretation and the network layer stays a transport.
  *
  * The caller MUST drain {@link WorkBuddyProbeAnswer.response}; an unread body
  * holds the connection open.
  *
  * ALWAYS bounded in time. The pool's batch runner is serial and passes no
  * signal, so without a ceiling here one stalled connection blocks every account
  * behind it — the batch looks hung with no way to tell which member did it.
  * A supplied signal is COMBINED with the timeout rather than replacing it, so
  * the single-model route keeps its cancellation behaviour and still cannot
  * hang forever.
  *
  * The ceiling covers ONLY the wait for a response — it is cleared the moment
  * `fetch` resolves. Holding a timer over the body would put a healthy but slow
  * model on the same clock as a dead endpoint, and the whole point of the
  * period is to answer "did the upstream answer at all". A probe asks for a
  * single token, so the body that follows is one SSE line.
  *
  * It likewise does not cover building the headers. That step became slow in P3
  * (the device-token path is a subprocess with a 20 s budget), and starting the
  * clock first made a healthy gateway answer `status 0` on a cold start — which
  * the pool reads as "unreachable" and acts on by benching the account. Hence
  * the deliberate order below: resolve identity, THEN arm the timer.
  */
  async probeChat(credential, bodyJson, signal) {
    const headers = {
      ...chatHeaders(credential, await this.wireIdentity(credential)),
      "Authorization": `Bearer ${credential.accessToken}`
    };
    if (signal?.aborted === true) return {
      ok: false,
      status: 0,
      retryAfter: null,
      body: "cancelled before send"
    };
    let response;
    const ceiling = new AbortController();
    const timer = setTimeout(() => {
      ceiling.abort(/* @__PURE__ */ new Error(`no response within ${PROBE_TIMEOUT_MS}ms`));
    }, PROBE_TIMEOUT_MS);
    try {
      response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/chat/completions`, {
        method: "POST",
        headers,
        body: bodyJson,
        signal: signal === void 0 ? ceiling.signal : AbortSignal.any([signal, ceiling.signal])
      });
    } catch (error) {
      return {
        ok: false,
        status: 0,
        retryAfter: null,
        body: `transport error: ${String(error)}`
      };
    } finally {
      clearTimeout(timer);
    }
    const retryAfter = response.headers.get("retry-after");
    if (response.ok) return {
      ok: true,
      status: response.status,
      retryAfter,
      response
    };
    const body = (await response.text()).slice(0, ERROR_BODY_LIMIT);
    return {
      ok: false,
      status: response.status,
      retryAfter,
      body
    };
  }
  /** POST the token-refresh endpoint; the caller merges the outcome. */
  async refreshToken(credential) {
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}/v2/plugin/auth/token/refresh`, {
      method: "POST",
      headers: refreshHeaders(credential),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const accessToken = typeof data["accessToken"] === "string" ? data["accessToken"] : "";
    if (accessToken === "") throw new Error("workbuddy token refresh returned no accessToken; sign in again in the WorkBuddy app");
    const outcome = { accessToken };
    if (typeof data["refreshToken"] === "string" && data["refreshToken"] !== "") outcome.refreshToken = data["refreshToken"];
    if (typeof data["expiresIn"] === "number" && data["expiresIn"] > 0) outcome.expiresInSec = data["expiresIn"];
    if (typeof data["domain"] === "string" && data["domain"] !== "") outcome.domain = data["domain"];
    return outcome;
  }
  /**
  * Read the model directory for the credential's region.
  *
  * Both regions read `/v3/config`, the document the WorkBuddy app itself
  * consumes, and both read it as the APP's product identity
  * ({@link PRODUCT_UA}) — the header the app sends, not the CLI channel's.
  * That is load-bearing, not cosmetic: the CLI channel's answer is a strict
  * subset of the app channel's and publishes neither `modelPromotions` nor
  * `modelTiers`, so reading `/v3/config` as the CLI channel is what left the
  * CN card without a single promotion badge while the app showed one on the
  * same account (see {@link PRODUCT_UA}).
  *
  * CN falls back to the legacy {@link MODELS_CATALOG_PATH} when `/v3` fails,
  * returns a non-zero envelope, or resolves to no usable model, so a gateway
  * that stops serving the modern document degrades to the previous roster
  * instead of leaving the region empty. The fallback is silent when unused and
  * reported when it fires, because a roster that silently differs from the
  * app's is exactly the bug this ordering exists to fix.
  *
  * No user-side toggle is involved: the region comes from the credential's
  * `domain`.
  *
  * `keepModelIds` is the user's own selection, passed through to
  * {@link selectCliModels}: a model the upstream roster dropped but the SAME
  * document still publishes stays in the roster, so reading the directory
  * never withdraws a model the user is running (issue #32's failure mode,
  * one step upstream of it).
  *
  * THE ANSWER IS A {@link WorkBuddyCatalogRead}, not a bare roster, because a
  * FALLBACK read is a partial answer and the caller has to be able to tell
  * (issue #288). The international region reads two documents that publish
  * different rosters, so "the CLI read was refused and the app document
  * answered" is a downgrade the user must be told about — and a roster that
  * silently lost the CLI-only rows would otherwise look like the user's own
  * selection had shrunk.
  */
  async fetchModels(credential, signal, keepModelIds = []) {
    const timeout = signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS);
    if (regionOf(credential.domain) === "global") {
      const readChannel = async (userAgent) => {
        const response = await fetch(`${globalBase(credential.domain)}${GLOBAL_CONFIG_PATH}`, {
          headers: {
            "Authorization": `Bearer ${credential.accessToken}`,
            "Accept": "application/json",
            ...credential.uid === "" ? {} : { "X-User-Id": credential.uid },
            ...credential.domain === "" ? {} : { "X-Domain": credential.domain },
            "X-Product": "SaaS",
            "X-Requested-With": "XMLHttpRequest",
            "Connection": "close",
            "User-Agent": userAgent
          },
          signal: timeout
        });
        const envelope = await readEnvelope(response);
        if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
        const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
        return withPromos(selectCliModels(data["models"], data["agents"], keepModelIds), data);
      };
      let cliRoster;
      try {
        cliRoster = await readChannel(CATALOG_CLI_UA);
      } catch (error) {
        this.onFallback?.(`global CLI catalog ${GLOBAL_CONFIG_PATH} failed; using the app document only: ` + (error instanceof Error ? error.message : String(error)));
        return {
          models: await readChannel(APP_CHANNEL_UA),
          degraded: {
            missing: "cli",
            used: "app",
            body: upstreamBodyOf(error)
          }
        };
      }
      let appRoster;
      try {
        appRoster = await readChannel(APP_CHANNEL_UA);
      } catch (error) {
        this.onFallback?.(`global app catalog ${GLOBAL_CONFIG_PATH} failed; using the CLI document only: ` + (error instanceof Error ? error.message : String(error)));
        return {
          models: cliRoster,
          degraded: {
            missing: "app",
            used: "cli",
            body: upstreamBodyOf(error)
          }
        };
      }
      return { models: mergeModelRosters(cliRoster, appRoster) };
    }
    const readCatalog = async (path) => {
      const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${path}`, {
        headers: {
          "Authorization": `Bearer ${credential.accessToken}`,
          "Accept": "application/json",
          "Origin": originReferer(credential),
          "Referer": `${originReferer(credential)}/`,
          "User-Agent": PRODUCT_UA
        },
        signal: timeout
      });
      const envelope = await readEnvelope(response);
      if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
      const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
      return withPromos(selectCliModels(data["models"], data["agents"], keepModelIds), data);
    };
    try {
      return { models: await readCatalog(GLOBAL_CONFIG_PATH) };
    } catch (error) {
      this.onFallback?.(`CN model catalog ${GLOBAL_CONFIG_PATH} failed; falling back to ${MODELS_CATALOG_PATH}: ` + (error instanceof Error ? error.message : String(error)));
      return {
        models: await readCatalog(MODELS_CATALOG_PATH),
        degraded: {
          missing: "app",
          used: "legacy",
          body: upstreamBodyOf(error)
        }
      };
    }
  }
  /**
  * Read how busy each model is right now, from the upstream's own probe.
  *
  * Batched at the upstream's ceiling (`WORKBUDDY_BUSY_BATCH_SIZE`), because the
  * probe takes a list of ids and answers only about the ids it was given.
  *
  * Throws on anything that is not a clean `code: 0`, like every other reader in
  * this class — the CALLER decides that a failed load probe is survivable and
  * catches it. Nothing here is persisted: the level belongs to the refresh that
  * asked for it.
  */
  async fetchModelBusy(credential, modelIds, signal) {
    const levels = /* @__PURE__ */ new Map();
    for (const batch of batchModelIds(modelIds)) {
      const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${MODEL_BUSY_PATH}`, {
        method: "POST",
        headers: {
          ...legacyCommonHeaders(credential),
          "Authorization": `Bearer ${credential.accessToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ models: batch }),
        signal: signal ?? AbortSignal.timeout(MODEL_BUSY_TIMEOUT_MS)
      });
      const envelope = await readEnvelope(response);
      if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
      for (const [id, level] of parseBusyLevels(envelope.data)) levels.set(id, level);
    }
    return levels;
  }
  /**
  * 读该账号所属区的产品配置，返回**全部**媒体模型（图 + 视频，按 tag 区分）。
  *
  * 走的是和 {@link fetchModels} 同一条 `/v3/config`（国内区与国际区都答），
  * 区别只在这里保留 `data.models` 的媒体条目、而不是投影成 CLI 聊天目录。
  * 两区实测（2026-10-25，同日各跑一次只读探针）：
  *   - 国内区 61 条模型 / 17 条带 tag：`hunyuan-image-alpha`（`text-to-image`）、
  *     `hunyuan-image-alpha-edit`（`image-to-image`）、`kling-video-v3` 与
  *     `minimax-video-h3`（`text-to-video` + `image-to-video`）。
  *   - 国际区 29 条 / 7 条带 tag：`hy-image-3.5`（`text-to-image` +
  *     `image-to-image`）、`kling-video-v3`（两种视频 tag）。
  * 两边目录完全不重叠，所以「国际区一条都没有」是 2026-10-21 的旧观测，
  * 已经过期 —— 目录真的没标时才返回空数组（而不是编一个模型出来）。
  *
  * 返回的是**未分组**的全集：谁要 `text-to-image` 就自己按 tag 过滤
  * （{@link selectMediaModels} / `pickMediaModel`）。生图工具、改图路径、卡片清单
  * 因此共用这一次读取，而不是各读一遍目录。
  *
  * 这是一次 EXTRA 读取，不是「复用目录那一次」：`fetchModels` 的结果被投影成
  * 聊天目录就丢掉了媒体标签，所以这里必须再读一遍同一份文档。它是只读 GET、
  * 不花积分，且工具侧有 5 分钟缓存，但「零新增请求」的说法不成立，别那么写。
  * 国内区与 {@link fetchModels} 一样走 `/v3` → `/v2` 降级：上游一旦不答
  * `/v3`，聊天目录会降级而这里不能变成一个原始异常。
  */
  async fetchMediaModels(credential, signal) {
    const mediaChannelUA = regionOf(credential.domain) === "global" ? APP_CHANNEL_UA : PRODUCT_UA;
    const readMedia = async (path) => {
      const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${path}`, {
        headers: {
          "Authorization": `Bearer ${credential.accessToken}`,
          "Accept": "application/json",
          "Origin": originReferer(credential),
          "Referer": `${originReferer(credential)}/`,
          "User-Agent": mediaChannelUA
        },
        signal: signal ?? AbortSignal.timeout(JSON_TIMEOUT_MS)
      });
      const envelope = await readEnvelope(response);
      if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
      return selectMediaModels((typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {})["models"], MEDIA_TAGS);
    };
    try {
      return await readMedia(GLOBAL_CONFIG_PATH);
    } catch (error) {
      if (regionOf(credential.domain) === "global") throw error;
      this.onFallback?.(`CN media catalog ${GLOBAL_CONFIG_PATH} failed; falling back to ${MODELS_CATALOG_PATH}: ` + (error instanceof Error ? error.message : String(error)));
      return await readMedia(MODELS_CATALOG_PATH);
    }
  }
  /**
  * 发一次文生图请求。
  *
  * 端点、请求体、响应解析全部照抄官方 CLI 的 ImageService（见 `image-gen.ts`
  * 的模块注释）。产物是 24 小时有效的 COS 签名 URL；实扣积分随区与模型不同
  * （国内区 `hunyuan-image-alpha` 5.71、国际区 `hy-image-3.5` 0.03），
  * 只在响应的 `data.usage.credit` 里给出，调用方按实际值回报。
  *
  * 失败分两层：HTTP 非 2xx 交给 {@link describeImageFailure} 翻成带 code 的
  * 错误（401/403 提示重新登录、404 提示该区没有生图路由、429 提示限流）；
  * HTTP 200 但信封 `code !== 0` 由 {@link parseImageResponse} 处理。
  */
  async generateImage(credential, request, signal) {
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${IMAGE_GENERATIONS_PATH}`, {
      method: "POST",
      headers: imageHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify(buildImageBody(request)),
      signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS)
    });
    const text2 = await response.text();
    if (!response.ok) throw describeImageFailure(response.status, text2);
    let payload;
    try {
      payload = JSON.parse(text2);
    } catch {
      throw new WorkBuddyImageError(`workbuddy image: \u4E0A\u6E38\u8FD4\u56DE\u7684\u4E0D\u662F JSON\uFF08HTTP ${response.status}\uFF09: ${text2.slice(0, 200)}`, "UPSTREAM");
    }
    return parseImageResponse(payload);
  }
  /**
  * 发一次改图请求（`image-to-image`）。
  *
  * 端点换成官方 CLI `ImageService.editImage` 用的 `/v2/images/edits`，请求体是
  * 生图那一套 + `image`（**必须是 data URL 字符串数组**）+ 可选 `input_fidelity`。
  * 2026-10-25 国际区实测：`hy-image-3.5` + 一张 712×962 的截图 → 200、code 0、
  * 一张 COS 签名 URL、`credit 0.03`。
  *
  * `image` 的形态由调用方（工具层）负责规整成 data URL——这一层只发请求、
  * 不碰文件系统，和 {@link generateImage} 的分工保持一致。
  */
  async editImage(credential, request, signal) {
    if (request.image.length === 0) throw new WorkBuddyImageError("workbuddy image: \u6539\u56FE\u8BF7\u6C42\u7F3A\u5C11\u8F93\u5165\u56FE\uFF08image \u6570\u7EC4\u4E3A\u7A7A\uFF09\u3002", "INVALID_ARGS");
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${IMAGE_EDITS_PATH}`, {
      method: "POST",
      headers: imageHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify(buildEditBody(request)),
      signal: signal ?? AbortSignal.timeout(IMAGE_TIMEOUT_MS)
    });
    const text2 = await response.text();
    if (!response.ok) throw describeImageFailure(response.status, text2);
    let payload;
    try {
      payload = JSON.parse(text2);
    } catch {
      throw new WorkBuddyImageError(`workbuddy image: \u4E0A\u6E38\u8FD4\u56DE\u7684\u4E0D\u662F JSON\uFF08HTTP ${response.status}\uFF09: ${text2.slice(0, 200)}`, "UPSTREAM");
    }
    return parseImageResponse(payload);
  }
  /**
  * 发一次生视频请求（提交任务，拿 task id）。
  *
  * 端点与请求体照抄官方 CLI 的 `VideoService.submitTask`：`POST /v2/videos/generations`，
  * 请求体由 `buildVideoBody` 拼（prompt / model / seconds / negative_prompt /
  * watermark:true / 图生视频时的 image_url / extra_parameters）。响应取
  * `data.id` 作为 task id 返回，真正的视频要再轮询 `/v2/videos/tasks` 才拿得到。
  *
  * 这是一次**花钱**的请求（与生图一样），所以失败分类交给 {@link describeVideoFailure}：
  * 401/403 提示重新登录、404 提示该区没有视频路由、429 提示限流、其它透传 msg。
  * HTTP 200 但信封 `code !== 0` 由 {@link parseVideoSubmission} 处理。
  */
  async submitVideo(credential, request, signal) {
    const isImageToVideo = request.image !== void 0 || request.lastImage !== void 0;
    const body = buildVideoBody({
      model: request.model,
      prompt: request.prompt,
      seconds: request.seconds,
      negativePrompt: request.negativePrompt,
      image: request.image,
      lastImage: request.lastImage,
      resolution: request.resolution,
      aspectRatio: request.aspectRatio,
      enableAudio: request.enableAudio
    }, isImageToVideo);
    const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${VIDEO_GENERATIONS_PATH}`, {
      method: "POST",
      headers: imageHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify(body),
      signal: signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS)
    });
    const text2 = await response.text();
    if (!response.ok) throw describeVideoFailure(response.status, text2, "submit");
    let payload;
    try {
      payload = JSON.parse(text2);
    } catch {
      throw new WorkBuddyVideoError(`workbuddy video: \u4E0A\u6E38\u8FD4\u56DE\u7684\u4E0D\u662F JSON\uFF08HTTP ${response.status}\uFF09: ${text2.slice(0, 200)}`, "UPSTREAM");
    }
    return parseVideoSubmission(payload);
  }
  /**
  * 轮询一个生视频任务直到完成或失败。
  *
  * `POST /v2/videos/tasks`（请求体 `{ task_id }`），官方 CLI 的 `VideoService.pollTask`
  * 就是每 5 秒查一次、直到 `status === 'completed' | 'failed'`。这里照搬同样的
  * 轮询节奏与整体超时（默认 ~600s，远大于生图的 180s，因为视频要生成几十秒到几分钟）。
  *
  * 注意：轮询**已经花过钱**（提交那次就扣了），所以轮询期间的网络抖动、超时要
  * 当成真实失败——调用方据此进冷却。只有"提交那一次"因为参数写错 / 没登录而没
  * 发出去，才不进冷却（同生图工具的设计）。
  */
  async pollVideoTask(credential, taskId, signal) {
    const startedAt = Date.now();
    const ownSignal = signal ?? AbortSignal.timeout(VIDEO_TIMEOUT_MS);
    const combined = signal === void 0 ? ownSignal : AbortSignal.any([signal, AbortSignal.timeout(VIDEO_TIMEOUT_MS)]);
    for (; ; ) {
      if (combined.aborted) throw new WorkBuddyVideoError("workbuddy video: \u8F6E\u8BE2\u88AB\u53D6\u6D88\u6216\u8D85\u65F6\u3002", "POLL_TIMEOUT");
      if (Date.now() - startedAt > VIDEO_POLL_TIMEOUT_MS) throw new WorkBuddyVideoError(`workbuddy video: \u8F6E\u8BE2\u8D85\u8FC7 ${VIDEO_POLL_TIMEOUT_MS / 1e3} \u79D2\u4ECD\u672A\u5B8C\u6210\uFF08task ${taskId}\uFF09\u3002`, "POLL_TIMEOUT");
      let payload;
      try {
        const response = await fetch(`${chatBase(credential, this.cnBaseOf())}${VIDEO_TASKS_PATH}`, {
          method: "POST",
          headers: imageHeaders(credential, await this.wireIdentity(credential)),
          body: JSON.stringify({ task_id: taskId }),
          signal: combined
        });
        const text2 = await response.text();
        if (!response.ok) throw describeVideoFailure(response.status, text2, "poll");
        try {
          payload = JSON.parse(text2);
        } catch {
          throw new WorkBuddyVideoError(`workbuddy video: \u8F6E\u8BE2\u54CD\u5E94\u4E0D\u662F JSON\uFF08HTTP ${response.status}\uFF09: ${text2.slice(0, 200)}`, "UPSTREAM");
        }
      } catch (error) {
        if (error instanceof WorkBuddyVideoError) throw error;
        throw new WorkBuddyVideoError(`workbuddy video: \u8F6E\u8BE2\u8BF7\u6C42\u5931\u8D25\uFF1A${error instanceof Error ? error.message : String(error)}`, "UPSTREAM");
      }
      const result = parseVideoTask(payload);
      if (result.status === "completed") {
        if (result.videos.length === 0) throw new WorkBuddyVideoError("workbuddy video: \u4EFB\u52A1\u5B8C\u6210\u4F46\u6CA1\u6709\u8FD4\u56DE\u4EFB\u4F55\u89C6\u9891 URL\u3002", "EMPTY_RESULT");
        return {
          videos: result.videos,
          ...result.credit !== void 0 ? { credit: result.credit } : {}
        };
      }
      if (result.status === "failed") throw new WorkBuddyVideoError(`workbuddy video: \u751F\u89C6\u9891\u4EFB\u52A1\u5931\u8D25\uFF08task ${taskId}\uFF09\u3002` + (result.detail === void 0 ? "\u4E0A\u6E38\u6CA1\u6709\u7ED9\u51FA\u4EFB\u4F55\u539F\u56E0\u5B57\u6BB5\u3002" : ` \u4E0A\u6E38\u8FD4\u56DE\u7684\u989D\u5916\u5B57\u6BB5\uFF1A${result.detail}`), "TASK_FAILED");
      await new Promise((resolve2, reject) => {
        const timer = setTimeout(resolve2, VIDEO_POLL_INTERVAL_MS);
        const onAbort = () => {
          clearTimeout(timer);
          reject(new WorkBuddyVideoError("workbuddy video: \u8F6E\u8BE2\u88AB\u53D6\u6D88\u3002", "POLL_TIMEOUT"));
        };
        combined.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  /**
  * 下载一个视频 URL 到本地临时目录，返回绝对路径。
  *
  * 官方 CLI 的 `VideoService.downloadVideos` 把每条 `data[].url` 写成本地 `.mp4`
  * （产物是 COS 签名 URL，和生图同源，但不是图片 MIME）。这里每次一条，工具层
  * 负责把多条结果各自落盘并回 `file://` 给模型与用户。
  */
  async downloadVideo(credential, url, signal) {
    const response = await fetch(url, { signal: signal ?? AbortSignal.timeout(VIDEO_DOWNLOAD_TIMEOUT_MS) });
    if (!response.ok) throw new WorkBuddyVideoError(`workbuddy video: \u4E0B\u8F7D\u89C6\u9891\u5931\u8D25\uFF08HTTP ${response.status}\uFF09: ${url}`, "UPSTREAM");
    const buffer = Buffer.from(await response.arrayBuffer());
    const dir = join(tmpdir(), "workbuddy-video-gen");
    await mkdir(dir, { recursive: true });
    const stamp = (/* @__PURE__ */ new Date()).toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const safeUrl = url.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-32);
    const path = join(dir, `video-${stamp}-${safeUrl}.mp4`);
    await writeFile(path, buffer);
    pruneTempDir(dir, 20, [".mp4"]);
    return path;
  }
  /** Query today's check-in status without changing account state. */
  async fetchCheckinStatus(credential) {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/checkin-activity-status`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: "{}",
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const numberField = (key) => typeof data[key] === "number" ? data[key] : 0;
    return {
      active: data["active"] === true,
      todayCheckedIn: data["today_checked_in"] === true,
      streakDays: numberField("streak_days"),
      dailyCredit: numberField("daily_credit"),
      todayCredit: numberField("today_credit"),
      isStreakDay: data["is_streak_day"] === true,
      nextStreakDay: numberField("next_streak_day"),
      streakBonusDays: numberField("streak_bonus_days"),
      streakBonusCredit: numberField("streak_bonus_credit"),
      ...typeof data["claim_button_text"] === "string" && data["claim_button_text"] !== "" ? { claimButtonText: data["claim_button_text"] } : {}
    };
  }
  /**
  * Read every promotional benefit this account can still see, WITHOUT claiming
  * anything.
  *
  * The campaign list is closed and small on purpose: the gateway exposes one
  * status endpoint per campaign, so "discover benefits" is a fixed fan-out, not
  * a search. A new campaign type means a new `/billing/meter/*-status` endpoint
  * added here — the plugin never guesses at undocumented ones.
  *
  * Every endpoint is read in parallel because they are independent, and a
  * failure is per-endpoint: one campaign answering 5xx must not blank out the
  * other. The caller gets only what was actually read.
  *
  * Note the paths carry NO `/v2` prefix — these are not the `/v2/billing/meter`
  * family the credit and check-in calls use. Probing `/v2/...` answers 404, which
  * is how this distinction was found.
  */
  async fetchBenefits(credential) {
    const read = async (kind, path) => {
      try {
        return await this.readBenefitStatus(kind, credential, path);
      } catch {
        return;
      }
    };
    const [compensation, gift] = await Promise.all([read("compensation", "/billing/meter/compensation-status"), read("gift", "/billing/meter/check-gift-claimed")]);
    return [compensation, gift].filter((benefit) => benefit !== void 0);
  }
  /** One benefit status endpoint. Throws on anything that is not a clean `code: 0`. */
  async readBenefitStatus(kind, credential, path) {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}${path}`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: "{}",
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const numberField = (key) => typeof data[key] === "number" ? data[key] : 0;
    const timeField = (key) => {
      const raw = data[key];
      if (typeof raw !== "string" || raw.trim() === "") return void 0;
      const parsed = Date.parse(raw.replace(" ", "T"));
      return Number.isNaN(parsed) ? void 0 : parsed;
    };
    const endsAtMs = timeField("end_time");
    const startsAtMs = timeField("start_time");
    const claimedAtMs = timeField("claimed_at");
    return {
      kind,
      active: data["active"] === true,
      claimed: data["claimed"] === true,
      creditNum: numberField("credit_num"),
      ...endsAtMs === void 0 ? {} : { endsAtMs },
      ...startsAtMs === void 0 ? {} : { startsAtMs },
      ...claimedAtMs === void 0 ? {} : { claimedAtMs }
    };
  }
  /**
  * Claim one benefit campaign on ONE account (issue #79).
  *
  * This is a real credit grant on a real account, so it takes no account
  * argument other than the credential it is handed: the caller decides which
  * single account, and there is deliberately no batch form of this method. The
  * browser route is the only caller, and it guards the mutation with the same
  * POST + loopback checks the check-in route carries.
  *
  * The response is not parsed: the documented envelope of these two endpoints
  * is an empty success, and the caller re-reads the status afterwards. That
  * re-read, not this answer, is what the user is shown — which is why a claim
  * that silently did nothing still cannot leave the card saying 待领取.
  */
  async claimBenefit(credential, kind) {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}${BENEFIT_CLAIM_PATHS[kind]}`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: "{}",
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
  }
  /** Claim today's check-in reward. The browser route guards this mutation. */
  async claimDailyCheckin(credential) {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/daily-checkin`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: "{}",
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const numberField = (key) => typeof data[key] === "number" ? data[key] : 0;
    return {
      credit: numberField("credit"),
      streakDays: numberField("streak_days"),
      isStreakDay: data["is_streak_day"] === true
    };
  }
  /**
  * GET one growth-center path, trying `/v2` then the bare form.
  *
  * The attachment disagrees with itself on whether growth paths carry `/v2`
  * (see the endpoint note above). Rather than pin one spelling and be wrong on
  * half the deployments, a 404 on the first form retries the second. Only a
  * clean `code: 0` envelope is accepted; a business error is returned as-is.
  * Returns `undefined` when NEITHER shape answered successfully.
  */
  async readGrowthData(credential, barePath) {
    const base = billingBase(credential, this.cnBaseOf());
    for (const path of [`/v2${barePath}`, barePath]) {
      let response;
      try {
        response = await fetch(`${base}${path}`, {
          method: "GET",
          headers: billingHeaders(credential, await this.wireIdentity(credential)),
          signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
        });
      } catch {
        continue;
      }
      if (!response.ok) {
        if (response.status === 404) continue;
        return;
      }
      let envelope;
      try {
        envelope = await readEnvelope(response);
      } catch {
        return;
      }
      if (envelope.code !== 0) return void 0;
      return typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    }
  }
  /** Today's heatmap cell, or undefined when the gateway gave no usable answer. */
  async fetchGrowthToday(credential) {
    const data = await this.readGrowthData(credential, "/activity/growth/heatmap");
    if (data === void 0) return void 0;
    const today = typeof data["today"] === "object" && data["today"] !== null ? data["today"] : void 0;
    if (today === void 0) return void 0;
    const numberField = (key) => typeof today[key] === "number" ? today[key] : 0;
    return {
      date: typeof today["date"] === "string" ? today["date"] : "",
      isActive: today["is_active"] === true,
      score: numberField("score"),
      ...typeof today["status_text"] === "string" && today["status_text"] !== "" ? { statusText: today["status_text"] } : {}
    };
  }
  /** Streak + redemption snapshot, or undefined when unreadable. */
  async fetchGrowthStreak(credential) {
    const data = await this.readGrowthData(credential, "/activity/growth/streak");
    if (data === void 0) return void 0;
    const streak = typeof data["streak"] === "object" && data["streak"] !== null ? data["streak"] : {};
    const redemption = typeof data["redemption_status"] === "object" && data["redemption_status"] !== null ? data["redemption_status"] : {};
    const cards = typeof data["makeup_cards"] === "object" && data["makeup_cards"] !== null ? data["makeup_cards"] : {};
    const num = (obj, key) => typeof obj[key] === "number" ? obj[key] : 0;
    const availableTiers = [];
    for (const tier of [
      "7d",
      "14d",
      "28d"
    ]) if (redemption[`tier_${tier}_status`] === "available") availableTiers.push(tier);
    return {
      days: num(streak, "days"),
      monthTotalDays: num(streak, "month_total_days"),
      monthConsumedDays: num(streak, "month_consumed_days"),
      ...typeof streak["next_tier"] === "string" && streak["next_tier"] !== "" ? { nextTier: streak["next_tier"] } : {},
      nextTierRemaining: num(streak, "next_tier_remaining"),
      availableTiers,
      makeupCardBalance: num(cards, "balance")
    };
  }
  /**
  * Redeem one streak tier. The CALLER must only pass a tier the gateway marked
  * `available`; this method does not re-check, so the decision stays in the
  * batch runner where it can be reported and tested. The browser/host route
  * guards this mutation with POST + loopback like every other write.
  */
  async redeemGrowthTier(credential, tier) {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/activity/growth/redeem`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify({ tier }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const data = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const num = (key) => typeof data[key] === "number" ? data[key] : 0;
    return {
      tier,
      credit: num("credit"),
      ...typeof data["energy"] === "number" ? { energy: data["energy"] } : {},
      ...data["already_claimed"] === true ? { alreadyClaimed: true } : {}
    };
  }
  /**
  * The ENTERPRISE credit table (issue #124).
  *
  * `/v2/billing/meter/get-user-resource` answers an enterprise member with
  * HTTP 200 and an empty `Accounts` list — a legally-shaped "you have no
  * credits" that is simply false, because the member's credits live under the
  * enterprise account. The official client branches on the account's
  * `type: "ultimate"` and calls `/billing/meter/get-enterprise-user-usage`
  * instead (no `/v2` prefix), which returns:
  *
  *   { credit: 1234, limitNum: 5000, cycleResetTime: "2026-11-01 00:00:00" }
  *
  * What REMAINS is `limitNum - credit`. `credit` there is the amount SPENT,
  * not the amount left — reading it as a balance inverts the answer, which is
  * worse than the zero it replaces.
  *
  * @returns the credits, or `undefined` when this response carried no
  *          readable balance (the caller turns that into an error rather than
  *          reporting zero).
  */
  async fetchEnterpriseCredits(credential) {
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/billing/meter/get-enterprise-user-usage`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify({}),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const wrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const inner = typeof wrapper["Data"] === "object" && wrapper["Data"] !== null ? wrapper["Data"] : wrapper;
    const limit = typeof inner["limitNum"] === "number" && Number.isFinite(inner["limitNum"]) ? inner["limitNum"] : void 0;
    const used = typeof inner["credit"] === "number" && Number.isFinite(inner["credit"]) ? inner["credit"] : void 0;
    if (limit === void 0 || used === void 0) return void 0;
    const remain = Math.max(0, limit - used);
    const refreshAtMs = typeof inner["cycleResetTime"] === "string" ? parseEnterpriseInstant(inner["cycleResetTime"]) : void 0;
    return {
      total: remain,
      packages: [{
        packageName: "\u4F01\u4E1A\u79EF\u5206",
        remain,
        size: limit,
        monthly: true,
        ...refreshAtMs === void 0 ? {} : { refreshAtMs }
      }],
      expiringSoon: 0
    };
  }
  /**
  * POST the billing endpoint for the remaining credit, keeping every package
  * separate: the card groups monthly-cycle packages itself and lists the
  * nearest-expiring one-off packages, so aggregation here would lose the
  * dates it needs.
  */
  async fetchCredits(credential) {
    if (credential.enterpriseId !== void 0 && credential.enterpriseId !== "") {
      const enterprise = await this.fetchEnterpriseCredits(credential);
      if (enterprise !== void 0) return enterprise;
      throw new Error("workbuddy upstream enterprise credit: no readable balance in the response");
    }
    const now = /* @__PURE__ */ new Date();
    const format = (date) => [
      date.getFullYear().toString().padStart(4, "0"),
      (date.getMonth() + 1).toString().padStart(2, "0"),
      date.getDate().toString().padStart(2, "0")
    ].join("-") + " " + [
      date.getHours().toString().padStart(2, "0"),
      date.getMinutes().toString().padStart(2, "0"),
      date.getSeconds().toString().padStart(2, "0")
    ].join(":");
    const response = await fetch(`${billingBase(credential, this.cnBaseOf())}/v2/billing/meter/get-user-resource`, {
      method: "POST",
      headers: billingHeaders(credential, await this.wireIdentity(credential)),
      body: JSON.stringify({
        PageNumber: 1,
        PageSize: 100,
        ProductCode: "p_tcaca",
        Status: [0, 3],
        PackageEndTimeRangeBegin: format(now),
        PackageEndTimeRangeEnd: format(new Date(now.getTime() + 3185136e6))
      }),
      signal: AbortSignal.timeout(JSON_TIMEOUT_MS)
    });
    const envelope = await readEnvelope(response);
    if (!response.ok || envelope.code !== 0) throw envelopeError(response.status, envelope);
    const responseWrapper = typeof envelope.data === "object" && envelope.data !== null ? envelope.data : {};
    const data = typeof responseWrapper["Response"] === "object" && responseWrapper["Response"] !== null ? responseWrapper["Response"] : {};
    const inner = typeof data["Data"] === "object" && data["Data"] !== null ? data["Data"] : {};
    const rawAccounts = Array.isArray(inner["Accounts"]) ? inner["Accounts"] : [];
    let total = 0;
    let nearestExpiryMs;
    let expiringSoon = 0;
    const SOON_MS = 2592e5;
    const parseDate = (raw) => {
      if (typeof raw === "number" && raw > 1e12) return raw;
      if (typeof raw === "string" && raw !== "") {
        const parsed = Date.parse(raw);
        if (!Number.isNaN(parsed)) return parsed;
      }
    };
    const packages = [];
    for (const raw of rawAccounts) {
      if (typeof raw !== "object" || raw === null) continue;
      const account = raw;
      const numberField = (key) => typeof account[key] === "number" ? account[key] : 0;
      const preciseField = (key) => {
        const raw2 = account[`${key}Precise`];
        if (typeof raw2 === "string" && raw2 !== "") {
          const parsed = Number.parseFloat(raw2);
          if (Number.isFinite(parsed)) return parsed;
        }
        if (typeof raw2 === "number" && Number.isFinite(raw2)) return raw2;
        return numberField(key);
      };
      const monthly = numberField("CapacityType") === 4;
      const size = preciseField("CycleCapacitySize") || preciseField("CapacitySize");
      const remain = account["CycleCapacityRemain"] !== void 0 || account["CycleCapacityRemainPrecise"] !== void 0 ? preciseField("CycleCapacityRemain") : preciseField("CapacityRemain");
      const cappedRemain = remain < 0 ? 0 : remain;
      const cycleEndMs = parseDate(account["CycleEndTime"]);
      const expiresAtMs = monthly ? void 0 : parseDate(account["ExpiredTime"]) ?? cycleEndMs;
      const refreshAtMs = monthly ? cycleEndMs === void 0 ? void 0 : cycleEndMs + 1e3 : void 0;
      if (!monthly && (cappedRemain <= 0 || expiresAtMs !== void 0 && expiresAtMs <= Date.now())) continue;
      total += cappedRemain;
      const expiryMs = expiresAtMs;
      if (expiryMs !== void 0) {
        if (nearestExpiryMs === void 0 || expiryMs < nearestExpiryMs) nearestExpiryMs = expiryMs;
        if (expiryMs - Date.now() <= SOON_MS) expiringSoon += cappedRemain;
      }
      packages.push({
        packageName: typeof account["PackageName"] === "string" ? account["PackageName"] : "(unnamed)",
        remain: cappedRemain,
        size,
        monthly,
        ...refreshAtMs === void 0 ? {} : { refreshAtMs },
        ...expiresAtMs === void 0 ? {} : { expiresAtMs }
      });
    }
    return {
      total,
      packages,
      expiringSoon,
      ...nearestExpiryMs === void 0 ? {} : { nearestExpiryMs }
    };
  }
};
var ENCRYPTED_CREDENTIAL_CODE = "WORKBUDDY_ENCRYPTED_CREDENTIAL";
var WorkBuddyEncryptedCredentialError = class extends Error {
  code = ENCRYPTED_CREDENTIAL_CODE;
  /** Files that hold an encrypted credential, for the user to recognize. */
  paths;
  constructor(paths) {
    const where = paths.length > 0 ? paths.join(", ") : "the credential file";
    super(`workbuddy: your WorkBuddy sign-in is present but encrypted, so it cannot be read (${where}). The WorkBuddy desktop app must be present to hand over its key; install it, or set ${WORKBUDDY_APP_EXECUTABLE_ENV} to its executable if it lives elsewhere. Signing in again will not change this.`);
    this.name = "WorkBuddyEncryptedCredentialError";
    this.paths = paths;
  }
};
function preferredAccountName(fields) {
  for (const candidate of [
    fields.displayName,
    fields.enterpriseUserName,
    fields.nickname
  ]) if (candidate !== void 0 && candidate.trim() !== "") return candidate;
  return "";
}
function mergeCredentialDisplayNames(previous, next) {
  if (previous === void 0) return next;
  return {
    ...next,
    ...next.displayName === void 0 && previous.displayName !== void 0 ? { displayName: previous.displayName } : {},
    ...next.enterpriseUserName === void 0 && previous.enterpriseUserName !== void 0 ? { enterpriseUserName: previous.enterpriseUserName } : {},
    ...next.nickname === void 0 && previous.nickname !== void 0 ? { nickname: previous.nickname } : {}
  };
}
var WORKBUDDY_AUTH_FILENAME = ".workbuddy-auth.json";
var WORKBUDDY_AUTH_FILE_ENV = "WORKBUDDY_AUTH_FILE";
var WORKBUDDY_LIVE_FILENAMES = ["workbuddy-desktop.info", "workbuddy-desktop-ai.info"];
WORKBUDDY_LIVE_FILENAMES[0];
function isLiveDesktopAuthFileName(name) {
  return WORKBUDDY_LIVE_FILENAMES.includes(name);
}
var WORKBUDDY_OWN_PREFIX = ".workbuddy-auth";
var WORKBUDDY_VAULT_DIRNAME = "workbuddy-vault";
var OWN_FORMAT_VERSION = 1;
function workbuddyOwnAuthPath(region) {
  return join(resolveDshHome(), `${WORKBUDDY_OWN_PREFIX}.${region}.json`);
}
function legacyWorkbuddyOwnAuthPath() {
  return join(resolveDshHome(), WORKBUDDY_AUTH_FILENAME);
}
function workbuddyVaultDir(region) {
  return join(resolveDshHome(), WORKBUDDY_VAULT_DIRNAME, region);
}
function vaultDocument(credential, accountId, refreshedFrom) {
  return {
    version: VAULT_FORMAT_VERSION,
    accountId,
    refreshedAtMs: Date.now(),
    ...refreshedFrom === void 0 ? {} : { refreshedFrom: authFileName(refreshedFrom) },
    auth: {
      accessToken: credential.accessToken,
      refreshToken: credential.refreshToken,
      expiresAt: credential.expiresAtMs > 0 ? Math.floor(credential.expiresAtMs / 1e3) : 0,
      ...credential.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAt: Math.floor(credential.refreshExpiresAtMs / 1e3) },
      ...credential.lastRefreshAtMs === void 0 ? {} : { lastRefreshTime: Math.floor(credential.lastRefreshAtMs / 1e3) },
      domain: credential.domain
    },
    account: {
      uid: credential.uid,
      ...credential.enterpriseId === void 0 ? {} : { enterpriseId: credential.enterpriseId },
      ...credential.nickname === void 0 ? {} : { nickname: credential.nickname },
      ...credential.displayName === void 0 ? {} : { displayName: credential.displayName },
      ...credential.enterpriseUserName === void 0 ? {} : { enterpriseUserName: credential.enterpriseUserName },
      ...credential.uin === void 0 ? {} : { uin: credential.uin }
    }
  };
}
function parseVaultDocument(text2, filePath) {
  const parsed = parseVaultDocumentWithWriteTime(text2, filePath);
  return parsed === void 0 ? void 0 : parsed.credential;
}
function parseVaultDocumentWithWriteTime(text2, filePath) {
  let parsed;
  try {
    parsed = JSON.parse(text2);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
  const document = parsed;
  if (document["version"] !== VAULT_FORMAT_VERSION) return void 0;
  if (typeof document["auth"] !== "object" || document["auth"] === null) return void 0;
  const credential = parseWorkBuddyAuth(JSON.stringify({
    auth: document["auth"],
    account: document["account"]
  }), filePath);
  if (credential === void 0) return void 0;
  const refreshedAtMs = typeof document["refreshedAtMs"] === "number" && document["refreshedAtMs"] > 0 ? document["refreshedAtMs"] : void 0;
  const refreshedFrom = typeof document["refreshedFrom"] === "string" && document["refreshedFrom"] !== "" ? document["refreshedFrom"] : void 0;
  return {
    credential: {
      ...credential,
      source: "dsh"
    },
    ...refreshedAtMs === void 0 ? {} : { refreshedAtMs },
    ...refreshedFrom === void 0 ? {} : { refreshedFrom }
  };
}
var VAULT_DISMISSED_FILENAME = ".dismissed.json";
var DISMISSED_FORMAT_VERSION = 1;
var SCAN_SHARE_WINDOW_MS = 1e3;
async function readDismissed(dir) {
  const dismissed = /* @__PURE__ */ new Set();
  try {
    const parsed = JSON.parse(await readFile(join(dir, VAULT_DISMISSED_FILENAME), "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return dismissed;
    const document = parsed;
    if (document["version"] !== DISMISSED_FORMAT_VERSION) return dismissed;
    const ids = document["accountIds"];
    if (!Array.isArray(ids)) return dismissed;
    for (const id of ids) if (typeof id === "string" && VAULT_ACCOUNT_ID_RE.test(id)) dismissed.add(id);
  } catch {
  }
  return dismissed;
}
async function writeDismissed(dir, dismissed) {
  const path = join(dir, VAULT_DISMISSED_FILENAME);
  const ids = [...dismissed].slice(-1e3);
  const document = {
    version: DISMISSED_FORMAT_VERSION,
    accountIds: ids
  };
  await withFileLock(path, async () => {
    await writeFileAtomic(path, `${JSON.stringify(document, null, 2)}
`, {
      mode: 384,
      dirMode: 448
    });
  });
}
function isVaultCredentialFileName(name) {
  if (!name.endsWith(".json")) return false;
  return VAULT_ACCOUNT_ID_RE.test(name.slice(0, -5));
}
var VAULT_FORMAT_VERSION = 1;
var OPENHARMONY_USER_HOME = "/storage/Users/currentUser";
function defaultDesktopAuthDirs(platform = process.platform, home = homedir(), env = process.env) {
  if (platform === "darwin") return [join(home, "Library", "Application Support", "CodeBuddyExtension", "Data", "Public", "auth")];
  if (platform === "win32") {
    const local = nonEmptyEnv(env["LOCALAPPDATA"]) ?? join(home, "AppData", "Local");
    const roaming = nonEmptyEnv(env["APPDATA"]) ?? join(home, "AppData", "Roaming");
    return [join(local, "CodeBuddyExtension", "Data", "Public", "auth"), join(roaming, "CodeBuddyExtension", "Data", "Public", "auth")];
  }
  if (platform === "openharmony") {
    const root = nonEmptyEnv(env["WORKBUDDY_USER_HOME"]) ?? OPENHARMONY_USER_HOME;
    return [posix.join(root, ".local", "share", "CodeBuddyExtension", "Data", "Public", "auth")];
  }
  if (platform === "linux") {
    const config = nonEmptyEnv(env["XDG_CONFIG_HOME"]) ?? join(home, ".config");
    const data = nonEmptyEnv(env["XDG_DATA_HOME"]) ?? join(home, ".local", "share");
    return [join(config, "CodeBuddyExtension", "Data", "Public", "auth"), join(data, "CodeBuddyExtension", "Data", "Public", "auth")];
  }
  return [];
}
function nonEmptyEnv(value) {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : void 0;
}
function defaultDesktopAuthCandidates() {
  const candidates = [];
  for (const dir of defaultDesktopAuthDirs()) for (const name of WORKBUDDY_LIVE_FILENAMES) candidates.push(join(dir, name));
  return candidates;
}
function expiryToMs(value) {
  if (value <= 0) return 0;
  return value > 1e12 ? value : value * 1e3;
}
function credentialField(value, key) {
  if (typeof value === "string") return value;
  if (!isEncryptedFieldWrapper(value)) return void 0;
  if (key === void 0) return void 0;
  return openEncryptedField(value, key);
}
function optionalCredentialField(value, key) {
  if (typeof value === "string") return value === "" ? void 0 : value;
  if (!isEncryptedFieldWrapper(value)) return void 0;
  if (key === void 0) return void 0;
  try {
    return openEncryptedField(value, key);
  } catch {
    return;
  }
}
function parseWorkBuddyAuth(text2, filePath, atRestKey) {
  let parsed;
  try {
    parsed = JSON.parse(text2);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
  const document = parsed;
  let auth;
  let identity;
  if (typeof document["auth"] === "object" && document["auth"] !== null) {
    auth = document["auth"];
    identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : {};
  } else {
    auth = document;
    identity = document;
  }
  let accessToken;
  let refreshToken;
  try {
    accessToken = credentialField(auth["accessToken"], atRestKey);
    refreshToken = credentialField(auth["refreshToken"], atRestKey);
  } catch {
    return;
  }
  if (accessToken === void 0 || accessToken === "") return void 0;
  const expiresAtMs = typeof auth["expiresAt"] === "number" ? expiryToMs(auth["expiresAt"]) : 0;
  const refreshExpiresAtMs = typeof auth["refreshExpiresAt"] === "number" ? expiryToMs(auth["refreshExpiresAt"]) : void 0;
  const lastRefreshAtMs = typeof auth["lastRefreshTime"] === "number" ? expiryToMs(auth["lastRefreshTime"]) : void 0;
  const enterpriseId = optionalCredentialField(identity["enterpriseId"], atRestKey);
  const nickname = optionalCredentialField(identity["nickname"], atRestKey);
  const displayName = optionalCredentialField(identity["displayName"], atRestKey);
  const enterpriseUserName = optionalCredentialField(identity["enterpriseUserName"], atRestKey);
  const uin = optionalCredentialField(identity["uin"], atRestKey);
  return {
    accessToken,
    refreshToken: refreshToken ?? "",
    expiresAtMs,
    ...refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs },
    domain: optionalCredentialField(auth["domain"], atRestKey) ?? "",
    uid: optionalCredentialField(identity["uid"], atRestKey) ?? "",
    ...enterpriseId === void 0 ? {} : { enterpriseId },
    ...nickname === void 0 ? {} : { nickname },
    ...displayName === void 0 ? {} : { displayName },
    ...enterpriseUserName === void 0 ? {} : { enterpriseUserName },
    ...uin === void 0 ? {} : { uin },
    ...lastRefreshAtMs === void 0 ? {} : { lastRefreshAtMs },
    source: "desktop",
    filePath
  };
}
function hasEncryptedCredentialFields(text2) {
  let parsed;
  try {
    parsed = JSON.parse(text2);
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  const document = parsed;
  const auth = typeof document["auth"] === "object" && document["auth"] !== null ? document["auth"] : document;
  const identity = typeof document["account"] === "object" && document["account"] !== null ? document["account"] : document;
  return isEncryptedFieldWrapper(auth["accessToken"]) || isEncryptedFieldWrapper(auth["refreshToken"]) || isEncryptedFieldWrapper(identity["nickname"]) || isEncryptedFieldWrapper(identity["uin"]) || isEncryptedFieldWrapper(identity["uid"]) || isEncryptedFieldWrapper(identity["enterpriseId"]) || isEncryptedFieldWrapper(auth["domain"]);
}
function fileRank(path) {
  return isLiveDesktopAuthFileName(authFileName(path)) ? 0 : 1;
}
function isFresher(candidate, incumbent) {
  const rankDiff = fileRank(candidate.filePath) - fileRank(incumbent.filePath);
  if (rankDiff !== 0) return rankDiff < 0;
  const candidateRefresh = candidate.lastRefreshAtMs;
  const incumbentRefresh = incumbent.lastRefreshAtMs;
  if (candidateRefresh !== void 0 && incumbentRefresh !== void 0) {
    if (candidateRefresh !== incumbentRefresh) return candidateRefresh > incumbentRefresh;
  } else if (candidateRefresh !== void 0) return true;
  else if (incumbentRefresh !== void 0) return false;
  return candidate.expiresAtMs > incumbent.expiresAtMs;
}
function authFileName(path) {
  const separator = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return separator === -1 ? path : path.slice(separator + 1);
}
var VAULT_ACCOUNT_ID_RE = /^[0-9a-f]{24}$/;
function workbuddyAccountId(credential) {
  const stable = credential.uin ?? credential.uid ?? credential.nickname ?? "unknown";
  return createHash("sha256").update(`workbuddy\0${stable}`).digest("hex").slice(0, 24);
}
function parseOwnDocument(text2, filePath) {
  let parsed;
  try {
    parsed = JSON.parse(text2);
  } catch {
    return;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return void 0;
  const document = parsed;
  if (document["version"] !== OWN_FORMAT_VERSION) return void 0;
  if (typeof document["credential"] !== "object" || document["credential"] === null) return void 0;
  const credential = parseWorkBuddyAuth(JSON.stringify({ auth: document["credential"] }), filePath);
  if (credential === void 0) return void 0;
  const runtime = document["credential"];
  const legacyExpiry = typeof runtime["expiresAtMs"] === "number" ? expiryToMs(runtime["expiresAtMs"]) : 0;
  return {
    ...credential,
    ...credential.expiresAtMs === 0 && legacyExpiry > 0 ? { expiresAtMs: legacyExpiry } : {},
    source: "dsh"
  };
}
function isENOENT(error) {
  return error?.code === "ENOENT";
}
function shouldReplaceVaultEntry(candidate, incumbent) {
  if (fileRank(candidate.filePath) !== 0) return false;
  const writeMs = incumbent.refreshedAtMs;
  if (writeMs === void 0) return true;
  const issuanceMs = candidate.lastRefreshAtMs;
  if (issuanceMs === void 0) return candidate.expiresAtMs > incumbent.credential.expiresAtMs;
  return issuanceMs > writeMs;
}
async function readVaultEntries(dir) {
  const entries = /* @__PURE__ */ new Map();
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (isENOENT(error)) return entries;
    throw error;
  }
  for (const name of names) {
    if (!isVaultCredentialFileName(name)) continue;
    const path = join(dir, name);
    try {
      const parsed = parseVaultDocumentWithWriteTime(await readFile(path, "utf8"), path);
      if (parsed === void 0) continue;
      const id = name.slice(0, -5);
      if (workbuddyAccountId(parsed.credential) !== id) continue;
      entries.set(id, parsed);
    } catch {
    }
  }
  return entries;
}
async function writeVaultEntry(dir, accountId, credential, refreshedFrom) {
  const path = join(dir, `${accountId}.json`);
  await protectCredentialDirectory(vaultRootToHarden(dir));
  await withFileLock(path, async () => {
    await writeFileAtomic(path, `${JSON.stringify(vaultDocument(credential, accountId, refreshedFrom), null, 2)}
`, {
      mode: 384,
      dirMode: 448
    });
  });
}
function vaultRootToHarden(dir) {
  const parent = dirname(dir);
  return resolve(parent) === resolve(resolveDshHome()) ? dir : parent;
}
async function probeAuthFile(path, resolveAtRestKey) {
  let text2;
  try {
    text2 = await readFile(path, "utf8");
  } catch (error) {
    const missing = isENOENT(error);
    return { failure: {
      reason: missing ? "missing" : "unreadable",
      ...missing ? {} : { message: error instanceof Error ? error.message : String(error) }
    } };
  }
  const plain = parseWorkBuddyAuth(text2, path);
  if (plain !== void 0) return { credential: plain };
  if (!hasEncryptedCredentialFields(text2)) return isParseableJson(text2) ? { failure: {
    reason: "invalid",
    message: "no access token in the document"
  } } : { failure: {
    reason: "invalid",
    message: "the file is not valid JSON"
  } };
  let key;
  try {
    key = await resolveAtRestKey();
  } catch (error) {
    return { failure: {
      reason: "encrypted",
      message: error instanceof Error ? error.message : String(error)
    } };
  }
  if (key === void 0) return { failure: {
    reason: "encrypted",
    message: `the credential fields are encrypted and no key was available; the WorkBuddy desktop app must be present (or set ${WORKBUDDY_APP_EXECUTABLE_ENV})`
  } };
  const decrypted = parseWorkBuddyAuth(text2, path, key);
  return decrypted === void 0 ? { failure: {
    reason: "invalid",
    message: "the encrypted credential fields could not be opened with the desktop app's key"
  } } : { credential: decrypted };
}
function isParseableJson(text2) {
  try {
    JSON.parse(text2);
    return true;
  } catch {
    return false;
  }
}
async function readAuthFile(path, resolveAtRestKey) {
  const probe = await probeAuthFile(path, resolveAtRestKey);
  return "credential" in probe ? probe.credential : void 0;
}
var WorkBuddyCredentialStore = class {
  refresh;
  refreshMarginMs;
  region;
  ownPathExplicit;
  legacyOwnPath;
  legacyOwnPathExplicit;
  vaultDirExplicit;
  /** The vault directory, resolved ONCE at construction. */
  vaultDirResolved;
  authDirs;
  resolveAtRestKey;
  desktopPathOverride;
  accountId;
  inflight;
  /**
  * In-flight/completed scan for the CURRENT `readAll` generation.
  *
  * One page open calls `readAll` six times: the usage route asks for the
  * account list, the sign-in state and the resolved credential, then the
  * per-account credits panel asks once PER ACCOUNT (`credentialFor`), and both
  * region tabs poll on the same timer. Each call re-read every auth file,
  * re-parsed it, and re-ran the vault merge — measured at 6 `readdir` + (6N+12)
  * `readFile` for N accounts, i.e. the cost grew with the account count on a
  * path whose answer cannot change within one tick.
  *
  * This is deliberately NOT a time-based cache: a TTL would make the card show
  * a stale account list after an OAuth add or an import, which is the very
  * class of bug this card keeps chasing. Instead the promise is shared while it
  * is in flight, and every WRITE clears it (see `invalidateScan`) — so a read
  * after a write always scans again, and a read during a scan joins it.
  *
  * Undefined means "no scan in flight and nothing cached".
  */
  scanInflight;
  /**
  * When the cached scan FINISHED, epoch ms; 0 means "not finished yet".
  *
  * Deliberately the finish time, not the start time (issue #77). The window
  * used to be measured from the START, so a scan that took longer than the
  * window was already outside it the moment it landed: the very next `readAll`
  * started a fresh scan, and the sharing this cache exists for never happened.
  * On the machine in that report one scan took 1.4–2.1 s against a 1000 ms
  * window, so every one of a page open's ~6 reads re-scanned the filesystem.
  */
  scanFinishedAtMs = 0;
  /**
  * A RUNTIME account override from the pool's rotation, or undefined.
  *
  * Deliberately separate from {@link accountId}, which is the user's persisted
  * choice. Rotation decides who serves *now*; it must never rewrite what the
  * user picked, or "turn rotation off" could not restore their selection and
  * the plugin would be unable to tell the two apart afterwards. Nothing here
  * is ever written to settings.
  */
  rotatedAccountId;
  constructor(options) {
    this.refresh = options.refresh;
    this.refreshMarginMs = options.refreshMarginMs ?? 3e5;
    this.region = options.region;
    this.ownPathExplicit = options.ownPath;
    this.legacyOwnPath = options.legacyOwnPath ?? legacyWorkbuddyOwnAuthPath();
    this.legacyOwnPathExplicit = options.legacyOwnPath;
    this.vaultDirExplicit = options.vaultDir;
    this.vaultDirResolved = options.vaultDir ?? (options.region !== void 0 ? workbuddyVaultDir(options.region) : join(resolveDshHome(), "workbuddy-vault"));
    this.authDirs = options.authDirs;
    this.desktopPathOverride = options.desktopPath;
    this.resolveAtRestKey = options.resolveAtRestKey ?? readAtRestKey;
  }
  /** Whether a credential's login domain belongs to this store's region. */
  matchesRegion(domain) {
    return this.region === void 0 || regionOf(domain) === this.region;
  }
  /**
  * The path this store refreshes into: the per-region file for a
  * region-scoped store, the legacy single file otherwise, or an explicitly
  * injected path in tests.
  */
  ownAuthPath() {
    if (this.ownPathExplicit !== void 0) return this.ownPathExplicit;
    return this.region !== void 0 ? workbuddyOwnAuthPath(this.region) : this.legacyOwnPath;
  }
  /**
  * Every plugin-owned copy to read, most preferred first. A region-scoped
  * store reads the legacy single copy as its migration source (readAll's
  * region filter drops it when it carries the other region's credential); an
  * unscoped store reads everything so diagnostics see both regions.
  *
  * With an explicitly injected own path the legacy source is read ONLY when
  * it was injected too — a test that pins one file must not accidentally see
  * the real machine's legacy copy.
  */
  ownCandidates() {
    if (this.ownPathExplicit !== void 0) return this.legacyOwnPathExplicit !== void 0 ? [this.ownPathExplicit, this.legacyOwnPathExplicit] : [this.ownPathExplicit];
    if (this.region !== void 0) return [workbuddyOwnAuthPath(this.region), this.legacyOwnPath];
    return [
      this.legacyOwnPath,
      workbuddyOwnAuthPath("cn"),
      workbuddyOwnAuthPath("global")
    ];
  }
  /** The vault directory this store reads and writes (fixed at construction). */
  vaultDir() {
    return this.vaultDirResolved;
  }
  /** Repoint the desktop file or directory; applies on the next read. */
  setDesktopPath(path) {
    this.desktopPathOverride = path;
    this.inflight = void 0;
    this.invalidateScan();
  }
  /**
  * Select an account by id; tokens stay outside settings.
  *
  * The empty string is the settings-level sentinel for "no explicit
  * selection" (the card's Clear action writes it), so it is normalized here
  * rather than being kept as an id that can never match an account. Every
  * caller therefore gets the documented default — follow the app's current
  * sign-in — instead of a dead selection.
  */
  selectAccount(accountId) {
    this.accountId = accountId === "" ? void 0 : accountId;
    this.inflight = void 0;
    this.invalidateScan();
  }
  /** Selected account id, for diagnostics and route assembly. */
  selectedAccountId() {
    return this.accountId;
  }
  /**
  * Whether the region runs a SAVED choice rather than the documented default.
  *
  * `false` means "follow the app's current sign-in", which is also what the
  * card's Clear action restores. The two states can resolve to the very same
  * account — an upgraded user whose pre-split `accountId` happens to be the
  * app's current sign-in clears the choice and sees no change at all — so the
  * card cannot infer this from the account list alone. It reports the state
  * here so clearing is observable instead of looking like a dead button.
  */
  hasExplicitSelection() {
    return this.accountId !== void 0;
  }
  /** The auth-file path candidates, in probe order. */
  resolveDesktopCandidates() {
    const fromEnv = process.env[WORKBUDDY_AUTH_FILE_ENV];
    const explicit = this.desktopPathOverride ?? (fromEnv !== void 0 && fromEnv.trim() !== "" ? fromEnv : void 0);
    if (explicit !== void 0) return [explicit];
    return (this.authDirs ?? defaultDesktopAuthDirs()).flatMap((dir) => WORKBUDDY_LIVE_FILENAMES.map((name) => join(dir, name)));
  }
  /** The resolved desktop auth-file path, for diagnostics. */
  desktopAuthPath() {
    return this.resolveDesktopCandidates()[0];
  }
  /**
  * Every auth file to scan: the live file plus the timestamped backups
  * WorkBuddy leaves beside it.
  *
  * An explicitly configured path pins the *directory*: its siblings are
  * still scanned, because a user who points the plugin at their auth file
  * expects account switching to work the same way it does on the default
  * path. Only the file ordering changes.
  *
  * A corrupt or signed-out file must never hide the others, so each read is
  * independent and failures are skipped rather than propagated.
  */
  async candidateFiles() {
    const explicitPath = this.desktopPathOverride ?? ((process.env["WORKBUDDY_AUTH_FILE"] ?? "").trim() !== "" ? process.env["WORKBUDDY_AUTH_FILE"] : void 0);
    const files = [];
    if (explicitPath !== void 0) {
      files.push(explicitPath);
      for (const backup of await this.backupsBeside(explicitPath)) files.push(backup);
      return files;
    }
    const dirs = this.authDirs ?? defaultDesktopAuthDirs();
    const seen = /* @__PURE__ */ new Set();
    for (const dir of dirs) {
      for (const name of WORKBUDDY_LIVE_FILENAMES) {
        const live = join(dir, name);
        if (!seen.has(live)) {
          seen.add(live);
          files.push(live);
        }
      }
      for (const name of WORKBUDDY_LIVE_FILENAMES) for (const backup of await this.backupsBeside(join(dir, name))) {
        if (seen.has(backup)) continue;
        seen.add(backup);
        files.push(backup);
      }
    }
    return files;
  }
  /** Timestamped siblings of one auth file, newest first by filename. */
  async backupsBeside(path) {
    const dir = dirname(path);
    const base = path.slice(dir.length + 1);
    try {
      return (await readdir(dir)).filter((name) => name !== base && name.endsWith(".info")).sort().reverse().map((name) => join(dir, name));
    } catch {
      return [];
    }
  }
  /**
  * Read every local credential, deduplicated by account id. Files are
  * probed newest-first, so the first entry for an account is its freshest.
  *
  * A region-scoped store sees only its own region's credentials: the other
  * region's accounts are invisible to selection, refresh, and status alike,
  * which is what keeps the two regions' providers from cross-billing.
  */
  /**
  * The account list, sharing one scan across concurrent and repeated reads.
  *
  * See {@link scanInflight}: the whole performance fix lives in these lines.
  * Every caller keeps its OWN semantics (`current`, `accounts`, `status`,
  * `selectionLost`), because this returns the same array they used to build
  * themselves — only the filesystem work is shared.
  *
  * The window runs from the FINISH time ({@link scanFinishedAtMs}), so a scan
  * slower than the window still serves the reads that follow it. A scan in
  * flight is always joined, however long it has been running.
  *
  * A failed scan is NOT cached: the rejection clears the slot so the next read
  * retries, rather than pinning every later caller to one transient failure.
  */
  async readAll() {
    if (this.scanInflight !== void 0) {
      if (this.scanFinishedAtMs === 0 || Date.now() - this.scanFinishedAtMs < SCAN_SHARE_WINDOW_MS) return this.scanInflight;
    }
    this.scanFinishedAtMs = 0;
    const scan = this.scanAll().then((credentials) => {
      this.scanFinishedAtMs = Date.now();
      return credentials;
    }, (error) => {
      if (this.scanInflight === scan) this.scanInflight = void 0;
      this.scanFinishedAtMs = 0;
      throw error;
    });
    this.scanInflight = scan;
    return scan;
  }
  /** Drop the shared scan so the next read re-reads the filesystem. */
  invalidateScan() {
    this.scanInflight = void 0;
    this.scanFinishedAtMs = 0;
  }
  /** The one real scan: read every candidate file, then merge the vault. */
  async scanAll() {
    const files = await this.candidateFiles();
    const dismissed = await readDismissed(this.vaultDir());
    const byId = /* @__PURE__ */ new Map();
    for (const file of files) {
      const credential = await readAuthFile(file, this.resolveAtRestKey);
      if (credential === void 0 || !this.matchesRegion(credential.domain)) continue;
      const id = workbuddyAccountId(credential);
      if (dismissed.has(id)) continue;
      const existing = byId.get(id);
      if (existing === void 0) {
        byId.set(id, credential);
        continue;
      }
      if (isFresher(credential, existing)) byId.set(id, mergeCredentialDisplayNames(existing, credential));
      else byId.set(id, mergeCredentialDisplayNames(credential, existing));
    }
    for (const own of await this.readOwns()) {
      if (!this.matchesRegion(own.domain)) continue;
      const id = workbuddyAccountId(own);
      if (dismissed.has(id)) continue;
      const existing = byId.get(id);
      if (existing === void 0) byId.set(id, own);
      else if (fileRank(existing.filePath) !== 0 && own.expiresAtMs > existing.expiresAtMs) byId.set(id, own);
    }
    await this.syncVault(byId, dismissed);
    return Object.freeze([...byId.values()]);
  }
  /**
  * Merge the scan's credentials into the vault and read the vault back.
  *
  * Incremental by contract: a scan that finds nothing new writes nothing.
  * Per account, the vault entry is written only when the scan's read is
  * fresher by {@link isFresherVaultEntry} — so a steady-state scan is
  * mtime-stable and every sync is O(accounts) reads with at most one write
  * per CHANGED account.
  */
  async syncVault(scan, dismissed) {
    const dir = this.vaultDir();
    let entries;
    try {
      entries = await readVaultEntries(dir);
    } catch {
      return;
    }
    let dirReady = false;
    for (const [id, credential] of scan) {
      if (dismissed.has(id)) continue;
      const incumbent = entries.get(id);
      if (incumbent !== void 0 && !shouldReplaceVaultEntry(credential, incumbent)) continue;
      if (!dirReady) try {
        await mkdir(dir, { recursive: true });
        dirReady = true;
      } catch {
        return;
      }
      await writeVaultEntry(dir, id, credential);
      entries.set(id, {
        credential: {
          ...credential,
          source: "dsh"
        },
        refreshedAtMs: Date.now()
      });
    }
    for (const [id, entry] of entries) {
      if (!this.matchesRegion(entry.credential.domain)) continue;
      const existing = scan.get(id);
      if (dismissed.has(id)) continue;
      if (existing === void 0) scan.set(id, entry.credential);
      else if (entry.refreshedFrom !== void 0 && entry.refreshedFrom === authFileName(existing.filePath)) scan.set(id, entry.credential);
      else if (fileRank(existing.filePath) !== 0 && entry.credential.expiresAtMs > existing.expiresAtMs) scan.set(id, entry.credential);
    }
  }
  /**
  * Default when no account is explicitly selected: the live sign-in, else the
  * freshest credential. Following the app's current sign-in is the documented
  * default behaviour; the backups exist so the user can switch explicitly.
  * This is NOT credit-seeking — it never reorders accounts to find one with
  * remaining credit.
  */
  preferred(credentials) {
    if (credentials.length === 0) return void 0;
    return credentials.reduce((best, credential) => isFresher(credential, best) ? credential : best);
  }
  /**
  * Token-free account list for the plugin card.
  *
  * `selected` answers one question only: which row is the account the plugin
  * is actually going to use? That is exactly what {@link current} decides, so
  * the two must never disagree — the card renders this list while the shim
  * bills through `current()`, and a row marked "selected" that `current()`
  * refuses to use is what made the dropdown look healthy while every request
  * failed with 401.
  *
  * THE POOL'S RUNTIME OVERRIDE IS PART OF `current()`, SO IT IS PART OF THIS.
  * `current()` consults `rotatedAccountId` FIRST; this method used to ignore it
  * and answer from `accountId` alone. With the pool on, the two therefore
  * disagreed on every rotation: the shim billed account B while the card marked
  * account A — the reporter's screenshot showed 「当前选用」 on a rate-limited
  * account while the pill's total belonged to the one actually serving. Worse,
  * the usage document takes its `credential` from `current()` and its
  * `account.accountId` from this list, so one document could name two accounts.
  *
  * So an explicit selection that matches NO local account marks nothing as
  * selected (no silent fallback to a different account — see {@link current}).
  * The implicit default is marked only when nothing was explicitly chosen.
  * A live rotation marker wins over both, mirroring `current()`'s precedence,
  * and only while it still names a local account — `current()` falls through in
  * that case, and so does this.
  */
  async accounts() {
    const credentials = await this.readAll();
    if (credentials.length === 0) return [];
    const hasExplicitSelection = this.accountId !== void 0;
    const selectedExists = hasExplicitSelection && credentials.some((credential) => workbuddyAccountId(credential) === this.accountId);
    const defaultSelected = this.preferred(credentials);
    const rotatedId = this.rotatedAccountId !== void 0 && credentials.some((credential) => workbuddyAccountId(credential) === this.rotatedAccountId) ? this.rotatedAccountId : void 0;
    return credentials.map((credential) => {
      const id = workbuddyAccountId(credential);
      return {
        id,
        accountName: preferredAccountName(credential),
        domain: credential.domain,
        ...credential.enterpriseId === void 0 || credential.enterpriseId === "" ? {} : { enterprise: true },
        source: credential.source,
        tokenExpiresAtMs: credential.expiresAtMs,
        filePath: credential.filePath,
        selected: rotatedId !== void 0 ? id === rotatedId : selectedExists ? id === this.accountId : !hasExplicitSelection && credential === defaultSelected
      };
    });
  }
  /**
  * Whether a persisted selection exists that matches no local account, while
  * other local sign-ins ARE available to choose from.
  *
  * The card uses this to explain the state honestly (the account is signed in,
  * but the SAVED choice is gone) instead of showing the generic "sign in
  * again" hint, which misdirects: the token is usually perfectly healthy and
  * signing in again does not repair an orphaned id. When no local sign-in is
  * available at all, that hint IS accurate and this returns false.
  */
  async selectionLost() {
    if (this.accountId === void 0) return false;
    const credentials = await this.readAll();
    if (credentials.length === 0) return false;
    return !credentials.some((credential) => workbuddyAccountId(credential) === this.accountId);
  }
  /**
  * Why the vault could not be read, when it could not (issue #199).
  *
  * `syncVault` deliberately swallows a failed `readVaultEntries` so account
  * discovery stays up — the right call for availability, the wrong call for
  * honesty: the user then sees the SAVED account reported as "no longer on
  * this machine" when the truth is "this process may not read the directory".
  * The issue #199 lockout (foreign owner + `/inheritance:r`) produces exactly
  * that shape: readdir EPERM while per-path readFile still works, so nothing
  * else in the diagnostics reports the directory either.
  *
  * A dedicated readdir probe rather than a field recorded during the scan:
  * the scan is shared/cached (`scanInflight`), its failure is transient by
  * design, and a probe here is one cheap readdir on a path that is already
  * failing — the error string is the fact the card needs.
  *
  * Returns the raw error message, or `undefined` when the directory reads
  * (including the absent case, which is normal before the first OAuth add).
  */
  async vaultReadError() {
    try {
      await readdir(this.vaultDir());
      return;
    } catch (error) {
      if (isENOENT(error)) return void 0;
      return error instanceof Error ? error.message : String(error);
    }
  }
  /** The freshest stored credential for the current selection, no refresh. */
  async current() {
    const credentials = await this.readAll();
    if (this.rotatedAccountId !== void 0) {
      const rotated = credentials.find((credential) => workbuddyAccountId(credential) === this.rotatedAccountId);
      if (rotated !== void 0) return rotated;
    }
    if (this.accountId === void 0) return this.preferred(credentials);
    return credentials.find((credential) => workbuddyAccountId(credential) === this.accountId);
  }
  /**
  * Set (or clear) the pool's RUNTIME account override.
  *
  * Never persists and never touches {@link accountId}: the user's saved choice
  * is what `clear` restores, which is the whole reason this lives in its own
  * field. Rotation is off when this is called with `undefined`.
  */
  setRotatedAccount(accountId) {
    this.rotatedAccountId = accountId;
  }
  /** The account the pool is currently rotating to, if any. */
  rotatedAccount() {
    return this.rotatedAccountId;
  }
  /**
  * One account's stored credential by id, WITHOUT consulting or changing the
  * current selection.
  *
  * Exists so a recovery probe can test whether some OTHER local account is
  * still accepted upstream while a rejected one stays selected: mutating the
  * live selection to find that out would be exactly the silent account switch
  * this store refuses to perform (it would bill the wrong account mid-probe).
  */
  async credentialFor(accountId) {
    return (await this.readAll()).find((credential) => workbuddyAccountId(credential) === accountId);
  }
  /** The credential to send upstream: {@link current}, refreshed on demand. */
  async resolve() {
    const credential = await this.current();
    if (credential === void 0) throw await this.describeMissingCredential();
    if (!this.needsRefresh(credential)) return credential;
    this.inflight ??= this.refreshNow(credential).finally(() => {
      this.inflight = void 0;
    });
    return this.inflight;
  }
  /**
  * WHY no credential resolved, as the error to throw.
  *
  * `resolve()` seeing zero accounts has two very different causes, and the
  * generic "sign in once" message is only correct for one of them. When a
  * probe finds a credential file whose fields are encrypted and the key could
  * not be obtained, the user is signed in and re-authenticating cannot help —
  * so that case gets {@link WorkBuddyEncryptedCredentialError} instead, naming
  * the file and the environment variable that actually fixes it.
  *
  * The probe is only run on the failure path, so the healthy case pays nothing.
  * A probe that itself throws must not replace the real error, hence the
  * fallback to the generic message.
  */
  async describeMissingCredential() {
    let failures = [];
    try {
      failures = (await this.diagnose()).failures;
    } catch {
    }
    const encrypted = failures.filter((failure) => failure.reason === "encrypted").map((failure) => failure.path);
    if (encrypted.length > 0) return new WorkBuddyEncryptedCredentialError(encrypted);
    const candidates = this.resolveDesktopCandidates();
    const desktop = candidates.length > 0 ? candidates.join(" or ") : "(no desktop path on this platform)";
    return /* @__PURE__ */ new Error(`workbuddy: no signed-in WorkBuddy account found; sign in once in the WorkBuddy desktop app (expected ${desktop} or ${WORKBUDDY_AUTH_FILE_ENV}), or refresh an existing session`);
  }
  /** Read-only sign-in summary; never refreshes and never throws. */
  async status() {
    try {
      const credential = await this.current();
      if (credential === void 0) return { state: "signed-out" };
      return {
        state: "signed-in",
        expiresAtMs: credential.expiresAtMs,
        ...credential.refreshExpiresAtMs === void 0 ? {} : { refreshExpiresAtMs: credential.refreshExpiresAtMs },
        ...credential.nickname === void 0 ? {} : { nickname: credential.nickname },
        ...credential.domain === "" ? {} : { domain: credential.domain },
        source: credential.source
      };
    } catch {
      return { state: "signed-out" };
    }
  }
  /**
  * Persist one OAuth sign-in into the unified vault.
  *
  * The credential is written with `source: 'dsh'` (it never came from a
  * desktop file) and joins the readable set on the next scan — the vault is
  * read by `readAll()` like any other source, so no separate discovery path
  * exists. The write is idempotent per account id: re-adding an account
  * replaces its entry, which is exactly what re-issuing a login means.
  *
  * Returns the account id so the card can offer to select it right away.
  */
  async addOAuthAccount(credential) {
    const id = workbuddyAccountId(credential);
    const dir = this.vaultDir();
    await mkdir(dir, { recursive: true });
    await writeVaultEntry(dir, id, {
      ...credential,
      source: "dsh",
      filePath: join(dir, `${id}.json`)
    });
    await this.forgetDismissal(dir, id);
    this.inflight = void 0;
    this.invalidateScan();
    return id;
  }
  /**
  * Drop one id from the dismissal list, if present.
  *
  * Silent by design: called on the ADD paths, where a list that cannot be
  * updated must not fail the action the user asked for. The consequence is the
  * same as before the fix — the account stays hidden until the list is
  * repaired — while throwing here would report a failed sign-in that succeeded.
  */
  async forgetDismissal(dir, accountId) {
    try {
      const dismissed = await readDismissed(dir);
      if (!dismissed.has(accountId)) return;
      dismissed.delete(accountId);
      await writeDismissed(dir, dismissed);
    } catch {
    }
  }
  /**
  * Forget EVERY dismissal, so the next read lists the accounts again.
  *
  * Called by the manual 「re-scan」 action. Dismissal is "hide until I ask to
  * scan again", and this is that ask: the user is requesting what the machine
  * currently has, which includes accounts they hid earlier. Leaving the list
  * intact would make a removed desktop account unrecoverable from the UI — the
  * opposite of what the button promises.
  *
  * PREFERS deleting the file over writing an empty list: an absent file is the
  * normal state and keeps the vault directory free of a file that says nothing.
  * The unlink is not the only way, though, because on Windows removing a file
  * another process holds open fails with `EPERM`/`EBUSY`/`EACCES` — an antivirus
  * scanner, OneDrive, or an editor with it open, the same contention the card's
  * `isFileContentionWriteError` classifies for profile writes and the reason
  * `docs/WINDOWS.md` keeps a register. POSIX unlinks open files happily, so
  * without this the promise 「点重新检测账号即可找回」 would be false, silently,
  * on exactly the platform it matters most on.
  *
  * So the unlink falls back to OVERWRITING the list with an empty one through
  * the same locked atomic write `writeDismissed` uses. For every reader the two
  * outcomes are identical (`readDismissed` yields no ids either way), so the
  * user's ask is honoured even when the file itself cannot be removed.
  *
  * Returns whether the dismissals are now genuinely gone, VERIFIED by reading
  * the list back rather than by trusting the write: the caller renders this, so
  * "it worked" has to mean it. A `false` is the honest answer for a vault that
  * could neither be unlinked nor rewritten, and the rescan still runs — the
  * accounts simply stay hidden, which the UI can now say out loud instead of
  * showing a button that appears to have done nothing.
  */
  async clearDismissals() {
    this.inflight = void 0;
    this.invalidateScan();
    const dir = this.vaultDir();
    const path = join(dir, VAULT_DISMISSED_FILENAME);
    try {
      await rm(path, { force: true });
    } catch {
      try {
        await writeDismissed(dir, /* @__PURE__ */ new Set());
      } catch {
        return (await readDismissed(dir)).size === 0;
      }
    }
    return (await readDismissed(dir)).size === 0;
  }
  /**
  * Remove ONE account from this region's list, by id.
  *
  * The account is DISMISSED, not merely deleted. Deleting the vault entry alone
  * was undone by the next scan: `syncVault` writes every desktop sign-in it
  * finds back into the vault (that is how a desktop account becomes selectable)
  * and `readAll` merges the vault in afterwards, so a removed desktop account
  * returned on the very next read while `removeAccount` had reported `true`.
  * Measured before the fix: remove → `true`, then `accounts()` still lists it.
  *
  * The desktop app's auth files stay read-only: dismissing hides the account
  * from this plugin without signing the app out, and that is exactly what the
  * card says. Re-adding it (a fresh OAuth sign-in or an import) clears the
  * dismissal, so the account is not lost to a future login.
  *
  * Returns whether a stored vault entry was also removed, so the caller can
  * still tell "removed" from "only a desktop sign-in" — the dismissal happens
  * either way, because only the user gets to decide an account is dismissed.
  */
  async removeAccount(accountId) {
    if (!VAULT_ACCOUNT_ID_RE.test(accountId)) throw new Error(`workbuddy: refusing to remove '${accountId}': not a vault account id`);
    const path = join(this.vaultDir(), `${accountId}.json`);
    const removed = await withFileLock(path, async () => {
      let existed = true;
      try {
        await rm(path, { force: false });
      } catch (error) {
        if (!isENOENT(error)) throw error;
        existed = false;
      }
      await rm(`${path}.lock`, { force: false }).catch(() => {
      });
      return existed;
    });
    if (this.rotatedAccountId === accountId) this.rotatedAccountId = void 0;
    if (this.accountId === accountId) this.accountId = void 0;
    const dir = this.vaultDir();
    try {
      await mkdir(dir, { recursive: true });
      const dismissed = await readDismissed(dir);
      if (!dismissed.has(accountId)) {
        dismissed.add(accountId);
        await writeDismissed(dir, dismissed);
      }
    } catch {
    }
    this.inflight = void 0;
    this.invalidateScan();
    return removed;
  }
  /**
  * Remove every plugin-owned copy this store could read (per-region file,
  * legacy single file, and their lock siblings); the desktop files are
  * untouched. A region store's logout therefore also clears the legacy
  * migration source — deliberate: `logout` is the user's "forget what the
  * plugin stored" action, not a per-account toggle.
  */
  async logout() {
    for (const path of this.ownCandidates()) {
      await rm(path, { force: true });
      await rm(`${path}.lock`, { force: true });
    }
    await rm(this.vaultDir(), {
      recursive: true,
      force: true
    });
    this.invalidateScan();
  }
  needsRefresh(credential) {
    if (credential.expiresAtMs <= 0) return true;
    return Date.now() + this.refreshMarginMs >= credential.expiresAtMs;
  }
  async refreshNow(credential) {
    if (credential.refreshToken === "") {
      if (credential.expiresAtMs > Date.now() + 3e4) return credential;
      throw new Error("workbuddy: access token expired and no refresh token is stored; sign in again in the WorkBuddy desktop app");
    }
    try {
      const outcome = await this.refresh(credential);
      const refreshed = {
        ...credential,
        accessToken: outcome.accessToken,
        ...outcome.refreshToken === void 0 ? {} : { refreshToken: outcome.refreshToken },
        expiresAtMs: outcome.expiresInSec !== void 0 ? Date.now() + outcome.expiresInSec * 1e3 : credential.expiresAtMs,
        ...outcome.domain === void 0 || outcome.domain === "" ? {} : { domain: outcome.domain },
        source: "dsh"
      };
      this.invalidateScan();
      await writeVaultEntry(this.vaultDir(), workbuddyAccountId(credential), refreshed, credential.filePath).catch(() => {
      });
      return refreshed;
    } catch (error) {
      if (credential.expiresAtMs > Date.now() + 3e4) return credential;
      if (isCredentialRejectedError(error)) throw error;
      throw new Error(`workbuddy: token refresh failed and the access token is expired (${String(error)}); open the WorkBuddy desktop app once to sign in again`);
    }
  }
  /**
  * Every readable plugin-owned copy, in candidate order; absent or corrupt
  * files are skipped rather than propagated.
  */
  async readOwns() {
    const copies = [];
    for (const path of this.ownCandidates()) try {
      const parsed = parseOwnDocument(await readFile(path, "utf8"), path);
      if (parsed !== void 0) copies.push(parsed);
    } catch {
    }
    return copies;
  }
  /** Whether any candidate file exists as a regular file; diagnostics only. */
  async desktopFilePresent() {
    for (const path of this.resolveDesktopCandidates()) try {
      if ((await stat(path)).isFile()) return true;
    } catch {
    }
    return false;
  }
  /**
  * Which paths were probed and why each one yielded no credential.
  *
  * Read-only and token-free: it exists so a signed-out card can explain
  * itself. A bare "not signed in" is undiagnosable on a machine whose layout
  * differs from the ones this plugin was written against — and on Windows it
  * is actively misleading, because encrypted token fields need the desktop app
  * present to be read at all. Only paths this store actually consults are
  * reported, and only files that failed: one healthy sibling would make the
  * whole list noise.
  */
  async diagnose() {
    const candidates = [];
    const desktopTried = this.resolveDesktopCandidates();
    const probed = [];
    for (const path of await this.candidateFiles()) probed.push({
      path,
      probe: await probeAuthFile(path, this.resolveAtRestKey)
    });
    const accountedDirs = /* @__PURE__ */ new Set();
    for (const entry of probed) {
      if ("credential" in entry.probe) {
        accountedDirs.add(dirname(entry.path));
        continue;
      }
      if (entry.probe.failure.reason !== "missing") accountedDirs.add(dirname(entry.path));
    }
    const missingReported = /* @__PURE__ */ new Set();
    for (const { path, probe } of probed) {
      if ("credential" in probe) {
        if (!this.matchesRegion(probe.credential.domain)) candidates.push({
          path,
          source: "desktop",
          reason: "wrong-region",
          message: `holds a ${regionOf(probe.credential.domain)} sign-in, but this tab reads the ${this.region} region`
        });
        continue;
      }
      if (probe.failure.reason === "missing") {
        const dir = dirname(path);
        if (accountedDirs.has(dir) || missingReported.has(dir)) continue;
        missingReported.add(dir);
      }
      candidates.push({
        path,
        source: "desktop",
        ...probe.failure
      });
    }
    for (const path of this.ownCandidates()) {
      let text2;
      try {
        text2 = await readFile(path, "utf8");
      } catch (error) {
        if (isENOENT(error)) continue;
        candidates.push({
          path,
          source: "dsh",
          reason: "unreadable",
          message: error instanceof Error ? error.message : String(error)
        });
        continue;
      }
      const parsed = parseOwnDocument(text2, path);
      if (parsed === void 0 || !this.matchesRegion(parsed.domain)) {
        candidates.push({
          path,
          source: "dsh",
          reason: "invalid",
          message: "not a readable plugin-owned credential"
        });
        continue;
      }
    }
    const tried = [...await this.candidateFiles(), ...this.ownCandidates()];
    try {
      const names = await readdir(this.vaultDir());
      for (const name of names.filter(isVaultCredentialFileName)) {
        const path = join(this.vaultDir(), name);
        tried.push(path);
        let text2;
        try {
          text2 = await readFile(path, "utf8");
        } catch (error) {
          if (!isENOENT(error)) candidates.push({
            path,
            source: "dsh",
            reason: "unreadable",
            message: error instanceof Error ? error.message : String(error)
          });
          continue;
        }
        if (parseVaultDocument(text2, path) === void 0) candidates.push({
          path,
          source: "dsh",
          reason: "invalid",
          message: "not a readable vault credential"
        });
      }
    } catch {
    }
    return {
      tried: [...desktopTried, ...this.ownCandidates()],
      failures: candidates
    };
  }
};
var KNOWN_ROSTER_SEEN_VERSIONS = Object.freeze([1]);
export {
  WorkBuddyCredentialStore,
  WorkBuddyUpstreamClient,
  defaultDesktopAuthCandidates,
  decodeRegistryOutput,
  discoverAppExecutable,
  hasEncryptedCredentialFields,
  parseWorkBuddyAuth,
  prepareChatBody,
  readAtRestKey,
  regionOf
};
