// imagine コマンド。agy の画像生成サブエージェントを空のディレクトリで動かし、画像を保存する。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CompanionError } from "./args.mjs";
import { IMAGINE_POLICY } from "./events.mjs";
import { escapeFormatControls, findGitRoot } from "./git.mjs";
import { findGeneratedImages, resolveOutputDirectory, resolveReferenceImages, saveImages, type ReferenceImage, type SavedImage } from "./images.mjs";
import { brainDirectory } from "./paths.mjs";
import { diagnosticLines } from "./render.mjs";
import { execute, isIncomplete, readTaskPrompt, resolveDirectory, runReported, type Execution, type Options } from "./turn.mjs";
import { createScratchDirectory } from "./workspace.mjs";

function referenceGuidance(references: ReferenceImage[], directory: string): string[] {
  if (!references.length) return [];
  return [
    "Use the reference images below. Give their absolute paths to the image-generator subagent, and have it pass all of them to generate_image as input images (ImagePaths).",
    ...references.map(({ source, name }) =>
      `- ${path.join(directory, name)} (original file name: ${escapeFormatControls(JSON.stringify(path.basename(source)))})`),
    "If the reference images cannot be passed to generate_image, do not generate an image without them. Say so instead."
  ];
}

/** references は directory へコピー済みの参照画像。 */
function imaginePrompt(description: string, aspect: string | undefined, references: ReferenceImage[], directory: string): string {
  return [
    "Generate the image described below with your image generation capability (the image-generator subagent).",
    "Generate exactly one image unless the description asks for more.",
    ...(aspect ? [`Aspect ratio: ${aspect}.`] : []),
    ...referenceGuidance(references, directory),
    `Do not run commands, write any other file, read any ${references.length ? "other " : ""}file, or use any other subagent.`,
    "Reply with the absolute path of each final image.",
    "", "<image_description>", description, "</image_description>", ""
  ].join("\n");
}

async function prepare(options: Options, positionals: string[]) {
  if (options.effort !== undefined) throw new CompanionError("--effort is supported only by task.", "unsupported-option");
  const aspect = options.aspect as string | undefined;
  if (aspect !== undefined && !/^[1-9]\d?:[1-9]\d?$/.test(aspect)) throw new CompanionError("--aspect must look like 16:9.", "invalid-arguments");
  const workspace = resolveDirectory(options.cwd as string | undefined);
  const description = await readTaskPrompt(options["prompt-file"] as string | undefined, positionals, workspace);
  const found = findGitRoot(workspace);
  const gitRoot = found ? path.resolve(found) : null;
  const output = resolveOutputDirectory(options.output as string | undefined, workspace, gitRoot ?? workspace);
  const references = resolveReferenceImages((options.image as string[] | undefined) ?? [], workspace);
  return { workspace, gitRoot, output, description, aspect, references };
}

interface Collected {
  images: SavedImage[];
  /** 生成されたが保存していない画像の、元の場所。 */
  unsavedPaths: string[];
}

/** 完了した実行の画像だけを保存する。保存できなければ失敗にして、理由を report.error に入れる。 */
function collectImages({ report, text }: Execution, artifactDirectory: string | null, output: string): Collected {
  const incomplete = isIncomplete(report);
  const fail = (message: string, classification: string) => {
    if (incomplete) return;
    report.status = "failed";
    report.error = { message, classification, exitCode: null };
  };
  let unsavedPaths: string[] = [];
  try {
    const generated = artifactDirectory ? findGeneratedImages(artifactDirectory, text) : [];
    unsavedPaths = generated.map((image) => image.file);
    if (!generated.length) fail("agy finished without generating an image.", "no-image");
    else if (!incomplete) return { images: saveImages(generated, output), unsavedPaths: [] };
  } catch (error) {
    fail(`The images could not be saved to ${output}: ${(error as Error).message}`, "save-failed");
  }
  return { images: [], unsavedPaths };
}

function printText({ report, text }: Execution, { images, unsavedPaths }: Collected, artifactDirectory: string | null): void {
  if (images.length) console.log(["Saved images:", ...images.map((image) => `- ${image.path}`)].join("\n"));
  else {
    console.log("No image was saved.");
    if (text) console.log(text);
    if (unsavedPaths.length) console.error(["Generated but not saved (copy these instead of generating again):", ...unsavedPaths.map((file) => `- ${file}`)].join("\n"));
    else if (artifactDirectory) console.error(`Any generated files are in ${artifactDirectory}`);
  }
  for (const line of diagnosticLines(report)) console.error(line);
}

function removeScratch(scratch: string): void {
  try {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (error) {
    console.error(`The temporary directory could not be removed: ${scratch} (${(error as Error).message})`);
  }
}

export function runImagine(argv: string[]): Promise<void> {
  const emptyResult = { finalMessage: "", images: [], unsavedPaths: [], artifactDirectory: null };
  return runReported(argv, ["model", "effort", "cwd", "prompt-file", "output", "aspect", "image"], emptyResult, async (options, positionals) => {
    const { output, description, aspect, references, ...target } = await prepare(options, positionals);
    // サブエージェントの中の操作は追えないので、ワークスペースではなく空のディレクトリで動かす。
    const scratch = createScratchDirectory(os.tmpdir());
    try {
      for (const { source, name } of references) fs.copyFileSync(source, path.join(scratch, name));
      const prompt = imaginePrompt(description, aspect, references, scratch);
      const execution = await execute(options, { ...target, prompt, cwd: scratch, readRoot: scratch, policy: IMAGINE_POLICY });
      const artifactDirectory = brainDirectory(execution.report.sessionId);
      const collected = collectImages(execution, artifactDirectory, output);
      if (options.json) console.log(JSON.stringify({ ...execution.report, finalMessage: execution.text, ...collected, artifactDirectory }, null, 2));
      else printText(execution, collected, artifactDirectory);
      return collected.images.length > 0;
    } finally {
      removeScratch(scratch);
    }
  });
}
