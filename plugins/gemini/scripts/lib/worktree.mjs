// 未コミットの変更（ステージ済み・未ステージ・未追跡）の差分を集める。
// git に作業ツリーを読ませると、リポジトリが指定した clean/process filter が動く。そのためファイルはここで読み、
// リポジトリの外の一時 object 置き場へ filter なしで入れて、object 間の比較だけで差分を作る。
// index を書くコマンドは post-index-change の hook を動かすので使わず、tree は mktree で作る。
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { CompanionError } from "./args.mjs";
import { displayPath, escapeFormatControls, gitOutput, MAX_DIFF_BYTES, readDiff, runGit, section } from "./git.mjs";
import { t } from "./i18n.mjs";
import { ownRecords } from "./state.mjs";
import { lstat } from "./workspace.mjs";
// これより大きい追跡ファイルは、変わったかどうかだけを調べる。
const MAX_TRACKED_BYTES = 32 * 1024 * 1024;
// 一時置き場へ書く、変更後の内容の合計。
const MAX_STORED_BYTES = 256 * 1024 * 1024;
const MAX_LISTED_OMITTED = 100;
const tooLarge = () => t("err.worktree_too_large", { size: MAX_DIFF_BYTES / 1024 });
// Windows のコマンドラインの上限（32767 文字）に収める。
const MAX_PATHSPEC_LENGTH = 16000;
const SYMLINK = "120000";
const SUBMODULE = "160000";
const INVALID_NAME = { omit: "the file name is not valid UTF-8" };
const NOT_REGULAR = { omit: "not a regular file" };
const UNREADABLE = { omit: "the file could not be read" };
/** index の項目。利用者が変更を無視するよう指定したもの（assume-unchanged・skip-worktree）は除く。 */
function readIndex(root) {
    const entries = [];
    for (const record of gitOutput(root, ["ls-files", "-v", "--stage", "-z"]).split("\0").filter(Boolean)) {
        const [, tag, mode, id, stage, name] = /^(\S) (\d{6}) ([0-9a-f]+) (\d)\t([\s\S]+)$/.exec(record) ?? [];
        if (!name)
            throw new CompanionError(t("err.git_output", { command: "ls-files" }), "git");
        if (stage !== "0")
            throw new CompanionError(t("err.merge_conflicts", { path: displayPath(name) }), "git");
        if (tag === "H")
            entries.push({ path: name, mode: mode, id: id });
    }
    return entries;
}
/** HEAD と index の差を「情報 → パス」で返す。--cached は object だけを比べ、作業ツリーを読まない。 */
function readStaged(root, flags = []) {
    const fields = gitOutput(root, ["diff", "--cached", "--raw", "--no-renames", "-z", ...flags]).split("\0");
    const records = new Map();
    for (let at = 0; at + 1 < fields.length; at += 2)
        records.set(fields[at + 1], fields[at]);
    return records;
}
const listUntracked = (root) => gitOutput(root, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
/** git add -N だけをしたファイル。index には空のファイルとして入っているが、まだステージされていない。 */
function readIntentToAdd(root, index, staged) {
    const empty = index.filter((entry) => entry.id === blobId(Buffer.alloc(0), entry.id.length));
    if (!empty.length)
        return new Set();
    const visible = readStaged(root, ["--ita-visible-in-index"]);
    return new Set(empty.map((entry) => entry.path).filter((name) => visible.get(name) !== staged.get(name)));
}
function readSettings(root) {
    const read = (name) => runGit(root, ["config", "--get", name]).stdout.trim().toLowerCase();
    const enabled = (value) => ["true", "yes", "on", "1"].includes(value);
    const autocrlf = read("core.autocrlf");
    const fileMode = read("core.fileMode");
    const symlinks = read("core.symlinks");
    return {
        autocrlf: enabled(autocrlf) || autocrlf === "input",
        fileMode: process.platform !== "win32" && (fileMode === "" || enabled(fileMode)),
        symlinks: symlinks === "" || enabled(symlinks)
    };
}
/** .gitattributes を読むだけで、filter は実行しない。 */
function readAttributes(root, names) {
    const attributes = new Map();
    if (!names.length)
        return attributes;
    const fields = gitOutput(root, ["check-attr", "-z", "--stdin", "filter", "working-tree-encoding", "text", "crlf", "eol", "ident"], { input: `${names.join("\0")}\0` }).split("\0");
    for (let at = 0; at + 2 < fields.length; at += 3) {
        const values = attributes.get(fields[at]) ?? {};
        values[fields[at + 1]] = fields[at + 2];
        attributes.set(fields[at], values);
    }
    return attributes;
}
const isSet = (value) => value !== undefined && value !== "unspecified" && value !== "unset";
function blobHash(size, idLength) {
    return createHash(idLength === 64 ? "sha256" : "sha1").update(`blob ${size}\0`);
}
const blobId = (content, idLength) => blobHash(content.length, idLength).update(content).digest("hex");
/** 大きなファイルを溜めないよう、少しずつ読む。 */
function hashFile(file, hash) {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const descriptor = fs.openSync(file, "r");
    try {
        for (let read; (read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0;)
            hash.update(buffer.subarray(0, read));
    }
    finally {
        fs.closeSync(descriptor);
    }
    return hash.digest("hex");
}
/** Git LFS の対象を commit したときに index へ入る、ポインターの ID。 */
function lfsPointerId(file, size, idLength) {
    const content = hashFile(file, createHash("sha256"));
    return blobId(Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${content}\nsize ${size}\n`), idLength);
}
/** git の convert.c の convert_is_binary と同じ判定。text は latin1 で読んだもの。 */
function isBinaryForConversion(text) {
    if (/\0|\r(?!\n)/.test(text))
        return true;
    const count = (pattern) => text.match(pattern)?.length ?? 0;
    const nonPrintable = count(/[\x01-\x07\x0b\x0e-\x1a\x1c-\x1f\x7f]/g) - (text.endsWith("\x1a") ? 1 : 0);
    return Math.floor((text.length - count(/[\x01-\x07\x0a\x0b\x0d-\x1a\x1c-\x1f\x7f]/g)) / 128) < nonPrintable;
}
/** 改行（CRLF → LF）を必ず変換するか、中身を見て決めるか、変換しないか。 */
function lineEndingRule(attributes, settings) {
    const known = (value) => value !== undefined && ["set", "unset", "auto", "input"].includes(value);
    const value = [attributes.text, attributes.crlf].find(known);
    if (value === "unset")
        return "never";
    if (value === "auto")
        return "auto";
    if (value || attributes.eol === "lf" || attributes.eol === "crlf")
        return "always";
    return settings.autocrlf ? "auto" : "never";
}
/**
 * git が commit するときの改行の変換と $Id$ の復元を再現する。
 * 自動判定では、すでに CRLF で登録されているファイルを git は変換しない。それを調べる必要があれば null を返す。
 */
function toCommitted(content, old, attributes, settings, crlfInIndex) {
    let text = content.toString("latin1");
    const rule = lineEndingRule(attributes, settings);
    let keep = content;
    if (text.includes("\r\n") && (rule === "always" || (rule === "auto" && !crlfInIndex && !isBinaryForConversion(text)))) {
        text = text.replaceAll("\r\n", "\n");
        if (rule === "auto" && old && crlfInIndex === undefined)
            keep = null;
    }
    if (attributes.ident === "set")
        text = text.replace(/\$Id:[^$\n]*\$/g, "$Id$");
    const committed = Buffer.from(text, "latin1");
    return keep || blobId(committed, old.id.length) === old.id ? committed : null;
}
/** index の内容が CRLF を含むテキストのファイル。ls-files --eol は filter を実行しない。 */
function readCrlfInIndex(root, names) {
    const result = new Set();
    for (let at = 0; at < names.length;) {
        const chunk = [];
        for (let length = 0; at < names.length && (!chunk.length || length + names[at].length < MAX_PATHSPEC_LENGTH); at += 1) {
            chunk.push(names[at]);
            length += names[at].length + 3;
        }
        for (const record of gitOutput(root, ["ls-files", "--eol", "-z", "--", ...chunk], { env: { GIT_LITERAL_PATHSPECS: "1" } }).split("\0")) {
            if (/^i\/(?:crlf|mixed)\s/.test(record))
                result.add(record.slice(record.indexOf("\t") + 1));
        }
    }
    return result;
}
/**
 * 途中のフォルダーがリンクなどに置き換わっていれば、その場所を返す。リンクの先は、リポジトリの外のことがある。
 * Git for Windows はジャンクションを普通のフォルダーとして扱い、中のファイルを未追跡として挙げる。
 */
function linkedParentFinder(root) {
    const known = new Map([[".", null]]);
    const find = (directory) => {
        const cached = known.get(directory);
        if (cached !== undefined)
            return cached;
        const found = find(path.posix.dirname(directory)) ?? (lstat(path.join(root, directory))?.isDirectory() ? null : directory);
        known.set(directory, found);
        return found;
    };
    return (name) => find(path.posix.dirname(name));
}
/** サブモジュールの中の未コミットの変更。外側と同じ調べ方で、filter を動かさない。調べられなければ、変わったものとして知らせる。 */
function hasUncommittedChanges(directory, scratch) {
    try {
        if (readStaged(directory).size || listUntracked(directory).length)
            return true;
        const inner = fs.mkdtempSync(path.join(scratch, "submodule-"));
        fs.mkdirSync(path.join(inner, "files"));
        const { changes, omitted } = collectChanges(directory, inner, readIndex(directory), []);
        return changes.length > 0 || omitted.length > 0;
    }
    catch (error) {
        if (error instanceof CompanionError)
            return true;
        throw error;
    }
}
function inspectSubmodule(root, entry, scratch) {
    const directory = path.join(root, entry.path);
    // 取得していないサブモジュールで git を動かすと、親リポジトリの HEAD が返る。
    const unchanged = lstat(directory)?.isDirectory()
        && (!lstat(path.join(directory, ".git")) || (runGit(directory, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout.trim() === entry.id && !hasUncommittedChanges(directory, scratch)));
    return unchanged ? null : { omit: "a submodule change" };
}
function inspectTracked(root, entry, hasRealParent, settings, scratch) {
    if (entry.path.includes("\uFFFD"))
        return INVALID_NAME;
    if (entry.mode === SUBMODULE)
        return inspectSubmodule(root, entry, scratch);
    const file = path.join(root, entry.path);
    const change = (current) => ({ change: { path: entry.path, old: entry, current } });
    const stats = hasRealParent ? lstat(file) : null;
    if (!stats || stats.isDirectory())
        return change(null);
    if (stats.isSymbolicLink()) {
        const content = readLink(file);
        return entry.mode === SYMLINK && blobId(content, entry.id.length) === entry.id ? null : change({ mode: SYMLINK, content });
    }
    if (!stats.isFile())
        return NOT_REGULAR;
    // Windows などでリンクを作れないとき、git はリンク先を書いた通常のファイルを置く。
    const link = entry.mode === SYMLINK && !settings.symlinks;
    const mode = link ? SYMLINK : fileMode(stats, settings, entry.mode === SYMLINK ? "100644" : entry.mode);
    if (hashFile(file, blobHash(stats.size, entry.id.length)) === entry.id)
        return mode === entry.mode ? null : change({ mode });
    if (link && stats.size <= MAX_DIFF_BYTES)
        return change({ mode, content: fs.readFileSync(file) });
    return { pending: { path: entry.path, old: entry, mode, size: stats.size } };
}
function inspectUntracked(root, name, settings) {
    const file = path.join(root, name);
    const stats = lstat(file);
    // 一覧を取った後に消えたファイルは対象にしない。
    if (!stats)
        return name.includes("\uFFFD") ? INVALID_NAME : null;
    if (stats.isSymbolicLink())
        return { change: { path: name, old: null, current: { mode: SYMLINK, content: readLink(file) } } };
    if (stats.isDirectory())
        return { omit: "a nested git repository" };
    if (!stats.isFile())
        return NOT_REGULAR;
    // 大きなログやデータが 1 つあるだけで、全体のレビューができなくなるのを避ける。
    if (stats.size > MAX_DIFF_BYTES)
        return { omit: `an untracked file larger than ${MAX_DIFF_BYTES / 1024} KiB` };
    return { pending: { path: name, old: null, mode: fileMode(stats, settings, "100644"), size: stats.size } };
}
function fileMode(stats, settings, fallback) {
    if (!settings.fileMode)
        return fallback;
    return stats.mode & 0o100 ? "100755" : "100644";
}
function readLink(file) {
    const target = fs.readlinkSync(file);
    return Buffer.from(process.platform === "win32" ? target.replaceAll("\\", "/") : target);
}
/** git がコミットするときと同じ形にして index と比べる。index の改行を調べる必要があれば "undecided" を返す。 */
function resolvePending(root, item, attributes, settings, crlfInIndex) {
    const { path: name, old, mode, size } = item;
    const file = path.join(root, name);
    const unchanged = () => mode === old.mode ? null : { change: { path: name, old, current: { mode } } };
    // filter の対象は、暗号化して commit するファイルの平文のことがあるので、中身を送らない。
    if (isSet(attributes.filter)) {
        if (old && attributes.filter === "lfs" && lfsPointerId(file, size, old.id.length) === old.id)
            return unchanged();
        return { omit: `it uses the git content filter "${attributes.filter}", which is not run` };
    }
    if (size > MAX_TRACKED_BYTES)
        return { omit: `larger than ${MAX_TRACKED_BYTES / 1024 / 1024} MiB` };
    if (isSet(attributes["working-tree-encoding"]))
        return { omit: "it uses working-tree-encoding" };
    const content = toCommitted(fs.readFileSync(file), old, attributes, settings, crlfInIndex);
    if (!content)
        return "undecided";
    return old && blobId(content, old.id.length) === old.id ? unchanged() : { change: { path: name, old, current: { mode, content } } };
}
/** scratch の files に変更後の内容を 1 件ずつ書き、メモリーに溜めない。 */
function collectChanges(root, scratch, index, untracked) {
    const settings = readSettings(root);
    const linkedParent = linkedParentFinder(root);
    const changes = [];
    const files = [];
    const omitted = new Map();
    const pending = [];
    let stored = 0;
    let headers = 0;
    const addChange = ({ path: name, old, current }) => {
        // 差分には変更ごとにパスが 2 回以上出る。必ず上限を超える件数なら、object を作る前にやめる。
        if ((headers += 2 * Buffer.byteLength(name)) > MAX_DIFF_BYTES)
            throw new CompanionError(tooLarge(), "input-too-large");
        const content = current?.content;
        if (content && (stored += content.length) > MAX_STORED_BYTES) {
            omitted.set(name, `the changed files exceed ${MAX_STORED_BYTES / 1024 / 1024} MiB in total`);
            return;
        }
        if (content) {
            const file = path.join(scratch, "files", String(files.length));
            fs.writeFileSync(file, content, { mode: 0o600 });
            files.push(file);
        }
        changes.push({ path: name, old, current: current && { mode: current.mode, file: content ? files.length - 1 : null } });
    };
    const add = (name, inspect) => {
        const result = readable(inspect);
        if (!result)
            return;
        if ("omit" in result)
            omitted.set(name, result.omit);
        else if ("change" in result)
            addChange(result.change);
        else
            pending.push(result.pending);
    };
    for (const entry of index)
        add(entry.path, () => inspectTracked(root, entry, !linkedParent(entry.path), settings, scratch));
    for (const name of untracked) {
        const link = linkedParent(name);
        if (link)
            omitted.set(`${link}/`, "a linked folder");
        else
            add(name, () => inspectUntracked(root, name, settings));
    }
    const attributes = readAttributes(root, pending.map((item) => item.path));
    const undecided = [];
    const resolve = (item, crlfInIndex) => add(item.path, () => {
        const result = resolvePending(root, item, attributes.get(item.path) ?? {}, settings, crlfInIndex);
        if (result !== "undecided")
            return result;
        undecided.push(item);
        return null;
    });
    for (const item of pending.splice(0))
        resolve(item);
    const crlf = readCrlfInIndex(root, undecided.map((item) => item.path));
    for (const item of undecided.splice(0))
        resolve(item, crlf.has(item.path));
    return { changes, files, omitted: [...omitted].map(([name, reason]) => ({ path: name, reason })) };
}
/** 読めないファイルが 1 つあっても、ほかの変更はレビューする。 */
function readable(inspect) {
    try {
        return inspect();
    }
    catch (error) {
        if (typeof error.code !== "string")
            throw error;
        return UNREADABLE;
    }
}
/** 一覧から tree を作る。深いフォルダーから順に、同じ深さをまとめて 1 回で作る。 */
function writeTree(root, entries, env) {
    const directories = new Map([[".", []]]);
    const ensure = (directory) => {
        const known = directories.get(directory);
        if (known)
            return known;
        ensure(path.posix.dirname(directory));
        const records = [];
        directories.set(directory, records);
        return records;
    };
    for (const entry of entries)
        ensure(path.posix.dirname(entry.path)).push(`${entry.mode} blob ${entry.id}\t${path.posix.basename(entry.path)}\0`);
    const depth = (directory) => directory === "." ? 0 : directory.split("/").length;
    let id = "";
    for (let level = Math.max(...[...directories.keys()].map(depth)); level >= 0; level -= 1) {
        const names = [...directories.keys()].filter((name) => depth(name) === level);
        const input = names.map((name) => `${directories.get(name).join("")}\0`).join("");
        const ids = gitOutput(root, ["mktree", "-z", "--missing", "--batch"], { env, input }).trim().split(/\r?\n/);
        if (ids.length !== names.length)
            throw new CompanionError(t("err.git_output", { command: "mktree" }), "git");
        names.forEach((name, at) => { if (level)
            directories.get(path.posix.dirname(name)).push(`040000 tree ${ids[at]}\t${path.posix.basename(name)}\0`); });
        id = ids[0];
    }
    return id;
}
/** 変わったファイルだけの tree を、変更前と変更後で 1 つずつ一時置き場に作って比べる。 */
function diffChanges(root, scratch, changes, files) {
    if (!changes.length)
        return "";
    // 書くときに利用者の object 置き場を見せると、同じ内容の object の更新時刻が変わる。
    const env = { GIT_OBJECT_DIRECTORY: path.join(scratch, "objects") };
    const ids = files.length ? gitOutput(root, ["hash-object", "-w", "--no-filters", "--stdin-paths"], { env, input: `${files.join("\n")}\n` }).trim().split(/\r?\n/) : [];
    if (ids.length !== files.length)
        throw new CompanionError(t("err.git_output", { command: "hash-object" }), "git");
    const before = writeTree(root, changes.flatMap((change) => change.old ?? []), env);
    const after = writeTree(root, changes.flatMap(({ path: name, old, current }) => current ? { path: name, mode: current.mode, id: current.file === null ? old.id : ids[current.file] } : []), env);
    const objects = path.resolve(root, gitOutput(root, ["rev-parse", "--git-path", "objects"]).replace(/\r?\n$/, ""));
    // 引用符で囲むと、区切り文字を含むパスも 1 つの項目として読まれる。
    const alternates = JSON.stringify(process.platform === "win32" ? objects.replaceAll("\\", "/") : objects);
    return readDiff(root, [before, after], tooLarge(), { env: { ...env, GIT_ALTERNATE_OBJECT_DIRECTORIES: alternates } });
}
/** HEAD から index、index から作業ツリーの順に、未コミットの差分を集める。 */
export function collectWorktreeReview(root) {
    const staged = readStaged(root);
    const own = ownRecords(root);
    const index = readIndex(root).filter((entry) => !own(entry.path));
    const intended = readIntentToAdd(root, index, staged);
    const untracked = [...intended, ...listUntracked(root).filter((name) => !own(name))];
    const scratch = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "gemini-review-"));
    try {
        for (const name of ["objects", "files"])
            fs.mkdirSync(path.join(scratch, name));
        const { changes, files, omitted } = collectChanges(root, scratch, index.filter((entry) => !intended.has(entry.path)), untracked);
        for (const [name, record] of staged) {
            if (/^:(?:160000 \d{6}|\d{6} 160000) /.test(record) && !omitted.some((item) => item.path === name))
                omitted.push({ path: name, reason: "a submodule change" });
        }
        if (!staged.size && !changes.length)
            return { content: "", omittedFiles: omitted };
        const stagedDiff = readDiff(root, ["--cached"], tooLarge());
        const unstagedDiff = diffChanges(root, scratch, changes, files);
        if (Buffer.byteLength(stagedDiff) + Buffer.byteLength(unstagedDiff) > MAX_DIFF_BYTES)
            throw new CompanionError(tooLarge(), "input-too-large");
        const notShown = omitted.slice(0, MAX_LISTED_OMITTED).map((item) => `${displayPath(item.path)}: ${item.reason}`);
        if (omitted.length > notShown.length)
            notShown.push(`[and ${omitted.length - notShown.length} more]`);
        return {
            content: escapeFormatControls([
                section("Staged Diff", stagedDiff),
                section("Unstaged Diff (untracked files appear as new files)", unstagedDiff),
                section("Untracked Files", changes.filter((change) => !change.old).map((change) => displayPath(change.path)).join("\n")),
                section("Files Not Shown (possibly changed, contents not included)", notShown.join("\n"))
            ].join("\n")),
            omittedFiles: omitted
        };
    }
    finally {
        fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
}
