# frozen_string_literal: true

require 'json'
require 'jwt'
require 'minitest/autorun'
require 'open3'
require 'openssl'
require 'uri'
require_relative '../lib/molecule/providers/oauth/apple'
require_relative '../lib/molecule/providers/oauth/google'
require_relative '../lib/molecule/providers/oauth/microsoft'
require_relative '../lib/molecule/providers/oauth/client_generic'

# Shared HTTP mock and outcome-capture helpers for extra OAuth parity tests.
module OAuthExtraHarness
  def setup
    Molecule::HTTP.client = self
    @calls = []
    @queue = []
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, **options) = respond_http('get', url, nil, options)
  def post(url, body = nil, **options) = respond_http('post', url, body, options)

  def request(url, **options)
    @calls << { url:, method: options[:method], headers: options[:headers],
                body: options[:body], redirect: options[:redirect] }
    reply = @queue.shift || {}
    raise TypeError, reply[:throwError] if reply[:throwError]

    build_fetch_response(reply)
  end

  private

  def build_fetch_response(reply)
    status = reply[:status] || 200
    response = { status:, headers: reply[:headers] || {}, data: reply[:body].to_s }
    return response if status.between?(200, 299)

    raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response:)
  end

  def respond_http(method, url, body, options)
    @calls << (body.nil? ? [method, url, options] : [method, url, body, options])
    item = @queue.shift
    raise item[:throwError] if item.is_a?(Hash) && item[:throwError]

    if item.is_a?(Hash) && item[:httpError]
      raise Molecule::HTTP::Error.new(item[:message] || 'provider error', request: {}, response: item[:httpError])
    end

    { data: item }
  end

  def json_norm(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def capture_outcome
    { ok: true, value: yield }
  rescue StandardError => e
    out = { ok: false, error: e.message }
    out[:status] = e.status if e.respond_to?(:status) && e.status.is_a?(Numeric)
    out
  end

  def assert_outcome(expected, actual)
    assert_equal expected.except(:name), json_norm(actual)
  end

  def assert_captured(expected, &)
    assert_outcome(expected, capture_outcome(&))
  end
end

# Verification helpers for Sign in with Apple URL and client-secret parity.
module AppleUrlAndSecretChecks
  CB = 'https://app.example/cb'

  private

  def build_apple(env, now_sec)
    jwks = Molecule::Providers::OAuth::AppleJwks.new(now: -> { now_sec * 1000 })
    Molecule::Providers::OAuth::Apple.new(env:, jwks:, now: -> { now_sec })
  end

  def check_apple_urls(ref, provider)
    unconfigured = build_apple({}, ref[:nowSec])
    assert_captured(ref.dig(:unconfigured, :authUrl)) do
      unconfigured.get_authorization_url(state: 'st', redirect_uri: CB)
    end
    assert_nil unconfigured.get_authorize_url(state: 'st', redirect_uri: CB)
    check_apple_auth_urls(ref[:urls], provider)
    check_apple_authorize_urls(ref[:urls], provider)
  end

  def check_apple_auth_urls(urls, provider)
    assert_equal urls[:defaultScope], provider.get_authorization_url(state: 'st +1', redirect_uri: CB)
    assert_equal urls[:noNameEmail],
                 provider.get_authorization_url(state: 'st', redirect_uri: CB, scope: 'openid', nonce: 'n-1')
    assert_equal urls[:customMode],
                 provider.get_authorization_url(state: 'st', redirect_uri: CB, response_mode: 'fragment')
    assert_captured(urls[:blankState]) { provider.get_authorization_url(state: '  ', redirect_uri: CB) }
    assert_captured(urls[:missingRedirect]) { provider.get_authorization_url(state: 'st', redirect_uri: '') }
  end

  def check_apple_authorize_urls(urls, provider)
    with_pkce = provider.get_authorize_url(state: 'st', redirect_uri: CB,
                                           code_challenge: 'ignored', code_challenge_method: 'S256')
    assert_equal urls[:authorizeWithPkce], with_pkce
    assert_equal urls[:authorizeOriginFallback], provider.get_authorize_url(state: 'st')
    assert_captured(urls[:authorizeBlankState]) { provider.get_authorize_url(state: '  ') }
  end

  def check_apple_secrets(ref, provider, ec_pub)
    env = ref[:env]
    escaped_key = env[:OAUTH_APPLE_PRIVATE_KEY].gsub("\n", '\\n')
    jwt = provider.create_apple_client_secret(
      team_id: env[:OAUTH_APPLE_TEAM_ID], client_id: env[:OAUTH_APPLE_CLIENT_ID],
      key_id: env[:OAUTH_APPLE_KEY_ID], private_key: escaped_key, lifetime_seconds: 600
    )
    assert_equal ref.dig(:secretChecks, :decoded), decode_es256(jwt, ec_pub)
    check_apple_secret_errors(ref[:secretChecks], provider, env[:OAUTH_APPLE_PRIVATE_KEY])
  end

  def check_apple_secret_errors(checks, provider, priv_key)
    base = { team_id: 't', client_id: 'c', key_id: 'k', private_key: priv_key }
    assert_captured(checks[:missingInput]) { provider.create_apple_client_secret(**base, team_id: '') }
    assert_captured(checks[:badLifetimeZero]) { provider.create_apple_client_secret(**base, lifetime_seconds: 0) }
    assert_captured(checks[:badLifetimeHigh]) do
      provider.create_apple_client_secret(**base, lifetime_seconds: 15_777_001)
    end
    assert_captured(checks[:badKey]) { provider.create_apple_client_secret(**base, private_key: 'not-a-key') }
  end
end

# Verification helpers for Sign in with Apple ID tokens and token-endpoint flows.
module AppleOAuthChecks
  include AppleUrlAndSecretChecks

  APPLE_OPS = {
    'exchangeCodeForTokens' => :exchange_code_for_tokens,
    'refreshAccessToken' => :refresh_access_token,
    'verify' => :verify
  }.freeze

  private

  def check_apple(ref)
    env = ref[:env].transform_keys(&:to_s)
    ec_pub = OpenSSL::PKey.read(ref.dig(:keys, :ecPubPem))
    provider = build_apple(env, ref[:nowSec])
    assert_equal 'apple', provider.server_name
    assert_equal ref.dig(:keys, :jwk1Pem), provider.jwk_to_pem(ref.dig(:keys, :jwk1))
    check_apple_urls(ref, provider)
    check_apple_secrets(ref, provider, ec_pub)
    check_apple_id_tokens(ref, env)
    check_apple_ops(ref, env, ec_pub)
  end

  def check_apple_id_tokens(ref, env)
    ref[:verifyIdCases].each { |row| check_apple_id_row(ref, env, row) }
  end

  def check_apple_id_row(ref, env, row)
    reset_http(row[:jwksReplies])
    scoped_env = row[:dropClientId] ? env.except('OAUTH_APPLE_CLIENT_ID') : env
    actual = capture_outcome { build_apple(scoped_env, ref[:nowSec]).verify_id_token(row[:token]) }
    assert_equal row[:calls], json_norm(@calls), row[:name]
    assert_outcome row[:outcome], actual
  end

  def check_apple_ops(ref, env, ec_pub)
    ref[:tokenOps].each { |row| check_apple_op_row(ref, env, ec_pub, row) }
  end

  def check_apple_op_row(ref, env, ec_pub, row)
    reset_http(row[:replies])
    provider = build_apple(env, ref[:nowSec])
    actual = capture_outcome { provider.public_send(APPLE_OPS.fetch(row[:op]), *row[:args]) }
    assert_equal row[:calls], @calls.map { |call| normalize_apple_call(call, ec_pub) }, row[:op]
    assert_outcome row[:outcome], actual
  end

  def reset_http(replies)
    @calls = []
    @queue = replies.dup
  end

  def normalize_apple_call(call, ec_pub)
    return json_norm({ method: call[0], url: call[1], opts: call[2] }) unless call[0] == 'post'

    params = URI.decode_www_form(call[2]).to_h
    cs = params.delete('client_secret')
    decoded = cs ? decode_es256(cs, ec_pub) : nil
    json_norm({ method: 'post', url: call[1], params:, clientSecretDecoded: decoded, opts: call[3] })
  end

  def decode_es256(token, ec_pub)
    payload, header = JWT.decode(token, ec_pub, true, algorithms: ['ES256'], verify_expiration: false)
    json_norm({ header:, payload: })
  end
end

# Verification helpers for Google OAuth parity cases.
module GoogleOAuthChecks
  private

  def check_google(ref)
    env = ref[:env].transform_keys(&:to_s)
    proof = { state: ref.dig(:proof, :state), redirect_uri: ref.dig(:proof, :redirectUri),
              code_challenge: ref.dig(:proof, :codeChallenge) }
    check_google_urls(ref[:urls], env, proof)
    provider = Molecule::Providers::OAuth::Google.new(env:)
    assert_equal 'google', provider.server_name
    ref[:tests].each { |row| check_google_case(provider, row) }
  end

  def check_google_urls(expected, env, proof)
    assert_nil Molecule::Providers::OAuth::Google.new(env: {}).get_authorize_url(**proof)
    provider = Molecule::Providers::OAuth::Google.new(env:)
    inputs = [proof, { state: 'abc' }, proof.merge(code_challenge_method: 'plain'), { state: '  ' }]
    inputs.each_with_index do |params, idx|
      assert_captured(expected[idx + 1]) { provider.get_authorize_url(**params) }
    end
    check_google_override_urls(expected, env, proof)
  end

  def check_google_override_urls(expected, env, proof)
    good_env = env.merge('OAUTH_GOOGLE_AUTHORIZE_URL' => 'https://proxy.example/auth?extra=1')
    bad_env = env.merge('OAUTH_GOOGLE_AUTHORIZE_URL' => 'https://user:pass@proxy.example/auth')
    assert_captured(expected[5]) { Molecule::Providers::OAuth::Google.new(env: good_env).get_authorize_url(**proof) }
    assert_captured(expected[6]) { Molecule::Providers::OAuth::Google.new(env: bad_env).get_authorize_url(**proof) }
  end

  def check_google_case(provider, row)
    @calls = []
    @queue = row[:answers].dup
    actual = capture_outcome { provider.verify(*row[:args]) }
    assert_equal row[:calls], json_norm(@calls), row[:args].first
    assert_outcome row[:outcome], actual
  end
end

# Verification helpers for Microsoft OAuth and OIDC parity cases.
module MicrosoftOAuthChecks
  MS_OPS = {
    'exchangeCodeForTokens' => :exchange_code_for_tokens,
    'refreshAccessToken' => :refresh_access_token,
    'getUserInfo' => :get_user_info,
    'verify' => :verify
  }.freeze

  private

  def check_microsoft(ref)
    env = ref[:env].transform_keys(&:to_s)
    jwks = Molecule::Providers::OAuth::MicrosoftJwks.new(now_ms: -> { ref[:nowSec] * 1000 })
    check_ms_issuers(ref, jwks)
    check_ms_urls(ref[:urls], env, ref[:tenantGuid], jwks)
    check_ms_sigs(ref, jwks)
    ref[:idCases].each { |row| check_ms_id_case(jwks, ref[:nowSec], row) }
    check_ms_flows(ref, env)
  end

  def check_ms_issuers(ref, jwks)
    guid = ref[:tenantGuid]
    personal = Molecule::Providers::OAuth::MicrosoftClaimChecks::PERSONAL_TENANT
    cases = { single: [guid], commonValid: ['common', guid], commonInvalid: %w[common not-a-guid],
              orgsWork: ['organizations', guid], orgsPersonal: ['organizations', personal],
              consumersPersonal: ['consumers', personal], consumersWork: ['consumers', guid] }
    cases.each { |key, args| assert_equal ref.dig(:issuers, key), jwks.allowed_issuers(*args) }
  end

  def check_ms_urls(urls, env, guid, jwks)
    assert_nil Molecule::Providers::OAuth::Microsoft.new(env: {}, jwks:).get_authorize_url(state: 'st')
    provider = Molecule::Providers::OAuth::Microsoft.new(env:, jwks:)
    assert_equal 'microsoft', provider.server_name
    assert_equal urls[:jwksUrl], provider.jwks_url_for(guid)
    check_ms_authorize_variants(urls, provider)
    check_ms_custom_urls(urls, env, guid, provider)
  end

  def check_ms_authorize_variants(urls, provider)
    assert_equal urls[:authorizeDefault],
                 provider.get_authorize_url(state: 'st +1', redirect_uri: 'https://app.example/cb',
                                            code_challenge: 'chal/1')
    assert_equal urls[:authorizePlain],
                 provider.get_authorize_url(state: 'st', code_challenge: 'chal', code_challenge_method: 'plain')
    assert_captured(urls[:authorizeBlank]) { provider.get_authorize_url(state: '  ') }
  end

  def check_ms_custom_urls(urls, env, guid, provider)
    cb = 'https://app.example/cb'
    custom = Molecule::Providers::OAuth::Microsoft.new(env:, tenantId: guid, clientId: 'custom-id',
                                                       defaultScope: 'openid User.Read')
    assert_equal urls[:authorizationCustom], custom.get_authorization_url(state: 's1', redirect_uri: cb)
    assert_equal urls[:authorizationOverrideScope],
                 provider.get_authorization_url(state: 's2', redirect_uri: cb, scope: 'openid email')
  end

  def check_ms_sigs(ref, jwks)
    hdr, body, sig = ref[:idCases].first[:token].split('.')
    input = "#{hdr}.#{body}"
    jwk = ref[:msJwk1]
    assert_equal ref.dig(:sigChecks, :valid), jwks.verify_rs256_signature?(jwk, input, sig)
    assert_equal ref.dig(:sigChecks, :badKeyType), jwks.verify_rs256_signature?(jwk.merge(kty: 'EC'), input, sig)
    check_ms_bad_sigs(ref, jwks, jwk, input)
  end

  def check_ms_bad_sigs(ref, jwks, jwk, input)
    bad_sig = ref[:idCases].find { |item| item[:name] == 'badSig' }[:token].split('.')[2]
    assert_equal ref.dig(:sigChecks, :badSig), jwks.verify_rs256_signature?(jwk, input, bad_sig)
    assert_captured(ref.dig(:sigChecks, :invalidSeg)) { jwks.verify_rs256_signature?(jwk, 'a.b', 'bad+seg!') }
  end

  def check_ms_id_case(jwks, now_sec, row)
    jwks.clear_jwks_cache
    @calls = []
    @queue = row[:replies].dup
    actual = capture_outcome do
      jwks.verify_microsoft_id_token(row[:token], tenant_id: row.dig(:cfg, :tenantId),
                                                  audience: row.dig(:cfg, :audience), now: -> { now_sec })
    end
    assert_equal row[:calls], json_norm(@calls), row[:name]
    assert_outcome row[:outcome], actual
  end

  def check_ms_flows(ref, env)
    provider = Molecule::Providers::OAuth::Microsoft.new(env:)
    ref[:flowCases].each do |row|
      @calls = []
      @queue = row[:replies].dup
      actual = capture_outcome { provider.public_send(MS_OPS.fetch(row[:op]), *row[:args]) }
      assert_equal row[:calls], json_norm(@calls), row[:op]
      assert_outcome row[:outcome], actual
    end
  end
end

# Verification helpers for generic OAuth 2.0 client parity cases.
module ClientGenericChecks
  CLIENT_OPS = {
    'getToken' => :get_token, 'refreshToken' => :refresh_token,
    'request' => :request, 'revokeToken' => :revoke_token
  }.freeze

  private

  def check_client_generic(ref)
    check_client_config_errors(ref[:configErrors])
    body_prov = Molecule::Providers::OAuth::ClientGeneric.new(now_ms: -> { ref[:nowMs] },
                                                              timeout: 2500, userAgent: 'custom-agent/2.0')
    hdr_prov = Molecule::Providers::OAuth::ClientGeneric.new(now_ms: -> { ref[:nowMs] }, timeout: 2500,
                                                             userAgent: 'custom-agent/2.0', clientAuthMethod: 'header')
    check_client_urls(ref[:authUrls], ref[:oauthConfig], body_prov)
    ref[:cases].each { |row| check_client_case(row[:mode] == 'header' ? hdr_prov : body_prov, row) }
  end

  def check_client_config_errors(errors)
    klass = Molecule::Providers::OAuth::ClientGeneric
    assert_captured(errors[:zeroTimeout]) { klass.new(timeout: 0) }
    assert_captured(errors[:negTimeout]) { klass.new(timeout: -5) }
    assert_captured(errors[:badAuth]) { klass.new(clientAuthMethod: 'query') }
  end

  def check_client_urls(urls, cfg, prov)
    opts = { state: 'st 1', codeChallenge: 'ch/1', additionalParams: { access_type: 'offline' } }
    assert_equal urls[:basic], prov.get_authorization_url(cfg, opts)
    delim_opts = { codeChallenge: 'ch', codeChallengeMethod: 'plain' }
    assert_equal urls[:customDelimiter], prov.get_authorization_url(cfg.merge(scopeDelimiter: ','), delim_opts)
    assert_captured(urls[:invalidUrl]) { prov.get_authorization_url(cfg.merge(authorizationUrl: 'not a url')) }
    assert_captured(urls[:userinfoUrl]) do
      prov.get_authorization_url(cfg.merge(authorizationUrl: 'https://u:p@auth.example/auth'))
    end
  end

  def check_client_case(prov, row)
    @calls = []
    @queue = [row[:reply]]
    actual = capture_outcome { prov.public_send(CLIENT_OPS.fetch(row[:op]), *row[:args]) }
    assert_equal row[:calls], json_norm(@calls), "#{row[:mode]}:#{row[:op]}"
    assert_outcome row[:outcome], actual
  end
end

class OAuthExtraTest < Minitest::Test
  include OAuthExtraHarness
  include AppleOAuthChecks
  include GoogleOAuthChecks
  include MicrosoftOAuthChecks
  include ClientGenericChecks

  raw, _, status = Open3.capture3('node', File.join(__dir__, 'reference/oauth_extra.mjs'))
  raise 'Published extra OAuth providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_oauth_apple = check_apple(REF.fetch(:apple))
  def test_oauth_google = check_google(REF.fetch(:google))
  def test_oauth_microsoft = check_microsoft(REF.fetch(:microsoft))
  def test_oauth_client_generic = check_client_generic(REF.fetch(:oauthClientGeneric))
end
