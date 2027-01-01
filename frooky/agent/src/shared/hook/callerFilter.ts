import { cachedByObject } from "../cache";
import type { CallerFilter } from "../frookySettings";
import { compileCondition } from "./argFilter";

export type CallerMatcher = {
  matchesName: (name: string) => boolean;
  // Records the calls without a matching caller.
  negated: boolean;
};

export const compileCallerFilter = cachedByObject((filter: CallerFilter): CallerMatcher => {
  const negated = "not" in filter;
  return { matchesName: compileCondition(negated ? filter.not : filter), negated };
});
