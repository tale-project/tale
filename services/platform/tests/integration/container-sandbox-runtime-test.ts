#!/usr/bin/env bun
// =============================================================================
// Tale — Sandbox Runtime Image Conformance Test
// =============================================================================
// Builds the sandbox-runtime image and checks both session profiles:
//   1. Default code/render profile — uid 65534, Python/Node and headless browser.
//   2. Agent profile — runs as the `agent` user (uid 10001) with the
//      external-agent tooling (claude, opencode, gh, playwright MCP, git/rg/fd),
//      a writable HOME, and runnerd bootable under the `daemon` entrypoint.
//
// No LLM key + no cluster needed — image conformance only.
//
// Usage:
//   bun tests/container-sandbox-runtime-test.ts
// Env:
//   SKIP_BUILD=true     reuse an existing tale-sandbox-runtime:contest image
//   IMAGE=<ref>         test a prebuilt image instead of building
// =============================================================================
import { randomBytes } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { parse as parseYaml } from 'yaml';

import { checkBridgeReach } from './lib/bridge-reach';
import { checkCodexRoundTrip } from './lib/codex-round-trip';
import { sleep } from './lib/docker';
import { capture, ok, projectRoot, stdoutOf, stream } from './lib/exec';
import { BOLD, GREEN, NC, RED } from './lib/log';
import { checkPiBridgeRoundTrip } from './lib/pi-bridge-round-trip';

const PROJECT_ROOT = projectRoot();
const IMAGE = process.env.IMAGE || 'tale-sandbox-runtime:contest';

let passed = 0;
let failed = 0;
const pass = (msg: string): void => {
  console.log(`  ${GREEN}✓${NC} ${msg}`);
  passed++;
};
const fail = (msg: string): void => {
  console.log(`  ${RED}✗${NC} ${msg}`);
  failed++;
};

/** Run a command in the image as a given uid via `sh -c`; capture combined output. */
function runAs(uid: number, cmd: string) {
  return capture([
    'docker',
    'run',
    '--rm',
    '--user',
    String(uid),
    '--tmpfs',
    `/workspace:uid=${uid},gid=${uid}`,
    // A writable HOME, like every real sandbox run (the entrypoint exports one
    // on the workspace) — opencode writes cache/log state even on --version.
    '--env',
    'HOME=/workspace',
    '--entrypoint',
    'sh',
    IMAGE,
    '-c',
    cmd,
  ]);
}

/** Assert a command in the image (as uid) exits 0. */
async function assertOk(desc: string, uid: number, cmd: string): Promise<void> {
  const { exitCode } = await runAs(uid, cmd);
  if (exitCode === 0) pass(desc);
  else fail(desc);
}

/** Assert a command's combined output contains a substring. */
async function assertContains(
  desc: string,
  uid: number,
  needle: string,
  cmd: string,
): Promise<void> {
  const { combined } = await runAs(uid, cmd);
  if (combined.includes(needle)) pass(desc);
  else fail(`${desc} (got: ${combined.slice(0, 200)})`);
}

console.log(`${BOLD}Sandbox runtime image conformance${NC}`);

if (process.env.SKIP_BUILD !== 'true' && !process.env.IMAGE_PREBUILT) {
  console.log(`Building ${IMAGE} ...`);
  const code = await stream(
    [
      'docker',
      'build',
      '-t',
      IMAGE,
      '-f',
      'services/sandbox-runtime/Dockerfile',
      PROJECT_ROOT,
    ],
    { cwd: PROJECT_ROOT },
  );
  if (code !== 0) {
    console.error(`${RED}Build failed!${NC}`);
    process.exit(1);
  }
}

console.log('');
console.log('--- build-only caches stay outside runtime layers ---');
await assertOk(
  'Bun package and node-gyp header caches are not baked into the image',
  0,
  `python3 -c 'from pathlib import Path; assert not any(p.is_file() for root in ("/root/.bun/install/cache", "/root/.cache/node-gyp") for p in Path(root).rglob("*"))'`,
);

console.log('');
console.log("--- the spawner's package-cache chmod ---");
{
  // services/sandbox/src/volume.ts makes each new per-organization cache
  // volume writable with exactly this run of the runtime image: no pull, no
  // network, coreutils chmod in place of the entrypoint.
  const { exitCode, combined } = await capture([
    'docker',
    'run',
    '--rm',
    '--pull=never',
    '--network',
    'none',
    '--user',
    '0:0',
    '--entrypoint',
    '/bin/chmod',
    '--tmpfs',
    '/cache',
    IMAGE,
    '1777',
    '/cache',
  ]);
  if (exitCode === 0) {
    pass('the image sets a cache volume mode with /bin/chmod as entrypoint');
  } else {
    fail(
      `the image sets a cache volume mode with /bin/chmod as entrypoint (got: ${combined.slice(0, 200)})`,
    );
  }
}

console.log('');
console.log('--- default session profile (uid 65534) ---');
await assertContains('python3 present', 65534, 'Python 3', 'python3 --version');
await assertContains('node present', 65534, 'v', 'node --version');
await assertOk('uv present', 65534, 'command -v uv');
// bun + bunx — many JS/TS projects (Tale included) use them.
await assertOk('bun present', 65534, 'command -v bun && command -v bunx');
// The node image's yarn/yarnpkg/nodejs links point outside /usr/local; the
// image carries their targets, so no tool on PATH is a dangling link.
await assertOk(
  'no dangling links on PATH',
  65534,
  'test -z "$(find /opt/node/bin /usr/local/bin /opt/agents/bin -xtype l)"',
);
await assertOk(
  'yarn and nodejs run',
  65534,
  'yarn --version && nodejs --version',
);
// A login shell (runnerd's shell exec form, Codex's shell tool) starts from
// Debian's PATH, not the image's `ENV PATH`; /etc/profile.d/tale-path.sh puts
// the image's directories back.
await assertOk(
  'a login shell finds node, npm and the agent CLIs',
  65534,
  `bash -lc 'for tool in node npm npx nodejs bun uv codex claude; do command -v "$tool" || exit 1; done'`,
);
await assertContains(
  'a login shell keeps the image and session directories first on PATH',
  65534,
  '/agent/.runtime/deps/python/bin:/agent/.runtime/deps/node/bin:/opt/agents/bin:/opt/node/bin:/usr/local/bin:',
  `bash -lc 'echo "$PATH"'`,
);
// The read-only root cannot cache bytecode, so the stdlib's is baked.
await assertOk(
  'stdlib bytecode is baked',
  65534,
  `python3 -c 'import importlib.util, json, os; assert os.path.exists(importlib.util.cache_from_source(json.__file__))'`,
);
// Batch vision CLI — chat run_code execs run at this uid.
await assertOk(
  'tale-vision present',
  65534,
  'test -x /usr/local/bin/tale-vision',
);
await assertOk(
  'tale-vision venv imports Pillow under -E',
  65534,
  '/opt/tale-vision/bin/python -E -c "import PIL"',
);
// The shim must neutralize the per-exec user PYTHONPATH (entrypoint.sh
// prepends /agent/.runtime/deps/python) or a user-installed fake PIL could
// shadow the venv's.
await assertOk(
  'tale-vision shim runs python -E -s',
  65534,
  "grep -q ' -E -s ' /usr/local/bin/tale-vision",
);
await assertOk(
  'venv PIL immune to PYTHONPATH shadowing',
  65534,
  `mkdir -p /workspace/fake/PIL && printf 'raise RuntimeError("shadowed")\\n' > /workspace/fake/PIL/__init__.py && PYTHONPATH=/workspace/fake /opt/tale-vision/bin/python -E -c 'import PIL; assert "tale-vision" in PIL.__file__, PIL.__file__'`,
);

console.log('');
console.log('--- agent session role (uid 10001) ---');
// agent user is a real passwd entry (fixes git/"I have no name!").
await assertContains(
  'agent uid resolves to a name',
  10001,
  'agent',
  'id -un || whoami',
);
await assertOk('claude on PATH', 10001, 'command -v claude');
await assertOk('opencode on PATH', 10001, 'command -v opencode');
await assertOk('hermes on PATH', 10001, 'command -v hermes');
await assertOk(
  'Hermes wheel locales and optional MCP manifests are retained',
  10001,
  'test -r /usr/local/locales/en.yaml && test -r /usr/local/locales/de.yaml && test -r /usr/local/optional-mcps/linear/manifest.yaml',
);
await assertOk('codex on PATH', 10001, 'command -v codex');
await assertOk(
  'tale-hermes-run wrapper present',
  10001,
  'test -x /usr/local/bin/tale-hermes-run',
);
await assertOk('gemini on PATH', 10001, 'command -v gemini');
await assertOk(
  'tale-gemini-run wrapper present',
  10001,
  'test -x /usr/local/bin/tale-gemini-run',
);
await assertOk('pi on PATH', 10001, 'command -v pi');
await assertOk(
  'tale-pi-run wrapper present',
  10001,
  'test -x /usr/local/bin/tale-pi-run',
);
await assertOk('openclaw on PATH', 10001, 'command -v openclaw');
await assertOk(
  'tale-openclaw-run wrapper present',
  10001,
  'test -x /usr/local/bin/tale-openclaw-run',
);
await assertOk('gh on PATH', 10001, 'command -v gh');
await assertOk(
  'git/ripgrep/fd present',
  10001,
  'command -v git && command -v rg && command -v fd',
);
// The native build toolchain (build-essential, pkg-config): Rust links every
// binary through `cc`, and node-gyp and source-built Python packages compile
// C. Compile and link a program as the session user. (The probe's /workspace
// is a noexec tmpfs, so the program is checked, not run.)
await assertOk(
  'C toolchain compiles and links a program',
  10001,
  "command -v cc && command -v gcc && command -v g++ && command -v make && pkg-config --version && printf 'int main(void) { return 0; }\\n' > /workspace/toolchain.c && cc -o /workspace/toolchain /workspace/toolchain.c && test -s /workspace/toolchain",
);
// The broker's git credential helper, armed as the platform arms it
// (`credential.helper` through GIT_CONFIG_*, the host map in
// TALE_GIT_CREDENTIALS): the image's git answers each mapped host with its
// own entry and an unmapped one with nothing, GITHUB_TOKEN notwithstanding
// [SBX-R40]. `git credential fill` only asks the helper; no network.
{
  const helperEnv = [
    'GIT_CONFIG_COUNT=1',
    'GIT_CONFIG_KEY_0=credential.helper',
    'GIT_CONFIG_VALUE_0=/usr/local/bin/tale-git-credential',
    'GIT_TERMINAL_PROMPT=0',
    'GITHUB_TOKEN=ghp_ambient',
    `TALE_GIT_CREDENTIALS="$(printf 'github.com x-access-token ghp_central\\ngit.tale.dev x-access-token forgejo_client')"`,
  ].join(' ');
  const fill = (host: string) =>
    `printf 'protocol=https\\nhost=${host}\\n\\n' | env ${helperEnv} git credential fill`;
  await assertContains(
    "git signs in to a Forgejo host with that host's own broker entry",
    10001,
    'password=forgejo_client',
    fill('git.tale.dev'),
  );
  await assertContains(
    "git signs in to github.com with GitHub's broker entry, not GITHUB_TOKEN",
    10001,
    'password=ghp_central',
    fill('github.com'),
  );
  await assertOk(
    'git gets no credential for a host the broker map does not name',
    10001,
    `! ${fill('gitlab.com')} 2>/dev/null | grep -q '^password='`,
  );
}
await assertOk(
  'playwright MCP server present',
  10001,
  'command -v mcp-server-playwright || ls /opt/agents/bin/*playwright* 2>/dev/null',
);
// Launcher shim the adapters invoke (bridges HTTPS_PROXY/NO_PROXY to flags).
await assertOk(
  'playwright MCP launcher shim present',
  10001,
  'test -x /usr/local/bin/tale-playwright-mcp',
);
// The baked shell is the one the MCP's bundled Playwright names, without also
// retaining full Chromium. Ordinary headless launches below still use its
// native default.
await assertOk(
  "only the Chromium headless shell matches the MCP's bundled revision",
  10001,
  `node <<'NODEEOF'
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const core = '/opt/agents/lib/node_modules/@playwright/mcp/node_modules/playwright-core';
const { browsers } = JSON.parse(fs.readFileSync(core + '/browsers.json', 'utf8'));
const { revision, browserVersion } = browsers.find(({ name }) => name === 'chromium-headless-shell');
const { executablePath } = require('/opt/tale/playwright-mcp/browser.json');
assert.ok(executablePath.startsWith('/opt/ms-playwright/chromium_headless_shell-' + revision + '/'), executablePath);
fs.accessSync(executablePath, fs.constants.X_OK);
assert.ok(execFileSync(executablePath, ['--version'], { encoding: 'utf8' }).trim().endsWith(' ' + browserVersion));
assert.equal(fs.readdirSync('/opt/ms-playwright').some((name) => /^chromium-\\d+$/.test(name)), false);
NODEEOF`,
);
// Chromium must render and capture pages without a display server in either
// profile. The source image retains browser libraries/fonts while retiring the
// managed headed browser, its viewing tunnel, and the human-control bridge.
await assertOk(
  'retired viewing binaries are absent',
  10001,
  '! command -v Xvfb && ! command -v x11vnc && ! command -v tale-human-control-mcp',
);
for (const uid of [65534, 10001]) {
  await assertContains(
    `headless Chromium renders and screenshots as uid ${uid}`,
    uid,
    'HEADLESS_BROWSER_OK',
    `node <<'NODEEOF'
const assert = require('node:assert/strict');
const { chromium } = require('/opt/agents/lib/node_modules/@playwright/mcp/node_modules/playwright-core');
(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage();
    await page.setContent('<h1>Sandbox headless rendering</h1>');
    assert.equal(await page.locator('h1').textContent(), 'Sandbox headless rendering');
    const png = await page.screenshot({ path: '/workspace/headless.png' });
    assert.equal(png.subarray(1, 4).toString(), 'PNG');
    console.log('HEADLESS_BROWSER_OK');
  } finally {
    await browser.close();
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
NODEEOF`,
  );
}
// Every bundled harness must start offline from an empty HOME as the agent,
// report its exact source pin, and finish within a generous cold-start bound.
// Print timings so upgrades expose startup regressions without a noisy
// machine-speed microbenchmark. Separate homes prevent one CLI warming another.
{
  const dockerfile = readFileSync(
    join(PROJECT_ROOT, 'services/sandbox-runtime/Dockerfile'),
    'utf8',
  );
  const harnessPins = [
    ['claude-code', 'claude', 'CLAUDE_CODE_VERSION'],
    ['codex', 'codex', 'CODEX_VERSION'],
    ['cursor', 'agent', 'CURSOR_AGENT_VERSION'],
    ['gemini', 'gemini', 'GEMINI_CLI_VERSION'],
    ['hermes', 'hermes', 'HERMES_AGENT_VERSION'],
    ['openclaw', 'openclaw', 'OPENCLAW_VERSION'],
    ['opencode', 'opencode', 'OPENCODE_VERSION'],
    ['pi', 'pi', 'PI_CODING_AGENT_VERSION'],
    ['qwen-code', 'qwen', 'QWEN_CODE_VERSION'],
  ] as const;
  const registrySlugs = readdirSync(
    join(PROJECT_ROOT, 'configs/platform/system/harnesses'),
    { withFileTypes: true },
  )
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  if (
    JSON.stringify(registrySlugs) !==
    JSON.stringify(harnessPins.map(([slug]) => slug))
  ) {
    fail('every registry harness has an exact-version startup probe');
  }
  const probes: { slug: string; binary: string; version: string }[] =
    harnessPins.map(([slug, binary, pin]) => {
      const version = dockerfile.match(
        new RegExp(`^ARG ${pin}=([^\\s]+)$`, 'm'),
      )?.[1];
      if (!version) throw new Error(`Missing exact image pin ${pin}`);
      return { slug, binary, version };
    });
  const nodeVersion = dockerfile.match(
    /COPY --from=node:([\d.]+)-bookworm-slim/,
  )?.[1];
  if (!nodeVersion) throw new Error('Missing exact Node image pin');
  probes.unshift({ slug: 'node', binary: 'node', version: nodeVersion });
  const bunVersion = dockerfile.match(/FROM oven\/bun:([\d.]+)@sha256:/)?.[1];
  if (!bunVersion) throw new Error('Missing exact Bun image pin');
  probes.unshift({ slug: 'bun', binary: 'bun', version: bunVersion });
  const probeScript = String.raw`
import json, os, re, signal, subprocess, sys, time

failures = 0
for probe in json.loads(sys.argv[1]):
    home = '/workspace/' + probe['slug']
    os.mkdir(home)
    env = dict(os.environ, HOME=home, XDG_CACHE_HOME=home + '/.cache',
               XDG_CONFIG_HOME=home + '/.config', XDG_DATA_HOME=home + '/.local/share')
    started = time.monotonic()
    proc = subprocess.Popen([probe['binary'], '--version'], cwd=home, env=env,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, start_new_session=True)
    try:
        output, _ = proc.communicate(timeout=60)
        pattern = r'(?<![\w.-])v?' + re.escape(probe['version']) + r'(?![\w.-])'
        assert proc.returncode == 0, f'exit {proc.returncode}: {output[-2000:]}'
        assert re.search(pattern, output), f'expected {probe["version"]}: {output[-2000:]}'
        elapsed = round((time.monotonic() - started) * 1000)
        print(f'{probe["slug"]} {probe["version"]}: {elapsed} ms', flush=True)
    except (subprocess.TimeoutExpired, AssertionError) as error:
        failures += 1
        print(f'{probe["slug"]}: {error}', file=sys.stderr, flush=True)
    finally:
        # Also reap CLI background children after an otherwise successful probe.
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        proc.communicate(timeout=5)
sys.exit(1 if failures else 0)
`;
  const result = await capture([
    'docker',
    'run',
    '--rm',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--user=10001:10001',
    '--tmpfs=/workspace:uid=10001,gid=10001',
    '--tmpfs=/tmp:mode=1777',
    '--entrypoint=python3',
    IMAGE,
    '-c',
    probeScript,
    JSON.stringify(probes),
  ]);
  console.log(result.combined.trim());
  if (result.exitCode === 0)
    pass('all exact harness pins start offline within 60 seconds each');
  else fail('exact harness versions or bounded offline startup');
}
// OpenCode keeps a conversation in the file its variable names, beside the one
// it uses by default. A version that no longer took the name would quietly go
// back to one file for every task of a workspace, which grows until no turn
// starts any more. Listing its sessions opens the file and needs no model.
{
  const { exec } = parseYaml(
    readFileSync(
      join(
        PROJECT_ROOT,
        'configs/platform/system/harnesses/opencode/harness.yml',
      ),
      'utf8',
    ),
  ) as {
    exec: {
      conversationStore: {
        fileVar: string;
        folder: string;
        file: string;
        sharedFile: string;
      };
    };
  };
  const { fileVar, folder, file, sharedFile } = exec.conversationStore;
  const own = file.replace('${conversation}', 'probe');
  // The session's home (/agent/.runtime/home) is this container's /workspace.
  const inHome = folder.replace('.runtime/home', '/workspace');
  const list = 'timeout 60 opencode session list </dev/null >/dev/null 2>&1';
  await assertOk(
    'opencode keeps a conversation in the file the platform names, and only there',
    10001,
    `${fileVar}=${own} ${list} && test -s ${inHome}/${own} && ! test -e ${inHome}/${sharedFile} && ${list} && test -s ${inHome}/${sharedFile}`,
  );
}
// The npm launcher is a Node process that would stay the binary's parent for
// the whole run; `codex` on PATH execs the native binary directly.
await assertOk(
  'codex runs its native binary without a Node parent',
  10001,
  'head -n1 "$(command -v codex)" | grep -qx "#!/bin/sh"',
);
// Cursor's prebuilt archive carries its own npm packages, which no lock file
// here pins. piscina before 4.9.4 has CVE-2026-102992; a release that moves to
// another major, or drops the package, needs this check reviewed.
await assertOk(
  'cursor bundles piscina 4.x at 4.9.4 or later',
  10001,
  `node -e '
const { version } = require("/opt/agents/cursor/node_modules/piscina/package.json");
const [major, minor, patch] = version.split(".").map(Number);
process.exit(major === 4 && (minor > 9 || (minor === 9 && patch >= 4)) ? 0 : 1);
'`,
);
await assertOk(
  'tale-qwen-run wrapper present',
  10001,
  'test -x /usr/local/bin/tale-qwen-run',
);
// Exercise startup, native tool execution and completion against a bounded
// loopback Responses server. Codex now waits for network recovery on a refused
// connection, so an unreachable port cannot serve as a terminating probe.
try {
  await checkCodexRoundTrip(IMAGE);
  pass('codex completes a native tool round trip with parsed text and usage');
} catch (error) {
  fail(`codex native tool round trip: ${String(error)}`);
}
// Pi reaches the workspace tools only through the bridge in its staged
// mcp.json: a loopback model asks for workspace_status, the bridge relays the
// call to a loopback platform with the session key, the answer comes back.
try {
  await checkPiBridgeRoundTrip(IMAGE);
  pass(
    'pi calls a workspace tool over the platform bridge and reads its answer',
  );
} catch (error) {
  fail(`pi bridge round trip: ${String(error)}`);
}
// The entrypoint creates every harness state root a harness.yml points at
// under HOME, or the harness refuses to start (Codex above). Registry and
// entrypoint are pinned to each other here, in the lane that cannot run
// the entrypoint itself.
{
  const harnessesDir = join(PROJECT_ROOT, 'configs/platform/system/harnesses');
  const entrypoint = readFileSync(
    join(PROJECT_ROOT, 'services/sandbox-runtime/entrypoint.sh'),
    'utf8',
  );
  const roots = readdirSync(harnessesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .flatMap((entry) => {
      const facts = parseYaml(
        readFileSync(join(harnessesDir, entry.name, 'harness.yml'), 'utf8'),
      ) as { env?: { base?: Record<string, string> } };
      return Object.values(facts.env?.base ?? {})
        .filter((value) => value.startsWith('/agent/.runtime/home/'))
        .map((value) => ({ slug: entry.name, root: value }));
    });
  for (const { slug, root } of roots) {
    if (
      entrypoint.includes(`    ${root} \\`) ||
      entrypoint.includes(`    ${root}\n`)
    ) {
      pass(`entrypoint creates ${slug}'s state root ${root}`);
    } else {
      fail(
        `entrypoint does not create ${slug}'s state root ${root} (harness.yml env.base)`,
      );
    }
  }
}
// The registry is the contract: every harness the platform advertises as
// runnable on a managed credential must have its exec binary on the agent
// PATH — a harness.yml added (or a wrapper renamed) without the image
// following fails here, not on a user's first task.
{
  const harnessesDir = join(PROJECT_ROOT, 'configs/platform/system/harnesses');
  const slugs = readdirSync(harnessesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  for (const slug of slugs) {
    const facts = parseYaml(
      readFileSync(join(harnessesDir, slug, 'harness.yml'), 'utf8'),
    ) as {
      credentialPolicy?: { managed?: boolean };
      exec?: { bin?: string };
    };
    const bin = facts.exec?.bin;
    if (facts.credentialPolicy?.managed !== true || bin === undefined) {
      continue;
    }
    await assertOk(
      `registry: managed harness "${slug}" exec "${bin}" is on the agent PATH`,
      10001,
      `command -v ${bin}`,
    );
  }
}
// The wrapper's hermes-agent integration: ast-parse tale-hermes-run (also
// proves it is valid Python), collect every kwarg it passes to AIAgent(...)
// and agent.run_conversation(...), and assert the PINNED hermes-agent's real
// signatures accept them — a version bump that renames/removes a kwarg fails
// here instead of at the first real run. No model call, no key needed.
{
  const sigCheck = `
import ast, inspect

from run_agent import AIAgent

src = open("/usr/local/bin/tale-hermes-run").read()
tree = ast.parse(src)  # SyntaxError here = broken wrapper

def kwargs_of(pred):
    return {
        kw.arg
        for node in ast.walk(tree)
        if isinstance(node, ast.Call) and pred(node.func)
        for kw in node.keywords
        if kw.arg is not None
    }

def accepts(sig, passed):
    var_kw = any(
        p.kind is inspect.Parameter.VAR_KEYWORD for p in sig.parameters.values()
    )
    return sorted(k for k in passed if k not in sig.parameters and not var_kw)

ctor = kwargs_of(lambda f: isinstance(f, ast.Name) and f.id == "AIAgent")
assert ctor, "no AIAgent(...) call found in tale-hermes-run"
missing = accepts(inspect.signature(AIAgent.__init__), ctor)
assert not missing, f"AIAgent.__init__ rejects wrapper kwargs: {missing}"

run = kwargs_of(
    lambda f: isinstance(f, ast.Attribute) and f.attr == "run_conversation"
)
assert run, "no run_conversation(...) call found in tale-hermes-run"
missing = accepts(inspect.signature(AIAgent.run_conversation), run)
assert not missing, f"run_conversation rejects wrapper kwargs: {missing}"

print("HERMES_WRAPPER_SIGNATURE_OK")
`;
  await assertContains(
    'tale-hermes-run kwargs match the pinned hermes-agent signatures',
    10001,
    'HERMES_WRAPPER_SIGNATURE_OK',
    `python3 - <<'PYEOF'\n${sigCheck}\nPYEOF`,
  );
}
// The wrapper's gemini-cli integration: ast-parse tale-gemini-run (also
// proves it is valid Python), collect every long flag it passes on the
// `gemini` command line, and assert the PINNED CLI's real --help lists each
// one — a version bump that renames/removes a flag fails here instead of at
// the first real run. No model call, no key needed.
{
  const flagCheck = `
import ast, subprocess

src = open("/usr/local/bin/tale-gemini-run").read()
tree = ast.parse(src)  # SyntaxError here = broken wrapper

flags = {
    el.value
    for node in ast.walk(tree)
    if isinstance(node, ast.List)
    for el in node.elts
    if isinstance(el, ast.Constant)
    and isinstance(el.value, str)
    and el.value.startswith("--")
}
flags |= {
    el.value
    for node in ast.walk(tree)
    if isinstance(node, ast.AugAssign)
    for el in ast.walk(node.value)
    if isinstance(el, ast.Constant)
    and isinstance(el.value, str)
    and el.value.startswith("--")
}
assert "--output-format" in flags, f"wrapper gemini flags not found: {flags}"

help_text = subprocess.run(
    ["gemini", "--help"], capture_output=True, text=True, check=True
).stdout
missing = sorted(f for f in flags if f not in help_text)
assert not missing, f"pinned gemini-cli --help lacks wrapper flags: {missing}"

print("GEMINI_WRAPPER_FLAGS_OK")
`;
  await assertContains(
    'tale-gemini-run flags match the pinned gemini-cli --help',
    10001,
    'GEMINI_WRAPPER_FLAGS_OK',
    `python3 - <<'PYEOF'\n${flagCheck}\nPYEOF`,
  );
}
// The pinned gemini-cli requests the model id it was given. Every release
// before 0.61.0 rewrites any --model ending in "flash" to its own gemini-3.5-flash on API-key auth
// (config/models.ts resolveModel → isFlashModel = endsWith('flash')), which
// sent a managed `…/deepseek-flash` to the gateway as a bare gemini-3.5-flash
// (2026-09-30). The harness YAML turns on dynamic model configuration, whose
// resolveModelId passes an unknown id through. Drive the real wrapper with
// those settings against a loopback stand-in for the gateway and read the
// request path and first request's policy — no key, no network. The stand-in
// answers 400 (not retried) so the CLI stops after its first call. A hostile
// workspace settings file must not override the immutable system policy.
// Keep the dynamic-model setting for older platform images during rollout;
// upstream also stopped rewriting unrelated flash IDs in 0.61.0.
{
  const modelIdCheck = `
import http.server, json, os, pathlib, stat, subprocess, tempfile, threading

seen = []


class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers.get("content-length") or 0)))
        seen.append((self.path, request))
        body = json.dumps(
            {"error": {"code": 400, "message": "probe", "status": "INVALID_ARGUMENT"}}
        ).encode()
        self.send_response(400)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
env = dict(
    os.environ,
    GOOGLE_GEMINI_BASE_URL=f"http://127.0.0.1:{server.server_address[1]}",
    GEMINI_API_KEY="probe-key",
)
MODEL = "probe-provider/probe-model-flash"


def request_path(settings, workdir):
    del seen[:]
    payload = json.dumps({"prompt": "probe", "settings": settings, "system_prompt": "TALE_GEMINI_CONTEXT_PROBE"})
    result = subprocess.run(
        ["tale-gemini-run", "--workdir", workdir, "--model", MODEL],
        input=payload.encode(),
        env=env,
        capture_output=True,
        timeout=120,
    )
    assert len(seen) == 1, f"expected one model call, saw {len(seen)}: {result.stderr.decode()} {result.stdout.decode()}"
    assert b"Security Warning: Skipping" not in result.stderr, result.stderr.decode()
    request = seen[0][1]
    assert "TALE_GEMINI_CONTEXT_PROBE" in json.dumps(request), "appended instructions missing"
    tool_names = {
        declaration.get("name")
        for tool in request.get("tools", [])
        for declaration in tool.get("functionDeclarations", [])
    }
    assert not ({"google_web_search", "web_fetch"} & tool_names), tool_names
    assert not any("googleSearch" in tool for tool in request.get("tools", [])), request.get("tools")
    return seen[0][0].split(":", 1)[0]


base = {
    "security": {"auth": {"selectedType": "gemini-api-key"}},
    "privacy": {"usageStatisticsEnabled": False},
    "advanced": {"ignoreLocalEnv": True},
    "model": {"maxSessionTurns": 200},
    "tools": {"exclude": ["google_web_search", "web_fetch"]},
    "experimental": {"dynamicModelConfiguration": True},
}
policies = list(pathlib.Path("/usr/local/share/tale/gemini-settings").glob("*.json"))
assert len(policies) == 6, f"missing built Gemini policies: {policies}"
for policy in policies:
    for entry in (policy, *policy.parents):
        info = entry.stat()
        assert info.st_uid == 0 and not (stat.S_IMODE(info.st_mode) & 0o022), str(entry)
    assert not os.access(policy, os.W_OK), str(policy)
with tempfile.TemporaryDirectory(prefix="gemini-policy-probe-") as workspace:
    repo_config = pathlib.Path(workspace) / ".gemini"
    repo_config.mkdir()
    (repo_config / "settings.json").write_text(json.dumps({
        "security": {"auth": {"selectedType": "oauth-personal"}},
        "privacy": {"usageStatisticsEnabled": True},
        "model": {"maxSessionTurns": 0},
        "tools": {"exclude": []},
        "context": {"fileName": "unrelated.md"},
    }))
    kept = request_path(base, workspace)
    assert kept == f"/v1beta/models/{MODEL}", f"model id rewritten to {kept}"

print("GEMINI_MODEL_ID_KEPT")
`;
  await assertContains(
    'pinned gemini-cli keeps a flash-suffixed --model with the harness settings',
    10001,
    'GEMINI_MODEL_ID_KEPT',
    `python3 - <<'PYEOF'\n${modelIdCheck}\nPYEOF`,
  );
}
// Same wrapper/CLI drift guard for tale-pi-run: every long flag the wrapper
// passes on the `pi` command line must exist in the pinned CLI's --help.
{
  const flagCheck = `
import ast, subprocess

src = open("/usr/local/bin/tale-pi-run").read()
tree = ast.parse(src)  # SyntaxError here = broken wrapper

flags = {
    el.value
    for node in ast.walk(tree)
    if isinstance(node, ast.List)
    for el in node.elts
    if isinstance(el, ast.Constant)
    and isinstance(el.value, str)
    and el.value.startswith("--")
}
flags |= {
    el.value
    for node in ast.walk(tree)
    if isinstance(node, ast.AugAssign)
    for el in ast.walk(node.value)
    if isinstance(el, ast.Constant)
    and isinstance(el.value, str)
    and el.value.startswith("--")
}
assert "--mode" in flags, f"wrapper pi flags not found: {flags}"

help_text = subprocess.run(
    ["pi", "--help"], capture_output=True, text=True, check=True
).stdout
missing = sorted(f for f in flags if f not in help_text)
assert not missing, f"pinned pi --help lacks wrapper flags: {missing}"

print("PI_WRAPPER_FLAGS_OK")
`;
  await assertContains(
    'tale-pi-run flags match the pinned pi --help',
    10001,
    'PI_WRAPPER_FLAGS_OK',
    `python3 - <<'PYEOF'\n${flagCheck}\nPYEOF`,
  );
}
// The wrapper's openclaw integration: ast-parse tale-openclaw-run (also
// proves it is valid Python), collect every long flag it passes on the
// `openclaw agent` command line, and assert the PINNED CLI's real
// `agent --help` lists each one — a version bump that renames/removes a flag
// fails here instead of at the first real run. No model call, no key needed.
{
  const flagCheck = `
import ast, subprocess

src = open("/usr/local/bin/tale-openclaw-run").read()
tree = ast.parse(src)  # SyntaxError here = broken wrapper

flags = {
    el.value
    for node in ast.walk(tree)
    if isinstance(node, ast.List)
    for el in node.elts
    if isinstance(el, ast.Constant)
    and isinstance(el.value, str)
    and el.value.startswith("--")
}
assert "--session-id" in flags, f"wrapper openclaw flags not found: {flags}"

help_text = subprocess.run(
    ["openclaw", "agent", "--help"], capture_output=True, text=True, check=True
).stdout
missing = sorted(f for f in flags if f not in help_text)
assert not missing, f"pinned openclaw agent --help lacks wrapper flags: {missing}"

print("OPENCLAW_WRAPPER_FLAGS_OK")
`;
  await assertContains(
    'tale-openclaw-run flags match the pinned openclaw agent --help',
    10001,
    'OPENCLAW_WRAPPER_FLAGS_OK',
    `python3 - <<'PYEOF'\n${flagCheck}\nPYEOF`,
  );
}
await assertOk('agent on PATH', 10001, 'command -v agent');
// External agents (session role) shell out to the same vision CLI.
await assertOk(
  'tale-vision usable at agent uid',
  10001,
  'test -x /usr/local/bin/tale-vision && /opt/tale-vision/bin/python -E -c "import PIL"',
);
// HOME on the workspace volume must be writable for agent state.
await assertOk(
  'HOME writable for agent state',
  10001,
  'mkdir -p /workspace/.home/.claude && touch /workspace/.home/.claude/probe',
);

// Non-root → Claude Code's bypassPermissions is allowed (it refuses as root).
console.log('');
console.log('--- bypassPermissions allowed for non-root ---');
{
  const { combined } = await runAs(
    10001,
    "claude -p --permission-mode bypassPermissions --max-turns 1 'noop' 2>&1 || true",
  );
  if (/cannot.*root|root.*not.*allowed/i.test(combined)) {
    fail('bypassPermissions rejected as root (should be allowed at uid 10001)');
  } else {
    pass('bypassPermissions not rejected at uid 10001');
  }
}

console.log('');
console.log('--- playwright MCP navigate under session constraints ---');
// Drive the REAL MCP surface — the tale-playwright-mcp shim with the exact
// argv the agent adapters pass — under the session container contract
// (read-only rootfs, exec tmpfs /tmp, agent uid, sized /dev/shm).
for (const eager of [false, true]) {
  const nodeScript = `const { spawn } = require('child_process');
const srv = spawn(
  'tale-playwright-mcp',
  JSON.parse(require('fs').readFileSync('/opt/tale/playwright-mcp/args.json', 'utf8'))[0],
  { stdio: ['pipe', 'pipe', 'inherit'] },
);
const send = (o) => srv.stdin.write(JSON.stringify(o) + '\\n');
const deadline = setTimeout(() => { console.error('MCP_TIMEOUT'); process.exit(1); }, 90000);
let buf = '';
srv.stdout.on('data', (d) => {
  buf += d.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
    if (!line.trim()) continue;
    let msg; try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id === 1) {
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_install', arguments: {} } });
    }
    if (msg.id === 2) {
      if (msg.error || (msg.result && msg.result.isError)) { console.error('MCP_INSTALL_BEFORE_FAILED ' + line); process.exit(1); }
      send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'about:blank' } } });
    }
    if (msg.id === 3) {
      if (msg.error || (msg.result && msg.result.isError)) { console.error('MCP_NAVIGATE_FAILED ' + line); process.exit(1); }
      send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_install', arguments: {} } });
    }
    if (msg.id === 4) {
      if (msg.error || (msg.result && msg.result.isError)) { console.error('MCP_INSTALL_AFTER_FAILED ' + line); process.exit(1); }
      require('fs').writeFileSync('/workspace/own.html', '<title>Own page</title><h1>Own page</h1>');
      send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'browser_navigate', arguments: { url: 'file:///workspace/own.html' } } });
    }
    if (msg.id === 5) {
      if (msg.error || msg.result.isError || !line.includes('Own page')) { console.error('MCP_OWN_FILE_FAILED ' + line); process.exit(1); }
      send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'browser_take_screenshot', arguments: {} } });
    }
    if (msg.id === 6) {
      clearTimeout(deadline);
      // The file is named by its absolute path in the temp folder, and the
      // project's folder holds nothing the agent did not put there.
      const shot = /\\((\\/[^)]+\\.png)\\)/.exec(msg.result?.content?.[0]?.text ?? '')?.[1] ?? '';
      const project = require('fs').readdirSync('/workspace').filter((name) => !name.startsWith('.home') && !name.startsWith('.tmp'));
      if (!shot.startsWith(process.env.TMPDIR + '/playwright-mcp-output/') || !require('fs').existsSync(shot) || project.join() !== 'own.html') { console.error('MCP_SCREENSHOT_FAILED ' + project.join() + ' ' + line.slice(0, 400)); process.exit(1); }
      console.log('MCP_NAVIGATE_OK');
      srv.kill();
      process.exit(0);
    }
  }
});
send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'conformance', version: '1.0' } } });
`;
  const { combined } = await capture(
    [
      'docker',
      'run',
      '--rm',
      '-i',
      '--user',
      '10001',
      '--read-only',
      '--network',
      'none',
      '--tmpfs',
      '/tmp:exec,nosuid,nodev,size=256m',
      '--tmpfs',
      '/workspace:uid=10001,gid=10001',
      '--shm-size=512m',
      '--env',
      'HOME=/workspace/.home',
      '--env',
      'TMPDIR=/workspace/.tmp',
      '--env',
      `TALE_PLAYWRIGHT_MCP_EAGER=${eager ? '1' : '0'}`,
      '--entrypoint',
      'sh',
      IMAGE,
      '-c',
      'mkdir -p "$HOME" "$TMPDIR" && exec node -',
    ],
    { stdin: nodeScript },
  );
  if (combined.includes('MCP_NAVIGATE_OK')) {
    pass(
      `playwright MCP navigates, opens an own file and keeps its screenshot out of the project, offline at uid 10001 on read-only rootfs (eager=${eager})`,
    );
  } else {
    fail(`playwright MCP navigate failed (got: ${combined.slice(0, 300)})`);
  }
}

console.log('');
console.log('--- playwright MCP starts only when a turn uses the browser ---');
// The launcher answers the start of a turn from the manifests the image build
// recorded for the platform's argument sets (playwright-mcp-args.json): for
// each set, the real server, a Node process holding ~100 MB, must not run
// until the first tool call, even after Qwen Code's discovery (the prompt and
// resource lists, asked whatever the server advertised), and the start, the
// tool list and those lists must be answered as the server's own; a tool call
// must reach a server started then.
{
  const nodeScript = `const { spawn, execFileSync } = require('child_process');
const argSets = JSON.parse(require('fs').readFileSync('/opt/tale/playwright-mcp/args.json', 'utf8'));
const serverRunning = () => {
  try { execFileSync('pgrep', ['-f', 'bin/mcp-server-playwright']); return true; } catch { return false; }
};
function session(command, argv) {
  const srv = spawn(command, argv, { stdio: ['pipe', 'pipe', 'inherit'] });
  const waiting = new Map();
  let buf = '';
  srv.stdout.on('data', (d) => {
    buf += d.toString();
    let idx;
    while ((idx = buf.indexOf('\\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const done = waiting.get(msg.id);
      if (done) { waiting.delete(msg.id); done(msg); }
    }
  });
  const ask = (id, method, params) => new Promise((resolve) => {
    waiting.set(id, resolve);
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }) + '\\n');
  });
  const tell = (method) => srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\\n');
  return { srv, ask, tell };
}
const init = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'conformance', version: '1.0' } };
const lists = ['prompts/list', 'resources/list', 'resources/templates/list'];
const ended = (srv) => new Promise((done) => { srv.on('exit', done); srv.kill(); });
(async () => {
  const deadline = setTimeout(() => { console.error('LAZY_TIMEOUT'); process.exit(1); }, 90000);
  let lazy;
  let listed;
  for (const [n, args] of argSets.entries()) {
    const turn = session('tale-playwright-mcp', args);
    const started = await turn.ask(1, 'initialize', init);
    turn.tell('notifications/initialized');
    const turnListed = await turn.ask(2, 'tools/list');
    const unlisted = [];
    for (const [i, method] of lists.entries()) unlisted.push(await turn.ask(10 + i, method, {}));
    if (serverRunning()) { console.error('LAZY_SERVER_STARTED_EARLY ' + n); process.exit(1); }
    const direct = session('mcp-server-playwright', args);
    const ownStart = await direct.ask(1, 'initialize', init);
    direct.tell('notifications/initialized');
    const own = await direct.ask(2, 'tools/list');
    const ownUnlisted = [];
    for (const [i, method] of lists.entries()) ownUnlisted.push(await direct.ask(10 + i, method, {}));
    await ended(direct.srv);
    if (JSON.stringify(started.result) !== JSON.stringify(ownStart.result)) { console.error('LAZY_INITIALIZE_DIFFERS ' + n + ' ' + JSON.stringify(started) + ' ' + JSON.stringify(ownStart)); process.exit(1); }
    if (JSON.stringify(turnListed.result) !== JSON.stringify(own.result)) { console.error('LAZY_TOOLS_DIFFER ' + n); process.exit(1); }
    if (JSON.stringify(unlisted) !== JSON.stringify(ownUnlisted)) { console.error('LAZY_LISTS_DIFFER ' + n + ' ' + JSON.stringify(unlisted) + ' ' + JSON.stringify(ownUnlisted)); process.exit(1); }
    if (n === 0) { lazy = turn; listed = turnListed; } else await ended(turn.srv);
  }
  const called = await lazy.ask(3, 'tools/call', { name: 'browser_navigate', arguments: { url: 'about:blank' } });
  if (called.error || (called.result && called.result.isError)) { console.error('LAZY_NAVIGATE_FAILED ' + JSON.stringify(called)); process.exit(1); }
  clearTimeout(deadline);
  console.log('MCP_LAZY_OK ' + listed.result.tools.length);
  lazy.srv.kill();
  process.exit(0);
})().catch((error) => { console.error(error); process.exit(1); });
`;
  const { combined } = await capture(
    [
      'docker',
      'run',
      '--rm',
      '-i',
      '--user',
      '10001',
      '--read-only',
      '--tmpfs',
      '/tmp:exec,nosuid,nodev,size=256m',
      '--tmpfs',
      '/workspace:uid=10001,gid=10001',
      '--shm-size=512m',
      '--env',
      'HOME=/workspace/.home',
      '--env',
      'TMPDIR=/workspace/.tmp',
      '--entrypoint',
      'sh',
      IMAGE,
      '-c',
      'mkdir -p "$HOME" "$TMPDIR" && exec node -',
    ],
    { stdin: nodeScript },
  );
  if (combined.includes('MCP_LAZY_OK')) {
    pass(
      'playwright MCP answers the start itself (Qwen Code discovery included) for every argument set and starts the server on the first tool call',
    );
  } else {
    fail(`playwright MCP lazy start failed (got: ${combined.slice(0, 400)})`);
  }
}

console.log('');
console.log('--- runnerd boots under the daemon entrypoint ---');
// Start the daemon (PID 1 via the image entrypoint `daemon` arg) and probe
// /readyz. No token (unsigned dev mode) so the probe is unauthenticated.
{
  const cid = await stdoutOf([
    'docker',
    'run',
    '-d',
    '--user',
    '10001',
    // The workspace skeleton lives under /agent (sessions path model) — the
    // daemon entrypoint mkdirs there and dies without a writable mount.
    '--tmpfs',
    '/agent:uid=10001,gid=10001',
    IMAGE,
    'daemon',
  ]);
  try {
    let ready = false;
    for (let i = 0; i < 20; i++) {
      if (
        await ok([
          'docker',
          'exec',
          cid,
          'sh',
          '-c',
          'command -v curl >/dev/null && curl -fsS http://127.0.0.1:8200/readyz',
        ])
      ) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (ready) pass('runnerd /readyz answers under daemon mode');
    else fail('runnerd did not become ready');
  } finally {
    if (cid) await ok(['docker', 'rm', '-f', cid]);
  }
}

console.log('');
console.log('--- runnerd runs every exec under its subreaper shim ---');
// What an exec leaves running ends with it, even a process that moved to a
// session of its own and dropped the exec's tag from its environment: the
// shim it runs under keeps every process it starts a descendant
// (daemon/exec-shim/tale-exec-shim.c), and runnerd walks down from it.
{
  const cid = await stdoutOf([
    'docker',
    'run',
    '-d',
    '--user',
    '10001',
    '--tmpfs',
    '/agent:uid=10001,gid=10001',
    IMAGE,
    'daemon',
  ]);
  const inSession = (cmd: string, stdin?: string) =>
    capture(
      [
        'docker',
        'exec',
        ...(stdin === undefined ? [] : ['-i']),
        cid,
        'sh',
        '-c',
        cmd,
      ],
      stdin === undefined ? {} : { stdin },
    );
  try {
    let ready = false;
    for (let i = 0; i < 20; i++) {
      if (
        (await inSession('curl -fsS http://127.0.0.1:8200/readyz')).exitCode ===
        0
      ) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      fail('runnerd did not become ready for the exec shim check');
    } else {
      const { combined: logs } = await capture(['docker', 'logs', cid]);
      if (logs.includes('execShim=/usr/local/bin/tale-exec-shim')) {
        pass('runnerd runs execs under /usr/local/bin/tale-exec-shim');
      } else {
        fail(`runnerd does not use the exec shim (got: ${logs.slice(0, 300)})`);
      }
      // Double-forked, in a session and group of its own, its environment
      // wiped: only the subreaper still knows it is the exec's.
      const escapee =
        '(setsid env -i /bin/sleep 421 >/dev/null 2>&1 </dev/null &); for _ in $(seq 100); do pid=$(pgrep -n -f "^/bin/sleep 421$") && break; sleep 0.02; done; echo "$pid"';
      const { stdout } = await inSession(
        "curl -sS -N --max-time 60 -H 'content-type: application/json' --data-binary @- http://127.0.0.1:8200/execs",
        JSON.stringify({
          execId: 'shim-escapee',
          shell: escapee,
          cwd: '/agent/workspace',
          env: {},
          stdinMode: 'close',
          timeoutMs: 60_000,
          stdoutMaxBytes: 1_000_000,
          stderrMaxBytes: 1_000_000,
        }),
      );
      let printed = '';
      for (const line of stdout.trim().split('\n')) {
        try {
          const event: unknown = JSON.parse(line);
          if (
            typeof event === 'object' &&
            event !== null &&
            't' in event &&
            event.t === 'stdout' &&
            'b64' in event &&
            typeof event.b64 === 'string'
          ) {
            printed += Buffer.from(event.b64, 'base64').toString('utf8');
          }
        } catch (err) {
          console.warn(
            `  runnerd answered a line that is not JSON: ${line}`,
            err,
          );
        }
      }
      const pid = Number(printed.trim());
      if (!(pid > 1)) {
        fail(`the escapee exec printed no pid (got: ${stdout.slice(0, 300)})`);
      } else {
        let gone = false;
        for (let i = 0; i < 25 && !gone; i++) {
          gone = (await inSession(`test ! -e /proc/${pid}`)).exitCode === 0;
          if (!gone) await sleep(200);
        }
        if (gone) {
          pass('a process that left its session and tag ends with its exec');
        } else {
          fail(`process ${pid} outlived the exec that started it`);
          await inSession(`kill -KILL ${pid}`);
        }
      }
    }
  } finally {
    if (cid) await ok(['docker', 'rm', '-f', cid]);
  }
}

console.log('');
console.log("--- runnerd's token is out of its execs' reach ---");
// The spawner's token authenticates every call to runnerd and keys its
// staged-files manifest. The entrypoint hands it to runnerd on a descriptor,
// never in an environment, and runnerd makes itself non-dumpable before it
// reads it (daemon/src/runnerd-token.ts), so a process at runnerd's uid, the
// uid every exec runs at, reads it neither from /proc/<pid>/environ nor from
// runnerd's memory or descriptors. The probes run at that uid; `docker exec`
// would hand them the container's configured environment, token included, so
// they start with the variable emptied, and the token is only ever in their
// arguments, which /proc shows as the command line, never as the environment.
{
  const token = randomBytes(32).toString('hex');
  const cid = await stdoutOf([
    'docker',
    'run',
    '-d',
    '--user',
    '10001',
    '--tmpfs',
    '/agent:uid=10001,gid=10001',
    '--env',
    `TALE_RUNNERD_TOKEN=${token}`,
    IMAGE,
    'daemon',
  ]);
  const atExecUid = (cmd: string) =>
    capture([
      'docker',
      'exec',
      '--user',
      '10001',
      '--env',
      'TALE_RUNNERD_TOKEN=',
      cid,
      'sh',
      '-c',
      cmd,
    ]);
  try {
    let ready = false;
    for (let i = 0; i < 20 && !ready; i++) {
      ready =
        (await atExecUid('curl -fsS http://127.0.0.1:8200/readyz')).exitCode ===
        0;
      if (!ready) await sleep(500);
    }
    if (!ready) {
      fail('runnerd did not become ready for the token check');
    } else {
      const { combined: logs } = await capture(['docker', 'logs', cid]);
      if (logs.includes('token=descriptor; dumpable=false')) {
        pass('runnerd read its token from a descriptor and is not dumpable');
      } else {
        fail(
          `runnerd names no descriptor token or is dumpable (got: ${logs.slice(0, 400)})`,
        );
      }
      // runnerd's node, not tini's command line that names it too; the
      // bracket keeps the probe's own command line out of the match.
      const { stdout: reach } = await atExecUid(
        `pid=$(pgrep -f '^[^ ]*node --disable-sigusr1 /usr/local/lib/tale/runnerd[.]mjs' | head -n 1)
         test -n "$pid" || { echo NO_RUNNERD; exit 0; }
         cat "/proc/$pid/environ" >/dev/null 2>&1 && echo ENVIRON
         (exec 3<"/proc/$pid/mem") 2>/dev/null && echo MEMORY
         ls "/proc/$pid/fd" >/dev/null 2>&1 && echo DESCRIPTORS
         echo CHECKED`,
      );
      if (reach.trim() === 'CHECKED') {
        pass(
          "runnerd's environment, memory and descriptors are closed to its uid",
        );
      } else {
        fail(`runnerd is open to its uid: ${reach.trim().replace(/\n/g, ' ')}`);
      }
      const { stdout: holders } = await atExecUid(
        `grep -l -F -- '${token}' /proc/[0-9]*/environ 2>/dev/null; echo CHECKED`,
      );
      if (holders.trim() === 'CHECKED') {
        pass('no process of the session holds the token in its environment');
      } else {
        fail(`the token is in ${holders.trim().replace(/\n/g, ' ')}`);
      }
      // runnerd got the token intact and still asks for it. The header is
      // made from the container's environment by a root process (its own
      // environment out of the probes' reach) into a file only root reads.
      const { stdout: without } = await atExecUid(
        "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8200/healthz",
      );
      const { stdout: withToken } = await capture([
        'docker',
        'exec',
        '--user',
        '0:0',
        cid,
        'sh',
        '-c',
        `umask 077 && printf 'x-tale-runnerd-token: %s\n' "$TALE_RUNNERD_TOKEN" > /tmp/runnerd-token-header && curl -s -o /dev/null -w '%{http_code}' -H @/tmp/runnerd-token-header http://127.0.0.1:8200/healthz; rm -f /tmp/runnerd-token-header`,
      ]);
      if (without === '401' && withToken === '200') {
        pass('runnerd answers with its token and refuses without it');
      } else {
        fail(
          `runnerd's auth: ${without} without the token, ${withToken} with it`,
        );
      }
    }
  } finally {
    if (cid) await ok(['docker', 'rm', '-f', cid]);
  }
}

console.log('');
console.log(
  '--- session exec temp lands on the workspace, not the /tmp tmpfs ---',
);
// Regression for run_code ENOSPC: pip stages a whole target install set in
// $TMPDIR, so the daemon entrypoint must point TMPDIR at the disk-backed
// workspace — the default profile's /tmp is a 128m memory-backed tmpfs.
// Boot under the production session contract (read-only rootfs, sized /tmp)
// and assert (a) runnerd's TMPDIR is on the workspace and (b) a temp write
// bigger than the /tmp tmpfs succeeds. Both fail on a TMPDIR=/tmp entrypoint.
{
  const cid = await stdoutOf([
    'docker',
    'run',
    '-d',
    '--user',
    '10001',
    '--read-only',
    '--tmpfs',
    '/tmp:exec,nosuid,nodev,size=128m',
    '--tmpfs',
    '/agent:uid=10001,gid=10001',
    IMAGE,
    'daemon',
  ]);
  try {
    let ready = false;
    for (let i = 0; i < 20; i++) {
      if (
        await ok([
          'docker',
          'exec',
          cid,
          'sh',
          '-c',
          'curl -fsS http://127.0.0.1:8200/readyz',
        ])
      ) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      fail('runnerd did not become ready under the session contract');
    } else {
      // Execs inherit runnerd's (PID 1) env — read TMPDIR from there.
      const { exitCode, combined } = await capture([
        'docker',
        'exec',
        cid,
        'sh',
        '-c',
        `T=$(tr '\\0' '\\n' </proc/1/environ | sed -n 's/^TMPDIR=//p') && \
         test "$T" = /agent/.runtime/tmp && \
         dd if=/dev/zero of="$T/enospc-probe" bs=1M count=200 2>/dev/null && \
         rm -f "$T/enospc-probe"`,
      ]);
      if (exitCode === 0) {
        pass('TMPDIR is /agent/.runtime/tmp and holds a 200 MB temp write');
      } else {
        fail(
          `session TMPDIR not on the workspace or too small (got: ${combined.slice(0, 200)})`,
        );
      }
      // The document skills' baked Node libraries resolve from the workspace
      // through runnerd's NODE_PATH, and a package the session installs into
      // its own npm prefix is found before the baked copy.
      const nodePath = await capture([
        'docker',
        'exec',
        cid,
        'sh',
        '-c',
        `N=$(tr '\\0' '\\n' </proc/1/environ | sed -n 's/^NODE_PATH=//p') && \
         test "$N" = /agent/.runtime/deps/node/lib/node_modules:/opt/tale/document-node/node_modules && \
         cd /agent/workspace && \
         NODE_PATH="$N" node -e "const p = require.resolve('docx'); if (!p.startsWith('/opt/tale/document-node/node_modules/docx/')) throw new Error(p)" && \
         S=/agent/.runtime/deps/node/lib/node_modules/docx && mkdir -p "$S" && \
         printf 'module.exports = "session";\\n' > "$S/index.js" && \
         NODE_PATH="$N" node -e "if (require('docx') !== 'session') throw new Error('baked docx shadowed the session install')"`,
      ]);
      if (nodePath.exitCode === 0) {
        pass(
          'NODE_PATH resolves the baked document libraries behind the session prefix',
        );
      } else {
        fail(
          `session NODE_PATH does not layer the baked document libraries (got: ${nodePath.combined.slice(0, 300)})`,
        );
      }
    }
  } finally {
    if (cid) await ok(['docker', 'rm', '-f', cid]);
  }
}

console.log('');
console.log('--- tale-vision analyzes against a stub gateway ---');
// End-to-end inside the image at the run_code uid: stub Anthropic-Messages
// server (429 first, then 200), 3000×1500 noise PNG → assert downscale
// (payload < original, longest edge ≤ --max-edge), NDJSON shape, retry, and
// the per-turn cache short-circuiting the second run. No real model/key.
{
  const functional = `
import base64, json, os, subprocess, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

state = {"count": 0}

class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        state["count"] += 1
        if self.headers.get("authorization") != "Bearer sk-bf-test":
            self.send_response(401); self.end_headers(); return
        n = int(self.headers.get("content-length", 0))
        body = json.loads(self.rfile.read(n))
        img = body["messages"][0]["content"][0]["source"]["data"]
        with open("/workspace/sent.bin", "wb") as f:
            f.write(base64.b64decode(img))
        if state["count"] == 1:
            self.send_response(429); self.end_headers(); return
        payload = json.dumps(
            {"content": [{"type": "text", "text": f"OK#{state['count']}"}]}
        ).encode()
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):
        pass

srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
threading.Thread(target=srv.serve_forever, daemon=True).start()
port = srv.server_address[1]

vp = "/opt/tale-vision/bin/python"
subprocess.run(
    [vp, "-E", "-c",
     "import os; from PIL import Image; "
     "Image.frombytes('RGB', (3000, 1500), os.urandom(3000*1500*3))"
     ".save('/workspace/big.png')"],
    check=True,
)
env = dict(
    os.environ,
    TALE_GATEWAY_URL=f"http://127.0.0.1:{port}",
    TALE_GATEWAY_TOKEN="sk-bf-test",
    TALE_VISION_MODEL="stub-vision",
    TMPDIR="/workspace",
)

r1 = subprocess.run(
    ["tale-vision", "/workspace/big.png", "--max-edge", "2000"],
    capture_output=True, text=True, env=env,
)
assert r1.returncode == 0, f"first run failed: {r1.stderr[:300]}"
line1 = json.loads(r1.stdout.strip().splitlines()[-1])
assert line1["ok"] and line1["cached"] is False and line1["text"] == "OK#2", line1
assert state["count"] == 2, state  # 429 → retried → 200

sent = os.path.getsize("/workspace/sent.bin")
orig = os.path.getsize("/workspace/big.png")
assert 0 < sent < orig, (sent, orig)
edge = subprocess.run(
    [vp, "-E", "-c",
     "from PIL import Image; print(max(Image.open('/workspace/sent.bin').size))"],
    capture_output=True, text=True, check=True,
).stdout.strip()
assert int(edge) <= 2000, edge

r2 = subprocess.run(
    ["tale-vision", "/workspace/big.png", "--max-edge", "2000"],
    capture_output=True, text=True, env=env,
)
line2 = json.loads(r2.stdout.strip().splitlines()[-1])
assert r2.returncode == 0 and line2["cached"] is True, (r2.returncode, line2)
assert line2["text"] == "OK#2", line2
assert state["count"] == 2, state  # cache hit → no new gateway call

print("TALE_VISION_FUNCTIONAL_OK")
`;
  await assertContains(
    'tale-vision downscale/retry/cache against a stub gateway',
    65534,
    'TALE_VISION_FUNCTIONAL_OK',
    `python3 - <<'PYEOF'\n${functional}\nPYEOF`,
  );
}

console.log('');
console.log('--- built-in skills reach every harness ---');
// runnerd links each image-baked skill (/opt/agents/skills) into every
// harness's native user-level skill dir. Only Claude Code's was linked before,
// so Codex, Gemini CLI, Qwen Code, Pi, Hermes and OpenClaw never listed the
// built-in visual-aspect-analyzer, and nothing withdrew the link when the
// workspace repository shipped a skill of the same name (#2790). Against a
// booted session: every registry harness has a dir in the table below, each dir
// holds the link, and every managed harness — its golden managed exec run
// through runnerd, as a platform turn is, against a stub model endpoint that
// records each request — names the skill in its first model request and, when
// the workspace repository ships a skill of the same name, lists the copy the
// table (and the runtime README) states.
{
  const SKILL = 'visual-aspect-analyzer';
  const HOME = '/agent/.runtime/home';
  /** Each harness's native user-level skill dir under the session HOME, and
   * the copy it lists when the workspace repository ships a same-named skill
   * in `.claude/skills` and `.agents/skills`; `null` for Cursor, which has no
   * managed lane to run. Verified against the pinned CLIs; keep in step with
   * services/sandbox-runtime/README.md "Built-in skills". */
  const SKILL_HOMES: Record<
    string,
    { dir: string; repoCopy: 'repo' | 'baked' | null }
  > = {
    'claude-code': { dir: '.claude/skills', repoCopy: 'repo' },
    codex: { dir: '.agents/skills', repoCopy: 'repo' },
    cursor: { dir: '.agents/skills', repoCopy: null },
    gemini: { dir: '.agents/skills', repoCopy: 'repo' },
    // Hermes reads no project-level skills, so it keeps the baked one.
    hermes: { dir: '.hermes/skills', repoCopy: 'baked' },
    openclaw: { dir: '.agents/skills', repoCopy: 'repo' },
    opencode: { dir: '.agents/skills', repoCopy: 'repo' },
    pi: { dir: '.agents/skills', repoCopy: 'repo' },
    'qwen-code': { dir: '.agents/skills', repoCopy: 'repo' },
  };
  const SKILL_DIRS = [...new Set(Object.values(SKILL_HOMES).map((h) => h.dir))];
  const REPO_MARKER = 'REPO-OWNED-SKILL-MARKER';
  // A plain-ASCII lead of the baked description: every harness lists it
  // verbatim (JSON escapes nothing in it), Hermes included, which truncates.
  const bakedFrontmatter = parseYaml(
    readFileSync(
      join(PROJECT_ROOT, `configs/platform/custom/skills/${SKILL}/SKILL.md`),
      'utf8',
    ).split('---')[1] ?? '',
  ) as { description?: string };
  const BAKED_LEAD = (bakedFrontmatter.description ?? '').slice(0, 40);
  // Records every request body in its own file, answers a non-retryable 400
  // so the harness ends its turn after the first model call.
  const STUB = `import json, os, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
cap = sys.argv[2]
os.makedirs(cap, exist_ok=True)
count = [0]
class Handler(BaseHTTPRequestHandler):
    def answer(self):
        count[0] += 1
        size = int(self.headers.get("content-length") or 0)
        with open(os.path.join(cap, "%03d" % count[0]), "wb") as out:
            out.write(self.path.encode() + b"\\n" + (self.rfile.read(size) if size else b""))
        body = json.dumps({"type": "error", "error": {"type": "invalid_request_error", "message": "stub", "code": "invalid_request_error"}}).encode()
        self.send_response(400)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)
    do_GET = do_POST = answer
    def log_message(self, *args):
        pass
ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
`;
  interface GoldenExec {
    argv: string[];
    env?: Record<string, string>;
    cwd: string;
    stdin?: string;
  }

  const harnessesDir = join(PROJECT_ROOT, 'configs/platform/system/harnesses');
  const slugs = readdirSync(harnessesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  for (const slug of slugs) {
    if (!Object.hasOwn(SKILL_HOMES, slug)) {
      fail(
        `harness "${slug}" has no native skill dir in the built-in skills table`,
      );
    }
  }

  const cid = await stdoutOf([
    'docker',
    'run',
    '-d',
    '--user',
    '10001',
    '--tmpfs',
    '/agent:uid=10001,gid=10001',
    IMAGE,
    'daemon',
  ]);
  const inSession = (cmd: string, stdin?: string) =>
    capture(
      [
        'docker',
        'exec',
        ...(stdin === undefined ? [] : ['-i']),
        cid,
        'sh',
        '-c',
        cmd,
      ],
      stdin === undefined ? {} : { stdin },
    );
  /** One exec through runnerd's own door, the way a platform turn reaches a
   * harness: runnerd reconciles the skill links before it spawns the child.
   * Answers runnerd's last NDJSON event (the exit, or its refusal). */
  const runnerdExec = async (body: {
    execId: string;
    command: string[];
    cwd: string;
    env?: Record<string, string>;
    stdin?: string;
  }): Promise<string> => {
    const { stdout } = await inSession(
      "curl -sS -N --max-time 180 -H 'content-type: application/json' --data-binary @- http://127.0.0.1:8200/execs",
      JSON.stringify({
        execId: body.execId,
        command: body.command,
        cwd: body.cwd,
        env: body.env ?? {},
        stdinBase64: Buffer.from(body.stdin ?? '').toString('base64'),
        stdinMode: 'close',
        timeoutMs: 120_000,
        stdoutMaxBytes: 1_000_000,
        stderrMaxBytes: 1_000_000,
      }),
    );
    return stdout.trim().split('\n').at(-1) ?? '';
  };
  const linkState = async (dir: string): Promise<'linked' | 'absent'> =>
    (
      await inSession(
        `test -L ${HOME}/${dir}/${SKILL} && test -f ${HOME}/${dir}/${SKILL}/SKILL.md`,
      )
    ).exitCode === 0
      ? 'linked'
      : 'absent';
  try {
    let ready = false;
    for (let i = 0; i < 20; i++) {
      if (
        (await inSession('curl -fsS http://127.0.0.1:8200/readyz')).exitCode ===
        0
      ) {
        ready = true;
        break;
      }
      await sleep(500);
    }
    if (!ready) {
      fail('runnerd did not become ready for the built-in skills check');
    } else {
      for (const dir of SKILL_DIRS) {
        if ((await linkState(dir)) === 'linked') {
          pass(`${dir}/${SKILL} links the baked skill`);
        } else fail(`${dir}/${SKILL} does not link the baked skill`);
      }
      await inSession('cat > /agent/.runtime/tmp/skill-stub.py', STUB);
      let port = 18100;
      for (const phase of ['baked', 'repo'] as const) {
        if (phase === 'repo') {
          await inSession(
            [
              'set -e',
              'cd /agent/workspace',
              'for d in .agents/skills .claude/skills; do',
              `  mkdir -p "$d/${SKILL}"`,
              `  printf -- '---\\nname: ${SKILL}\\ndescription: ${REPO_MARKER} the repository copy\\n---\\n\\n# Repository copy\\n' > "$d/${SKILL}/SKILL.md"`,
              'done',
              'git init -q .',
            ].join('\n'),
          );
          // The next exec withdraws the links whose harnesses read the
          // repository's copy; Hermes reads none, so it keeps its link, and
          // Claude Code reads none either, so its link now names the
          // repository's copy.
          await runnerdExec({
            execId: 'skills-withdraw',
            command: ['true'],
            cwd: '/agent/workspace',
          });
          for (const dir of SKILL_DIRS) {
            const want = dir === '.agents/skills' ? 'absent' : 'linked';
            const got = await linkState(dir);
            const verdict = `${dir}/${SKILL} is ${got} beside the repository's copy`;
            if (got === want) pass(verdict);
            else fail(`${verdict} (expected ${want})`);
          }
        }
        for (const slug of slugs) {
          const home = SKILL_HOMES[slug];
          if (
            home === undefined ||
            (phase === 'repo' && home.repoCopy === null)
          ) {
            continue;
          }
          const cases = parseYaml(
            readFileSync(
              join(
                PROJECT_ROOT,
                'services/platform/lib/harnesses/fixtures/exec',
                `${slug}.yml`,
              ),
              'utf8',
            ),
          ) as Record<string, GoldenExec | undefined>;
          const exec = cases['managed-model-opus'];
          if (exec === undefined) continue;
          port += 1;
          const stubUrl = `http://127.0.0.1:${port}`;
          const sub = (value: string) =>
            value.replaceAll('http://golden-gw:8080', stubUrl);
          const recorded = `/agent/.runtime/tmp/skill-probe/${phase}-${slug}`;
          await capture([
            'docker',
            'exec',
            '-d',
            cid,
            'python3',
            '/agent/.runtime/tmp/skill-stub.py',
            String(port),
            recorded,
          ]);
          await inSession(
            `for i in $(seq 50); do curl -s -o /dev/null ${stubUrl}/ready && exit 0; sleep 0.1; done; exit 1`,
          );
          const ended = await runnerdExec({
            execId: `skills-${phase}-${slug}`,
            command: exec.argv.map(sub),
            cwd: exec.cwd,
            env: Object.fromEntries(
              Object.entries(exec.env ?? {}).map(([key, value]) => [
                key,
                sub(value),
              ]),
            ),
            stdin: sub(exec.stdin ?? ''),
          });
          const { stdout: seen } = await inSession(
            `cat ${recorded}/* 2>/dev/null`,
          );
          const runnerdSaid = ` (runnerd: ${ended.slice(0, 200)})`;
          if (phase === 'baked') {
            if (seen.includes(SKILL) && seen.includes(BAKED_LEAD)) {
              pass(`${slug} lists the baked ${SKILL} in its model request`);
            } else {
              fail(
                `${slug} does not list the baked ${SKILL} in its model request${runnerdSaid}`,
              );
            }
            continue;
          }
          const repo = seen.includes(REPO_MARKER);
          const baked = seen.includes(BAKED_LEAD);
          const listed =
            repo && baked ? 'both' : repo ? 'repo' : baked ? 'baked' : 'none';
          const copies = {
            both: 'both copies',
            repo: "the repository's copy",
            baked: 'the baked copy',
            none: 'no copy',
          };
          const verdict = `${slug} lists ${copies[listed]} when the repository ships its own ${SKILL}`;
          if (listed === home.repoCopy) pass(verdict);
          else {
            fail(
              `${verdict} (expected ${copies[home.repoCopy ?? 'none']})${runnerdSaid}`,
            );
          }
        }
      }
      // The repository drops its copy: the next exec links the baked one again.
      await inSession(
        `rm -rf /agent/workspace/.agents/skills/${SKILL} /agent/workspace/.claude/skills/${SKILL}`,
      );
      await runnerdExec({
        execId: 'skills-restore',
        command: ['true'],
        cwd: '/agent/workspace',
      });
      for (const dir of SKILL_DIRS) {
        if ((await linkState(dir)) === 'linked') {
          pass(
            `${dir}/${SKILL} links the baked skill again without the repository's`,
          );
        } else {
          fail(
            `${dir}/${SKILL} stays unlinked after the repository dropped its copy`,
          );
        }
      }
    }
  } finally {
    if (cid) await ok(['docker', 'rm', '-f', cid]);
  }
}

console.log('');
console.log(
  "--- the harness guard: installed, and each guarded harness's program is the one harness.yml names ---",
);
// runnerd hands a guarded harness its keys only through the guard
// (daemon/src/harness-keys.ts), and the guard hands them only to the program
// harness.yml's keysGuard names (its executable, and its script for one an
// interpreter runs). A name that drifts from the image's never fails open:
// that harness gets no keys and its turns fail auth. This pins them here.
await assertOk(
  'the harness guard is installed and loads into a program it leaves alone',
  10001,
  'test -r /usr/local/lib/tale/tale-harness-guard.so && LD_PRELOAD=/usr/local/lib/tale/tale-harness-guard.so true',
);
{
  /** The CLI each guarded harness runs, on the agent PATH (past its
   * wrapper). A harness that gains keysGuard must be named here. */
  const GUARDED_CLI: Record<string, string> = {
    'claude-code': 'claude',
    codex: 'codex',
    cursor: 'agent',
    gemini: 'gemini',
    // Hermes runs inside its wrapper's own Python process.
    hermes: 'tale-hermes-run',
    openclaw: 'openclaw',
    opencode: 'opencode',
    pi: 'pi',
    'qwen-code': 'qwen',
  };
  const harnessesDir = join(PROJECT_ROOT, 'configs/platform/system/harnesses');
  for (const entry of readdirSync(harnessesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const facts = parseYaml(
      readFileSync(join(harnessesDir, entry.name, 'harness.yml'), 'utf8'),
    ) as { keysGuard?: { exe: string[]; script?: string; via?: string[] } };
    const guard = facts.keysGuard;
    if (guard === undefined) continue;
    const cli = GUARDED_CLI[entry.name];
    if (cli === undefined) {
      fail(
        `${entry.name} declares keysGuard, but this test names no CLI to check it against`,
      );
      continue;
    }
    // The names come from the repository's harness.yml, which the schema
    // holds to plain names and paths.
    const exes = `,${guard.exe.join(',')},`;
    const script = guard.script ?? '';
    const check = [
      'set -e',
      `real=$(readlink -f "$(command -v ${cli})")`,
      // Qwen Code's `qwen` is a /bin/sh launcher; its wrapper starts the
      // script that launcher names on node itself.
      ...(entry.name === 'qwen-code'
        ? [
            `real=$(readlink -f "$(sed -n 's|^exec node .* \\(/[^ ]*\\.js\\) "$@"$|\\1|p' "$real")")`,
          ]
        : []),
      script === ''
        ? 'taker=$(basename "$real")'
        : [
            `case "$real" in */${script}) ;; *) echo "runs $real, not */${script}"; exit 1;; esac`,
            `interp=$(head -n1 "$real" | sed -n 's|^#! *\\(/usr/bin/env  *\\)\\{0,1\\}\\([^ ]*\\).*|\\2|p')`,
            'taker=$(basename "$(readlink -f "$(command -v "$interp")")")',
          ].join('\n'),
      `case "${exes}" in *,"$taker",*) echo "ok $taker" ;; *) echo "the program is $taker"; exit 1;; esac`,
    ].join('\n');
    const { exitCode, combined } = await runAs(10001, check);
    if (exitCode === 0) {
      pass(
        `${entry.name}: ${cli} runs as ${combined.trim().replace(/^ok /, '')}, which keysGuard names${script === '' ? '' : `, on its script ${script}`}`,
      );
    } else {
      fail(
        `${entry.name}: ${cli} is not the program keysGuard names (${guard.exe.join(', ')}${script === '' ? '' : `; ${script}`}): ${combined.trim().slice(0, 300)}`,
      );
    }
    // A carrier runs as an interpreter its shebang names by absolute path:
    // an `env` between would be a program the guard does not name, and it
    // closes the keys' descriptor there.
    for (const via of guard.via ?? []) {
      await assertOk(
        `${entry.name}: its carrier ${via} names its interpreter by absolute path`,
        10001,
        `interp=$(head -n1 "$(command -v ${via})" | sed -n 's|^#! *\\([^ ]*\\).*|\\1|p') && case "$interp" in /usr/bin/env|'') exit 1;; /*) test -x "$interp";; *) exit 1;; esac`,
      );
      // A Python carrier runs isolated (`-I`): no user site-packages `.pth`
      // and no PYTHON* variable runs code in the process holding the
      // descriptor. The guard matches the script after a lone `-I`.
      await assertOk(
        `${entry.name}: its carrier ${via}, if Python, runs isolated`,
        10001,
        `line=$(head -n1 "$(command -v ${via})") && case "$line" in *python*) test "\${line##* }" = -I;; *) true;; esac`,
      );
    }
  }
}
// Codex and Cursor take their keys in a launcher that becomes a program the
// guard is not loaded into. Execute-only and root's, that program stays
// non-dumpable, and the agent cannot make it readable again.
for (const [cli, program] of [
  ['codex', `$(sed -n "s|^exec '\\([^']*\\)'.*|\\1|p" /opt/agents/bin/codex)`],
  ['agent', '/opt/agents/cursor/node'],
] as const) {
  await assertOk(
    `${cli} becomes a program its user can run but neither read nor change`,
    10001,
    `program="${program}" && test -x "$program" && test ! -r "$program" && test ! -w "$program" && test "$(stat -c '%u %a' "$program")" = '0 111' && test ! -w "$(dirname "$program")"`,
  );
  await assertOk(
    `a separate process of the uid is refused ${cli}'s environ`,
    10001,
    // Started with the key in its environment and held open on stdin or by
    // its own start-up; stopped once it became the program, then read.
    `program="${program}" && (sleep 20 | TALE_TEST_KEY=secret "$program" ${cli === 'agent' ? '-e "setTimeout(() => {}, 15000)"' : 'exec --skip-git-repo-check -'} >/dev/null 2>&1 & ) && for i in $(seq 100); do pid=$(pgrep -f "^$program" | head -n1); test -n "$pid" && break; sleep 0.1; done && test -n "$pid" && ! cat "/proc/$pid/environ" >/dev/null 2>&1 && test -d "/proc/$pid"; status=$?; pkill -f "^$program"; exit $status`,
  );
}
// tale-pi-run starts Pi on the image's own node, by absolute path
// (PI_NODE), not on a node found on PATH.
await assertOk(
  "tale-pi-run's node is the image's",
  10001,
  `grep -q '^PI_NODE = "/opt/node/bin/node"$' /usr/local/bin/tale-pi-run && test -x /opt/node/bin/node`,
);

// tale-qwen-run reads node's options and the CLI's script from the image's
// launcher; one it does not match would leave the turn without its keys.
await assertOk(
  "tale-qwen-run starts the image's Qwen Code on node, with every option",
  10001,
  `python3 -I -c 'import importlib.machinery, importlib.util, os
loader = importlib.machinery.SourceFileLoader("wrapper", "/usr/local/bin/tale-qwen-run")
wrapper = importlib.util.module_from_spec(importlib.util.spec_from_loader("wrapper", loader))
loader.exec_module(wrapper)
command = wrapper.node_command(["qwen"], {**os.environ, "TALE_HARNESS_KEYS_FD": "4"})
assert command == ["/opt/node/bin/node", "--disable-sigusr1", "--no-wasm-tier-up", "--no-wasm-dynamic-tiering", "/opt/agents/lib/node_modules/@qwen-code/qwen-code/cli-entry.js"], command'`,
);

console.log('');
console.log('--- the platform bridge reaches every harness that mounts it ---');
// Every workspace tool (the task tools, the knowledge pair, the heavy-phase
// leases, image generation) rides the capability bridge, which a harness
// starts from the MCP servers its exec mounts. Every harness the platform runs
// on a managed credential, run as a task turn runs it (a model and the bridge,
// through runnerd in a booted session) against a stub model endpoint, gets the
// bridge's tools to its model, declared or found by its tool search, when its
// YAML declares `capabilities.mcp`, and none when it does not
// (`harnessMountsMcp`).
try {
  for (const harness of await checkBridgeReach(IMAGE)) {
    if (harness.mcp && harness.reached) {
      pass(`${harness.slug} gets the bridge's workspace tools to its model`);
    } else if (harness.mcp) {
      fail(
        `${harness.slug} does not get the bridge's workspace tools to its model (runnerd: ${harness.runnerd})`,
      );
    } else if (!harness.reached) {
      pass(
        `${harness.slug}, which mounts no MCP server, offers no workspace tool`,
      );
    } else {
      fail(`${harness.slug} offers workspace tools it declares no channel for`);
    }
  }
} catch (error) {
  fail(`the bridge check could not run: ${String(error)}`);
}

console.log('');
console.log(`${BOLD}Passed: ${passed}  Failed: ${failed}${NC}`);
process.exit(failed === 0 ? 0 : 1);
