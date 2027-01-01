// imagine コマンド。agy の画像生成サブエージェントを空のディレクトリで動かし、画像を保存する。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CompanionError } from "./args.mjs";
import { IMAGINE_POLICY } from "./events.mjs";
import { escapeFormatControls, findGitRoot } from "./git.mjs";
import { findGeneratedImages, resolveOutputDirectory, resolveReferenceImages, saveImages } from "./images.mjs";
import { t } from "./i18n.mjs";
import { runForeground, summarize } from "./jobs.mjs";
import { brainDirectory } from "./paths.mjs";
import { diagnosticLines } from "./render.mjs";
import { resolveWorkspace } from "./state.mjs";
import { execute, isIncomplete, readTaskPrompt, resolveDirectory, runReported } from "./turn.mjs";
import { createScratchDirectory } from "./workspace.mjs";
function referenceGuidance(references, directory) {
    if (!references.length)
        return [];
    return [
        "Use the reference images below. Give their absolute paths to the image-generator subagent, and have it pass all of them to generate_image as input images (ImagePaths).",
        ...references.map(({ source, name }) => `- ${path.join(directory, name)} (original file name: ${escapeFormatControls(JSON.stringify(path.basename(source)))})`),
        "If the reference images cannot be passed to generate_image, do not generate an image without them. Say so instead."
    ];
}
/** references は directory へコピー済みの参照画像。 */
function imaginePrompt(description, aspect, references, directory) {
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
async function prepare(options, positionals) {
    if (options.effort !== undefined)
        throw new CompanionError(t("err.effort_imagine"), "unsupported-option");
    const aspect = options.aspect;
    if (aspect !== undefined && !/^[1-9]\d?:[1-9]\d?$/.test(aspect))
        throw new CompanionError(t("err.aspect"), "invalid-arguments");
    const workspace = resolveDirectory(options.cwd);
    const description = await readTaskPrompt(options["prompt-file"], positionals, workspace);
    const found = findGitRoot(workspace);
    const gitRoot = found ? path.resolve(found) : null;
    const output = resolveOutputDirectory(options.output, workspace, gitRoot ?? workspace);
    const references = resolveReferenceImages(options.image ?? [], workspace);
    return { workspace, gitRoot, output, description, aspect, references };
}
/** 完了した実行の画像だけを保存する。保存できなければ失敗にして、理由を report.error に入れる。 */
function collectImages({ report, text }, artifactDirectory, output) {
    const incomplete = isIncomplete(report);
    const fail = (message, classification) => {
        if (incomplete)
            return;
        report.status = "failed";
        report.error = { message, classification, exitCode: null };
    };
    let unsavedPaths = [];
    try {
        const generated = artifactDirectory ? findGeneratedImages(artifactDirectory, text) : [];
        unsavedPaths = generated.map((image) => image.file);
        if (!generated.length)
            fail(t("err.no_image"), "no-image");
        else if (!incomplete)
            return { images: saveImages(generated, output), unsavedPaths: [] };
    }
    catch (error) {
        fail(t("err.save_images", { path: output, message: error.message }), "save-failed");
    }
    return { images: [], unsavedPaths };
}
function toOutcome({ report, text }, collected, artifactDirectory) {
    const { images, unsavedPaths } = collected;
    const diagnostics = diagnosticLines(report);
    if (unsavedPaths.length)
        diagnostics.unshift(t("imagine.unsaved"), ...unsavedPaths.map((file) => `- ${file}`));
    else if (!images.length && artifactDirectory)
        diagnostics.unshift(t("imagine.artifacts", { path: artifactDirectory }));
    return {
        ok: images.length > 0,
        text: images.length ? [t("imagine.saved"), ...images.map((image) => `- ${image.path}`)].join("\n") : [t("imagine.none"), ...(text ? [text] : [])].join("\n"),
        diagnostics,
        payload: { ...report, finalMessage: text, ...collected, artifactDirectory }
    };
}
function removeScratch(scratch) {
    try {
        fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
    catch (error) {
        console.error(t("imagine.scratch", { path: scratch, message: error.message }));
    }
}
export function runImagine(argv) {
    const emptyResult = { finalMessage: "", images: [], unsavedPaths: [], artifactDirectory: null };
    return runReported(argv, ["model", "effort", "cwd", "prompt-file", "output", "aspect", "image"], emptyResult, async (options, positionals) => {
        const { output, description, aspect, references, ...target } = await prepare(options, positionals);
        const job = { kind: "imagine", write: false, summary: summarize(description), conversationId: null };
        return runForeground(resolveWorkspace(target.workspace), job, async (tracker) => {
            // サブエージェントの中の操作は追えないので、ワークスペースではなく空のディレクトリで動かす。
            const scratch = createScratchDirectory(os.tmpdir());
            try {
                for (const { source, name } of references)
                    fs.copyFileSync(source, path.join(scratch, name));
                const prompt = imaginePrompt(description, aspect, references, scratch);
                const execution = await execute(options, { ...target, prompt, cwd: scratch, readRoot: scratch, policy: IMAGINE_POLICY }, tracker);
                const artifactDirectory = brainDirectory(execution.report.sessionId);
                return toOutcome(execution, collectImages(execution, artifactDirectory, output), artifactDirectory);
            }
            finally {
                removeScratch(scratch);
            }
        });
    });
}
