import { ShellProgramRegion, DoubleQuotedSegment, QuotedProgram } from './types';
import { isProseAt } from './static-findings';
import { HEREDOC_OPEN } from './write-lint';
import { isCommentLine as isCommentLineImpl } from '../markdown';

/**
 * A shell interpreter handing a program to `-c` (issue #503). One quoted word
 * per wrapper: `env -S`, clustered flags (`bash -lc`) and nested wrappers are
 * out of scope.
 */
const SHELL_C_WRAPPER_SOURCE = String.raw`(?:^|[\s;&|(])(?:ba|da|z)?sh\s+-c\s+(['"])`;

function readShellProgram(line: string, quoteIndex: number): ShellProgramRegion | null {
  const quote = line[quoteIndex];
  let index = quoteIndex + 1;
  while (index < line.length) {
    const char = line[index];
    if (char === '\\' && quote === '"' && index + 1 < line.length) {
      index += 2; // bash honours \" \\ \$ \` inside a double-quoted word
      continue;
    }
    if (char === quote) {
      return { text: line.slice(quoteIndex + 1, index), start: quoteIndex + 1, end: index };
    }
    index++;
  }
  return null; // unterminated: another rule owns that shape
}

/**
 * The programs of every NON-PROSE `sh -c '<program>'` wrapper on a statement,
 * in source order (issue #503). Each program is analysed as a statement of its
 * own, so its CLI invocation counts and its own `cd`/`--workspace` anchors it.
 */
export function shellProgramRegions(statement: string): ShellProgramRegion[] {
  const scanner = new RegExp(SHELL_C_WRAPPER_SOURCE, 'g'); // fresh: recursion must not share lastIndex
  const regions: ShellProgramRegion[] = [];
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(statement)) !== null) {
    // The pattern consumes one boundary character (unless it matched at `^`).
    const wrapperStart = match.index + (match.index === 0 ? 0 : 1);
    if (isProseAt(statement, wrapperStart)) continue;
    const word = readShellProgram(statement, match.index + match[0].length - 1);
    if (word === null) continue;
    regions.push(word);
    scanner.lastIndex = word.end + 1;
  }
  return regions;
}

/** The set of body-line offsets that are heredoc DATA (never executed). */
export function heredocDataLines(bodyLines: readonly string[]): ReadonlySet<number> {
  const data = new Set<number>();
  let delimiter: string | null = null;
  let indented = false;

  bodyLines.forEach((line, offset) => {
    if (delimiter !== null) {
      const candidate = indented ? line.trim() : line;
      data.add(offset);
      if (candidate === delimiter) delimiter = null;
      return;
    }

    HEREDOC_OPEN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = HEREDOC_OPEN.exec(line)) !== null) {
      if (!isProseAt(line, match.index)) {
        indented = match[1] === '-';
        delimiter = match[3];
        break;
      }
    }
  });

  return data;
}

/**
 * Offsets of lines that START inside a multi-line shell quote.
 *
 * A common plan shape is `node -e '` followed by a multi-line JS body and a
 * closing `'`. Those body lines are shell STRING DATA, so an arrow function
 * (`=>`) or a regex (`/^…/`) inside them must never be read as a shell
 * redirection. The opening line itself is still scanned: a real write before
 * the quote (`printf x > out.json; node -e '…'`) stays visible.
 */
export function quotedContinuationLines(bodyLines: readonly string[]): ReadonlySet<number> {
  const continuation = new Set<number>();
  let quote: string | null = null;

  bodyLines.forEach((line, offset) => {
    if (quote !== null) continuation.add(offset);
    if (isCommentLineImpl(line)) return;

    let index = 0;
    while (index < line.length) {
      const char = line[index];
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (quote === null) {
        if (char === "'" || char === '"' || char === '`') quote = char;
      } else if (char === quote) {
        quote = null;
      }
      index++;
    }
  });

  return continuation;
}

/** Characters that end a shell word. */
const SHELL_WORD_SEPARATORS: ReadonlySet<string> = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  ';',
  '&',
  '|',
  ')',
  '>',
  '<'
]);

/** Interpreters whose program is one shell-quoted word (issue #467). */
export const SHELL_PROGRAM_WRAPPER =
  /\b(?:node\b[^\n]*?\s(?:--eval|-e)|(?:ba|da|z)?sh\s+-c|python3?\s+-c)\s+'/g;

/**
 * Reads the double-quoted segment opened at `openIndex` (issue #467).
 *
 * A `'"'"'` spelling is a double-quoted `'` adjacent to single-quoted
 * segments; bash concatenates the three pieces, so the walker copies the
 * segment's CONTENT into the program rather than its delimiters.
 */
function skipDoubleQuoted(body: string, openIndex: number): DoubleQuotedSegment {
  let text = '';
  let index = openIndex + 1;

  while (index < body.length) {
    const char = body[index];
    if (char === '\\' && index + 1 < body.length) {
      const next = body[index + 1];
      if (next === '"' || next === '\\' || next === '$' || next === '`') {
        text += next;
        index += 2;
        continue;
      }
      if (next === '\n') {
        // A backslash-newline is a line continuation: it removes both.
        index += 2;
        continue;
      }
      text += char;
      index++;
      continue;
    }
    if (char === '"') return { text, endOffset: index + 1, closed: true };
    text += char;
    index++;
  }

  return { text, endOffset: body.length, closed: false };
}

/**
 * Walks the single-quoted shell word opened at `openIndex` (issue #467).
 *
 * The walker follows the WORD, not the line. A closing apostrophe followed by
 * a separator (or EOF) ends the word cleanly; followed by `"` it is a
 * sanctioned `'"'"'`/`'"$VAR"'` continuation; followed by anything else the
 * word closes EARLY and bash re-glues the remainder by concatenation — the
 * #447 defect, where `… for 'phase/447'.` reached node as `… for phase/447.`.
 *
 * Sanctioned spellings: `'"'"'`, `'\''`, a `"…"` continuation, and a heredoc.
 * `\'` is deliberately NOT sanctioned: bash does not honour it inside a
 * single-quoted word, so accepting it would certify a `SyntaxError`. The
 * `'a'b` concatenation is refused by design — it is legal shell, but the
 * payload a reviewer reads is not the program that runs. An unterminated word
 * is a separate finding (see `collectNestedSingleQuoteFindings`).
 */
export function readQuotedProgram(body: string, openIndex: number): QuotedProgram {
  let program = '';
  let index = openIndex + 1;
  let mode: 'single' | 'outside' = 'single';

  while (index < body.length) {
    if (mode === 'single') {
      if (body[index] !== "'") {
        program += body[index];
        index++;
        continue;
      }

      // `'\''` — a backslash-escaped apostrophe the shell does honour.
      if (body.startsWith("'\\''", index)) {
        program += "'";
        index += 4;
        continue;
      }

      // `'"…"'` — a double-quoted continuation adjacent to the word.
      if (body[index + 1] === '"') {
        const segment = skipDoubleQuoted(body, index + 1);
        if (!segment.closed) {
          return {
            program: program + segment.text,
            offendingOffset: null,
            endOffset: segment.endOffset,
            unterminated: true
          };
        }
        program += segment.text;
        index = segment.endOffset;
        mode = 'outside';
        continue;
      }

      // `''` — an empty adjacent segment.
      if (body[index + 1] === "'") {
        index += 2;
        continue;
      }

      // A clean close: separator, or the end of the body.
      if (index + 1 >= body.length || SHELL_WORD_SEPARATORS.has(body[index + 1])) {
        return { program, offendingOffset: null, endOffset: index + 1, unterminated: false };
      }

      // Anything else re-glues the word: the program the operator approved is
      // not the one bash hands the interpreter.
      return {
        program,
        offendingOffset: index,
        endOffset: index + 1,
        unterminated: false
      };
    }

    const char = body[index];
    if (char === "'") {
      mode = 'single';
      index++;
      continue;
    }
    if (char === '"') {
      const segment = skipDoubleQuoted(body, index);
      if (!segment.closed) {
        return {
          program: program + segment.text,
          offendingOffset: null,
          endOffset: segment.endOffset,
          unterminated: true
        };
      }
      program += segment.text;
      index = segment.endOffset;
      continue;
    }
    if (SHELL_WORD_SEPARATORS.has(char)) {
      return { program, offendingOffset: null, endOffset: index, unterminated: false };
    }

    return {
      program,
      offendingOffset: index,
      endOffset: index + 1,
      unterminated: false
    };
  }

  // The word never closed.
  return { program, offendingOffset: null, endOffset: body.length, unterminated: true };
}

/** True when `text` starts a new JS string literal at `index`. */
export function isJsQuote(text: string, index: number): boolean {
  const char = text[index];
  return char === "'" || char === '"' || char === '`';
}

/** The offset just past the JS string literal opened at `start`. */
export function skipJsString(text: string, start: number): number {
  const quote = text[start];
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === '\\') {
      index += 2;
      continue;
    }
    if (text[index] === quote) return index + 1;
    index++;
  }
  return text.length;
}
