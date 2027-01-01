// companion を fake agy（tests/fixtures）と使い捨ての git リポジトリで動かす。実物の agy も利用枠も使わない。
//   driver.mjs                  smoke（help・setup・review）
//   driver.mjs run <args...>    同じ環境で companion を任意の引数で実行する
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const companion = join(root, 'plugins/gemini/scripts/gemini-companion.mjs');
const base = join(tmpdir(), 'run-skills', 'KG.gemini-plugin-cc');
mkdirSync(base, { recursive: true });
const temp = mkdtempSync(join(base, 'run-'));

function exec(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, timeout: 120_000, ...options });
  if (r.error) throw r.error;
  return r;
}

try {
  const agy = join(temp, process.platform === 'win32' ? 'agy.exe' : 'agy');
  const built = exec(process.execPath, ['build', '--compile', join(root, 'tests/fixtures/fake-agy.mjs'), '--outfile', agy], { cwd: temp });
  assert.equal(built.status, 0, built.stderr);

  const gitconfig = join(temp, 'gitconfig');
  writeFileSync(gitconfig, '[user]\n\tname = driver\n\temail = driver@example.invalid\n[core]\n\tautocrlf = false\n');
  const repo = join(temp, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: '1', GEMINI_COMPANION_DATA: join(temp, 'data'), GEMINI_COMPANION_SESSION_ID: '', GEMINI_PLUGIN_LANGUAGE: 'en' };
  const git = (...args) => assert.equal(exec('git', args, { cwd: repo, env }).status, 0, `git ${args[0]}`);
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'sum.ts'), 'export const sum = 1;\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  git('switch', '-q', '-c', 'feature');
  writeFileSync(join(repo, 'sum.ts'), 'export const sum = 2;\n');
  git('commit', '-q', '-am', 'change');

  const review = { verdict: 'needs-attention', summary: 'driver summary', findings: [], next_steps: [] };
  const scenario = join(temp, 'scenario.json');
  const record = join(temp, 'record.json');
  writeFileSync(scenario, JSON.stringify({ events: [{ event: 'result', result: { conversation_id: 'c', status: 'SUCCESS', response: JSON.stringify(review) } }] }));
  const run = args => exec(process.execPath, ['--no-env-file', companion, ...args], {
    cwd: repo, env: { ...env, AGY_BIN: agy, FAKE_AGY_SCENARIO: scenario, FAKE_AGY_RECORD: record },
  });

  const argv = process.argv.slice(2);
  if (argv[0] === 'run') {
    const r = run(argv.slice(1));
    process.stdout.write(r.stdout); process.stderr.write(r.stderr);
    process.exitCode = r.status ?? 1;
  } else {
    const help = run(['help']);
    assert.equal(help.status, 0, help.stderr);
    console.log(help.stdout.split('\n')[0]);
    const setup = run(['setup']);
    assert.equal(setup.status, 0, setup.stdout + setup.stderr);
    console.log(setup.stdout.trim());
    const reviewed = run(['review', '--json', '--base', 'main']);
    assert.equal(reviewed.status, 0, reviewed.stdout + reviewed.stderr);
    assert.equal(JSON.parse(reviewed.stdout).result.verdict, 'needs-attention');
    assert.match(readFileSync(record, 'utf8'), /sum = 2/);
    console.log('review: 差分が agy の入力に渡り、verdict=needs-attention が返った');
    console.log('smoke OK');
  }
} finally {
  rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
