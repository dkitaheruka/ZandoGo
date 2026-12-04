import { describe, expect, it } from 'bun:test';
import { ConfigService } from '@nestjs/config';
import { StripeService } from '../src/modules/payments/stripe.service';

describe('Stripe environment safety', () => {
  it('disables live secret keys outside production', () => {
    const service = new StripeService(
      new ConfigService({
        NODE_ENV: 'development',
        STRIPE_SECRET_KEY: 'sk_live_test-value',
        STRIPE_WEBHOOK_SECRET: 'whsec_test-value',
      }),
    );

    expect(service.isConfigured()).toBe(false);
  });

  it('requires both an allowed API key and a webhook secret', () => {
    const withoutWebhook = new StripeService(
      new ConfigService({
        NODE_ENV: 'development',
        STRIPE_SECRET_KEY: 'sk_test_local',
      }),
    );
    const completeTestConfig = new StripeService(
      new ConfigService({
        NODE_ENV: 'development',
        STRIPE_SECRET_KEY: 'sk_test_local',
        STRIPE_WEBHOOK_SECRET: 'whsec_local',
      }),
    );

    expect(withoutWebhook.isConfigured()).toBe(false);
    expect(completeTestConfig.isConfigured()).toBe(true);
  });
});
