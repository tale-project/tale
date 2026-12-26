import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(
  new URL('../../../tests/fixtures/reset-owner-output.ts', import.meta.url),
);

/** Answers replica discovery, and records what the control call receives. */
const DOCKER_STAND_IN = `#!/bin/sh
printf '%s\\n' "$@" >> "$TALE_TEST_RECORD/argv"
if [ "$1" = ps ]; then
  printf 'tale-blue-backend-api-1\\tbackend-api\\t1\\trunning\\t\\n'
  exit 0
fi
cat > "$TALE_TEST_RECORD/stdin"
printf '{"email":"owner@example.com","updated":{"email":false,"password":true}}'
`;

/** Other suites mock the docker modules process-wide, so a separate process
 * runs the real action, control call and exec with verbose output on. */
test.skipIf(process.platform === 'win32')(
  'keeps the new owner password out of verbose output and command arguments',
  async () => {
    const password = 'sentinel-owner-password';
    const dir = await mkdtemp(join(tmpdir(), 'tale-reset-owner-'));
    try {
      await writeFile(join(dir, 'docker'), DOCKER_STAND_IN, { mode: 0o755 });
      const child = Bun.spawn([process.execPath, fixture], {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: 10_000,
        env: {
          PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`,
          TALE_TEST_OWNER_PASSWORD: password,
          TALE_TEST_RECORD: dir,
        },
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      const output = stdout + stderr;

      expect(output).not.toContain(password);
      expect(await readFile(join(dir, 'argv'), 'utf8')).not.toContain(password);
      expect(exitCode).toBe(0);
      // The command line was logged and the password was delivered: without
      // both, the absence above would prove nothing.
      expect(output).toContain('Executing: docker exec -i');
      expect(output).toContain('Password: ********');
      expect(JSON.parse(await readFile(join(dir, 'stdin'), 'utf8'))).toEqual({
        newPassword: password,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
