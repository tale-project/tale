// tale-hermes-run result + resume semantics. The pinned SDK reports most
// failures by RETURNING {completed:false, failed?:true, error} rather than
// raising, and carries no history behind a bare session id — so the wrapper
// must (a) end a returned failure as an error run, and (b) hand the agent a
// session store and, on --resume, the stored conversation. These drive the
// real wrapper against a fake `run_agent` / `hermes_state` on PYTHONPATH that
// record what they were handed.

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const WRAPPER = resolve(import.meta.dir, '../../tale-hermes-run');
const hasPython = spawnSync('python3', ['-V']).status === 0;
const pyTest = hasPython ? test : test.skip;

// Fake SDK: records the constructor kwargs and the run_conversation call,
// answers with the result the test chose.
const FAKE_RUN_AGENT = `
import json, os

if os.environ.get("FAKE_SDK_NOISE"):
    print("SDK import notice")

class AIAgent:
    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.session_id = kwargs.get("session_id") or "fresh-session"
        if os.environ.get("FAKE_SDK_NOISE"):
            print("SDK initialization notice")

    def run_conversation(self, user_message, conversation_history=None, **_kw):
        if os.environ.get("FAKE_SDK_NOISE"):
            print("SDK retry notice despite quiet mode")
            self.kwargs["stream_delta_callback"]("streamed reply")
            self.kwargs["tool_start_callback"]("call-1", "terminal", "pwd")
            self.kwargs["tool_complete_callback"]("call-1", "terminal", "pwd", {})
        plain = (str, int, float, bool, type(None))
        record = {
            "ctor": {
                k: (v if isinstance(v, plain) else type(v).__name__)
                for k, v in self.kwargs.items()
            },
            "user_message": user_message,
            "conversation_history": conversation_history,
        }
        with open(os.environ["FAKE_SEEN"], "w", encoding="utf-8") as f:
            json.dump(record, f)
        return json.loads(os.environ["FAKE_RESULT"])
`;

const FAKE_HERMES_STATE = `
import json, os

class SessionDB:
    def __init__(self, db_path=None, read_only=False):
        if os.environ.get("FAKE_DB_FAIL"):
            raise RuntimeError("state.db is locked")

    def resolve_resume_session_id(self, session_id):
        return os.environ.get("FAKE_TIP") or session_id

    def get_messages_as_conversation(self, session_id, **_kw):
        return json.loads(os.environ.get("FAKE_HISTORY") or "[]")
`;

let root: string;
let seenPath: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'tale-hermes-')));
  seenPath = join(root, 'seen.json');
  for (const dir of ['workspace', 'sdk', 'home']) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  writeFileSync(join(root, 'sdk', 'run_agent.py'), FAKE_RUN_AGENT);
  writeFileSync(join(root, 'sdk', 'hermes_state.py'), FAKE_HERMES_STATE);
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface RunOutcome {
  code: number | null;
  events: Array<Record<string, unknown>>;
  stderr: string;
  seen: {
    ctor: Record<string, unknown>;
    user_message: string;
    conversation_history: unknown;
  } | null;
}

function runWrapper(
  result: Record<string, unknown>,
  opts: { resume?: string; env?: Record<string, string> } = {},
): RunOutcome {
  const argv = [WRAPPER, '--workdir', join(root, 'workspace'), '--model', 'm'];
  if (opts.resume !== undefined) argv.push('--resume', opts.resume);
  const proc = spawnSync('python3', argv, {
    input: JSON.stringify({ prompt: 'hello', system_prompt: 'be brief' }),
    encoding: 'utf8',
    env: {
      ...process.env,
      PYTHONPATH: join(root, 'sdk'),
      HOME: join(root, 'home'),
      FAKE_SEEN: seenPath,
      FAKE_RESULT: JSON.stringify(result),
      ...opts.env,
    },
  });
  const events: Array<Record<string, unknown>> = proc.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));
  const seen: RunOutcome['seen'] = existsSync(seenPath)
    ? JSON.parse(readFileSync(seenPath, 'utf8'))
    : null;
  return { code: proc.status, events, stderr: proc.stderr, seen };
}

const runEnd = (events: RunOutcome['events']) =>
  events.find((event) => event.type === 'run_end');

describe('tale-hermes-run result semantics', () => {
  pyTest(
    'keeps SDK notices off the event stream while callbacks still emit',
    () => {
      const out = runWrapper(
        { final_response: 'Done.', completed: true },
        { env: { FAKE_SDK_NOISE: '1' } },
      );

      expect(out.code).toBe(0);
      expect(out.stderr).toContain('SDK import notice');
      expect(out.stderr).toContain('SDK initialization notice');
      expect(out.stderr).toContain('SDK retry notice despite quiet mode');
      expect(out.events.map((event) => event.type)).toEqual([
        'run_start',
        'text_delta',
        'tool_call_start',
        'tool_call_end',
        'session_id',
        'assistant_message',
        'run_end',
      ]);
      expect(out.seen?.ctor.tool_delay).toBe(0);
    },
  );

  pyTest('ends a returned API failure as an error run', () => {
    const out = runWrapper({
      final_response: 'HTTP 401: review synthetic unauthorized',
      completed: false,
      failed: true,
      error: 'HTTP 401: review synthetic unauthorized',
      api_calls: 1,
    });

    expect(out.code).toBe(1);
    expect(runEnd(out.events)).toMatchObject({
      status: 'error',
      error: 'HTTP 401: review synthetic unauthorized',
      final_text: 'HTTP 401: review synthetic unauthorized',
      api_error_status: 401,
    });
    // The error text is not posted as a reply.
    expect(out.events.some((e) => e.type === 'assistant_message')).toBe(false);
  });

  pyTest('ends a partial (incomplete) turn as an error run', () => {
    const out = runWrapper({
      final_response: 'Response truncated due to output length limit',
      completed: false,
      partial: true,
      error: 'Response truncated due to output length limit',
    });

    expect(out.code).toBe(1);
    expect(runEnd(out.events)).toMatchObject({
      status: 'error',
      error: 'Response truncated due to output length limit',
    });
    expect(runEnd(out.events)?.api_error_status).toBeUndefined();
  });

  pyTest(
    'reports a completed turn as ok and hands the agent a session store',
    () => {
      const out = runWrapper({
        final_response: 'Done.',
        completed: true,
        api_calls: 2,
      });

      expect(out.code).toBe(0);
      expect(runEnd(out.events)).toMatchObject({
        status: 'ok',
        final_text: 'Done.',
        session_id: 'fresh-session',
      });
      expect(out.events.some((e) => e.type === 'assistant_message')).toBe(true);
      // Persistence: the SDK only stores messages through the session_db it
      // is handed.
      expect(out.seen?.ctor.session_db).toBe('SessionDB');
      expect(out.seen?.conversation_history).toBeNull();
    },
  );
});

describe('tale-hermes-run resume', () => {
  pyTest(
    'restores the stored conversation and follows a compression tip',
    () => {
      const history = [
        { role: 'session_meta', content: 'ignored' },
        { role: 'user', content: 'Remember the code first-turn-code.' },
        { role: 'assistant', content: 'Remembered first-turn-code.' },
      ];
      const out = runWrapper(
        { final_response: 'first-turn-code', completed: true },
        {
          resume: 'sess-1',
          env: {
            FAKE_HISTORY: JSON.stringify(history),
            FAKE_TIP: 'sess-1-tip',
          },
        },
      );

      expect(out.code).toBe(0);
      expect(out.seen?.ctor.session_id).toBe('sess-1-tip');
      expect(out.seen?.conversation_history).toEqual(history.slice(1));
      expect(runEnd(out.events)?.session_id).toBe('sess-1-tip');
    },
  );

  pyTest(
    'continues under the same id with a fresh conversation when nothing is stored',
    () => {
      const out = runWrapper(
        { final_response: 'ok', completed: true },
        { resume: 'sess-empty' },
      );

      expect(out.code).toBe(0);
      expect(out.seen?.ctor.session_id).toBe('sess-empty');
      expect(out.seen?.conversation_history).toBeNull();
      expect(out.stderr).toContain('no stored history');
    },
  );

  pyTest('still runs the turn when the session store cannot be opened', () => {
    const out = runWrapper(
      { final_response: 'ok', completed: true },
      { resume: 'sess-1', env: { FAKE_DB_FAIL: '1' } },
    );

    expect(out.code).toBe(0);
    expect(out.seen?.ctor.session_db).toBeNull();
    expect(out.stderr).toContain('session store unavailable');
  });
});

// What a run used comes from the SDK's own accounting: one row per session,
// model and task in state.db, booked as each call completes. A fake SDK books
// what the test tells it into a real database.
describe('tale-hermes-run usage', () => {
  const FAKE_BOOKING_AGENT = `
import json, os, signal, sqlite3
from hermes_state import DEFAULT_DB_PATH

class AIAgent:
    def __init__(self, **kwargs):
        self.session_id = kwargs.get("session_id") or os.environ["FAKE_SESSION"]
        self.session_input_tokens = 7

    def run_conversation(self, user_message, conversation_history=None, **_kw):
        db = sqlite3.connect(DEFAULT_DB_PATH)
        for call in json.loads(os.environ["FAKE_CALLS"]):
            session = call.get("session") or self.session_id
            db.execute(
                "INSERT OR IGNORE INTO sessions VALUES (?, ?)",
                (session, call.get("parent")),
            )
            db.execute(
                "INSERT INTO session_model_usage VALUES (?, ?, ?, ?, 0, 0, 5, 1)"
                " ON CONFLICT DO UPDATE SET input_tokens = input_tokens + excluded.input_tokens,"
                " output_tokens = output_tokens + 5, reasoning_tokens = reasoning_tokens + 1",
                (session, call["model"], call.get("task", ""), call["input"]),
            )
            db.commit()
            if call.get("session") and call.get("becomes"):
                self.session_id = session
        db.close()
        if os.environ.get("FAKE_STOP"):
            os.kill(os.getpid(), signal.SIGKILL)
        return {"final_response": "Done.", "completed": True}
`;
  const FAKE_BOOKING_STATE = `
import os, sqlite3
from pathlib import Path

DEFAULT_DB_PATH = Path(os.environ["HOME"]) / ".hermes" / "state.db"

class SessionDB:
    def __init__(self, db_path=None, read_only=False):
        DEFAULT_DB_PATH.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(DEFAULT_DB_PATH)
        db.executescript(
            "CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, parent_session_id TEXT);"
            "CREATE TABLE IF NOT EXISTS session_model_usage (session_id TEXT, model TEXT, task TEXT,"
            " input_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER,"
            " output_tokens INTEGER, reasoning_tokens INTEGER, PRIMARY KEY (session_id, model, task));"
        )
        db.close()

    def resolve_resume_session_id(self, session_id):
        return session_id

    def get_messages_as_conversation(self, session_id, **_kw):
        return [{"role": "user", "content": "earlier"}]
`;
  interface Call {
    model: string;
    input: number;
    session?: string;
    parent?: string;
    task?: string;
    /** The conversation goes on under this call's session. */
    becomes?: boolean;
  }

  beforeEach(() => {
    writeFileSync(join(root, 'sdk', 'run_agent.py'), FAKE_BOOKING_AGENT);
    writeFileSync(join(root, 'sdk', 'hermes_state.py'), FAKE_BOOKING_STATE);
  });

  const turn = (
    calls: Call[],
    opts: { resume?: string; stop?: boolean; session?: string } = {},
  ) =>
    runWrapper(
      {},
      {
        ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
        env: {
          FAKE_SESSION: opts.session ?? 'conv-1',
          FAKE_CALLS: JSON.stringify(calls),
          ...(opts.stop === true ? { FAKE_STOP: '1' } : {}),
        },
      },
    );
  const ask = (sessionId: string, sinceMs?: number) => {
    const argv = [WRAPPER, '--usage', sessionId];
    if (sinceMs !== undefined) argv.push('--since-ms', String(sinceMs));
    const proc = spawnSync('python3', argv, {
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONPATH: join(root, 'sdk'),
        HOME: join(root, 'home'),
      },
    });
    return {
      code: proc.status,
      models: proc.stdout === '' ? null : JSON.parse(proc.stdout).models,
    };
  };
  const used = (model: string, input: number, calls: number) => ({
    model,
    input,
    cache_read: 0,
    cache_write: 0,
    output: 5 * calls,
    reasoning: calls,
  });

  pyTest(
    'counts the calls of a run with its subagents’ and its side calls, per model',
    () => {
      const out = turn([
        { model: 'large', input: 100 },
        { model: 'small', input: 30, task: 'title_generation' },
        { model: 'large', input: 200, session: 'child', parent: 'conv-1' },
      ]);
      expect(out.events.map((event) => event.type).slice(0, 2)).toEqual([
        'run_start',
        'usage_session',
      ]);
      expect(out.events[1]?.session_id).toBe('conv-1');
      expect(runEnd(out.events)?.usage).toEqual({
        input: 330,
        cache_read: 0,
        cache_write: 0,
        output: 15,
        reasoning: 3,
        models: [used('large', 300, 2), used('small', 30, 1)],
      });
      expect(ask('conv-1')).toEqual({
        code: 0,
        models: [used('large', 300, 2), used('small', 30, 1)],
      });
    },
  );

  pyTest('counts a resumed run alone', () => {
    turn([{ model: 'large', input: 100 }]);
    const out = turn([{ model: 'large', input: 40 }], { resume: 'conv-1' });
    expect(runEnd(out.events)?.usage).toMatchObject({
      input: 40,
      models: [used('large', 40, 1)],
    });
    expect(ask('conv-1').models).toEqual([used('large', 40, 1)]);
  });

  pyTest('tells what a run used that was stopped before it could', () => {
    turn([{ model: 'large', input: 100 }]);
    const out = turn(
      [
        { model: 'large', input: 40 },
        { model: 'large', input: 60, session: 'child', parent: 'conv-1' },
      ],
      { resume: 'conv-1', stop: true },
    );
    expect(runEnd(out.events)).toBeUndefined();
    expect(ask('conv-1')).toEqual({
      code: 0,
      models: [used('large', 100, 2)],
    });
  });

  pyTest('never answers for a run that died before it began', () => {
    turn([{ model: 'large', input: 100 }]);
    // Asked for a run a minute old, then for one that began just now.
    expect(ask('conv-1', 60_000).models).toEqual([used('large', 100, 1)]);
    expect(ask('conv-1', 0)).toEqual({ code: 3, models: null });
  });

  pyTest(
    'follows a conversation the SDK compressed into another session',
    () => {
      const forked = turn([
        { model: 'large', input: 100 },
        {
          model: 'large',
          input: 10,
          session: 'conv-2',
          parent: 'conv-1',
          becomes: true,
        },
      ]);
      expect(runEnd(forked.events)).toMatchObject({
        session_id: 'conv-2',
        usage: { input: 110 },
      });
      const out = turn([{ model: 'large', input: 5 }], { resume: 'conv-2' });
      expect(runEnd(out.events)?.usage).toMatchObject({ input: 5 });
      expect(ask('conv-2').models).toEqual([used('large', 5, 1)]);
    },
  );

  pyTest('has no answer for a conversation no run of it noted', () => {
    expect(ask('conv-1')).toEqual({ code: 3, models: null });
    turn([{ model: 'large', input: 100 }]);
    expect(ask('another').code).toBe(3);
    expect(ask('../../etc/passwd').code).toBe(3);
  });

  pyTest(
    'falls back to the agent’s own counters without that accounting',
    () => {
      writeFileSync(
        join(root, 'sdk', 'run_agent.py'),
        FAKE_BOOKING_AGENT.replace(
          'db = sqlite3.connect(DEFAULT_DB_PATH)',
          'os.remove(DEFAULT_DB_PATH); return {"final_response": "Done.", "completed": True}',
        ),
      );
      const out = turn([{ model: 'large', input: 100 }]);
      expect(out.code).toBe(0);
      expect(runEnd(out.events)?.usage).toEqual({
        input: 7,
        cache_read: 0,
        cache_write: 0,
        output: 0,
        reasoning: 0,
      });
    },
  );
});
