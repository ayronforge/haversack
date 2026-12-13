import { Context, Effect, Layer } from "effect";
import type Stripe from "stripe";

import {
  type StripeClientError,
  type StripePaginationError,
  StripeValidationError,
} from "./errors.ts";
import { expandableObjectId } from "./objects.ts";
import { collectStripePages } from "./pagination.ts";
import { StripeClient } from "./service.ts";
import { stripeSubscriptionHasEnded } from "./status.ts";

export const BILLING_FLOW_METADATA_KEY = "billing_flow";

export const PAYMENT_METHOD_SETUP_FLOW = "payment_method_setup";

export type PaymentMethodSetupInput = {
  readonly currency?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly paymentMethodOptions?: Stripe.Checkout.SessionCreateParams.PaymentMethodOptions;
  readonly paymentMethodTypes?: ReadonlyArray<Stripe.Checkout.SessionCreateParams.PaymentMethodType>;
  readonly returnUrl: string;
  readonly stripeCustomerId: string;
  readonly subscription: Stripe.Subscription;
};

export type CompletePaymentMethodCheckoutOptions = {
  readonly paymentMethodOptions?: Stripe.SubscriptionUpdateParams.PaymentSettings.PaymentMethodOptions;
  readonly paymentMethodTypes?: ReadonlyArray<Stripe.SubscriptionUpdateParams.PaymentSettings.PaymentMethodType>;
};

const openSubscriptionInvoices = (stripe: StripeClient["Service"], subscriptionId: string) =>
  collectStripePages<Stripe.Invoice, StripeClientError>((page) =>
    stripe.use("invoices.list", (client) =>
      client.invoices.list({ status: "open", subscription: subscriptionId, ...page }),
    ),
  );

/** Manage Stripe payment method update Checkout sessions and automatic open-invoice retries. */
export class StripePaymentMethods extends Context.Service<
  StripePaymentMethods,
  {
    readonly completeCheckout: (
      session: Stripe.Checkout.Session,
      options?: CompletePaymentMethodCheckoutOptions,
    ) => Effect.Effect<
      Stripe.Subscription | null,
      StripeClientError | StripePaginationError | StripeValidationError
    >;
    readonly openInvoice: (
      subscriptionId: string,
    ) => Effect.Effect<Stripe.Invoice | null, StripeClientError | StripePaginationError>;
    readonly setupCheckout: (
      input: PaymentMethodSetupInput,
    ) => Effect.Effect<Stripe.Checkout.Session, StripeClientError>;
  }
>()("@ayronforge/haversack/stripe/StripePaymentMethods") {
  static readonly layer: Layer.Layer<StripePaymentMethods, never, StripeClient> = Layer.effect(
    StripePaymentMethods,
    Effect.gen(function* () {
      const stripe = yield* StripeClient;

      const setupCheckout = (input: PaymentMethodSetupInput) => {
        const metadata = {
          ...input.metadata,
          [BILLING_FLOW_METADATA_KEY]: PAYMENT_METHOD_SETUP_FLOW,
          subscription_id: input.subscription.id,
        };

        const params: Stripe.Checkout.SessionCreateParams = {
          cancel_url: input.returnUrl,
          currency: input.currency ?? "brl",
          customer: input.stripeCustomerId,
          metadata,
          mode: "setup",
          setup_intent_data: { metadata },
          success_url: input.returnUrl,
        };

        if (input.paymentMethodTypes !== undefined) {
          params.payment_method_types = [...input.paymentMethodTypes];
        }

        if (input.paymentMethodOptions !== undefined) {
          params.payment_method_options = input.paymentMethodOptions;
        }

        return stripe.use("checkout.sessions.create", (client) =>
          client.checkout.sessions.create(params),
        );
      };

      const openInvoice = (subscriptionId: string) =>
        Effect.map(
          openSubscriptionInvoices(stripe, subscriptionId),
          (invoices) => invoices[0] ?? null,
        );

      const completeCheckout = (
        session: Stripe.Checkout.Session,
        options?: CompletePaymentMethodCheckoutOptions,
      ) =>
        Effect.gen(function* () {
          if (
            session.metadata?.[BILLING_FLOW_METADATA_KEY] !== PAYMENT_METHOD_SETUP_FLOW ||
            session.status !== "complete"
          ) {
            return null;
          }

          const subscriptionId = session.metadata?.subscription_id;
          const setupIntentId = expandableObjectId(session.setup_intent);

          if (
            subscriptionId === undefined ||
            subscriptionId === "" ||
            setupIntentId === null ||
            setupIntentId === ""
          ) {
            return yield* new StripeValidationError({
              message: "The payment method Checkout has no subscription.",
            });
          }

          const setupIntent = yield* stripe.use("setupIntents.retrieve", (client) =>
            client.setupIntents.retrieve(setupIntentId),
          );

          const paymentMethod = expandableObjectId(setupIntent.payment_method);

          if (paymentMethod === null || paymentMethod === "") {
            return yield* new StripeValidationError({
              message: "The payment method Checkout saved no payment method.",
            });
          }

          const current = yield* stripe.use("subscriptions.retrieve", (client) =>
            client.subscriptions.retrieve(subscriptionId),
          );

          if (stripeSubscriptionHasEnded(current.status)) {
            return current;
          }

          const paymentSettings: Stripe.SubscriptionUpdateParams.PaymentSettings = {};
          if (options?.paymentMethodTypes !== undefined) {
            paymentSettings.payment_method_types = [...options.paymentMethodTypes];
          }
          if (options?.paymentMethodOptions !== undefined) {
            paymentSettings.payment_method_options = options.paymentMethodOptions;
          }

          yield* stripe.use("subscriptions.update", (client) =>
            client.subscriptions.update(subscriptionId, {
              collection_method: "charge_automatically",
              default_payment_method: paymentMethod,
              ...(Object.keys(paymentSettings).length > 0
                ? { payment_settings: paymentSettings }
                : {}),
            }),
          );

          const openInvoices = yield* openSubscriptionInvoices(stripe, subscriptionId);

          yield* Effect.forEach(
            openInvoices,
            (invoice) =>
              stripe
                .use("invoices.pay", (client) =>
                  client.invoices.pay(
                    invoice.id,
                    { off_session: true, payment_method: paymentMethod },
                    { idempotencyKey: `payment-method-setup-paid:${session.id}:${invoice.id}` },
                  ),
                )
                .pipe(
                  Effect.catch((error: StripeClientError) =>
                    Effect.logWarning("payment_method_setup_invoice_retry_failed", {
                      invoiceId: invoice.id,
                      operation: error.operation,
                      subscriptionId,
                    }),
                  ),
                ),
            { discard: true },
          );

          return yield* stripe.use("subscriptions.retrieve", (client) =>
            client.subscriptions.retrieve(subscriptionId),
          );
        });

      return StripePaymentMethods.of({ completeCheckout, openInvoice, setupCheckout });
    }),
  );
}
