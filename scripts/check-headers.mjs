// Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)
// SPDX-License-Identifier: AGPL-3.0-or-later

// Every tracked source file must start with the copyright header (after a
// shebang). `--fix` adds it where it is missing. Run by `npm run lint`.
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { argv, exit, stderr } from 'node:process';

const COPYRIGHT = 'Copyright © 2026 Bram Van Den Ackerveken (https://github.com/ackervekenbm)';
const SPDX = 'SPDX-License-Identifier: AGPL-3.0-or-later';

function headerFor(path) {
  return path.endsWith('.css') ? `/* ${COPYRIGHT}\n   ${SPDX} */\n` : `// ${COPYRIGHT}\n// ${SPDX}\n`;
}

function withHeader(path, text) {
  const shebang = text.startsWith('#!') ? text.slice(0, text.indexOf('\n') + 1) : '';
  const rest = text.slice(shebang.length);
  return rest.startsWith(headerFor(path)) ? text : `${shebang}${headerFor(path)}\n${rest}`;
}

// Self-check: a shebang stays first, CSS gets a block comment, a second run changes nothing.
const once = withHeader('x.mjs', '#!/usr/bin/env node\nrun();\n');
assert.equal(once, `#!/usr/bin/env node\n${headerFor('x.mjs')}\nrun();\n`);
assert.equal(withHeader('x.mjs', once), once);
assert.ok(withHeader('a.css', 'b {}\n').startsWith('/* '));

const files = execFileSync('git', ['ls-files', '*.ts', '*.tsx', '*.js', '*.mjs', '*.css'], { encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);
const fix = argv.includes('--fix');
const missing = [];
for (const path of files) {
  const text = readFileSync(path, 'utf8');
  const next = withHeader(path, text);
  if (next === text) continue;
  if (fix) writeFileSync(path, next);
  else missing.push(path);
}
if (missing.length) {
  stderr.write(`Missing the copyright header (run node scripts/check-headers.mjs --fix):\n  ${missing.join('\n  ')}\n`);
  exit(1);
}
