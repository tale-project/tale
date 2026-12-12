import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HOOK = resolve(import.meta.dir, '../../tale-vision-read-hook');

// Resolve bash to an absolute path so tests that run the hook under a
// deliberately minimal PATH (the "pdftotext missing" case sets PATH to jq's dir
// only) can still spawn the shell. On Linux CI bash and jq co-locate in
// /usr/bin, so `spawnSync('bash', …)` resolves; on macOS bash lives elsewhere
// (Homebrew), so the shell must be invoked by absolute path.
const BASH =
  spawnSync('bash', ['-c', 'command -v bash'], {
    encoding: 'utf8',
  }).stdout.trim() || '/bin/bash';

let workDir: string;
let binDir: string;

beforeEach(() => {
  workDir = realpathSync(mkdtempSync(`${tmpdir()}/vision-hook-`));
  binDir = join(workDir, 'bin');
  spawnSync('mkdir', ['-p', binDir], { encoding: 'utf8' });
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true });
});

const readPayload = (filePath: string) =>
  JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: filePath },
  });

const runHook = (filePath: string, env: Record<string, string | undefined>) => {
  const res = spawnSync('bash', [HOOK], {
    input: readPayload(filePath),
    env: {
      ...process.env,
      ...env,
      PATH: `${binDir}:${process.env.PATH ?? ''}`,
    },
    encoding: 'utf8',
  });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
};

const writeFake = (name: string, body: string) => {
  const path = join(binDir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
};

const denyReason = (stdout: string): string => {
  const out = JSON.parse(stdout);
  expect(out.hookSpecificOutput.permissionDecision).toBe('deny');
  const reason: unknown = out.hookSpecificOutput.permissionDecisionReason;
  expect(typeof reason).toBe('string');
  if (typeof reason !== 'string') {
    throw new Error('expected permissionDecisionReason string');
  }
  return reason;
};

describe('tale-vision-read-hook', () => {
  test('no-op without the polyfill flag (PDF and image)', () => {
    const pdf = join(workDir, 'doc.pdf');
    writeFileSync(pdf, '%PDF-1.4');
    const { status, stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: undefined,
      TALE_VISION_MODEL: undefined,
    });
    expect(status).toBe(0);
    expect(stdout.trim()).toBe('');

    const png = join(workDir, 'x.png');
    writeFileSync(png, 'not-a-real-png');
    const img = runHook(png, {
      TALE_VISION_READ_POLYFILL: '',
      TALE_VISION_MODEL: '',
    });
    expect(img.status).toBe(0);
    expect(img.stdout.trim()).toBe('');
  });

  test('no-op for a vision-capable agent: lane model armed, polyfill flag off', () => {
    // The tale-vision tools get the model; the agent reads its own images.
    writeFake(
      'tale-vision-transcribe',
      `#!/bin/bash
echo "must not be called" >&2
exit 1
`,
    );
    const png = join(workDir, 'x.png');
    writeFileSync(png, 'not-a-real-png');
    const img = runHook(png, {
      TALE_VISION_READ_POLYFILL: '',
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(img.status).toBe(0);
    expect(img.stdout.trim()).toBe('');

    const pdf = join(workDir, 'doc.pdf');
    writeFileSync(pdf, '%PDF-1.4');
    const doc = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: undefined,
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(doc.status).toBe(0);
    expect(doc.stdout.trim()).toBe('');
  });

  // A text-only serving model whose organization has no vision model to
  // reach still gets the polyfill flag: its PDFs and images must not reach
  // it natively (a text-only provider answers a `file` or image block with a
  // 400, which failed the run and every retry of the same conversation).
  test('image Read without a vision model: deny, nothing transcribes it', () => {
    writeFake(
      'tale-vision-transcribe',
      `#!/bin/bash
echo "must not be called" >&2
exit 1
`,
    );
    const png = join(workDir, 'x.png');
    writeFileSync(png, 'not-a-real-png');
    const img = runHook(png, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: '',
    });
    expect(img.status).toBe(0);
    const reason = denyReason(img.stdout);
    expect(reason).toContain('cannot see images');
    expect(reason).toContain('no vision model is available');
    expect(reason).not.toContain('must not be called');
  });

  test('PDF with extractable text without a vision model: deny + text, no rasterize hint', () => {
    writeFake(
      'pdftotext',
      `#!/bin/bash
cat <<'EOF'
Urteil vom 3. Mai 2026, Erwägung 4.2: Die Beschwerde wird abgewiesen.
EOF
`,
    );
    const pdf = join(workDir, 'decision.pdf');
    writeFileSync(pdf, '%PDF-fake');

    const { status, stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: '',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    expect(reason).toContain('cannot ingest PDF file blocks');
    expect(reason).toContain('Erwägung 4.2');
    expect(reason).toContain('No vision model is available');
    expect(reason).not.toContain('pdftoppm');
    expect(reason).toContain('Do NOT Read the .pdf again');
  });

  test('scanned PDF without a vision model: deny + says the pages cannot be read', () => {
    writeFake(
      'pdftotext',
      `#!/bin/bash
printf '\\f\\n  \\n'
`,
    );
    const pdf = join(workDir, 'scan.pdf');
    writeFileSync(pdf, '%PDF-fake');

    const { status, stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: '',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    expect(reason).toContain('little or no text');
    expect(reason).toContain('cannot be read here');
    expect(reason).not.toContain('pdftoppm');
  });

  test('PDF with extractable text: deny + pdftotext body + rasterize hint', () => {
    writeFake(
      'pdftotext',
      `#!/bin/bash
# fake: ignore args, emit enough text to pass the 40-char compact threshold
cat <<'EOF'
Invoice number INV-2026-001
Supplier: Marmi Stone AG
Net amount CHF 1'250.00
VAT 8.1% CHF 101.25
EOF
`,
    );
    const pdf = join(workDir, 'invoice.pdf');
    writeFileSync(pdf, '%PDF-fake');

    const { status, stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    expect(reason).toContain('cannot ingest PDF file blocks');
    expect(reason).toContain('INV-2026-001');
    expect(reason).toContain('pdftoppm');
    expect(reason).toContain('Do NOT Read the .pdf again');
  });

  // On a small context window the platform caps a Read's result
  // (CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS). The hook's reason is a Read's
  // result in all but name: it inlines no more than that budget, at about
  // three bytes a token, and saves the whole text to a file read in parts.
  test('long PDF text on a capped Read: the beginning inline, the whole text in a file', () => {
    const page = 'Erwägung 4.2: Die Beschwerde wird abgewiesen. '.repeat(40);
    writeFake(
      'pdftotext',
      `#!/bin/bash
printf '%s' '${page}'
`,
    );
    const pdf = join(workDir, 'decision.pdf');
    writeFileSync(pdf, '%PDF-fake');

    const { status, stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: '',
      TMPDIR: workDir,
      CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '100',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    const match = /the whole text is in (\S+\.txt):/.exec(reason);
    expect(match).not.toBeNull();
    const saved = readFileSync(match?.[1] ?? '', 'utf8');
    expect(saved).toBe(page);
    // 100 tokens at three bytes each: the inline text is that beginning alone.
    const inline = reason.slice(reason.indexOf(']') + 1).trim();
    expect(Buffer.byteLength(inline)).toBeLessThanOrEqual(300);
    expect(page.startsWith(inline.slice(0, 40))).toBe(true);
  });

  test('a PDF text within the budget stays whole and inline', () => {
    writeFake(
      'pdftotext',
      `#!/bin/bash
cat <<'EOF'
Invoice number INV-2026-001 Supplier: Marmi Stone AG
EOF
`,
    );
    const pdf = join(workDir, 'invoice.pdf');
    writeFileSync(pdf, '%PDF-fake');
    const { stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: '',
      TMPDIR: workDir,
      CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS: '100',
    });
    const reason = denyReason(stdout);
    expect(reason).toContain('INV-2026-001');
    expect(reason).not.toContain('the whole text is in');
  });

  test('PDF with little/no text: deny + scan guidance only', () => {
    writeFake(
      'pdftotext',
      `#!/bin/bash
# empty / whitespace-only extraction (scan PDF)
printf '\\f\\n  \\n'
`,
    );
    const pdf = join(workDir, 'scan.pdf');
    writeFileSync(pdf, '%PDF-fake');

    const { status, stdout } = runHook(pdf, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    expect(reason).toContain('little or no text');
    expect(reason).toContain('pdftoppm');
    expect(reason).not.toContain('Extracted text from this PDF');
  });

  test('PDF when pdftotext missing: deny + rasterize guidance', () => {
    const pdf = join(workDir, 'alone.pdf');
    writeFileSync(pdf, '%PDF-fake');

    // Expose only the hook's required tools, even when jq and pdftotext
    // share an installation directory. Preserve the current Bash version.
    for (const bin of ['jq', 'cat', 'tr', 'head']) {
      const tool = spawnSync('bash', ['-c', `command -v ${bin}`], {
        encoding: 'utf8',
      }).stdout.trim();
      symlinkSync(tool, join(binDir, bin));
    }

    const res = spawnSync(BASH, [HOOK], {
      input: readPayload(pdf),
      env: {
        ...process.env,
        TALE_VISION_READ_POLYFILL: '1',
        TALE_VISION_MODEL: 'openai/gpt-4o',
        PATH: binDir,
      },
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    const reason = denyReason(res.stdout);
    expect(reason).toContain('little or no text');
    expect(reason).toContain('pdftoppm');
  });

  test('image Read: deny with transcribed text on success', () => {
    writeFake(
      'tale-vision-transcribe',
      `#!/bin/bash
echo "Receipt total: 42.00 CHF"
exit 0
`,
    );
    const png = join(workDir, 'receipt.png');
    writeFileSync(png, 'fake');

    const { status, stdout } = runHook(png, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    expect(reason).toContain('cannot see images');
    expect(reason).toContain('Receipt total: 42.00 CHF');
  });

  test('image Read: deny with diagnostic when transcribe fails', () => {
    writeFake(
      'tale-vision-transcribe',
      `#!/bin/bash
echo "gateway 502" >&2
exit 1
`,
    );
    const jpg = join(workDir, 'x.jpg');
    writeFileSync(jpg, 'fake');

    const { status, stdout } = runHook(jpg, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(status).toBe(0);
    const reason = denyReason(stdout);
    expect(reason).toContain('could not read this image');
    expect(reason).toContain('gateway 502');
  });

  test('non-image non-PDF is a no-op even with vision model set', () => {
    const md = join(workDir, 'notes.md');
    writeFileSync(md, '# hi');
    const { status, stdout } = runHook(md, {
      TALE_VISION_READ_POLYFILL: '1',
      TALE_VISION_MODEL: 'openai/gpt-4o',
    });
    expect(status).toBe(0);
    expect(stdout.trim()).toBe('');
  });
});
