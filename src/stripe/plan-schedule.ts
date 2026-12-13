import { Array as Arr, Context, Effect, Layer, Option, Predicate } from "effect";
import type Stripe from "stripe";

import { type StripeClientError, StripeValidationError } from "./errors.ts";
import { expandableObjectId } from "./objects.ts";
import { StripeClient } from "./service.ts";

export type StripeBillingInterval = "month" | "year";

export type ScheduledPlanChange = {
  readonly effectiveAt: number;
  readonly priceKey: string;
};

type SchedulePhase = Stripe.SubscriptionSchedule.Phase;

const SCHEDULE_EXPAND = ["phases.items.price"];

const upcomingPhase = (schedule: Stripe.SubscriptionSchedule, nowSeconds: number) =>
  Option.getOrUndefined(Arr.findFirst(schedule.phases, (phase) => phase.start_date > nowSeconds));

const licensedPriceKey = (phase: SchedulePhase) =>
  Option.getOrNull(
    Arr.findFirst(phase.items, (item) => {
      const price = item.price;

      if (Predicate.isString(price) || "deleted" in price) return Option.none();

      return price.recurring?.usage_type === "metered"
        ? Option.none()
        : Option.fromNullishOr(price.lookup_key);
    }),
  );

/** Extract the upcoming licensed price lookup key from an active Stripe SubscriptionSchedule. */
export function scheduledPlanChangeOf(
  schedule: Stripe.SubscriptionSchedule,
  nowSeconds: number,
): ScheduledPlanChange | null {
  const phase = upcomingPhase(schedule, nowSeconds);
  const priceKey = phase === undefined ? null : licensedPriceKey(phase);

  return phase === undefined || priceKey === null
    ? null
    : { effectiveAt: phase.start_date, priceKey };
}

type PhaseDiscountParams = Stripe.SubscriptionScheduleUpdateParams.Phase.Discount;

const phaseDiscounts = (phase: SchedulePhase) =>
  Arr.map(phase.discounts, (discount) => {
    const params: PhaseDiscountParams = {};
    const coupon = expandableObjectId(discount.coupon);
    const applied = expandableObjectId(discount.discount);
    const promotionCode = expandableObjectId(discount.promotion_code);

    if (coupon !== null) params.coupon = coupon;
    if (applied !== null) params.discount = applied;
    if (promotionCode !== null) params.promotion_code = promotionCode;

    return params;
  });

const phaseItems = (phase: SchedulePhase) =>
  Arr.map(phase.items, (item) => {
    const params: Stripe.SubscriptionScheduleUpdateParams.Phase.Item = {
      price: expandableObjectId(item.price) ?? "",
    };

    if (item.quantity !== undefined) params.quantity = item.quantity;

    return params;
  });

const currentPhaseParams = (phase: SchedulePhase, endDate: number) => {
  const params: Stripe.SubscriptionScheduleUpdateParams.Phase = {
    discounts: phaseDiscounts(phase),
    end_date: endDate,
    items: phaseItems(phase),
    start_date: phase.start_date,
  };

  if (phase.metadata !== null) params.metadata = phase.metadata;

  return params;
};

export type PlanChangeAtPeriodEnd = {
  readonly interval: StripeBillingInterval;
  readonly items: ReadonlyArray<Stripe.SubscriptionScheduleUpdateParams.Phase.Item>;
  readonly metadata: Readonly<Record<string, string>>;
  readonly periodEnd: number;
  readonly subscription: Stripe.Subscription;
};

/** Manage Stripe SubscriptionSchedules for period-end plan changes. */
export class StripePlanSchedules extends Context.Service<
  StripePlanSchedules,
  {
    readonly release: (subscription: Stripe.Subscription) => Effect.Effect<void, StripeClientError>;
    readonly scheduleAtPeriodEnd: (
      input: PlanChangeAtPeriodEnd,
    ) => Effect.Effect<void, StripeClientError | StripeValidationError>;
    readonly scheduledChange: (
      subscription: Stripe.Subscription,
      nowSeconds: number,
    ) => Effect.Effect<ScheduledPlanChange | null, StripeClientError>;
  }
>()("@ayronforge/haversack/stripe/StripePlanSchedules") {
  static readonly layer: Layer.Layer<StripePlanSchedules, never, StripeClient> = Layer.effect(
    StripePlanSchedules,
    Effect.gen(function* () {
      const stripe = yield* StripeClient;

      const releaseSchedule = (scheduleId: string) =>
        stripe
          .use("subscriptionSchedules.release", (client) =>
            client.subscriptionSchedules.release(scheduleId),
          )
          .pipe(Effect.asVoid);

      const release = (subscription: Stripe.Subscription) => {
        const scheduleId = expandableObjectId(subscription.schedule);
        return scheduleId === null ? Effect.void : releaseSchedule(scheduleId);
      };

      const scheduledChange = (subscription: Stripe.Subscription, nowSeconds: number) =>
        Effect.gen(function* () {
          const scheduleId = expandableObjectId(subscription.schedule);
          if (scheduleId === null) return null;

          const schedule = yield* stripe.use("subscriptionSchedules.retrieve", (client) =>
            client.subscriptionSchedules.retrieve(scheduleId, { expand: SCHEDULE_EXPAND }),
          );

          if (schedule.status !== "active") return null;

          const finished =
            schedule.end_behavior === "release" &&
            upcomingPhase(schedule, nowSeconds) === undefined;

          if (finished) yield* releaseSchedule(scheduleId);

          return scheduledPlanChangeOf(schedule, nowSeconds);
        });

      const scheduleAtPeriodEnd = (input: PlanChangeAtPeriodEnd) =>
        Effect.gen(function* () {
          const created = yield* stripe.use("subscriptionSchedules.create", (client) =>
            client.subscriptionSchedules.create({ from_subscription: input.subscription.id }),
          );

          const [current] = created.phases;
          if (current === undefined) {
            return yield* new StripeValidationError({
              message: "Stripe created a subscription schedule without the current phase.",
            });
          }

          yield* stripe
            .use("subscriptionSchedules.update", (client) =>
              client.subscriptionSchedules.update(created.id, {
                end_behavior: "release",
                phases: [
                  currentPhaseParams(current, input.periodEnd),
                  {
                    discounts: phaseDiscounts(current),
                    duration: { interval: input.interval, interval_count: 1 },
                    items: [...input.items],
                    metadata: { ...input.metadata },
                    proration_behavior: "none",
                  },
                ],
                proration_behavior: "none",
              }),
            )
            .pipe(Effect.tapError(() => Effect.ignore(releaseSchedule(created.id))));
        });

      return StripePlanSchedules.of({ release, scheduleAtPeriodEnd, scheduledChange });
    }),
  );
}
