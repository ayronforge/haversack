import { Array as Arr, Effect, Option } from "effect";
import type Stripe from "stripe";

import type { StripeClientError, StripePaginationError } from "./errors.ts";
import { collectStripePages } from "./pagination.ts";
import type { StripeClient } from "./service.ts";
import { stripeSubscriptionHasEnded } from "./status.ts";

/** Paginate through every subscription (any status) belonging to a Stripe customer. */
export function listAllStripeCustomerSubscriptions(
  stripe: StripeClient["Service"],
  stripeCustomerId: string,
): Effect.Effect<readonly Stripe.Subscription[], StripeClientError | StripePaginationError> {
  return collectStripePages<Stripe.Subscription, StripeClientError>((page) =>
    stripe.use("subscriptions.list", (client) =>
      client.subscriptions.list({ customer: stripeCustomerId, status: "all", ...page }),
    ),
  );
}

/** Locate a non-ended subscription belonging to a customer by ID. */
export const findCancelableCustomerSubscription = (
  stripe: StripeClient["Service"],
  customerId: string,
  subscriptionId: string,
) =>
  Effect.map(listAllStripeCustomerSubscriptions(stripe, customerId), (subscriptions) =>
    Option.getOrUndefined(
      Arr.findFirst(
        subscriptions,
        (candidate) =>
          candidate.id === subscriptionId && !stripeSubscriptionHasEnded(candidate.status),
      ),
    ),
  );
