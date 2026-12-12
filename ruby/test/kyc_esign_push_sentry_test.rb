# frozen_string_literal: true

require 'base64'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'openssl'
require 'uri'
require_relative '../lib/molecule/providers/kyc/stripe_identity'
require_relative '../lib/molecule/providers/esign/hellosign'
require_relative '../lib/molecule/providers/push/fcm'
require_relative '../lib/molecule/providers/push/web_push'
require_relative '../lib/molecule/providers/error_tracking/sentry'

# Shared HTTP mock and normalization helpers for KYC, E-sign, Push, and Sentry tests.
module VendorTestSupport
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

  ERR_FIELDS = { errorKey: :error_key, statusCode: :status_code,
                 fcmErrorCode: :fcm_error_code, body: :body }.freeze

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

  def queue_replies(replies)
    queue = replies.dup
    http = FakeHttp.new(->(*_args) { queue.shift || { status: 200, body: {} } })
    Molecule::HTTP.client = http
    http
  end
end

# Assertions comparing Ruby StripeIdentity KYC provider against @molecule/api-kyc-stripe-identity.
module KycChecks
  private

  def verify_kyc(ref)
    verify_kyc_missing_secrets(ref)
    prov = Molecule::Providers::Kyc::StripeIdentity.new(
      secretKey: 'sk_kyc_secret_leak_check', webhookSecret: 'whsec_kyc_1',
      apiBaseUrl: 'https://stripe-id.example.test', apiVersion: '2024-06-20'
    )
    verify_kyc_rest(prov, ref)
    verify_kyc_webhooks(prov, ref)
  end

  def verify_kyc_missing_secrets(ref)
    ENV.delete('STRIPE_SECRET_KEY')
    ENV.delete('STRIPE_IDENTITY_WEBHOOK_SECRET')
    uncfg = Molecule::Providers::Kyc::StripeIdentity.new(apiBaseUrl: 'https://stripe-id.example.test')
    assert_equal(ref[:missingKeyErr], capture_err { uncfg.create_verification_session(userId: 'u1', type: 'document') })
    assert_equal(ref[:missingWhErr], capture_err { uncfg.process_webhook({ 'stripe-signature' => 't=1,v1=aa' }, '{}') })
  end

  def verify_kyc_rest(prov, ref)
    http = queue_replies([
                           { body: { id: 'vs_1', url: 'https://verify.stripe.test/vs_1', expires_at: 1_800_000_000 } },
                           { body: { id: 'vs_1', status: 'requires_action', type: 'document',
                                     last_error: { code: 'doc_expired', reason: 'Expired ID' } } },
                           { body: { id: 'vs_1', status: 'canceled', type: 'document' } },
                           { status: 404, body: { error: { code: 'resource_missing',
                                                           message: 'secret sk_kyc_secret_leak_check' } } }
                         ])
    verify_kyc_create(prov, ref, http)
    verify_kyc_status_and_cancel(prov, ref)
  end

  def verify_kyc_create(prov, ref, http)
    created = prov.create_verification_session(userId: 'user_42', type: 'document',
                                               returnUrl: 'https://app.test/kyc/done', metadata: { plan: 'pro' })
    assert_equal ref[:created], norm(created)
    call = http.calls.first
    assert_equal [ref[:kycCalls].first[:url], ref[:kycCalls].first[:body]], [call[:url], call[:body]]
  end

  def verify_kyc_status_and_cancel(prov, ref)
    assert_equal ref[:status], norm(prov.get_verification_status('vs_1'))
    assert_equal ref[:canceled], norm(prov.cancel_verification_session('vs_1'))
    assert_equal(ref[:sanitizedErr], capture_err { prov.get_verification_status('vs_missing') })
  end

  def verify_kyc_webhooks(prov, ref)
    now = ref[:nowMs]
    assert_equal ref[:whVerified], norm(prov.process_webhook({ 'Stripe-Signature' => ref[:whVerifiedSig] },
                                                             ref[:whVerifiedBody], now:))
    assert_equal ref[:whReqInput], norm(prov.process_webhook({ 'stripe-signature' => ref[:whReqInputSig] },
                                                             ref[:whReqInputBody], now:))
    verify_kyc_webhook_errors(prov, ref, now)
  end

  def verify_kyc_webhook_errors(prov, ref, now)
    actual = kyc_error_cases(ref, now).map do |hdrs, body|
      capture_err { prov.process_webhook(hdrs, body, now:) }[:message]
    end
    assert_equal ref[:whErrors], actual
  end

  def kyc_error_cases(ref, now)
    sig = 'stripe-signature'
    [[{}, ref[:whVerifiedBody]], [{ sig => 'garbage' }, ref[:whVerifiedBody]],
     [{ sig => ref[:whExpiredSig] }, ref[:whVerifiedBody]],
     [{ sig => "t=#{now / 1000},v1=#{'a' * 64}" }, ref[:whVerifiedBody]],
     [{ sig => ref[:whBadJsonSig] }, '{bad'], [{ sig => ref[:whUnsupportedSig] }, ref[:whUnsupportedBody]],
     [{ sig => ref[:whMissingIdSig] }, ref[:whMissingIdBody]]]
  end
end

# Assertions comparing Ruby HelloSign provider against @molecule/api-esign-hellosign.
module EsignChecks
  private

  def verify_esign(ref)
    client = Molecule::Providers::Esign::HelloSign.new
    ENV.delete('HELLOSIGN_API_KEY')
    assert_equal(ref[:missingKeyErr], capture_err { client.get_signature_request('sr_1') })
    ENV['HELLOSIGN_API_KEY'] = 'hs_secret_key_99'
    verify_esign_requests(client, ref)
    verify_esign_webhooks(client, ref)
  end

  def verify_esign_requests(client, ref)
    http = queue_replies([{ body: ref[:rawPending] }, { body: ref[:rawPending] }, { body: ref[:rawPending] },
                          { body: ref[:rawSigned] }, { body: '' }, { body: Base64.strict_decode64(ref[:pdfB64]) },
                          { status: 500, body: 'upstream echo hs_secret_key_99 leaked' }])
    verify_esign_creates(client, ref, http)
    verify_esign_get_cancel_download(client, ref)
  end

  def verify_esign_creates(client, ref, http)
    alice = { name: 'Alice', email: 'alice@test.com' }
    created = run_esign_creates(client, alice)
    assert_equal [ref[:createBuf], ref[:createUrl], ref[:createTpl]], norm(created)
    assert_equal(ref[:hsCalls][1, 2].map { |c| c[:body] }, http.calls[1, 2].map { |c| c[:body] })
  end

  def run_esign_creates(client, alice)
    [client.create_signature_request(title: 'NDA', message: 'Please sign', ccs: ['legal@test.com'],
                                     signers: [alice.merge(role: 'Client')], document: '%PDF-raw'.b),
     client.create_signature_request(title: 'MSA', signers: [alice], document: { url: 'https://files.test/msa.pdf' }),
     client.create_signature_request(title: 'Offer', signers: [alice],
                                     document: { templateId: 'tpl_1', prefill: { salary: 150_000 } })]
  end

  def verify_esign_get_cancel_download(client, ref)
    assert_equal ref[:fetched], norm(client.get_signature_request('sr_100'))
    assert_nil client.cancel_signature_request('sr_100')
    assert_equal ref[:pdfResultB64], Base64.strict_encode64(client.get_signed_document('sr_100'))
    assert_equal ref[:redactedErr], capture_err { client.get_signature_request('sr_leak') }[:message]
  end

  def verify_esign_webhooks(client, ref)
    assert_equal ref[:whWrapped], norm(client.process_webhook({}, { json: JSON.generate(ref[:whEventObj]) }))
    bad = { event: { event_time: '1', event_type: 'signature_request_signed', event_hash: '0' * 64 } }
    assert_equal ref[:whBadHashErr], capture_err { client.process_webhook({}, bad) }[:message]
  end
end

# Assertions comparing Ruby FCM provider against @molecule/api-push-notifications-fcm.
module FcmChecks
  private

  def verify_fcm(ref)
    verify_fcm_helpers(ref)
    prov = build_fcm_provider(ref)
    http = queue_fcm_replies
    verify_fcm_delivery(prov, ref, http)
  end

  def verify_fcm_helpers(ref)
    %w[FCM_SERVICE_ACCOUNT_JSON FCM_PROJECT_ID FCM_CLIENT_EMAIL FCM_PRIVATE_KEY].each { |key| ENV.delete(key) }
    err = capture_err { Molecule::Providers::Push::Fcm.new.send('tok', { title: 'Hi' }) }
    assert_equal ref[:uncfgErr], err[:message]
    msg = Molecule::Providers::Push::FcmMessage
    creds = { clientEmail: 'fcm@test.iam.gserviceaccount.com', privateKey: ref[:privateKey],
              tokenUri: 'https://oauth2.test/token' }
    assert_equal ref[:jwt], msg.build_service_account_jwt(creds, now_sec: ref[:fixedNow])
    verify_fcm_messages(msg, ref)
  end

  def verify_fcm_messages(msg, ref)
    normal = msg.build_fcm_message('dev_tok_1',
                                   { title: 'Hello', options: { body: 'World', image: 'https://img.test/a.png',
                                                                tag: 'chat', icon: 'ic', badge: '5',
                                                                data: { count: 2, label: 'ok' } } },
                                   { ttl: 120, urgency: 'high', topic: 'room_1' }, now_sec: ref[:fixedNow])
    silent = msg.build_fcm_message('dev_tok_2', { title: 'Ignored', options: { silent: true, data: { sync: true } } },
                                   { ttl: 30 }, now_sec: ref[:fixedNow])
    assert_equal ref[:msgNormal], norm(normal)
    assert_equal ref[:msgSilent], norm(silent)
  end

  def build_fcm_provider(ref)
    Molecule::Providers::Push::Fcm.new(projectId: 'proj-1', clientEmail: 'fcm@test.iam.gserviceaccount.com',
                                       privateKey: ref[:privateKey], tokenUri: 'https://oauth2.test/token',
                                       endpointBaseUrl: 'https://fcm.example.test')
  end

  def queue_fcm_replies
    json_hdr = { 'content-type' => 'application/json' }
    unreg = { error: { code: 404, message: 'Requested entity was not found.', status: 'NOT_FOUND',
                       details: [{ errorCode: 'UNREGISTERED' }] } }
    queue_replies([{ body: { access_token: 'fcm_at_1', expires_in: 3600 } },
                   { body: { name: 'projects/proj-1/messages/m1' }, headers: json_hdr },
                   { status: 404, body: unreg }, { status: 401, body: { error: { message: 'Auth expired' } } },
                   { body: { access_token: 'fcm_at_2', expires_in: 3600 } },
                   { body: { name: 'projects/proj-1/messages/m2' }, headers: json_hdr }])
  end

  def verify_fcm_delivery(prov, ref, http)
    shaped = prov.send_many(%w[tok_ok tok_dead], { title: 'Ping' }).map { |row| shape_many_row(row) }
    assert_equal ref[:sendMany], norm(shaped)
    assert_equal(ref[:err401], capture_err { prov.send('tok_auth', { title: 'Ping' }) })
    verify_fcm_refresh_and_urls(prov, ref, http)
  end

  def verify_fcm_refresh_and_urls(prov, ref, http)
    assert_equal ref[:afterRefresh], norm(prov.send('tok_ok2', { title: 'Ping' }))
    assert_equal(ref[:fcmCalls].map { |call| call[:url] }, http.calls.map { |call| call[:url] })
  end

  def shape_many_row(row)
    { token: row[:token], result: row[:result], error: row[:error] && shape_err(row[:error]) }
  end
end

# Assertions comparing Ruby Web Push provider against @molecule/api-push-notifications-web-push.
module WebPushChecks
  private

  def verify_web_push(ref)
    %w[VAPID_EMAIL VAPID_PUBLIC_KEY VAPID_PRIVATE_KEY].each { |key| ENV.delete(key) }
    push = Molecule::Providers::Push::WebPush.new
    assert_equal ref[:uncfgErr], capture_err { push.send(ref[:subscription], { title: 'Hi' }) }[:message]
    verify_web_push_keys_and_send(push, ref)
    verify_web_push_crypto_interop(ref)
  end

  def verify_web_push_keys_and_send(push, ref)
    crypto = Molecule::Providers::Push::WebPushCrypto
    gen = push.generate_vapid_keys
    sizes = [crypto.b64url_decode(gen[:publicKey]).bytesize, crypto.b64url_decode(gen[:privateKey]).bytesize]
    assert_equal [65, 32], sizes
    push.configure(email: 'ops@example.test', **ref[:vapidKeys])
    assert_equal ref[:pubKey], push.public_key
    verify_web_push_delivery(push, ref)
  end

  def verify_web_push_delivery(push, ref)
    http = queue_replies([{ status: 201, headers: { 'location' => 'https://push.example.test/msg/1' }, body: '' },
                          { status: 410, headers: {}, body: 'Gone' }])
    sent = push.send(ref[:subscription], { title: 'Alert', options: { body: 'Hello' } },
                     { ttl: 300, urgency: 'high', topic: 'alerts_1' })
    assert_equal ref[:sentOk], norm(sent)
    verify_web_push_many_and_headers(push, ref, http)
  end

  def verify_web_push_many_and_headers(push, ref, http)
    many = push.send_many([ref[:subscription]], { title: 'GoneTest' })
    assert_equal ref[:manyErrorStatus], many.first[:error].status_code
    verify_web_push_headers_and_validation(push, ref, http.calls.first[:headers])
  end

  def verify_web_push_headers_and_validation(push, ref, hdrs)
    expected = [ref[:wpFirstHeaders][:TTL].to_s, ref[:wpFirstHeaders][:Urgency],
                ref[:wpFirstHeaders][:Topic], 'aes128gcm']
    assert_equal expected, hdrs.values_at('TTL', 'Urgency', 'Topic', 'Content-Encoding')
    assert hdrs['Authorization'].start_with?('vapid t=')
    verify_web_push_validation_errors(push, ref)
  end

  def verify_web_push_validation_errors(push, ref)
    bad_opts = [{ ttl: -1 }, { urgency: 'urgent' }, { topic: 'bad topic!' }, { topic: 'a' * 33 }]
    actual = bad_opts.map { |opt| capture_err { push.send(ref[:subscription], { title: 'X' }, opt) }[:message] }
    assert_equal ref[:validationErrors], actual
  end

  def verify_web_push_crypto_interop(ref)
    crypto = Molecule::Providers::Push::WebPushCrypto
    ua_key = load_test_ua_key(crypto, ref[:subKeys])
    node_plain = crypto.decrypt_aes128gcm(ua_key, ref[:subAuth], Base64.strict_decode64(ref[:wpFirstBodyB64]))
    assert_equal JSON.generate(title: 'Alert', options: { body: 'Hello' }), node_plain
    ruby_ct = crypto.encrypt_aes128gcm(ref[:subKeys][:publicKey], ref[:subAuth], node_plain)
    assert_equal node_plain, crypto.decrypt_aes128gcm(ua_key, ref[:subAuth], ruby_ct)
  end

  def load_test_ua_key(crypto, keys)
    crypto.load_private_key(crypto.b64url_decode(keys[:privateKey]), crypto.b64url_decode(keys[:publicKey]))
  end
end

# Assertions comparing Ruby Sentry provider against @molecule/api-error-tracking-sentry.
module SentryChecks
  private

  def verify_sentry(ref)
    verify_sentry_noop(ref)
    http = queue_replies([{ body: '{}' }, { body: '{}' }])
    sentry = setup_sentry_provider
    verify_sentry_captures(sentry, ref, http)
    verify_sentry_breadcrumbs_and_scope(sentry, http)
  end

  def verify_sentry_noop(ref)
    %w[SENTRY_DSN SENTRY_ENVIRONMENT SENTRY_TRACES_SAMPLE_RATE].each { |key| ENV.delete(key) }
    noop = Molecule::Providers::ErrorTracking::Sentry.new
    assert_nil noop.capture_exception(RuntimeError.new('ignored'))
    assert_nil noop.capture_message('ignored')
    assert_equal [nil, nil, ref[:noopFlush]], [ref[:noopExc], ref[:noopMsg], noop.flush(500)]
  end

  def setup_sentry_provider
    ENV['SENTRY_DSN'] = 'http://pubKey123@127.0.0.1:9999/42'
    ENV['SENTRY_ENVIRONMENT'] = 'staging'
    ENV['SENTRY_TRACES_SAMPLE_RATE'] = '0.25'
    Molecule::Providers::ErrorTracking::Sentry.new
  end

  def verify_sentry_captures(sentry, ref, http)
    sentry.set_user(id: 'u_7', email: 'u7@test.com', username: 'u7', ipAddress: '10.0.0.1')
    msg_id = sentry.capture_message('disk almost full', 'warning',
                                    { tags: { service: 'worker' }, extra: { pct: 95 },
                                      request: { method: 'POST', url: '/jobs' } })
    exc_ctx = { tags: { component: 'pool' }, user: { id: 'u_override', ipAddress: '10.0.0.2' } }
    exc_id = sentry.capture_exception(RuntimeError.new('db crashed'), exc_ctx)
    assert_equal [ref[:msgIdLen], ref[:excIdLen], ref[:flushed]], [msg_id.length, exc_id.length, sentry.flush(3000)]
    assert_equal(ref[:events], http.calls.map { |call| project_sentry_call(call) })
  end

  def project_sentry_call(call)
    ev = JSON.parse(call[:body].split("\n")[2], symbolize_names: true)
    path = URI.parse(call[:url]).path
    { path:, level: ev[:level], environment: ev[:environment], message: ev[:message],
      tags: ev[:tags], user: ev[:user], extra: ev[:extra],
      exceptionType: ev.dig(:exception, :values, 0, :type),
      exceptionValue: ev.dig(:exception, :values, 0, :value) }.compact
  end

  def verify_sentry_breadcrumbs_and_scope(sentry, http)
    sentry.add_breadcrumb(category: 'http', message: 'GET /health')
    sentry.with_scope do |scope|
      scope.tags[:isolated] = 'yes'
      sentry.capture_message('scoped')
    end
    ev = JSON.parse(http.calls.last[:body].split("\n")[2], symbolize_names: true)
    assert_equal 'yes', ev.dig(:tags, :isolated)
    assert_equal 'GET /health', ev.dig(:breadcrumbs, :values, 0, :message)
  end
end

class KycEsignPushSentryTest < Minitest::Test
  include VendorTestSupport
  include KycChecks
  include EsignChecks
  include FcmChecks
  include WebPushChecks
  include SentryChecks

  raw, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                      File.join(__dir__, 'reference/kyc_esign_push_sentry.mjs'), unsetenv_others: true)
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

  def test_kyc_stripe_identity = verify_kyc(REF.fetch(:kyc))
  def test_esign_hellosign = verify_esign(REF.fetch(:esign))
  def test_push_notifications_fcm = verify_fcm(REF.fetch(:fcm))
  def test_push_notifications_web_push = verify_web_push(REF.fetch(:webPush))
  def test_error_tracking_sentry = verify_sentry(REF.fetch(:sentry))
end
