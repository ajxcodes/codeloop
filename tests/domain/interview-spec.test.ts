/**
 * codeloop - INTERVIEW spec domain value object (issue #610, TR-1)
 */

const { test, describe } = require('node:test');
const assert = require('node:assert');

const {
  INTERVIEW_CATEGORIES,
  ValidationError,
  buildInterviewQuestions,
  parseInterviewAnswers,
  buildSpecAssumptions,
  renderInterviewSpec,
  parseInterviewSpec,
  isInterviewSpecAnswered
} = require('../../dist/domain');

const ANSWERS = {
  acceptanceCriteria: ['INTERVIEW returns a human gate until answered', 'yolo writes ASSUMPTIONS'],
  nonGoals: ['interactive terminal prompting'],
  constraints: ['no new subagent role'],
  risks: ['stage ordering regression'],
  definitionOfDone: ['all targeted tests pass']
};

describe('interview-spec domain value object (issue #610)', () => {
  test('interview spec renders five categorized questions and extracts criteria from answers or assumptions', () => {
    const questions = buildInterviewQuestions({ issue: 610, title: 'Add interview' });
    assert.strictEqual(questions.length, 5);
    assert.deepStrictEqual(
      questions.map((question: any) => question.category),
      ['acceptance-criteria', 'non-goals', 'constraints', 'risks', 'definition-of-done']
    );
    assert.deepStrictEqual(
      questions.map((question: any) => question.id),
      ['IQ1', 'IQ2', 'IQ3', 'IQ4', 'IQ5']
    );
    assert.deepStrictEqual([...INTERVIEW_CATEGORIES], questions.map((question: any) => question.category));

    const answers = parseInterviewAnswers(ANSWERS);
    const markdown = renderInterviewSpec({
      issue: 610,
      title: 'Add interview',
      questions,
      answers,
      mode: 'interview'
    });
    assert.match(markdown, /# \[Spec\] - Add interview/);
    assert.ok(markdown.includes('## Questions'));
    assert.ok(markdown.includes('## Answers'));
    assert.ok(markdown.includes('## Criteria'));
    assert.ok(markdown.includes('- **SC1:**'));
    assert.ok(markdown.includes('- **SC2:**'));

    const parsed = parseInterviewSpec(markdown);
    assert.strictEqual(parsed.answered, true);
    assert.strictEqual(parsed.mode, 'interview');
    assert.strictEqual(parsed.criteria[0], 'INTERVIEW returns a human gate until answered');
    assert.strictEqual(parsed.criteria[1], 'yolo writes ASSUMPTIONS');
    assert.strictEqual(isInterviewSpecAnswered(markdown), true);

    const yoloMarkdown = renderInterviewSpec({
      issue: 610,
      title: 'Add interview',
      questions,
      answers: buildSpecAssumptions({ issue: 610, title: 'Add interview' }),
      mode: 'yolo'
    });
    assert.ok(yoloMarkdown.includes('## ASSUMPTIONS'));
    assert.ok(yoloMarkdown.includes('## Criteria'));
    assert.strictEqual(isInterviewSpecAnswered(yoloMarkdown), true);
    assert.strictEqual(parseInterviewSpec(yoloMarkdown).mode, 'yolo');

    assert.throws(
      () => parseInterviewAnswers({ ...ANSWERS, risks: '   ' }),
      (err: any) => err instanceof ValidationError
    );
    const missing: Record<string, unknown> = { ...ANSWERS };
    delete missing.nonGoals;
    assert.throws(
      () => parseInterviewAnswers(missing),
      (err: any) => err instanceof ValidationError
    );
    assert.strictEqual(
      isInterviewSpecAnswered(renderInterviewSpec({
        issue: 610,
        title: 'Blank',
        answers: { ...answers, risks: [''] }
      })),
      false
    );
  });
});
