import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const configScript = fileURLToPath(new URL('../scripts/config.mjs', import.meta.url));
const managedBlock = [
  '# chrome-io managed start',
  '[mcp_servers.chrome_io]',
  'command = "node"',
  'args = ["server.js"]',
  '# chrome-io managed end',
].join('\n');

async function withConfigFixture(originalConfig: string, run: (configPath: string, hooksPath: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), 'chrome-io-config-'));
  const configPath = join(directory, 'config.toml');
  const hooksPath = join(directory, 'hooks.json');

  try {
    await writeFile(configPath, originalConfig, 'utf8');
    await writeFile(hooksPath, '{}\n', 'utf8');
    await run(configPath, hooksPath);
  } finally {
    await rm(configPath, { force: true });
    await rm(hooksPath, { force: true });
    await rmdir(directory);
  }
}

function runConfig(action: 'install' | 'uninstall', configPath: string, hooksPath: string) {
  const result = spawnSync(process.execPath, [
    configScript,
    action,
    configPath,
    hooksPath,
    process.execPath,
    'server.js',
  ], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
}

for (const hasTerminalNewline of [false, true]) {
  test(`preserves TOML around the managed block with${hasTerminalNewline ? '' : 'out'} a terminal newline`, async () => {
    const terminalNewline = hasTerminalNewline ? '\n' : '';
    const beforeSection = '[before]\nvalue = "before"';
    const afterSection = '[after]\nvalue = "after"';
    const originalConfig = `${beforeSection}\n${managedBlock}\n${afterSection}${terminalNewline}`;
    const expectedUserConfig = `${beforeSection}\n${afterSection}${terminalNewline}`;

    await withConfigFixture(originalConfig, async (configPath, hooksPath) => {
      runConfig('install', configPath, hooksPath);
      const firstInstall = await readFile(configPath, 'utf8');
      assert.ok(firstInstall.indexOf(beforeSection) < firstInstall.indexOf(afterSection));
      assert.ok(firstInstall.includes(`${beforeSection}\n${afterSection}`));
      assert.equal(firstInstall.match(/# chrome-io managed start/g)?.length, 1);

      runConfig('install', configPath, hooksPath);
      assert.equal(await readFile(configPath, 'utf8'), firstInstall);

      runConfig('uninstall', configPath, hooksPath);
      assert.equal(await readFile(configPath, 'utf8'), expectedUserConfig);

      runConfig('uninstall', configPath, hooksPath);
      assert.equal(await readFile(configPath, 'utf8'), expectedUserConfig);
    });
  });
}
