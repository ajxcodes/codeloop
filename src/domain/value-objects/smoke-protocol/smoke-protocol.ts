import { SmokeCheck, SmokeFinding, SmokeFailure } from './types';
import { parseSmokeProtocol } from './parsing';
import { attributeSmokeFailure, renderSmokeScript } from './rendering';

export class SmokeProtocol {
  public readonly found: boolean;
  public readonly headingLine: number;
  public readonly checks: readonly SmokeCheck[];
  public readonly findings: readonly SmokeFinding[];

  private constructor(
    found: boolean,
    headingLine: number,
    checks: readonly SmokeCheck[],
    findings: readonly SmokeFinding[]
  ) {
    this.found = found;
    this.headingLine = headingLine;
    this.checks = Object.freeze([...checks]);
    this.findings = Object.freeze([...findings]);
  }

  /** True when the protocol exists and no static rule rejects it. */
  public get executable(): boolean {
    return this.findings.length === 0;
  }

  /** True when a section was declared but contains zero runnable check. */
  public get declared(): boolean {
    return this.found;
  }

  public static empty(): SmokeProtocol {
    return new SmokeProtocol(false, 0, [], []);
  }

  /**
   * Internal constructor access for the extracted parser and its siblings
   * (issue #547 split). The constructor stays private so every other caller
   * still goes through `empty()` or `fromPlan()`.
   */
  public static create(
    found: boolean,
    headingLine: number,
    checks: readonly SmokeCheck[],
    findings: readonly SmokeFinding[]
  ): SmokeProtocol {
    return new SmokeProtocol(found, headingLine, checks, findings);
  }

  public static fromPlan(markdown: string): SmokeProtocol {
    return parseSmokeProtocol(markdown);
  }

  public toScript(): string | null {
    return renderSmokeScript(this.found, this.checks);
  }

  public attributeFailure(combinedOutput: string | null): SmokeFailure | null {
    return attributeSmokeFailure(this.checks, combinedOutput);
  }
}
