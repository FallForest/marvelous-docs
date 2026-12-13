import type { Node } from '@tiptap/core';

export interface InlineMathMatch {
  latex: string;
  end: number;
  display: boolean;
  delimiter: string;
}

export interface BlockMathMatch {
  latex: string;
  endLine: number;
  delimiter: string;
}

export type MathOutput = 'htmlAndMathml' | 'mathml' | 'html';

export declare function readInlineMath(source: string, pos: number, end?: number): InlineMathMatch | null;

export declare function readBlockMath(
  lineAt: (index: number) => string,
  start: number,
  end: number,
): BlockMathMatch | null;

export declare function renderMath(latex: unknown, display: boolean, output?: MathOutput): string | null;

export declare function formatMath(latex: string, display: boolean): string;

export declare const MathInline: Node;
export declare const MathBlock: Node;