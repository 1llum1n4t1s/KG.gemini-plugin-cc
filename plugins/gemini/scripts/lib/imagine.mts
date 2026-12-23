// imagine コマンド。agy の画像生成サブエージェントを空のディレクトリで動かし、画像を保存する。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CompanionError } from "./args.mjs";
import { IMAGINE_POLICY } from "./events.mjs";
import { findGitRoot } from "./git.mjs";
import { findGeneratedImages, resolveOutputDirectory, saveImages, type SavedImage } from "./images.mjs";
import { brainDirectory } from "./paths.mjs";
import { diagnosticLines } from "./render.mjs";
import { execute, isIncomplete, readTaskPrompt, resolveDirectory, runReported, type Execution, type Options } from "./turn.mjs";
import { createScratchDirectory } from "./workspace.mjs";

function imaginePrompt(description: string, aspect: string | undefined): string {
  return [
    "Generate the image described below with your image generation capability (the image-generator subagent).",
    "Generate exactly one image unless the description asks for more.",
    ...(aspect ? [`Aspect ratio: ${aspect}.`] : []),
    "Do not run commands, write any other file, read any file, or use any other subagent.",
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
  return { workspace, gitRoot, output, prompt: imaginePrompt(description, aspect) };
}

/** 完了した実行の画像だけを保存する。保存できなければ理由を report.error に入れる。 */
function collectImages({ report, text }: Execution, artifactDirectory: string | null, output: string): SavedImage[] {
  if (isIncomplete(report)) return [];
  const generated = artifactDirectory ? findGeneratedImages(artifactDirectory, text) : [];
  if (!generated.length) {
    report.error = { message: "agy finished without generating an image.", classification: "no-image", exitCode: null };
    return [];
  }
  try {
    return saveImages(generated, output);
  } catch (error) {
    report.error = { message: `The images could not be saved to ${output}: ${(error as Error).message}`, classification: "save-failed", exitCode: null };
    return [];
  }
}

function printText({ report, text }: Execution, images: SavedImage[], artifactDirectory: string | null): void {
  if (images.length) console.log(["Saved images:", ...images.map((image) => `- ${image.path}`)].join("\n"));
  else {
    console.log("No image was saved.");
    if (text) console.log(text);
    if (report.status === "completed" && report.error) console.error(report.error.message);
    if (artifactDirectory) console.error(`Any generated files are in ${artifactDirectory}`);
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
  const emptyResult = { finalMessage: "", images: [], artifactDirectory: null };
  return runReported(argv, ["model", "effort", "cwd", "prompt-file", "output", "aspect"], emptyResult, async (options, positionals) => {
    const { output, ...target } = await prepare(options, positionals);
    // サブエージェントの中の操作は追えないので、ワークスペースではなく空のディレクトリで動かす。
    const scratch = createScratchDirectory(os.tmpdir());
    try {
      const execution = await execute(options, { ...target, cwd: scratch, readRoot: scratch, policy: IMAGINE_POLICY });
      const artifactDirectory = brainDirectory(execution.report.sessionId);
      const images = collectImages(execution, artifactDirectory, output);
      if (options.json) console.log(JSON.stringify({ ...execution.report, finalMessage: execution.text, images, artifactDirectory }, null, 2));
      else printText(execution, images, artifactDirectory);
      return images.length > 0;
    } finally {
      removeScratch(scratch);
    }
  });
}
