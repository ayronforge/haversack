export const STRIPE_SUBSCRIPTION_STATUSES = [
  "active",
  "canceled",
  "incomplete",
  "incomplete_expired",
  "past_due",
  "paused",
  "trialing",
  "unknown",
  "unpaid",
] as const;

export type StripeSubscriptionStatus = (typeof STRIPE_SUBSCRIPTION_STATUSES)[number];

export const STRIPE_COLLECTION_METHODS = ["charge_automatically", "send_invoice"] as const;

export type StripeCollectionMethod = (typeof STRIPE_COLLECTION_METHODS)[number];

export const stripeSubscriptionHasEnded = (status: string) =>
  status === "canceled" || status === "incomplete_expired";

export const stripeSubscriptionIsActive = (status: string) =>
  status === "active" || status === "trialing";

export const stripeSubscriptionHasPendingPayment = (status: string) =>
  status === "incomplete" || status === "past_due" || status === "unpaid";

export const stripeSubscriptionIsPayable = (status: string) =>
  stripeSubscriptionIsActive(status) || stripeSubscriptionHasPendingPayment(status);

export function normalizeStripeSubscriptionStatus(status: string): StripeSubscriptionStatus {
  switch (status) {
    case "active":
    case "canceled":
    case "incomplete":
    case "incomplete_expired":
    case "past_due":
    case "paused":
    case "trialing":
    case "unpaid":
      return status;
    default:
      return "unknown";
  }
}

export function stripeSubscriptionStatusGrantsAccess(
  status: StripeSubscriptionStatus,
  currentPeriodEnd: Date | null,
  now: Date,
  collectionMethod: StripeCollectionMethod = "charge_automatically",
): boolean {
  if (status === "active" || status === "trialing") {
    return currentPeriodEnd === null || currentPeriodEnd.getTime() > now.getTime();
  }

  if (status === "past_due" && collectionMethod === "send_invoice") {
    return currentPeriodEnd !== null && currentPeriodEnd.getTime() > now.getTime();
  }

  return false;
}
