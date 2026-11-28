/* eslint-disable no-console */
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const output = path.join(root, 'dist');

// Files/directories that must never be published to the static frontend.
const FORBIDDEN_DIRS = new Set(['node_modules', '.git', 'uploads']);
const FORBIDDEN_BASENAME = /^\.env($|\.)|^\.git$|^(cookies.*\.txt|login\.json)$/i;
const FORBIDDEN_EXTENSION = /\.(pem|key|p12|pfx|db|sqlite3?|log|sql|bak|backup)$/i;

// High-signal patterns: these strings must not appear in any published text file.
const SECRET_PATTERNS = [
  /postgresql?:\/\//i,
  /BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY/i,
  /\b(?:DATABASE_URL|SESSION_SECRET|CSRF_SECRET|JWT_SECRET|INSFORGE_API_KEY)\s*=/i,
];
const TEXT_EXTENSION = /\.(html|js|css|json|txt|map)$/i;

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

function relative(file) {
  return path.relative(output, file).split(path.sep).join('/');
}

function verify() {
  if (!fs.existsSync(output) || !fs.statSync(output).isDirectory()) {
    throw new Error('dist/ was not generated. Run `npm run build` first.');
  }

  const entry = path.join(output, 'index.html');
  if (!fs.existsSync(entry)) throw new Error('dist/index.html is missing; Vercel would serve a 404.');

  const config = path.join(output, 'assets', 'js', 'config.js');
  if (!fs.existsSync(config)) throw new Error('dist/assets/js/config.js is missing.');
  const configText = fs.readFileSync(config, 'utf8');
  if (!/window\.EVENTORA_API_BASE\s*=/.test(configText)) {
    throw new Error('dist/assets/js/config.js does not define window.EVENTORA_API_BASE.');
  }

  const api = path.join(output, 'assets', 'js', 'api.js');
  if (!fs.existsSync(api) || !/EVENTORA_API_BASE/.test(fs.readFileSync(api, 'utf8'))) {
    throw new Error('Frontend API client does not read API_BASE_URL from config.js.');
  }

  const files = walk(output);
  const pages = files.filter((file) => file.toLowerCase().endsWith('.html'));
  if (!pages.length) throw new Error('No HTML pages were copied into dist/.');

  for (const file of pages) {
    const html = fs.readFileSync(file, 'utf8');
    if (!/assets\/js\/config\.js/.test(html)) {
      throw new Error(`${relative(file)} does not load config.js before the API client.`);
    }
    if (!/Content-Security-Policy/.test(html)) {
      throw new Error(`${relative(file)} is missing the generated Content-Security-Policy.`);
    }
  }

  for (const file of files) {
    const segments = relative(file).split('/');
    if (segments.some((segment) => FORBIDDEN_DIRS.has(segment))) {
      throw new Error(`Forbidden directory was copied into dist/: ${relative(file)}`);
    }
    const base = path.basename(file);
    if (FORBIDDEN_BASENAME.test(base) || FORBIDDEN_EXTENSION.test(base)) {
      throw new Error(`Forbidden file was copied into dist/: ${relative(file)}`);
    }
    if (TEXT_EXTENSION.test(file)) {
      const text = fs.readFileSync(file, 'utf8');
      for (const pattern of SECRET_PATTERNS) {
        if (pattern.test(text)) {
          throw new Error(`${relative(file)} appears to contain a backend secret or connection string.`);
        }
      }
    }
  }

  return { files: files.length, pages: pages.length, entry: 'index.html' };
}

if (require.main === module) {
  try {
    const stats = verify();
    console.log(`dist/ verified: ${stats.files} files, ${stats.pages} HTML pages, entry ${stats.entry}.`);
  } catch (err) {
    console.error(`Build verification failed: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { verify };
