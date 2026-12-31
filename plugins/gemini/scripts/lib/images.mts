// imagine の保存先の検証と、agy が会話用の場所に作った画像の取り出し。
import fs from "node:fs";
import path from "node:path";

import { CompanionError } from "./args.mjs";
import { canonical, isInside } from "./paths.mjs";

const DEFAULT_OUTPUT = "gemini-imagine";

export interface SavedImage {
  path: string;
  mimeType: string;
}

/** 保存先のディレクトリを決める。リンクをたどった先がワークスペースの外や .git の中なら失敗にする。 */
export function resolveOutputDirectory(value: string | undefined, cwd: string, workspace: string): string {
  if (value !== undefined && !value.trim()) throw new CompanionError("--output must not be empty.", "invalid-arguments");
  const directory = path.resolve(cwd, value ?? DEFAULT_OUTPUT);
  if (/\.(png|jpe?g|webp|gif)$/i.test(directory)) {
    throw new CompanionError("--output takes a directory, not an image file name.", "invalid-arguments");
  }
  const root = canonical(workspace);
  const target = canonical(directory);
  if (!isInside(target, root) || path.relative(root, target).split(path.sep).some((part) => part.toLowerCase() === ".git")) {
    throw new CompanionError(`--output must be inside the workspace and outside .git: ${directory}`, "invalid-arguments");
  }
  for (let current = target; ; current = path.dirname(current)) {
    const stats = fs.statSync(current, { throwIfNoEntry: false });
    if (stats?.isDirectory()) return target;
    if (stats) throw new CompanionError(`--output is not a directory: ${current}`, "invalid-arguments");
  }
}

export interface ReferenceImage {
  source: string;
  /** agy の作業ディレクトリへコピーするときの名前。拡張子は中身に合わせる。 */
  name: string;
}

const EXTENSIONS: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** --image の値（cwd 基準）を、画像であることを確かめて返す。 */
export function resolveReferenceImages(values: string[], cwd: string): ReferenceImage[] {
  return values.map((value, index) => {
    const source = path.resolve(cwd, value);
    let mimeType: string | null = null;
    try {
      if (fs.statSync(source).isFile()) mimeType = imageType(source);
    } catch (error) {
      throw new CompanionError(`The reference image could not be read: ${(error as Error).message}`, "invalid-arguments");
    }
    if (!mimeType) throw new CompanionError(`--image must be a PNG, JPEG, or WebP file: ${source}`, "invalid-arguments");
    return { source, name: `reference-${index + 1}.${EXTENSIONS[mimeType]}` };
  });
}

function imageType(file: string): string | null {
  const header = Buffer.alloc(12);
  const descriptor = fs.openSync(file, "r");
  try {
    fs.readSync(descriptor, header, 0, header.length, 0);
  } finally {
    fs.closeSync(descriptor);
  }
  const hex = header.toString("hex");
  if (hex.startsWith("89504e470d0a1a0a")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (header.toString("latin1", 0, 4) === "RIFF" && header.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
}

/**
 * 会話の場所の直下にある画像を返す。作り直しで途中の画像も残るため、
 * 応答がファイル名を挙げていればそれだけに絞る。
 */
export function findGeneratedImages(directory: string, response: string): { file: string; mimeType: string }[] {
  if (!fs.statSync(directory, { throwIfNoEntry: false })?.isDirectory()) return [];
  const images = fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => entry.isFile()).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    const mimeType = imageType(file);
    return mimeType ? [{ file, mimeType }] : [];
  });
  // 名前が別の名前の一部になることがあるので、長い名前から探し、見つけた箇所は除いていく。
  const named = new Set<string>();
  let rest = response;
  for (const name of images.map((image) => path.basename(image.file)).sort((left, right) => right.length - left.length)) {
    if (!rest.includes(name)) continue;
    named.add(name);
    rest = rest.replaceAll(name, "\n");
  }
  return named.size ? images.filter((image) => named.has(path.basename(image.file))) : images;
}

function copyWithoutOverwrite(file: string, directory: string): string {
  const { name, ext } = path.parse(file);
  const content = fs.readFileSync(file);
  for (let attempt = 0; ; attempt += 1) {
    const target = path.join(directory, attempt ? `${name}-${attempt}${ext}` : `${name}${ext}`);
    let descriptor: number;
    try {
      descriptor = fs.openSync(target, "wx");
    } catch (error) {
      if (fs.lstatSync(target, { throwIfNoEntry: false })) continue;
      throw error;
    }
    try {
      try {
        fs.writeFileSync(descriptor, content);
      } finally {
        fs.closeSync(descriptor);
      }
      return target;
    } catch (error) {
      // ここへ来るのは今回 target を作れたときだけなので、書きかけを消しても既存のファイルには触れない。
      fs.rmSync(target, { force: true });
      throw error;
    }
  }
}

/** 既存のファイルは上書きせず、同名なら連番を付ける。途中で失敗したら、今回コピーした分を消す。 */
export function saveImages(images: { file: string; mimeType: string }[], directory: string): SavedImage[] {
  fs.mkdirSync(directory, { recursive: true });
  // 起動前に確かめた場所が、実行中にリンクへ替わっていないか確かめる。
  if (path.relative(canonical(directory), directory) !== "") throw new Error("the output directory was replaced by a link");
  const saved: SavedImage[] = [];
  try {
    for (const { file, mimeType } of images) saved.push({ path: copyWithoutOverwrite(file, directory), mimeType });
  } catch (error) {
    for (const image of saved) fs.rmSync(image.path, { force: true });
    throw error;
  }
  return saved;
}
