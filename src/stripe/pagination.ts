import { Effect } from "effect";

import { StripePaginationError } from "./errors.ts";

/** Collect all pages from a cursor-paginated Stripe list endpoint, rejecting stuck cursors. */
export function collectStripePages<A extends { readonly id: string }, E>(
  fetchPage: (params: {
    readonly limit: number;
    readonly starting_after?: string;
  }) => Effect.Effect<{ readonly data: ReadonlyArray<A>; readonly has_more: boolean }, E>,
): Effect.Effect<readonly A[], E | StripePaginationError> {
  return Effect.gen(function* () {
    const rows: A[] = [];
    let after: string | undefined;

    for (;;) {
      const page = yield* fetchPage(
        after === undefined ? { limit: 100 } : { limit: 100, starting_after: after },
      );

      rows.push(...page.data);

      if (!page.has_more) return rows;

      const cursor = page.data.at(-1)?.id;

      if (cursor === undefined || cursor === "" || cursor === after) {
        return yield* new StripePaginationError({
          message: "Stripe reported more results without advancing the pagination cursor.",
        });
      }

      after = cursor;
    }
  });
}
