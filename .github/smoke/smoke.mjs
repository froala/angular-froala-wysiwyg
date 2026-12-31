// Smoke test for the packed angular-froala-wysiwyg package.
//
// Generates a fresh Angular app with the given CLI version, pins its Angular and
// TypeScript versions exactly, installs the packed wrapper into it (npm refuses
// the install if the peer range doesn't cover that Angular), builds it, and then
// checks in headless Chrome that:
//   - the app runs on the change-detection path asked for (zoneless or zone.js),
//   - the editor starts, with the initial model as its content,
//   - typing in the editor updates the model,
//   - setting the model updates the editor.
//
// New apps are zoneless by default. --zone <zone.js version> switches the app to
// zone.js (the polyfill plus provideZoneChangeDetection()), so the directive's
// NgZone.run / runOutsideAngular calls are exercised with a real zone.
//
// Usage:
//   node .github/smoke/smoke.mjs --cli 22.3.0 --core 22.3.2 --typescript 6.0.3 \
//     --package /path/to/angular-froala-wysiwyg-x.y.z.tgz [--zone 0.16.3] [--work /tmp/smoke]

import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, readFile } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';

const PUPPETEER_VERSION = '26.0.0';
const BUILD_PACKAGES = ['@angular/cli', '@angular/build', '@angular-devkit/build-angular'];

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith('--')) {
      throw new Error(`Unexpected argument: ${argv[i]}`);
    }
    args[argv[i].slice(2)] = argv[i + 1];
  }
  for (const key of ['cli', 'core', 'typescript', 'package']) {
    if (!args[key]) {
      throw new Error(`Missing --${key}`);
    }
  }
  return args;
}

function run(command, cwd) {
  console.log(`\n$ ${command}`);
  execSync(command, { cwd, stdio: 'inherit' });
}

function pinVersions(appDir, args) {
  const file = join(appDir, 'package.json');
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  for (const field of ['dependencies', 'devDependencies']) {
    const deps = pkg[field] || {};
    for (const name of Object.keys(deps)) {
      if (BUILD_PACKAGES.includes(name)) {
        deps[name] = args.cli;
      } else if (name.startsWith('@angular/')) {
        deps[name] = args.core;
      } else if (name === 'typescript') {
        deps[name] = args.typescript;
      }
    }
  }
  if (args.zone) {
    pkg.dependencies['zone.js'] = args.zone;
  }
  writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}

// Loads the zone.js polyfill and opts the app into zone-based change detection.
function useZone(appDir) {
  const angularFile = join(appDir, 'angular.json');
  const angular = JSON.parse(readFileSync(angularFile, 'utf8'));
  angular.projects['smoke-app'].architect.build.options.polyfills = ['zone.js'];
  writeFileSync(angularFile, JSON.stringify(angular, null, 2) + '\n');

  const configFile = join(appDir, 'src/app/app.config.ts');
  const config = readFileSync(configFile, 'utf8');
  if (!/import \{ ApplicationConfig, ([^}]*)\} from '@angular\/core';/.test(config) || !/providers: \[/.test(config)) {
    throw new Error('The generated src/app/app.config.ts has changed shape; update this script.');
  }
  writeFileSync(configFile, config
    .replace(/import \{ ApplicationConfig, /, 'import { ApplicationConfig, provideZoneChangeDetection, ')
    .replace(/providers: \[/, 'providers: [\n    provideZoneChangeDetection({ eventCoalescing: true }),'));
}

const APP_COMPONENT = `import { Component } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { FroalaEditorModule, FroalaViewModule } from 'angular-froala-wysiwyg';

@Component({
  selector: 'app-root',
  imports: [FormsModule, FroalaEditorModule, FroalaViewModule],
  template: \`
    <div id="editor" [froalaEditor]="options" [(ngModel)]="model"></div>
    <pre id="model">{{ model }}</pre>
    <button id="set-model" (click)="model = '<p>Set from the model</p>'">Set model</button>
  \`
})
export class App {
  options: Object = { placeholderText: 'Type here' };
  model = '<p>Hello from the model</p>';
}
`;

function writeApp(appDir) {
  const main = readFileSync(join(appDir, 'src/main.ts'), 'utf8');
  if (!/import\s*\{\s*App\s*\}\s*from\s*'\.\/app\/app'/.test(main)) {
    throw new Error('The generated src/main.ts no longer bootstraps App from ./app/app; update this script.');
  }
  writeFileSync(join(appDir, 'src/app/app.ts'), APP_COMPONENT);
}

const MIME = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
};

function serve(root) {
  const server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    let file = join(root, path);
    if (!file.startsWith(root) || !existsSync(file) || path === '/') {
      file = join(root, 'index.html');
    }
    readFile(file, (err, body) => {
      if (err) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
      res.end(body);
    });
  });
  return new Promise((done) => {
    server.listen(0, '127.0.0.1', () => done(server));
  });
}

async function checkInBrowser(appDir, toolsDir, withZone) {
  const require = createRequire(join(toolsDir, 'package.json'));
  const puppeteer = require('puppeteer');
  const browserDir = join(appDir, 'dist/smoke-app/browser');
  const server = await serve(browserDir);
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] });
  const errors = [];

  try {
    const page = await browser.newPage();
    page.on('pageerror', (err) => errors.push(err.message));
    // Printed, not failed on: without a key the editor logs its licence notice.
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        console.log(`console error: ${msg.text()}`);
      }
    });

    await page.goto(url, { waitUntil: 'load' });

    await page.waitForSelector('#editor .fr-element', { timeout: 30000 });
    const hasZone = await page.evaluate(() => typeof window.Zone !== 'undefined');
    if (hasZone !== withZone) {
      throw new Error(`Expected the app to run ${withZone ? 'with zone.js' : 'zoneless'}, but zone.js is ${hasZone ? '' : 'not '}loaded.`);
    }
    console.log(`OK  app runs ${withZone ? 'with zone.js' : 'zoneless'}`);

    const initial = await page.$eval('#editor .fr-element', (el) => el.innerHTML);
    if (!initial.includes('Hello from the model')) {
      throw new Error(`The editor started without the initial model. Content: ${initial}`);
    }
    console.log('OK  editor started with the initial model');

    await page.click('#editor .fr-element');
    await page.keyboard.press('End');
    await page.keyboard.type(' typed in the editor');
    await page.waitForFunction(
      () => document.querySelector('#model').textContent.includes('typed in the editor'),
      { timeout: 10000 }
    );
    console.log('OK  typing in the editor updated the model');

    await page.click('#set-model');
    await page.waitForFunction(
      () => document.querySelector('#editor .fr-element').innerHTML.includes('Set from the model'),
      { timeout: 10000 }
    );
    console.log('OK  setting the model updated the editor');

    if (errors.length) {
      throw new Error(`The page threw:\n${errors.join('\n')}`);
    }
  } finally {
    await browser.close();
    server.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const work = resolve(args.work || join(tmpdir(), `angular-froala-smoke-${args.cli}`));
  const packageFile = resolve(args.package);
  const appDir = join(work, 'smoke-app');
  const toolsDir = join(work, 'tools');

  rmSync(work, { recursive: true, force: true });
  mkdirSync(toolsDir, { recursive: true });

  run(`npx -y @angular/cli@${args.cli} new smoke-app --defaults --interactive=false --skip-git --skip-install --ssr=false --style=css`, work);
  pinVersions(appDir, args);
  if (args.zone) {
    useZone(appDir);
  }
  run('npm install --no-audit --no-fund', appDir);
  // No --force or --legacy-peer-deps: a peer range that doesn't cover this Angular fails here.
  run(`npm install --no-audit --no-fund "${packageFile}"`, appDir);
  run('npm ls @angular/core typescript angular-froala-wysiwyg froala-editor', appDir);

  writeApp(appDir);
  run('npx ng build', appDir);

  writeFileSync(join(toolsDir, 'package.json'), '{ "private": true }\n');
  run(`npm install --no-audit --no-fund puppeteer@${PUPPETEER_VERSION}`, toolsDir);
  // Newer npm versions block install scripts, so puppeteer's own Chrome download may not run.
  run('npx puppeteer browsers install chrome', toolsDir);

  await checkInBrowser(appDir, toolsDir, Boolean(args.zone));
  console.log(`\nAngular ${args.core}${args.zone ? ` with zone.js ${args.zone}` : ''}: all checks passed.`);
}

main().catch((err) => {
  console.error(err.message || err);
  process.exit(1);
});
