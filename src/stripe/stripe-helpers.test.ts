import { describe, expect, test } from "bun:test";

import { Effect, Layer, Option } from "effect";
import Stripe from "stripe";

import {
  collectStripePages,
  expandableObjectId,
  makeStripeClientFromSdk,
  normalizeStripeSubscriptionStatus,
  prepareSubscriptionCheckout,
  scheduledPlanChangeOf,
  stripeAutoRenewUpdate,
  StripeClient,
  StripePaginationError,
  StripePaymentMethods,
  stripeSubscriptionCollectionMethod,
  stripeSubscriptionCurrentPeriodEnd,
  stripeSubscriptionGrantsAccess,
  stripeSubscriptionHasEnded,
  stripeSubscriptionHasPendingPayment,
  stripeSubscriptionIsActive,
  stripeSubscriptionProviderMetadata,
  stripeSubscriptionStatusGrantsAccess,
  stripeWebhookSubscriptionRef,
} from "./index.ts";

const makeFetch = (
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
): typeof fetch => Object.assign(handler, { preconnect: () => {} });

const makeSubscription = (overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription =>
  ({
    cancel_at: null,
    cancel_at_period_end: false,
    collection_method: "charge_automatically",
    customer: "cus_123",
    id: "sub_123",
    items: {
      data: [
        {
          current_period_end: 1_800_000_000,
          id: "si_1",
          price: {
            currency: "brl",
            id: "price_pro",
            lookup_key: "pro_monthly",
            recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
          },
        },
      ],
    },
    object: "subscription",
    status: "active",
    ...overrides,
  }) as Stripe.Subscription;

describe("stripe helpers", () => {
  test("normalizes subscription statuses and access predicates", () => {
    expect(normalizeStripeSubscriptionStatus("active")).toBe("active");
    expect(normalizeStripeSubscriptionStatus("past_due")).toBe("past_due");
    expect(normalizeStripeSubscriptionStatus("future_status")).toBe("unknown");
    expect(stripeSubscriptionIsActive("active")).toBe(true);
    expect(stripeSubscriptionIsActive("trialing")).toBe(true);
    expect(stripeSubscriptionHasEnded("canceled")).toBe(true);
    expect(stripeSubscriptionHasEnded("incomplete_expired")).toBe(true);
    expect(stripeSubscriptionHasPendingPayment("past_due")).toBe(true);

    const now = new Date(1_750_000_000_000);
    const future = new Date(1_800_000_000_000);
    const past = new Date(1_700_000_000_000);

    expect(stripeSubscriptionStatusGrantsAccess("active", future, now)).toBe(true);
    expect(stripeSubscriptionStatusGrantsAccess("active", past, now)).toBe(false);
    expect(stripeSubscriptionStatusGrantsAccess("past_due", future, now, "send_invoice")).toBe(
      true,
    );
    expect(
      stripeSubscriptionStatusGrantsAccess("past_due", future, now, "charge_automatically"),
    ).toBe(false);
  });

  test("extracts Stripe object fields, auto-renew updates, and webhook refs", () => {
    const subscription = makeSubscription();

    expect(expandableObjectId("cus_1")).toBe("cus_1");
    expect(expandableObjectId({ id: "cus_2" })).toBe("cus_2");
    expect(expandableObjectId(null)).toBeNull();
    expect(stripeSubscriptionCollectionMethod(subscription)).toBe("charge_automatically");
    expect(stripeSubscriptionCurrentPeriodEnd(subscription)?.getTime()).toBe(1_800_000_000_000);
    expect(stripeSubscriptionGrantsAccess(subscription, new Date(1_750_000_000_000))).toBe(true);
    expect(stripeAutoRenewUpdate(subscription, false)).toEqual({ cancel_at_period_end: true });
    expect(stripeSubscriptionProviderMetadata(subscription)).toEqual({
      cancelAt: null,
      currency: "BRL",
      priceId: "price_pro",
      rawStatus: "active",
      subscriptionId: "sub_123",
    });

    const event = {
      data: { object: subscription },
      id: "evt_1",
      object: "event",
      type: "customer.subscription.updated",
    } as Stripe.Event;

    expect(Option.getOrUndefined(stripeWebhookSubscriptionRef(event))).toEqual({
      customer: "cus_123",
      event: "evt_1",
      subscription: "sub_123",
    });
  });

  test("collectStripePages paginates cursors and rejects stuck cursors", async () => {
    const pages = await Effect.runPromise(
      collectStripePages<{ readonly id: string }, never>((params) =>
        Effect.succeed(
          params.starting_after === undefined
            ? { data: [{ id: "a" }, { id: "b" }], has_more: true }
            : { data: [{ id: "c" }], has_more: false },
        ),
      ),
    );
    expect(pages).toEqual([{ id: "a" }, { id: "b" }, { id: "c" }]);

    const error = await Effect.runPromise(
      collectStripePages<{ readonly id: string }, never>(() =>
        Effect.succeed({ data: [], has_more: true }),
      ).pipe(Effect.flip),
    );
    expect(error).toBeInstanceOf(StripePaginationError);
  });

  test("prepareSubscriptionCheckout expires open subscription sessions", async () => {
    const expired: string[] = [];
    const transport = makeFetch(async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname === "/v1/checkout/sessions" && request.method === "GET") {
        return Response.json({
          data: [
            { id: "cs_sub", mode: "subscription", status: "open" },
            { id: "cs_setup", mode: "setup", status: "open" },
          ],
          has_more: false,
          object: "list",
        });
      }
      if (url.pathname === "/v1/checkout/sessions/cs_sub/expire" && request.method === "POST") {
        expired.push("cs_sub");
        return Response.json({ id: "cs_sub", status: "expired" });
      }
      if (url.pathname === "/v1/subscriptions" && request.method === "GET") {
        return Response.json({ data: [], has_more: false, object: "list" });
      }
      throw new Error(`Unexpected: ${request.method} ${url.pathname}`);
    });

    const sdk = new Stripe("sk_test_fake", {
      httpClient: Stripe.createFetchHttpClient(transport),
      maxNetworkRetries: 0,
    });

    const result = await Effect.runPromise(
      prepareSubscriptionCheckout(makeStripeClientFromSdk(sdk), "cus_123"),
    );

    expect(expired).toEqual(["cs_sub"]);
    expect(result).toEqual({ kind: "none" });
  });

  test("scheduledPlanChangeOf finds upcoming licensed phase", () => {
    const schedule = {
      phases: [
        {
          items: [{ price: { lookup_key: "pro_monthly", recurring: { usage_type: "licensed" } } }],
          start_date: 1000,
        },
        {
          items: [
            { price: { lookup_key: "basic_monthly", recurring: { usage_type: "licensed" } } },
          ],
          start_date: 2000,
        },
      ],
    } as Stripe.SubscriptionSchedule;

    expect(scheduledPlanChangeOf(schedule, 1500)).toEqual({
      effectiveAt: 2000,
      priceKey: "basic_monthly",
    });
    expect(scheduledPlanChangeOf(schedule, 2500)).toBeNull();
  });

  test("StripePaymentMethods creates configurable setup checkout", async () => {
    let posted = "";
    const transport = makeFetch(async (input, init) => {
      const request = new Request(input, init);
      posted = await request.text();
      return Response.json({ id: "cs_setup_1", mode: "setup" });
    });

    const sdk = new Stripe("sk_test_fake", {
      httpClient: Stripe.createFetchHttpClient(transport),
      maxNetworkRetries: 0,
    });

    const layer = StripePaymentMethods.layer.pipe(
      Layer.provide(Layer.succeed(StripeClient, makeStripeClientFromSdk(sdk))),
    );

    const session = await Effect.runPromise(
      Effect.flatMap(StripePaymentMethods, (methods) =>
        methods.setupCheckout({
          currency: "brl",
          metadata: { account_id: "acc_1" },
          paymentMethodOptions: {
            pix: { mandate_options: { amount: 200_000, payment_schedule: "monthly" } },
          },
          paymentMethodTypes: ["card", "pix"],
          returnUrl: "https://example.test/return",
          stripeCustomerId: "cus_123",
          subscription: makeSubscription(),
        }),
      ).pipe(Effect.provide(layer)),
    );

    const params = new URLSearchParams(posted);
    expect(session.id).toBe("cs_setup_1");
    expect(params.get("mode")).toBe("setup");
    expect(params.get("payment_method_types[0]")).toBe("card");
    expect(params.get("payment_method_types[1]")).toBe("pix");
  });
});
