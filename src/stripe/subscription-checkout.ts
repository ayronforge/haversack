import { Array as Arr, Effect, Option } from "effect";
import type Stripe from "stripe";

import type { StripeClientError, StripePaginationError } from "./errors.ts";
import { collectStripePages } from "./pagination.ts";
import type { StripeClient } from "./service.ts";
import { stripeSubscriptionHasEnded, stripeSubscriptionIsActive } from "./status.ts";
import { listAllStripeCustomerSubscriptions } from "./subscriptions.ts";

export type PreparedSubscriptionCheckout =
  | { readonly kind: "active"; readonly subscription: Stripe.Subscription }
  | { readonly kind: "none" }
  | { readonly kind: "pending" };

/** Expire stale open subscription checkouts and classify existing customer subscriptions. */
export const prepareSubscriptionCheckout = (
  stripe: StripeClient["Service"],
  stripeCustomerId: string,
): Effect.Effect<PreparedSubscriptionCheckout, StripeClientError | StripePaginationError> =>
  Effect.gen(function* () {
    const sessions = yield* collectStripePages<Stripe.Checkout.Session, StripeClientError>((page) =>
      stripe.use("checkout.sessions.list", (client) =>
        client.checkout.sessions.list({ customer: stripeCustomerId, status: "open", ...page }),
      ),
    );

    for (const session of sessions) {
      if (session.mode !== "subscription") continue;

      yield* stripe.use("checkout.sessions.expire", (client) =>
        client.checkout.sessions.expire(session.id),
      );
    }

    const subscriptions = yield* listAllStripeCustomerSubscriptions(stripe, stripeCustomerId);

    const active = Option.getOrUndefined(
      Arr.findFirst(subscriptions, (subscription) =>
        stripeSubscriptionIsActive(subscription.status),
      ),
    );

    if (active !== undefined) {
      return { kind: "active", subscription: active } satisfies PreparedSubscriptionCheckout;
    }

    return Arr.some(
      subscriptions,
      (subscription) => !stripeSubscriptionHasEnded(subscription.status),
    )
      ? ({ kind: "pending" } satisfies PreparedSubscriptionCheckout)
      : ({ kind: "none" } satisfies PreparedSubscriptionCheckout);
  });
