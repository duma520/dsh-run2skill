import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
// src/adapters/dsh-filesystem/context-filesystem.ts
var DshContextFileSystemObservationError = class extends Error {};
const REQUIRED_METHODS = [
	"resolve",
	"contains",
	"stat",
	"lstat",
	"readBytes",
	"listDir"
];
/** Validates an untyped `ctx.get('fs')` value without importing a DSH implementation package. */
function parseDshContextFileSystem(value) {
	if (typeof value !== "object" || value === null) return void 0;
	const candidate = value;
	for (const method of REQUIRED_METHODS) if (typeof candidate[method] !== "function") return void 0;
	return value;
}
function validTarget(value) {
	return typeof value === "object" && value !== null && "targetKey" in value && typeof value.targetKey === "string" && value.targetKey.length > 0 && "displayPath" in value && typeof value.displayPath === "string";
}
function validSize(value) {
	return value === void 0 || typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function validInfo(value) {
	return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string" && value.version.length > 0 && "type" in value && (value.type === "file" || value.type === "directory" || value.type === "other") && (!("size" in value) || validSize(value.size));
}
function validPathInfo(value) {
	return typeof value === "object" && value !== null && "version" in value && typeof value.version === "string" && value.version.length > 0 && "type" in value && (value.type === "file" || value.type === "directory" || value.type === "symlink" || value.type === "other") && (!("size" in value) || validSize(value.size));
}
function sameInfo(left, right) {
	return left.version === right.version && left.type === right.type && left.size === right.size;
}
function samePathInfo(left, right) {
	return left.version === right.version && left.type === right.type && left.size === right.size;
}
function safeEntryName(name) {
	return name.length > 0 && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\\");
}
function assertContained(filesystem, parent, child) {
	if (parent !== void 0 && !filesystem.contains(parent, child)) throw new DshContextFileSystemObservationError("Context filesystem target escaped its observed root");
}
/** Reads one lexical file through a stat/read/stat sandwich and rejects links or version drift. */
async function readStableContextFile(filesystem, path, options) {
	if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes <= 0) throw new TypeError("Invalid context filesystem byte limit");
	const lexicalBefore = await filesystem.lstat(path, { cwd: options.cwd }, options.signal);
	if (lexicalBefore === void 0) return void 0;
	if (!validPathInfo(lexicalBefore) || lexicalBefore.type !== "file") throw new DshContextFileSystemObservationError("Context filesystem candidate is not a regular file");
	const target = await filesystem.resolve(path, {
		cwd: options.cwd,
		signal: options.signal
	});
	if (!validTarget(target)) throw new DshContextFileSystemObservationError("Invalid context filesystem target");
	assertContained(filesystem, options.containWithin, target);
	const before = await filesystem.stat(target, options.signal);
	if (!validInfo(before) || before.type !== "file" || before.version !== lexicalBefore.version) throw new DshContextFileSystemObservationError("Context filesystem candidate changed before reading");
	if (before.size !== void 0 && before.size > options.maxBytes) throw new DshContextFileSystemObservationError("Context filesystem candidate exceeds the byte limit");
	const bytes = await filesystem.readBytes(target, options.signal, options.maxBytes);
	if (!(bytes instanceof Uint8Array) || bytes.byteLength > options.maxBytes) throw new DshContextFileSystemObservationError("Invalid bounded context filesystem read");
	const after = await filesystem.stat(target, options.signal);
	const lexicalAfter = await filesystem.lstat(path, { cwd: options.cwd }, options.signal);
	if (!validInfo(after) || !sameInfo(before, after) || !validPathInfo(lexicalAfter) || !samePathInfo(lexicalBefore, lexicalAfter)) throw new DshContextFileSystemObservationError("Context filesystem candidate changed while reading");
	return {
		target,
		version: before.version,
		bytes
	};
}
/** Lists one lexical directory through a stat/list/stat sandwich and validates direct-child identities. */
async function listStableContextDirectory(filesystem, path, options = {}) {
	const lexicalBefore = await filesystem.lstat(path, { cwd: options.cwd }, options.signal);
	if (lexicalBefore === void 0) return void 0;
	if (!validPathInfo(lexicalBefore) || lexicalBefore.type !== "directory") throw new DshContextFileSystemObservationError("Context filesystem root is not a regular directory");
	const target = await filesystem.resolve(path, {
		cwd: options.cwd,
		signal: options.signal
	});
	if (!validTarget(target)) throw new DshContextFileSystemObservationError("Invalid context filesystem target");
	const before = await filesystem.stat(target, options.signal);
	if (!validInfo(before) || before.type !== "directory" || before.version !== lexicalBefore.version) throw new DshContextFileSystemObservationError("Context filesystem directory changed before listing");
	const observed = await filesystem.listDir(target, options.signal);
	if (!Array.isArray(observed)) throw new DshContextFileSystemObservationError("Invalid context filesystem directory listing");
	const entries = [];
	for (const entry of observed) {
		if (typeof entry !== "object" || entry === null || !("name" in entry) || typeof entry.name !== "string" || !safeEntryName(entry.name) || !("type" in entry) || entry.type !== "file" && entry.type !== "directory" && entry.type !== "other" || !("target" in entry) || !validTarget(entry.target) || "version" in entry && entry.version !== void 0 && typeof entry.version !== "string" || "size" in entry && !validSize(entry.size)) throw new DshContextFileSystemObservationError("Invalid context filesystem directory entry");
		assertContained(filesystem, target, entry.target);
		const declaredTarget = await filesystem.resolve(join(path, entry.name), {
			cwd: options.cwd,
			signal: options.signal
		});
		if (!validTarget(declaredTarget) || declaredTarget.targetKey !== entry.target.targetKey) throw new DshContextFileSystemObservationError("Context filesystem directory entry identity mismatch");
		entries.push(entry);
	}
	const after = await filesystem.stat(target, options.signal);
	const lexicalAfter = await filesystem.lstat(path, { cwd: options.cwd }, options.signal);
	if (!validInfo(after) || !sameInfo(before, after) || !validPathInfo(lexicalAfter) || !samePathInfo(lexicalBefore, lexicalAfter)) throw new DshContextFileSystemObservationError("Context filesystem directory changed while listing");
	return {
		target,
		version: before.version,
		entries
	};
}
// src/adapters/dsh-filesystem/stock-desktop-skill-reads.ts
/**
* Electron synthesizes a new inode for every `stat` inside an ASAR archive on **every**
* platform, not only macOS. DSH derives its opaque version token from that inode
* (`versionOf` = `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`), so the directory probe
* and the `lstat` it is compared against can never agree: `listStableContextDirectory`
* rejects with "Context filesystem directory changed before listing" on every single
* capture, and the whole baseline step stays dead. Measured on this machine inside
* `app.asar`: lstat ino=1, first stat ino=2, second stat ino=3.
*
* The archive file itself is stable, so observe the physical archive version instead
* and scope the rewrite to the archive's own path spellings.
*/
function stockDesktopSkillReads(value, stockPresetSkillDir) {
	if (process.versions.electron === void 0 || stockPresetSkillDir === void 0 || !("resourcesPath" in process) || typeof process.resourcesPath !== "string") return value;
	const archive = join(process.resourcesPath, "app.asar");
	const root = stockPresetSkillDir;
	const packagePath = relative(archive, root);
	if (packagePath.length === 0 || isAbsolute(packagePath) || packagePath === ".." || packagePath.startsWith(`..${sep}`)) return value;
	const filesystem = parseDshContextFileSystem(value);
	if (filesystem === void 0) return value;
	const originalFs = createRequire(import.meta.url)("original-fs");
	/**
	* Returns the replacement version, or `undefined` when `path` is not an archive member and
	* the host's own token must be kept. Deciding by containment (not by comparing
	* `displayPath` with `targetKey`) matters: on Windows those two differ in letter case and
	* path normalization even for an unlinked file, which silently disabled this rewrite on
	* the very platform it is now needed on.
	*/
	async function stableVersion(path) {
		const inside = relative(root, path);
		if (isAbsolute(inside) || inside === ".." || inside.startsWith(`..${sep}`)) return void 0;
		const unpacked = await originalFs.promises.lstat(join(`${archive}.unpacked`, packagePath)).catch((error) => {
			if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return void 0;
			throw error;
		});
		const stat = await originalFs.promises.lstat(archive, { bigint: true });
		if (unpacked !== void 0 || !stat.isFile()) throw new DshContextFileSystemObservationError("Unexpected stock desktop Skill archive layout");
		return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${inside}`;
	}
	return {
		resolve: (path, options) => filesystem.resolve(path, options),
		contains: (parent, child) => filesystem.contains(parent, child),
		readBytes: (target, signal, maxBytes) => filesystem.readBytes(target, signal, maxBytes),
		listDir: (target, signal) => filesystem.listDir(target, signal),
		async stat(target, signal) {
			const info = await filesystem.stat(target, signal);
			if (info === void 0) return info;
			const version = await stableVersion(target.targetKey);
			return version === void 0 ? info : {
				...info,
				version
			};
		},
		async lstat(path, options, signal) {
			const info = await filesystem.lstat(path, options, signal);
			if (info === void 0 || !isAbsolute(path) || info.type === "symlink") return info;
			const version = await stableVersion(path);
			return version === void 0 ? info : {
				...info,
				version
			};
		}
	};
}
export { listStableContextDirectory, readStableContextFile, stockDesktopSkillReads };
