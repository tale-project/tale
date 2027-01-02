import { describe, expect, it } from 'vitest';

import {
  buildKickPrompts,
  buildResumeSteerPrompt,
  buildSteerCommentText,
  buildTaskPrompt,
} from './agent_run_host.ts';

/**
 * What a mention kick hands the agent. A comment's text is the run's stored
 * feedback and leads the work section. A description mention stores no copy:
 * the turn reads the description as it stands when it starts, which can be
 * minutes after the kick (a queued run, a capacity park). An edit in that
 * window names nobody new and fires nothing, so a copy taken at kick time
 * would sit beside the edited description as an instruction that outranks
 * it.
 */
const FEEDBACK_HEAD = 'The task was sent back with reviewer feedback';
const EDIT_HEAD = 'The task description was edited to mention you';

const KICKED_WITH = '@writer draft the brief in German';
const EDITED_TO = '@writer draft the brief in French';

const inputs = { dir: '/agent/inputs/task-1', attachments: [], outputs: [] };

describe('task input prompts — bounded retained outputs', () => {
  it('tells fresh and resumed turns when older outputs were omitted', () => {
    const boundedInputs = {
      dir: '/agent/inputs/task-1',
      attachments: [],
      outputs: ['new.md'],
      omittedOutputs: 699,
    };
    const { fresh, resume } = buildKickPrompts({
      brief: brief('Continue the recurring report'),
      outputDir: '/agent/output/task-1',
      inputs: boundedInputs,
    });
    const notice =
      '/agent/inputs/task-1/outputs/ contains the newest 1 deliverables; 699 older retained deliverables were left on the task and omitted from this turn to keep input staging bounded.';
    expect(fresh).toContain(notice);
    expect(resume).toContain(notice);
  });

  it('names the attachments the organization’s checks withhold, and why', () => {
    const { fresh, resume } = buildKickPrompts({
      brief: brief('Summarise the attachments'),
      outputDir: '/agent/output/task-1',
      inputs: {
        dir: '/agent/inputs/task-1',
        attachments: ['notes.md'],
        outputs: [],
        withheld: [
          { name: 'keys.txt', why: 'secret-detected' },
          { name: 'export.csv', why: 'checking' },
        ],
      },
    });
    for (const prompt of [fresh, resume]) {
      expect(prompt).toContain(
        '- Not staged, withheld by the organization\'s checks: "keys.txt" (the organization\'s secret scan found what looks like a credential in it); "export.csv" (the organization\'s secret scan and PII policy are still checking it; a later turn stages it once they clear it). Say so where the task needs them instead of working around it.',
      );
      expect(prompt).toContain(
        '/agent/inputs/task-1/attachments/ — files the user attached to the task: notes.md',
      );
    }
  });

  it('words a file no check has cleared as that, never as a refusal [TASK-R113]', () => {
    const { fresh, resume } = buildKickPrompts({
      brief: brief('Summarise the attachments'),
      outputDir: '/agent/output/task-1',
      inputs: {
        ...inputs,
        withheld: [
          { name: 'old.txt', why: 'unchecked' },
          { name: 'new.txt', why: 'a-reason-from-later' },
        ],
      },
    });
    for (const prompt of [fresh, resume]) {
      expect(prompt).toContain(
        '"old.txt" (the organization\'s secret scan and PII policy could not be started on it; the next turn tries again); "new.txt" (it has not passed them)',
      );
    }
  });
});

function brief(description: string) {
  return {
    title: 'Launch brief',
    description,
    discussion: [
      { author: 'user' as const, body: 'Earlier note', at: 100 },
      { author: 'agent' as const, body: 'Drafted v1', at: 200 },
    ],
  };
}

describe('buildTaskPrompt — the kick feedback', () => {
  it("leads with a comment's feedback, said once", () => {
    const comment = '@writer please shorten the second section';
    const prompt = buildTaskPrompt(
      {
        title: 'Launch overview',
        description: 'Draft a one-page overview of the launch',
        discussion: [{ author: 'user', body: comment }],
      },
      comment,
    );
    expect(prompt).toContain(
      `${FEEDBACK_HEAD} — address it before anything else:\n${comment}`,
    );
    expect(prompt.split(comment)).toHaveLength(2);
  });
});

describe('buildKickPrompts — a description mention', () => {
  it('opens a fresh conversation on the description as it reads at the start', () => {
    const { fresh } = buildKickPrompts({
      // Even if a kick-time copy reached the host, the description wins.
      brief: brief(EDITED_TO),
      feedback: KICKED_WITH,
      mentionSource: 'description',
      outputDir: '/agent/output/task-1',
      inputs,
    });
    expect(fresh).toContain(`Description:\n${EDITED_TO}`);
    expect(fresh).not.toContain(KICKED_WITH);
    expect(fresh).not.toContain(FEEDBACK_HEAD);
    expect(fresh.split(EDITED_TO)).toHaveLength(2);
  });

  it('hands a resumed conversation the current description, as an edit', () => {
    const { resume } = buildKickPrompts({
      brief: brief(EDITED_TO),
      mentionSource: 'description',
      outputDir: '/agent/output/task-1',
      inputs,
      resumeDiscussionSince: 150,
    });
    expect(resume).toContain(`${EDIT_HEAD}. It now reads:\n${EDITED_TO}`);
    expect(resume.split(EDITED_TO)).toHaveLength(2);
    expect(resume).not.toContain(KICKED_WITH);
    // Not a review that sent finished work back.
    expect(resume).not.toContain(FEEDBACK_HEAD);
    // The discussion delta still rides: only what came after the
    // predecessor started.
    expect(resume).toContain('Agent: Drafted v1');
    expect(resume).not.toContain('Earlier note');
  });

  it("keeps a comment mention's stored text as its feedback", () => {
    const comment = '@writer please shorten the second section';
    const { fresh, resume } = buildKickPrompts({
      brief: brief(EDITED_TO),
      feedback: comment,
      mentionSource: 'comment',
      outputDir: '/agent/output/task-1',
      inputs,
    });
    expect(fresh).toContain(
      `${FEEDBACK_HEAD} — address it before anything else:\n${comment}`,
    );
    expect(resume).toContain(
      `${FEEDBACK_HEAD} — address it before anything else:\n${comment}`,
    );
    expect(resume).not.toContain(EDIT_HEAD);
  });
});

describe('buildKickPrompts — current description on every resumed kick', () => {
  it('refreshes a kick without feedback and keeps the current staged deliverables', () => {
    const description =
      '    preserve this indented requirement\n\nCheck its result.';
    const { resume } = buildKickPrompts({
      brief: brief(description),
      outputDir: '/agent/output/task-1',
      inputs: {
        ...inputs,
        attachments: ['requirements.md'],
        outputs: ['brief.md'],
      },
      sweep: true,
    });

    expect(resume).toContain(`Current task description:\n${description}`);
    expect(resume).toContain('/agent/inputs/task-1/attachments/');
    expect(resume).toContain('/agent/inputs/task-1/outputs/');
    expect(resume).toContain('requirements.md');
    expect(resume).toContain('brief.md');
    expect(resume).toContain('Your delivery box was emptied');
    expect(resume).toContain('SAME file name');
    expect(resume).not.toContain(FEEDBACK_HEAD);
  });

  it.each([
    undefined,
    { kind: 'automation' as const, name: 'Scheduled review' },
    { kind: 'agent' as const, name: 'Review coordinator' },
  ])('refreshes the description when the requester is %o', (requester) => {
    const description = 'Review only the updated deployment policy.';
    const { resume } = buildKickPrompts({
      brief: brief(description),
      ...(requester !== undefined ? { requester } : {}),
      feedback: 'Continue the current task.',
      outputDir: '/agent/output/task-1',
      inputs,
      resumeDiscussionSince: 150,
    });

    expect(resume).toContain(`Current task description:\n${description}`);
    expect(resume.split(description)).toHaveLength(2);
    expect(resume).toContain('replaces any earlier task description');
    expect(resume).toContain('Do NOT redo work that is already done');
    expect(resume).toContain('Agent: Drafted v1');
    expect(resume).not.toContain('Earlier note');
    expect(resume).not.toContain(EDIT_HEAD);
  });

  it.each([undefined, '', ' \n\t '])(
    'explicitly clears a remembered description when the current value is %j',
    (description) => {
      for (const mentionSource of [undefined, 'description' as const]) {
        const { resume } = buildKickPrompts({
          brief: {
            title: 'Launch brief',
            ...(description !== undefined ? { description } : {}),
            discussion: [],
          },
          ...(mentionSource !== undefined ? { mentionSource } : {}),
          ...(mentionSource === 'description' ? { feedback: KICKED_WITH } : {}),
          outputDir: '/agent/output/task-1',
          inputs,
        });

        expect(resume).toContain('This task currently has no description.');
        expect(resume).toContain(
          'Do not keep following an earlier task description',
        );
        expect(resume).not.toContain(KICKED_WITH);
      }
    },
  );

  it('preserves human feedback authority and deduplicates its discussion entry', () => {
    const feedback = 'Use the newer requirements in this review.';
    const { resume } = buildKickPrompts({
      brief: {
        ...brief('Draft the launch brief'),
        discussion: [{ author: 'user', body: feedback, at: 300 }],
      },
      feedback,
      mentionSource: 'comment',
      outputDir: '/agent/output/task-1',
      inputs,
      resumeDiscussionSince: 150,
    });

    expect(resume).toContain(
      'Current task description:\nDraft the launch brief',
    );
    expect(resume.split(feedback)).toHaveLength(2);
    expect(resume).toContain('This feedback is authoritative');
    expect(resume.indexOf('Current task description:')).toBeLessThan(
      resume.indexOf(FEEDBACK_HEAD),
    );
  });
});

describe('the steer text — a comment or a description edit', () => {
  it('names a description edit as an edit, in the live turn and on a resumed restart', () => {
    const live = buildSteerCommentText('Olive', EDITED_TO, 'description');
    expect(live).toContain(
      'Olive edited the task description to mention you while you are working',
    );
    expect(live).not.toContain('Task comment from');
    const restarted = buildResumeSteerPrompt('Olive', EDITED_TO, 'description');
    expect(restarted).toContain(
      'the task description was edited to mention you',
    );
    expect(restarted).toContain(`It now reads:\n\n${EDITED_TO}`);
    expect(restarted).not.toContain('Task comment from');
  });

  it('still says a comment is a comment — and a steer queued without a source is one', () => {
    expect(buildSteerCommentText('Olive', 'shorter please')).toContain(
      'Task comment from Olive, posted while you are working',
    );
    expect(
      buildResumeSteerPrompt('Olive', 'shorter please', 'comment'),
    ).toContain('Task comment from Olive:');
  });
});

/**
 * A run an automation step or another agent started (`delegated-start.ts`):
 * the prompt names who put the agent to work, and a message it passed reads
 * as that automation's or agent's — never as a person's review, which
 * outranks it.
 */
describe('buildKickPrompts — a run no person started', () => {
  const answer = 'Answer: keep the retry budget in task_auto_retry.ts.';

  it.each([
    [
      { kind: 'automation' as const, name: 'autonomous-cycle/fleet-manager' },
      'the automation "autonomous-cycle/fleet-manager"',
      'an automation',
    ],
    [
      { kind: 'agent' as const, name: 'Fleet manager' },
      'Fleet manager, another agent of this project,',
      'an agent',
    ],
  ])(
    'names %o and phrases its message as theirs, in both prompts',
    (requester, phrase, source) => {
      const { fresh, resume } = buildKickPrompts({
        brief: brief('Fix the retry budget'),
        feedback: answer,
        requester,
        outputDir: '/agent/output/task-1',
        inputs,
      });
      for (const prompt of [fresh, resume]) {
        expect(prompt).toContain(
          `This run was started by ${phrase} with this message — address it before anything else:\n${answer}`,
        );
        expect(prompt).toContain(
          `It comes from ${source}, not from a person: where it contradicts the task description or a person's comment, those win.`,
        );
        expect(prompt).not.toContain(FEEDBACK_HEAD);
        expect(prompt).not.toContain('This feedback is authoritative');
        expect(prompt.split(answer)).toHaveLength(2);
      }
    },
  );

  it('still says who started a run that carried no message', () => {
    const { fresh, resume } = buildKickPrompts({
      brief: brief('Run the fleet manager occurrence'),
      requester: { kind: 'automation', name: 'autonomous-cycle/local-qa' },
      outputDir: '/agent/output/task-1',
      inputs,
    });
    for (const prompt of [fresh, resume]) {
      expect(prompt).toContain(
        'This run was started by the automation "autonomous-cycle/local-qa" rather than by a person.',
      );
      expect(prompt).not.toContain(FEEDBACK_HEAD);
    }
  });

  it("keeps a person's comment reading as a person's review", () => {
    const { fresh } = buildKickPrompts({
      brief: brief('Launch brief'),
      feedback: KICKED_WITH,
      outputDir: '/agent/output/task-1',
      inputs,
    });
    expect(fresh).toContain(FEEDBACK_HEAD);
    expect(fresh).not.toContain('This run was started by');
  });
});
