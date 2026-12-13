import { DateTime, Option } from "effect";
import type Stripe from "stripe";

import {
  normalizeStripeSubscriptionStatus,
  type StripeCollectionMethod,
  stripeSubscriptionStatusGrantsAccess,
} from "./status.ts";

export function expandableObjectId(
  value: { readonly id: string } | string | null | undefined,
): string | null {
  if (typeof value === "string") return value;
  return value?.id ?? null;
}

export function stripeCustomerIdFrom(
  customer: Stripe.Customer | Stripe.DeletedCustomer | string | null | undefined,
) {
  return expandableObjectId(customer);
}

export function stripeCustomerEmailFrom(
  customer: Stripe.Customer | Stripe.DeletedCustomer | string | null | undefined,
) {
  if (!customer || typeof customer === "string") return null;
  if ("deleted" in customer && customer.deleted) return null;
  return typeof customer.email === "string" ? customer.email : null;
}

export function stripeCustomerEmailFromSession(session: Stripe.Checkout.Session) {
  return (
    session.customer_details?.email ??
    session.customer_email ??
    stripeCustomerEmailFrom(session.customer) ??
    null
  );
}

/** Whether Stripe has scheduled the subscription to stop renewing. */
export function stripeSubscriptionWillNotRenew(subscription: Stripe.Subscription) {
  return subscription.cancel_at_period_end || typeof subscription.cancel_at === "number";
}

/** The non-metered subscription item, when one exists. */
export function stripeLicensedSubscriptionItem(subscription: Stripe.Subscription) {
  return subscription.items.data.find((item) => item.price?.recurring?.usage_type !== "metered");
}

/** The licensed item, falling back to the first item for read-model derivation. */
export function stripeBaseSubscriptionItem(subscription: Stripe.Subscription) {
  return stripeLicensedSubscriptionItem(subscription) ?? subscription.items.data[0];
}

/** Whether the subscription mixes different billing intervals across items. */
export function stripeSubscriptionHasMixedIntervals(subscription: Stripe.Subscription) {
  const intervals = new Set<string>();
  for (const item of subscription.items.data) {
    const recurring = item.price?.recurring;
    if (recurring !== null && recurring !== undefined) {
      intervals.add(`${recurring.interval_count}:${recurring.interval}`);
    }
  }
  return intervals.size > 1;
}

/** Parameters to toggle auto-renewal, handling mixed-interval subscriptions safely. */
export function stripeAutoRenewUpdate(
  subscription: Stripe.Subscription,
  autoRenew: boolean,
): Pick<Stripe.SubscriptionUpdateParams, "cancel_at" | "cancel_at_period_end"> {
  if (!stripeSubscriptionHasMixedIntervals(subscription) || subscription.cancel_at_period_end) {
    return { cancel_at_period_end: !autoRenew };
  }
  return { cancel_at: autoRenew ? "" : "max_period_end" };
}

/** Current period end date of the base subscription item, or null if absent. */
export function stripeSubscriptionCurrentPeriodEnd(subscription: Stripe.Subscription): Date | null {
  const periodEnd = stripeBaseSubscriptionItem(subscription)?.current_period_end;
  return periodEnd !== undefined && periodEnd !== 0
    ? DateTime.toDateUtc(DateTime.makeUnsafe(periodEnd * 1000))
    : null;
}

/** Normalized collection method of a Stripe subscription. */
export function stripeSubscriptionCollectionMethod(
  subscription: Stripe.Subscription,
): StripeCollectionMethod {
  return subscription.collection_method === "send_invoice"
    ? "send_invoice"
    : "charge_automatically";
}

/** Whether the Stripe subscription currently grants product access at `now`. */
export function stripeSubscriptionGrantsAccess(subscription: Stripe.Subscription, now: Date) {
  return stripeSubscriptionStatusGrantsAccess(
    normalizeStripeSubscriptionStatus(subscription.status),
    stripeSubscriptionCurrentPeriodEnd(subscription),
    now,
    stripeSubscriptionCollectionMethod(subscription),
  );
}

/** Provider identifiers and status suitable for a generic subscription read model. */
export function stripeSubscriptionProviderMetadata(subscription: Stripe.Subscription) {
  const price = stripeBaseSubscriptionItem(subscription)?.price;
  return {
    cancelAt:
      typeof subscription.cancel_at === "number"
        ? DateTime.formatIso(DateTime.makeUnsafe(subscription.cancel_at * 1000))
        : null,
    currency: price?.currency?.toUpperCase() ?? null,
    priceId: price?.id ?? null,
    rawStatus: subscription.status,
    subscriptionId: subscription.id,
  };
}

export type StripeWebhookSubscriptionRef = {
  readonly customer: string;
  readonly event: string;
  readonly subscription: string;
};

/** Extract `{ event, customer, subscription }` from subscription or invoice webhook events. */
export function stripeWebhookSubscriptionRef(
  event: Stripe.Event,
): Option.Option<StripeWebhookSubscriptionRef> {
  const object = event.data.object;

  if (object.object === "subscription") {
    const customer = expandableObjectId(object.customer);
    return customer === null
      ? Option.none()
      : Option.some({ customer, event: event.id, subscription: object.id });
  }

  if (object.object === "invoice") {
    const subscription = expandableObjectId(object.parent?.subscription_details?.subscription);
    const customer = expandableObjectId(object.customer);
    return subscription === null || customer === null
      ? Option.none()
      : Option.some({ customer, event: event.id, subscription });
  }

  return Option.none();
}
