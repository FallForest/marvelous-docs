// Run via npm run verify:package. Requires installed source dependencies, but never contacts the registry.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const npmEntry = process.env.npm_execpath;
assert.match(process.env.npm_config_user_agent ?? '', /^npm\//, 'Use npm run verify:package.');
assert.ok(npmEntry, 'npm CLI path missing.');
const source = fileURLToPath(new URL('../', import.meta.url));
const tempRoot = realpathSync(tmpdir());
const scratch = mkdtempSync(join(tempRoot, 'mdocs-package-'));
const consumer = join(scratch, 'New install');
const foreign = join(scratch, 'Independent \u6587\u6863 folder');
const incomplete = join(scratch, 'Incomplete source');
const userConfig = join(scratch, 'blank.npmrc');
const globalConfig = join(scratch, 'blank-global.npmrc');
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(MDOCS_|npm_config_|NODE_OPTIONS$|NODE_PATH$)/i.test(key)));
Object.assign(env, {
  NO_COLOR: '1',
  MDOCS_CONFIG_DIR: join(scratch, 'unused-config'),
  npm_config_offline: 'true',
  npm_config_userconfig: userConfig,
  npm_config_globalconfig: globalConfig,
  npm_config_cache: join(scratch, 'npm-cache'),
});

function execute(cmd, args, cwd, overrideEnv = env) {
  return spawnSync(cmd, args, { cwd, env: overrideEnv, encoding: 'utf8', windowsHide: true, timeout: 90_000 });
}
function success(result) {
  assert.equal(result.status, 0, result.error?.message ?? (result.stderr || result.stdout));
  return result.stdout;
}
function npm(args, cwd) {
  return execute(process.execPath, [npmEntry, ...args], cwd);
}

try {
  mkdirSync(consumer);
  mkdirSync(foreign);
  mkdirSync(incomplete);
  writeFileSync(userConfig, '');
  writeFileSync(globalConfig, '');
  copyFileSync(join(source, 'package.json'), join(incomplete, 'package.json'));

  // An unbuildable checkout must fail, not silently create a README-only tarball.
  const failedPack = npm(['pack', '--offline', '--json'], incomplete);
  assert.ifError(failedPack.error);
  assert.notEqual(failedPack.status, 0, 'Unexpectedly packed a source directory with no executable or compiler configuration.');

  const [pack] = JSON.parse(success(npm(['pack', '--offline', '--json', '--pack-destination', scratch], source)));
  const packageJson = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  const paths = pack.files.map(file => file.path);
  assert.ok(paths.includes(packageJson.bin.mdocs), 'Archive is missing the registered mdocs executable.');
  assert.ok(paths.includes('README.md'));
  assert.ok(paths.every(file => file === 'package.json' || file === 'README.md' || file.startsWith('dist/')));
  assert.equal(pack.bundled.length, 0);

  writeFileSync(join(consumer, 'package.json'), '{"name":"mdocs-standalone-test","private":true}\n');
  success(npm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false',
    join(scratch, pack.filename)], consumer));
  const installed = JSON.parse(readFileSync(join(consumer, 'node_modules', packageJson.name, 'package.json'), 'utf8'));
  assert.equal(installed.version, packageJson.version);
  assert.deepEqual(installed.dependencies ?? {}, {});
  assert.deepEqual(installed.optionalDependencies ?? {}, {});
  assert.equal(success(npm(['exec', '--offline', '--', 'mdocs', '--version'], consumer)).trim(), 'mdocs ' + installed.version);

  const sample = new URL('../../../docs/examples/mdocs/rollout-decision.json', import.meta.url);
  copyFileSync(sample, join(foreign, 'report.json'));
  const plan = JSON.parse(readFileSync(sample, 'utf8'));
  const bin = join(consumer, 'node_modules', '.bin');
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const runtimeEnv = { ...env };
  runtimeEnv[pathKey] = [bin, dirname(process.execPath), env[pathKey] ?? ''].join(delimiter);
  function mdocs(...args) {
    const result = process.platform === 'win32'
      ? execute(process.env.ComSpec ?? 'cmd.exe', ['/d', '/c', 'mdocs.cmd', ...args], foreign, runtimeEnv)
      : execute(join(bin, 'mdocs'), args, foreign, runtimeEnv);
    const output = success(result);
    assert.equal(result.stderr, '');
    return output;
  }

  assert.equal(mdocs('--version').trim(), 'mdocs ' + installed.version);
  const help = JSON.parse(mdocs('--help', '--json'));
  assert.equal(help.ok, true);
  assert.ok(help.data.commands.some(command => command.name === 'compose'));
  assert.ok(help.data.commands.some(command => command.name === 'table set'));
  assert.ok(help.data.commands.some(command => command.name === 'batch update'));
  for (const name of ['blocks list', 'blocks replace', 'table append-rows']) assert.ok(help.data.commands.some(command => command.name === name));
  const id = '8b18f848-77e7-43f4-b358-c0631875fc2b';
  writeFileSync(join(foreign, 'changes.json'), JSON.stringify({ updates: [{ id, expectedVersion: 4, parentId: null }] }));
  const batch = JSON.parse(mdocs('batch', 'update', '--input', 'changes.json', '--json'));
  assert.equal(batch.ok, true);
  assert.deepEqual(batch.data.results, [{ id, expectedVersion: 4, fields: ['parentId'], status: 'planned' }]);
  const report = JSON.parse(mdocs('compose', '--input', 'report.json', '--dry-run', '--json'));
  assert.equal(report.title, plan.title);
  assert.equal(report.content.schemaVersion, 1);
  const blocks = report.content.doc.content;
  const table = blocks.find(block => block.type === 'table');
  assert.equal(table.content.length, 4);
  assert.deepEqual(table.content[0].content.map(cell => cell.content[0].content[0].text), plan.sections[0].table.columns);
  assert.deepEqual(blocks.find(block => block.type === 'taskList').content.map(task => task.attrs.checked), [true, false, false]);
  assert.ok(!existsSync(env.MDOCS_CONFIG_DIR), 'Offline commands must not write credentials or config.');
  console.log('Verified', pack.filename, '(' + pack.entryCount + ' files; zero runtime dependencies): standalone mdocs launcher, UTF-8, native tables, task states and offline dry-run.');
} finally {
  const target = realpathSync(scratch);
  if (dirname(target) === tempRoot && basename(target).startsWith('mdocs-package-')) {
    rmSync(target, { recursive: true, force: true });
  }
}
