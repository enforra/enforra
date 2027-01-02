import { objectOf } from "./values.js";

/** What a model has read and written. The tokens of thinking first are in `out`, because they are paid as well. */
export interface Tokens {
  in: number;
  out: number;
}

/** `undefined` when one of the two numbers is not there. Zero would be wrong. */
export function tokensIn(usage: unknown, read: string, written: string): Tokens | undefined {
  const { [read]: ins, [written]: outs } = objectOf(usage);
  return typeof ins === "number" && typeof outs === "number" ? { in: ins, out: outs } : undefined;
}

/** `undefined` when one of them is not known, because the others alone would say too little. */
export function sumOf(all: ReadonlyArray<Tokens | undefined>): Tokens | undefined {
  if (all.length === 0) return undefined;
  const sum: Tokens = { in: 0, out: 0 };
  for (const one of all) {
    if (!one) return undefined;
    sum.in += one.in;
    sum.out += one.out;
  }
  return sum;
}

export function averageOf(all: ReadonlyArray<Tokens | undefined>): Tokens | undefined {
  const sum = sumOf(all);
  return sum && { in: sum.in / all.length, out: sum.out / all.length };
}
