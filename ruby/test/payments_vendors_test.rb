# frozen_string_literal: true

require 'base64'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'stringio'
require 'uri'
require_relative '../lib/molecule/billing_routes'
require_relative '../lib/molecule/providers/payments/apple'
require_relative '../lib/molecule/providers/payments/google'
require_relative '../lib/molecule/providers/payments/paypal'
require_relative '../lib/molecule/providers/payments/revenuecat'
require_relative '../lib/molecule/providers/payments/stripe'

# Shared stub HTTP client and error-shaping helpers for payment vendor tests.
module PaymentTestSupport
  # Minimal Molecule::HTTP stub matching Molecule::HTTP::Client semantics.
  class FakeHttp
    attr_reader :calls

    def initialize(handler)
      @handler = handler
      @calls = []
    end

    def request(url, method: 'GET', headers: {}, body: nil, **options)
      @calls << { url:, method:, headers:, body: }
      reply = @handler.call(url, method, headers, body)
      build_reply(url, reply, options[:responseType])
    end

    def get(url, **) = request(url, **, method: 'GET')
    def post(url, body = nil, **) = request(url, **, method: 'POST', body:)

    private

    def build_reply(url, reply, response_type)
      status = reply.fetch(:status, 200)
      raw = reply[:body].is_a?(String) ? reply[:body] : JSON.generate(reply[:body] || {})
      data = response_type == 'text' ? raw : parse_json(raw)
      res = { status:, statusText: reply.fetch(:statusText, 'OK'), headers: reply[:headers] || {}, data: }
      return res if status.between?(200, 299)

      raise Molecule::HTTP::Error.new("HTTP #{status}: #{res[:statusText]}", request: { url: }, response: res)
    end

    def parse_json(raw)
      raw.empty? ? nil : JSON.parse(raw, symbolize_names: true)
    rescue JSON::ParserError
      nil
    end
  end

  ERR_FIELDS = { errorKey: :error_key, statusCode: :status_code, status: :status,
                 code: :code, paypalName: :paypal_name, debugId: :debug_id }.freeze

  private

  def norm(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def capture_err
    yield
    nil
  rescue StandardError => e
    shape_err(e)
  end

  def shape_err(error)
    ERR_FIELDS.each_with_object({ message: error.message }) do |(key, reader), acc|
      val = error.respond_to?(reader) ? error.public_send(reader) : nil
      acc[key] = val unless val.nil?
    end
  end
end

# Assertions comparing Ruby Apple IAP provider against @molecule/api-payments-apple.
module AppleChecks
  private

  def verify_apple(ref)
    apple = Molecule::Providers::Payments::Apple.new
    assert_equal(ref[:descriptions], ref[:descriptions].map { |code, _| [code, apple.describe_apple_status(code)] })
    verify_apple_receipts(apple, ref)
    verify_apple_notifications(apple, ref)
  end

  def verify_apple_receipts(apple, ref)
    ENV.delete('APPLE_SHARED_SECRET')
    assert_equal(ref[:missingErr], capture_err { apple.verify_receipt('rcpt', 'pro') })
    configure_apple_env
    http = queue_http(apple_replies(ref))
    verify_apple_receipt_outcomes(apple, ref, http)
  end

  def apple_replies(ref)
    [ref[:okResp], ref[:okResp].merge(latest_receipt_info: [ref[:canceledSub]]), ref[:okResp],
     { status: 21_007 }, { status: 21_007 }, ref[:okResp].merge(environment: 'Sandbox'),
     ref[:okResp].merge(receipt: { bundle_id: 'com.other.app', application_version: '1.0' })]
  end

  def configure_apple_env
    ENV['APPLE_SHARED_SECRET'] = 'apple_secret'
    ENV['APPLE_IAP_BUNDLE_ID'] = 'com.example.ios'
    ENV.delete('APPLE_ALLOW_SANDBOX_RECEIPTS')
  end

  def verify_apple_receipt_outcomes(apple, ref, http)
    assert_equal ref[:verifiedOk], norm(apple.verify_receipt('rcpt_ok', 'com.example.pro'))
    assert_equal ref[:appleCalls].first[:url], http.calls.first[:url]
    assert_nil apple.verify_receipt('rcpt_ref', 'com.example.pro')
    assert_nil apple.verify_receipt('rcpt_mis', 'other.prod')
    verify_apple_sandbox_and_bundle(apple, ref)
  end

  def verify_apple_sandbox_and_bundle(apple, ref)
    assert_equal(ref[:sandboxRawErr], capture_err { apple.verify_receipt_raw('rcpt_sb') })
    ENV['APPLE_ALLOW_SANDBOX_RECEIPTS'] = 'true'
    assert_equal ref[:verifiedSandbox], norm(apple.verify_receipt('rcpt_sb_ok', 'com.example.pro'))
    ENV.delete('APPLE_ALLOW_SANDBOX_RECEIPTS')
    assert_equal(ref[:bundleErr], capture_err { apple.verify_receipt_raw('rcpt_bad_bundle') })
    verify_apple_normalization(apple, ref)
  end

  def verify_apple_normalization(apple, ref)
    actual = [apple.normalize_subscription(ref[:activeSub], ref[:okResp]),
              apple.normalize_subscription(ref[:trialSub]),
              apple.normalize_subscription(ref[:canceledSub]),
              apple.normalize_subscription(ref[:expiredSub])]
    assert_equal ref[:normalized], norm(actual)
  end

  def verify_apple_notifications(apple, ref)
    queue_http([ref[:okResp]])
    v1 = apple.parse_notification({ notification_type: 'DID_RENEW', unified_receipt: { latest_receipt: 'rcpt_v1' } })
    assert_equal ref[:v1Renew], norm(v1)
    assert_nil apple.parse_notification({ notification_type: 'TEST' })
    verify_apple_v2(apple, ref)
  end

  def verify_apple_v2(apple, ref)
    root_der = Base64.strict_decode64(ref[:rootDerB64])
    assert_equal ref[:v2Ok], norm(apple.parse_v2_notification(ref[:v2Payload], root_der))
    assert_nil apple.parse_v2_notification(ref[:v2TestPayload], root_der)
    verify_apple_v2_errors(apple, ref, root_der)
  end

  def verify_apple_v2_errors(apple, ref, root_der)
    assert_equal ref[:badAlgErr], capture_err { apple.decode_and_verify_jws(ref[:v2BadAlg], root_der) }[:message]
    assert_equal ref[:tamperedErr], capture_err { apple.decode_and_verify_jws(ref[:v2Tampered], root_der) }[:message]
  end
end

# Assertions comparing Ruby Google Play provider against @molecule/api-payments-google.
module GoogleChecks
  GOOGLE_STATES = %w[
    SUBSCRIPTION_STATE_PENDING SUBSCRIPTION_STATE_ACTIVE SUBSCRIPTION_STATE_PAUSED
    SUBSCRIPTION_STATE_IN_GRACE_PERIOD SUBSCRIPTION_STATE_ON_HOLD SUBSCRIPTION_STATE_CANCELED
    SUBSCRIPTION_STATE_EXPIRED OTHER
  ].freeze

  private

  def verify_google(ref)
    google = Molecule::Providers::Payments::Google.new
    verify_google_config_errors(google, ref)
    ENV['GOOGLE_PLAY_PACKAGE_NAME'] = 'com.example.android'
    verify_google_purchases(google, ref)
    verify_google_rtdn(google, ref)
  end

  def verify_google_config_errors(google, ref)
    %w[GOOGLE_API_SERVICE_KEY_OBJECT GOOGLE_PLAY_PACKAGE_NAME].each { |key| ENV.delete(key) }
    assert_equal(ref[:missingKeyErr], capture_err { google.verify_purchase('tok', 'pro') })
    verify_google_bad_key_and_pkg(google, ref)
  end

  def verify_google_bad_key_and_pkg(google, ref)
    ENV['GOOGLE_API_SERVICE_KEY_OBJECT'] = '{bad'
    assert_equal(ref[:badJsonErr], capture_err { google.verify_subscription('pro', 'tok') })
    ENV['GOOGLE_API_SERVICE_KEY_OBJECT'] = ref[:serviceKeyJson]
    assert_equal(ref[:missingPkgErr], capture_err { google.verify_purchase('tok', 'pro') })
  end

  def verify_google_purchases(google, ref)
    setup_google_http([ref[:activeGoogleSub], {}, ref[:onHoldSub]])
    assert_equal ref[:verifiedPurchase], norm(google.verify_purchase('ptok_1', 'pro_monthly'))
    assert_nil google.verify_purchase('ptok_2', 'pro_monthly')
    actual_states = GOOGLE_STATES.map { |st| normalize_google_state(google, ref, st) }
    assert_equal ref[:normalizedStates], norm(actual_states)
  end

  def normalize_google_state(google, ref, state)
    cancel = { userInitiatedCancellation: { cancelTime: ref[:pastIso] } }
    google.normalize_subscription(ref[:activeGoogleSub].merge(subscriptionState: state, canceledStateContext: cancel),
                                  'pro_monthly')
  end

  def verify_google_rtdn(google, ref)
    assert_nil google.parse_notification(wrap_rtdn(testNotification: { version: '1.0' }))
    assert_nil google.parse_notification(wrap_rtdn(packageName: 'com.other',
                                                   voidedPurchaseNotification: { orderId: 'o1', purchaseToken: 't1' }))
    voided = wrap_rtdn(packageName: 'com.example.android',
                       voidedPurchaseNotification: { orderId: 'GPA.9', purchaseToken: 't9' })
    assert_equal ref[:rtdnVoided], norm(google.parse_notification(voided))
    verify_google_rtdn_verified(google, ref)
  end

  def verify_google_rtdn_verified(google, ref)
    setup_google_http([{ orderId: 'GPA.otp1', purchaseState: 0, acknowledgementState: 0 }, {},
                       ref[:activeGoogleSub], ref[:expiredGoogleSub], ref[:activeGoogleSub]])
    otp = wrap_rtdn(packageName: 'com.example.android',
                    oneTimeProductNotification: { notificationType: 1, sku: 'coins', purchaseToken: 'ot1' })
    assert_equal ref[:rtdnOneTime], norm(google.parse_notification(otp))
    verify_google_rtdn_subs(google, ref)
  end

  def verify_google_rtdn_subs(google, ref)
    assert_equal ref[:rtdnRenew], norm(google.parse_notification(sub_rtdn(2, 'st1')))
    assert_equal ref[:rtdnExpired], norm(google.parse_notification(sub_rtdn(13, 'st2')))
    assert_nil google.parse_notification(sub_rtdn(13, 'st3'))
  end

  def sub_rtdn(type, token)
    wrap_rtdn(packageName: 'com.example.android',
              subscriptionNotification: { notificationType: type, subscriptionId: 'pro_monthly', purchaseToken: token })
  end

  def wrap_rtdn(payload) = { message: { data: Base64.strict_encode64(JSON.generate(payload)) } }

  def setup_google_http(bodies)
    queue = bodies.dup
    Molecule::HTTP.client = PaymentTestSupport::FakeHttp.new(lambda { |url, _method, _hdrs, _body|
      next { status: 200, body: { access_token: 'g_tok', expires_in: 3600 } } if url.include?('oauth2.googleapis.com')

      { status: 200, body: queue.shift || {} }
    })
  end
end

# Assertions comparing Ruby PayPal provider against @molecule/api-payments-paypal.
module PayPalChecks
  WH_HEADERS = { 'paypal-auth-algo' => 'SHA256', 'paypal-cert-url' => 'https://c',
                 'paypal-transmission-id' => 't1', 'paypal-transmission-sig' => 's1',
                 'paypal-transmission-time' => '2026-01-01' }.freeze

  private

  def verify_paypal(ref)
    paypal = Molecule::Providers::Payments::PayPal.new
    verify_paypal_config(paypal, ref)
    verify_paypal_crud_and_verify(paypal, ref)
    verify_paypal_webhooks_and_updates(paypal, ref)
  end

  def verify_paypal_config(paypal, ref)
    %w[PAYPAL_CLIENT_ID PAYPAL_CLIENT_SECRET PAYPAL_WEBHOOK_ID].each { |key| ENV.delete(key) }
    ENV['PAYPAL_BASE_URL'] = 'https://api-m.sandbox.paypal.test///'
    ENV['APP_ORIGIN'] = 'https://app.example.test'
    assert_equal(ref[:missingIdErr], capture_err { paypal.verify_subscription('I-123') })
    ENV['PAYPAL_CLIENT_ID'] = 'pp_cid'
    ENV['PAYPAL_CLIENT_SECRET'] = 'pp_sec'
  end

  def verify_paypal_crud_and_verify(paypal, ref)
    queue_replies(paypal_initial_replies(ref))
    assert_equal ref[:prod], norm(paypal.create_product(name: 'Pro'))
    assert_equal ref[:plan], norm(paypal.create_plan(productId: 'PROD-1', name: 'Pro Mo',
                                                     interval: 'MONTH', price: '12.00'))
    sub = paypal.create_subscription(planId: 'P-1', returnUrl: 'https://app.test/ok', cancelUrl: 'https://app.test/no',
                                     customId: 'u_1', quantity: 2, idempotencyKey: 'idem1')
    assert_equal ref[:createdSub], norm(sub)
    verify_paypal_verifications(paypal, ref)
  end

  def verify_paypal_verifications(paypal, ref)
    assert_equal ref[:verifiedSub], norm(paypal.verify_subscription('I-SUB1'))
    assert_equal ref[:verifiedOrder], norm(paypal.verify_subscription('ORD-1'))
    assert_nil paypal.verify_subscription('ORD-2')
    assert_equal(ref[:missingWhErr], capture_err { paypal.verify_webhook_signature(**sample_pp_wh_params) })
  end

  def paypal_initial_replies(ref)
    approved = { id: 'ORD-1', status: 'APPROVED', payer: { payer_id: 'P2' },
                 purchase_units: [{ reference_id: 'pack_1', custom_id: 'u_2' }] }
    completed = approved.merge(status: 'COMPLETED',
                               purchase_units: [{ reference_id: 'pack_1', custom_id: 'u_2',
                                                  payments: { captures: [{ id: 'CAP-1' }] } }])
    [{ body: { access_token: 'pp_tok', expires_in: 3600 } }, { body: { id: 'PROD-1' } }, { body: { id: 'P-1' } },
     { body: ref[:activePpSub] }, { body: ref[:activePpSub] }, { body: ref[:planObj] },
     { body: approved }, { body: completed }, { body: { id: 'ORD-2', status: 'CREATED' } }]
  end

  def sample_pp_wh_params
    { authAlgo: 'SHA256', certUrl: 'https://c', transmissionId: 't1', transmissionSig: 's1',
      transmissionTime: '2026-01-01', webhookEvent: {} }
  end

  def verify_paypal_webhooks_and_updates(paypal, ref)
    ENV['PAYPAL_WEBHOOK_ID'] = 'WH-1'
    queue_paypal_webhook_replies(ref)
    assert_equal ref[:whSub], norm(paypal_wh(paypal, 'BILLING.SUBSCRIPTION.ACTIVATED', ref[:activePpSub]))
    assert_equal ref[:whSale], norm(paypal_wh(paypal, 'PAYMENT.SALE.COMPLETED', billing_agreement_id: 'I-SUB1'))
    assert_nil paypal_wh(paypal, 'BILLING.SUBSCRIPTION.CANCELLED', ref[:activePpSub])
    verify_paypal_updates(paypal, ref)
  end

  def queue_paypal_webhook_replies(ref)
    ok = { body: { verification_status: 'SUCCESS' } }
    queue_replies([ok, { body: ref[:planObj] }, ok, { body: ref[:activePpSub] }, { body: ref[:planObj] },
                   { body: { verification_status: 'FAILURE' } }])
  end

  def paypal_wh(paypal, event_type, resource)
    paypal.handle_webhook_event(headers: WH_HEADERS, rawBody: JSON.generate(id: 'E', event_type:, resource:))
  end

  def verify_paypal_updates(paypal, ref)
    bond_payment_records('u_existing' => { data: { subscriptionId: 'I-SUB1' } })
    queue_replies([{ body: ref[:activePpSub] }, { body: ref[:activePpSub].merge(links: []) }, { status: 204 },
                   { status: 404, body: { name: 'RESOURCE_NOT_FOUND', message: 'Not found', debug_id: 'dbg_1' } }])
    assert_equal ref[:updNew], norm(paypal.update_subscription(userId: 'u_new', newProductId: 'P-1'))
    assert_equal ref[:updRevise], norm(paypal.update_subscription(userId: 'u_existing', newProductId: 'P-2'))
    assert_equal ref[:canceled], paypal.cancel_subscription(userId: 'u_existing')
    verify_paypal_errors_and_norm(paypal, ref)
  end

  def verify_paypal_errors_and_norm(paypal, ref)
    assert_equal(ref[:apiErr], capture_err { paypal.get_order('missing') })
    statuses = %w[APPROVAL_PENDING APPROVED ACTIVE SUSPENDED CANCELLED EXPIRED OTHER]
    assert_equal(ref[:statusMap], statuses.map { |st| paypal.normalize_subscription_status(st) })
    assert_equal ref[:normSub], norm(paypal.normalize_subscription(ref[:activePpSub], ref[:planObj]))
  end
end

# Assertions comparing Ruby RevenueCat provider against @molecule/api-payments-revenuecat.
module RevenueCatChecks
  private

  def verify_revenuecat(ref)
    prov = Molecule::Providers::Payments::RevenueCat.new
    verify_rc_config(prov, ref)
    verify_rc_subscriber_and_norm(prov, ref)
    verify_rc_webhooks(ref)
  end

  def verify_rc_config(prov, ref)
    %w[REVENUECAT_SECRET_API_KEY REVENUECAT_WEBHOOK_AUTHORIZATION
       REVENUECAT_WEBHOOK_SIGNING_SECRET REVENUECAT_ALLOW_SANDBOX].each { |key| ENV.delete(key) }
    ENV['REVENUECAT_BASE_URL'] = 'https://rc.example.test/v1/'
    assert_equal(ref[:missingKeyErr], capture_err { prov.verify_receipt('user_1', 'pro') })
    wh_mod = Molecule::Providers::Payments::RevenueCatWebhook
    assert_equal(ref[:missingWhAuthErr], capture_err { wh_mod.authenticate_webhook?('{}', {}) })
    ENV['REVENUECAT_SECRET_API_KEY'] = 'sk_rc_123'
  end

  def verify_rc_subscriber_and_norm(prov, ref)
    sub_reply = { status: 200, body: { subscriber: ref[:subscriber] } }
    queue_replies([sub_reply, sub_reply, sub_reply,
                   { status: 401, body: { code: 7102, message: 'Invalid credentials' } }])
    assert_equal ref[:verifiedEnt], norm(prov.verify_receipt('alias_1', 'pro'))
    assert_nil prov.verify_receipt('alias_1', 'com.app.refunded')
    assert_nil prov.verify_receipt('alias_1', 'com.app.sb')
    assert_equal(ref[:apiErr], capture_err { prov.get_subscriber('bad') })
    verify_rc_norm(prov, ref)
  end

  def verify_rc_norm(prov, ref)
    assert_nil prov.find_subscription(ref[:subscriber], 'lifetime')
    sub = ref[:rcSub]
    samples = [sub, sub.merge(period_type: 'trial'), sub.merge(auto_resume_date: sub[:expires_date]),
               sub.merge(billing_issues_detected_at: sub[:purchase_date]), ref[:rcRefunded]]
    assert_equal ref[:normalized], norm(samples.map { |item| prov.normalize_subscription('com.app.pro', item) })
  end

  def verify_rc_webhooks(ref)
    ENV['REVENUECAT_WEBHOOK_AUTHORIZATION'] = 'Bearer rc_shared'
    ENV['REVENUECAT_WEBHOOK_SIGNING_SECRET'] = 'rc_hmac_sec'
    webhook = Molecule::Providers::Payments::RevenueCatWebhook
    parsed = ref[:whBodies].map { |body| webhook.parse_webhook_event(body, now: ref[:whNow]) }
    assert_equal ref[:whParsed], norm(parsed)
    verify_rc_auth(webhook, ref)
  end

  def verify_rc_auth(webhook, ref)
    sig_hdr = 'x-revenuecat-webhook-signature'
    cases = [['Bearer rc_shared', ref[:validSig]], ['Bearer rc_shared', ref[:expiredSig]],
             ['Bearer wrong', ref[:validSig]]]
    actual = cases.map do |auth, sig|
      webhook.authenticate_webhook?(ref[:validRaw], { 'authorization' => auth, sig_hdr => sig }, now: ref[:whNow])
    end
    assert_equal ref[:authResults], actual
  end
end

# Assertions comparing Ruby Stripe provider against @molecule/api-payments-stripe.
module StripeChecks
  private

  def verify_stripe(ref)
    stripe = Molecule::Providers::Payments::Stripe.new
    verify_stripe_config_and_webhooks(stripe, ref)
    verify_stripe_ops_and_connect(stripe, ref)
    verify_stripe_adapter(stripe, ref)
  end

  def verify_stripe_config_and_webhooks(stripe, ref)
    %w[STRIPE_SECRET_KEY STRIPE_WEBHOOK_SECRET STRIPE_CONNECT_WEBHOOK_SECRET].each { |key| ENV.delete(key) }
    ENV['APP_ORIGIN'] = 'https://app.example.test'
    assert_equal(ref[:missingKeyErr], capture_err { stripe.verify_subscription('sub_1') })
    ENV['STRIPE_SECRET_KEY'] = 'sk_test_fixture'
    assert_equal(ref[:missingWhErr], capture_err { stripe.verify_webhook_signature('{}', 't=1,v1=aa') })
    verify_stripe_signed_events(stripe, ref)
  end

  def verify_stripe_signed_events(stripe, ref)
    ENV['STRIPE_WEBHOOK_SECRET'] = 'whsec_test_1'
    ENV['STRIPE_CONNECT_WEBHOOK_SECRET'] = 'whsec_connect_1'
    ev = stripe.handle_webhook_event({ rawBody: ref[:subEventBody], headers: { 'Stripe-Signature' => ref[:validSig] } },
                                     now: ref[:whNowSec])
    assert_equal ref[:whVerified], norm(ev)
    verify_stripe_bad_and_connect_wh(stripe, ref)
  end

  def verify_stripe_bad_and_connect_wh(stripe, ref)
    bad_req = { rawBody: ref[:subEventBody], headers: { 'stripe-signature' => 't=1,v1=aa' } }
    assert_nil stripe.handle_webhook_event(bad_req)
    conn = stripe.process_connect_webhook({ 'stripe-signature' => ref[:connectSig], 'stripe-account' => 'acct_1' },
                                          ref[:connectBody], now: ref[:whNowSec])
    assert_equal ref[:connectEvent], norm(conn)
  end

  def verify_stripe_ops_and_connect(stripe, ref)
    http = queue_replies(stripe_ops_replies(ref) + stripe_connect_replies(ref))
    assert_equal ref[:verifiedSub], norm(stripe.verify_subscription('cs_1'))
    assert_equal ref[:setupIntent], norm(stripe.create_setup_intent(metadata: { userId: 'u1' }, idempotencyKey: 'k1'))
    verify_stripe_pm_and_billing(stripe, ref, http)
  end

  def verify_stripe_pm_and_billing(stripe, ref, http)
    assert_equal ref[:pm], norm(stripe.retrieve_payment_method('pm_1'))
    assert_equal ref[:detached], stripe.detach_payment_method('pm_1')
    verify_stripe_billing_and_connect(stripe, ref, http)
  end

  def verify_stripe_billing_and_connect(stripe, ref, http)
    assert_equal ref[:overage], norm(stripe.report_usage_overage(customerId: 'cus_1', amountCents: 500,
                                                                 priceId: 'price_ov', idempotencyKey: 'ov_1'))
    assert_equal ref[:charged], norm(stripe.charge_off_session(customerId: 'cus_1', amountCents: 1500,
                                                               idempotencyKey: 'ch_1'))
    assert_equal ref[:noCard], norm(stripe.charge_off_session(customerId: 'cus_2', amountCents: 1500,
                                                              idempotencyKey: 'ch_2'))
    verify_stripe_connect_calls(stripe, ref, http)
  end

  def verify_stripe_connect_calls(stripe, ref, http)
    assert_equal ref[:acct], norm(stripe.create_connected_account(type: 'express', country: 'US',
                                                                  email: 'seller@test.com',
                                                                  businessProfile: { name: 'Shop' }))
    assert_equal ref[:link], norm(stripe.create_account_link(accountId: 'acct_1', returnUrl: 'https://app.test/r',
                                                             refreshUrl: 'https://app.test/rf',
                                                             type: 'account_onboarding'))
    verify_stripe_transfers_and_payouts(stripe, ref, http)
  end

  def verify_stripe_transfers_and_payouts(stripe, ref, http)
    assert_equal ref[:transfer], norm(stripe.create_transfer(amount: 1000, currency: 'usd', destination: 'acct_1',
                                                             transferGroup: 'ord_1'))
    assert_equal ref[:payout], norm(stripe.create_payout(accountId: 'acct_1', amount: 900, currency: 'usd'))
    verify_stripe_acct_status(stripe, ref, http)
  end

  def verify_stripe_acct_status(stripe, ref, http)
    assert_equal ref[:acctStatus], norm(stripe.get_account_status('acct_1'))
    payout_call = http.calls.find { |call| call[:url].end_with?('/v1/payouts') }
    assert_equal ref[:payoutStripeAccount], payout_call[:headers]['Stripe-Account']
  end

  def stripe_ops_replies(ref)
    [{ body: { id: 'cs_1', url: 'https://checkout.stripe.test/1', subscription: 'sub_1' } },
     { body: ref[:stripeSubRaw] }, { body: { id: 'cus_new' } },
     { body: { id: 'seti_1', client_secret: 'seti_sec_1' } },
     { body: { id: 'pm_1', customer: 'cus_1', card: { brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2029 } } },
     { body: { id: 'pm_1' } }, { body: { id: 'ii_1', amount: 500 } },
     { body: { id: 'cus_1', invoice_settings: { default_payment_method: 'pm_1' } } },
     { body: { id: 'pi_1', status: 'succeeded', amount_received: 1500 } },
     { body: { id: 'cus_2', invoice_settings: {} } }, { body: { data: [] } }]
  end

  def stripe_connect_replies(ref)
    future_sec = ref[:stripeSubRaw][:current_period_end]
    [{ body: { id: 'acct_1' } }, { body: { url: 'https://connect.stripe.test/onboard', expires_at: future_sec } },
     { body: { id: 'tr_1', amount: 1000, currency: 'usd', destination: 'acct_1', transfer_group: 'ord_1' } },
     { body: { id: 'po_1', amount: 900, currency: 'usd', status: 'pending', arrival_date: future_sec } },
     { body: { id: 'acct_1', charges_enabled: true, payouts_enabled: false, type: 'express',
               requirements: { currently_due: ['external_account'] } } }]
  end
end

# Assertions comparing Ruby Stripe PaymentProvider adapter flows against @molecule/api-payments-stripe.
module StripeAdapterChecks
  private

  def verify_stripe_adapter(stripe, ref)
    bond_payment_records('u_active' => { data: { subscriptionId: 'sub_1', customerId: 'cus_1' } },
                         'u_past_due' => { data: { subscriptionId: 'sub_pd', customerId: 'cus_pd' } })
    queue_replies([{ body: ref[:stripeSubRaw] }, { body: ref[:stripeSubRaw] },
                   { body: ref[:stripeSubRaw].merge(id: 'sub_pd', status: 'past_due') },
                   { body: { id: 'cs_new', url: 'https://checkout.stripe.test/new' } },
                   { body: ref[:stripeSubRaw] }, { body: ref[:stripeSubRaw].merge(cancel_at_period_end: true) },
                   { body: { id: 'bps_1', url: 'https://billing.stripe.test/p1' } }])
    verify_stripe_adapter_outcomes(stripe, ref)
  end

  def verify_stripe_adapter_outcomes(stripe, ref)
    assert_equal ref[:updInPlace], norm(stripe.update_subscription(userId: 'u_active',
                                                                   newProductId: 'price_team', quantity: 3))
    assert_equal ref[:updPastDue], norm(stripe.update_subscription(userId: 'u_past_due', newProductId: 'price_team'))
    assert_equal ref[:updNew], norm(stripe.update_subscription(userId: 'u_fresh',
                                                               newProductId: 'price_pro', quantity: 2))
    verify_stripe_cancel_portal_and_statuses(stripe, ref)
  end

  def verify_stripe_cancel_portal_and_statuses(stripe, ref)
    assert_equal ref[:canceled], stripe.cancel_subscription(userId: 'u_active')
    assert_equal ref[:portal], norm(stripe.create_portal_session(userId: 'u_active',
                                                                 returnUrl: 'https://app.example.test/billing'))
    statuses = %w[active canceled incomplete incomplete_expired past_due paused trialing unpaid other]
    assert_equal(ref[:statusMap], statuses.map { |st| stripe.normalize_subscription_status(st) })
  end
end

# Assertions comparing Ruby BillingRoutes against @molecule/api-billing-routes.
module BillingRoutesChecks
  private

  def verify_billing_routes(ref)
    verify_define_tiers(ref)
    ENV['APP_ORIGIN'] = 'https://app.example.test'
    portal_urls = []
    router, readonly = build_billing_routers(ref, portal_urls)
    verify_billing_reads(router, readonly, ref[:responses])
    verify_billing_writes(router, readonly, ref[:responses])
    assert_equal ref[:portalReturnUrls], portal_urls
  end

  def verify_define_tiers(ref)
    assert_equal ref[:emptyTiersErr], capture_err { Molecule::BillingRoutes.define_tiers([]) }[:message]
    dup_err = capture_err { Molecule::BillingRoutes.define_tiers([{ id: 'free' }, { id: 'free' }]) }[:message]
    assert_equal ref[:dupTiersErr], dup_err
    verify_tier_hierarchy(Molecule::BillingRoutes.define_tiers(ref[:tierDefs]), ref)
  end

  def verify_tier_hierarchy(tiers, ref)
    assert_equal ref[:unknownTierErr], capture_err { tiers.require_tier('nope') }[:message]
    checks = %w[pro_yr free missing].zip(%w[pro_mo pro_mo free]).map { |a, b| tiers.tier_at_least(a, b) }
    assert_equal ref[:tierAtLeastChecks], checks
  end
end

# Fixture builders and HTTP checks for BillingRoutes tests.
module BillingRoutesFixtures
  private

  def build_billing_routers(ref, portal_urls)
    tiers = Molecule::BillingRoutes.define_tiers(ref[:tierDefs])
    bond_billing_datastore(ref)
    provider = build_fake_billing_provider(portal_urls)
    readonly = Object.new
    readonly.define_singleton_method(:provider_name) { 'apple' }
    [Molecule::BillingRoutes.create_billing_routes(tiers:, provider:),
     Molecule::BillingRoutes.create_billing_routes(tiers:, provider: readonly)]
  end

  def bond_billing_datastore(ref)
    future = ref[:responses][:statusPro] ? (Time.now + 86_400).utc.iso8601(3) : nil
    past = (Time.now - 86_400).utc.iso8601(3)
    store = Object.new
    store.define_singleton_method(:find_by_id) do |_table, id|
      next { planKey: 'pro_mo', planExpiresAt: future } if id == 'u_pro'
      next { planKey: 'pro_mo', planExpiresAt: past } if id == 'u_exp'

      { planKey: nil }
    end
    Molecule::Bond.bond('datastore', store)
  end

  def build_fake_billing_provider(portal_urls)
    prov = Object.new
    attach_checkout_stub(prov)
    prov.define_singleton_method(:cancel_subscription) { |**params| params[:userId] == 'u_active' }
    prov.define_singleton_method(:create_portal_session) do |**params|
      ret = params[:returnUrl]
      portal_urls << ret
      { id: 'bps_1', url: "https://portal.test/?ret=#{URI.encode_uri_component(ret)}" }
    end
    prov
  end

  def attach_checkout_stub(prov)
    prov.define_singleton_method(:update_subscription) do |**params|
      uid = params[:userId]
      raise Molecule::Secrets::NotConfigured, 'STRIPE_SECRET_KEY is not set.' if uid == 'u_cfg'
      return { updated: true, subscription: { autoRenews: true } } if uid == 'u_inplace'

      { updated: false, checkoutUrl: "https://checkout.test/#{uid}/#{params[:newProductId]}" }
    end
  end

  def verify_billing_reads(router, readonly, expected)
    assert_equal expected[:tiers], rack_hit(router, 'GET', '/tiers')
    assert_equal expected[:tiersReadonly], rack_hit(readonly, 'GET', '/tiers')
    assert_equal expected[:statusUnauth], rack_hit(router, 'GET', '/status')
    assert_equal expected[:statusPro], rack_hit(router, 'GET', '/status', uid: 'u_pro')
    assert_equal expected[:statusExpired], rack_hit(router, 'GET', '/status', uid: 'u_exp')
  end

  def verify_billing_writes(router, readonly, expected)
    assert_equal expected[:checkoutUnauth], rack_hit(router, 'POST', '/checkout', body: { priceId: 'price_pro_mo' })
    assert_equal expected[:checkoutEmpty], rack_hit(router, 'POST', '/checkout', body: { priceId: '' }, uid: 'u1')
    assert_equal expected[:checkoutUnknown], rack_hit(router, 'POST', '/checkout',
                                                      body: { priceId: 'price_evil' }, uid: 'u1')
    assert_equal expected[:checkoutNew], rack_hit(router, 'POST', '/checkout',
                                                  body: { priceId: 'price_pro_mo' }, uid: 'u1')
    assert_equal expected[:checkoutInPlace], rack_hit(router, 'POST', '/checkout',
                                                      body: { priceId: 'price_pro_yr' }, uid: 'u_inplace')
    verify_billing_cancel_and_portal(router, readonly, expected)
  end

  def verify_billing_cancel_and_portal(router, readonly, expected)
    assert_equal expected[:checkoutConfigErr], rack_hit(router, 'POST', '/checkout',
                                                        body: { priceId: 'price_pro_mo' }, uid: 'u_cfg')
    assert_equal expected[:cancelOk], rack_hit(router, 'POST', '/cancel', body: {}, uid: 'u_active')
    assert_equal expected[:cancelNone], rack_hit(router, 'POST', '/cancel', body: {}, uid: 'u_free')
    assert_equal expected[:portalPath], rack_hit(router, 'POST', '/portal',
                                                 body: { returnPath: '/settings/billing' }, uid: 'u1')
    assert_equal expected[:portalSameOrigin], rack_hit(router, 'POST', '/portal',
                                                       body: { returnUrl: 'https://app.example.test/account' },
                                                       uid: 'u1')
    verify_billing_portal_guards(router, readonly, expected)
  end

  def verify_billing_portal_guards(router, readonly, expected)
    assert_equal expected[:portalEvil], rack_hit(router, 'POST', '/portal',
                                                 body: { returnUrl: 'https://evil.test/phish' }, uid: 'u1')
    assert_equal expected[:portalDoubleSlash], rack_hit(router, 'POST', '/portal',
                                                        body: { returnPath: '//evil.test' }, uid: 'u1')
    assert_equal expected[:portalUnsupported], rack_hit(readonly, 'POST', '/portal', body: {}, uid: 'u1')
  end

  def rack_hit(router, method, path, body: nil, uid: nil)
    env = { 'REQUEST_METHOD' => method, 'PATH_INFO' => path }
    env['rack.input'] = StringIO.new(JSON.generate(body)) unless body.nil?
    env['molecule.session'] = { userId: uid } if uid
    status, _headers, chunks = router.call(env)
    { status:, body: JSON.parse(chunks.join, symbolize_names: true) }
  end
end

class PaymentsVendorsTest < Minitest::Test
  include PaymentTestSupport
  include AppleChecks
  include GoogleChecks
  include PayPalChecks
  include RevenueCatChecks
  include StripeChecks
  include StripeAdapterChecks
  include BillingRoutesChecks
  include BillingRoutesFixtures

  raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                      File.join(__dir__, 'reference/payments_vendors.mjs'), unsetenv_others: true)
  raise error unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    @before_env = ENV.to_h
    silent = Object.new
    %i[trace debug info warn error].each { |lvl| silent.define_singleton_method(lvl) { |*_args| nil } }
    Molecule::Bond.bond(:logger, silent)
  end

  def teardown
    ENV.replace(@before_env)
    Molecule::Bond.reset
  end

  def test_payments_apple = verify_apple(REF.fetch(:apple))
  def test_payments_google = verify_google(REF.fetch(:google))
  def test_payments_paypal = verify_paypal(REF.fetch(:paypal))
  def test_payments_revenuecat = verify_revenuecat(REF.fetch(:revenuecat))
  def test_payments_stripe = verify_stripe(REF.fetch(:stripe))
  def test_billing_routes = verify_billing_routes(REF.fetch(:billingRoutes))

  private

  def queue_http(bodies) = queue_replies(bodies.map { |body| { status: 200, body: } })

  def queue_replies(replies)
    queue = replies.dup
    http = PaymentTestSupport::FakeHttp.new(->(*_args) { queue.shift || { status: 200, body: {} } })
    Molecule::HTTP.client = http
    http
  end

  def bond_payment_records(map)
    records = Object.new
    records.define_singleton_method(:find_by_user_id) { |uid, _provider| map[uid] }
    Molecule::Bond.bond('paymentRecords', records)
  end
end
