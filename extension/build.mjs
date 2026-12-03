import { build } from 'esbuild';
import { readdir } from 'node:fs/promises';

const common = { bundle: true, legalComments: 'linked', logLevel: 'warning' };

if (process.argv.includes('--tests')) {
  const entryPoints = (await readdir('test'))
    .filter(name => name.endsWith('.test.ts'))
    .map(name => `test/${name}`);
  await build({ ...common, entryPoints, platform: 'node', outdir: 'dist/tests', outExtension: { '.js': '.cjs' } });
} else {
  await Promise.all([
    build({ ...common, entryPoints: ['src/extension.ts'], platform: 'node', target: 'node20', external: ['vscode'], outfile: 'dist/extension.cjs' }),
    build({ ...common, entryPoints: ['src/webview.ts'], platform: 'browser', target: 'chrome120', outfile: 'dist/webview.js' }),
  ]);
}
