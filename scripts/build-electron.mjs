import { cp, mkdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const root = process.cwd();
const outDir = join(root, 'electron', 'dist');
const rendererOut = join(outDir, 'renderer');

async function printSize(file) {
  try {
    const info = await stat(file);
    console.log(`  ${file.replace(`${root}\\`, '').replace(`${root}/`, '')}  ${(info.size / 1024).toFixed(1)} kB`);
  } catch {
    // arquivo opcional
  }
}

export async function buildElectron({ dev = false } = {}) {
  const started = Date.now();
  await rm(outDir, { recursive: true, force: true });
  await mkdir(rendererOut, { recursive: true });

  await build({
    entryPoints: [join(root, 'electron', 'main', 'index.ts')],
    outfile: join(outDir, 'main.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: dev ? 'inline' : false,
    minify: !dev,
    legalComments: 'none',
    logLevel: 'info',
    external: ['electron', 'sql.js', '@heyputer/puter.js', 'playwright-core', 'node-edge-tts', 'iced-x86'],
    banner: {
      js: "import { createRequire as __vaktorCreateRequire } from 'node:module'; const require = __vaktorCreateRequire(import.meta.url);",
    },
  });

  await build({
    entryPoints: [join(root, 'electron', 'preload', 'index.ts')],
    outfile: join(outDir, 'preload.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    sourcemap: dev ? 'inline' : false,
    minify: !dev,
    legalComments: 'none',
    logLevel: 'info',
    external: ['electron'],
  });

  await build({
    entryPoints: [join(root, 'electron', 'renderer', 'app.ts')],
    outfile: join(rendererOut, 'app.js'),
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: ['chrome126'],
    sourcemap: dev ? 'inline' : false,
    minify: !dev,
    legalComments: 'none',
    logLevel: 'info',
  });

  await cp(join(root, 'electron', 'renderer', 'index.html'), join(rendererOut, 'index.html'));
  await cp(join(root, 'electron', 'renderer', 'styles.css'), join(rendererOut, 'app.css'));

  await cp(join(root, 'logo.png'), join(rendererOut, 'logo.png'));
  await cp(join(root, 'logo2.png'), join(rendererOut, 'logo2.png'));
  await cp(join(root, 'logo2-topbar.png'), join(rendererOut, 'logo2-topbar.png'));

  console.log(`Electron build concluído em ${Date.now() - started} ms`);
  await printSize(join(outDir, 'main.mjs'));
  await printSize(join(outDir, 'preload.cjs'));
  await printSize(join(rendererOut, 'app.js'));
  await printSize(join(rendererOut, 'app.css'));
  await printSize(join(rendererOut, 'logo.png'));
  await printSize(join(rendererOut, 'logo2.png'));
  await printSize(join(rendererOut, 'logo2-topbar.png'));
  await printSize(join(rendererOut, 'index.html'));
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  buildElectron({ dev: process.argv.includes('--dev') }).catch(error => {
    console.error(error);
    process.exit(1);
  });
}
