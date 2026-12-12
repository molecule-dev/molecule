# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'json'
require 'stringio'
require 'uri'
require_relative '../lib/molecule/providers/http_relay'
require_relative '../lib/molecule/providers/supabase_auth'
require_relative '../lib/molecule/providers/search/elasticsearch'

# Mock transport for HttpRelay calls.
class CloudHttpRelayMock
  attr_reader :calls

  def initialize(replies)
    @replies = replies.dup
    @calls = []
  end

  def request(url, **options)
    headers = options.fetch(:headers, {}).transform_keys { |k| k.to_s.downcase.to_sym }
    @calls << { url:, method: options.fetch(:method, 'GET').to_s.upcase, headers:, body: options[:body] }
    reply = @replies.shift || { status: 200, headers: { 'x-relay-status' => '200' }, body: '{}' }
    raise reply[:throwError] if reply[:throwError]

    deliver(reply)
  end

  private

  def deliver(reply)
    status = reply[:status] || 200
    raw = reply[:body].is_a?(String) ? reply[:body] : JSON.generate(reply[:body] || {})
    res = { status:, statusText: '', data: raw, headers: (reply[:headers] || {}).transform_keys(&:to_s) }
    return res if status.between?(200, 299)

    raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response: res)
  end
end

# Mock Molecule::HTTP client for Supabase and Elasticsearch tests.
class CloudHttpRestMock
  attr_reader :calls

  def initialize(replies, mode:)
    @replies = replies.dup
    @mode = mode
    @calls = []
  end

  def get(url, **) = request(url, **, method: 'GET')

  def request(url, **options)
    reply = @replies.shift || { status: 200, body: {} }
    raise Errno::ECONNREFUSED if reply[:throwError] == 'ECONNREFUSED'

    record(url, options)
    raise reply[:throwError] if reply[:throwError]

    deliver(reply)
  end

  private

  def record(url, options)
    headers = options.fetch(:headers, {}).transform_keys { |k| k.to_s.downcase }
    method = options.fetch(:method, 'GET').to_s.upcase
    @calls << (@mode == :supabase ? supa_entry(url, method, headers) : es_entry(url, method, headers, options[:body]))
  end

  def supa_entry(url, method, headers)
    { url:, method:, apikey: headers['apikey'], authorization: headers['authorization'] }
  end

  def es_entry(url, method, headers, body)
    { method:, url: URI(url).request_uri, authorization: headers['authorization'],
      contentType: headers['content-type'], body: }
  end

  def deliver(reply)
    status = reply[:status] || 200
    raw = reply[:body].is_a?(String) ? reply[:body] : JSON.generate(reply[:body] || {})
    res = { status:, data: raw, headers: { 'content-type' => 'application/json' } }
    return res if status.between?(200, 299)

    raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response: res)
  end
end

# Normalization and dispatch helpers for HTTP relay, Supabase, and Elasticsearch parity tests.
module CloudHttpSupport
  SupabaseAuth = Molecule::Providers::SupabaseAuth
  SUPA_OPS = {
    'empty_token_unconfigured' => ->(prov) { prov.verify_user_token('') },
    'nonempty_token_unconfigured' => ->(prov) { prov.verify_user_token('some-jwt') },
    'service_client_missing_key' => ->(_) { SupabaseAuth.service_client },
    'has_service_role_false' => ->(_) { SupabaseAuth.service_role? },
    'has_service_role_true' => ->(_) { SupabaseAuth.service_role? },
    'verify_valid_user' => ->(prov) { prov.verify_user_token('user-jwt-1') },
    'verify_user_without_email' => ->(prov) { prov.verify_user_token('user-jwt-2') },
    'verify_401_null' => ->(prov) { prov.verify_user_token('bad-jwt') },
    'verify_network_error_null' => ->(prov) { prov.verify_user_token('err-jwt') },
    'service_client_ready' => ->(_) { !SupabaseAuth.service_client.nil? },
    'env_vite_fallback' => ->(prov) { with_vite_env { prov.verify_user_token('vite-jwt') } }
  }.freeze

  module_function

  def json_roundtrip(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def normalize_relay_calls(calls)
    calls.map do |call|
      parsed = call[:body] ? JSON.parse(call[:body], symbolize_names: true) : nil
      call.merge(body: parsed)
    rescue JSON::ParserError
      call
    end
  end

  def relay_options(raw, transport)
    opts = raw.except(:bypassHost).merge(transport:)
    opts[:bypass] = ->(uri) { uri.host == raw[:bypassHost] } if raw[:bypassHost]
    opts
  end

  def call_relay_client(client, verb, args)
    return client.public_send(verb, args[0], **(args[1] || {})) if %w[get delete].include?(verb)

    client.public_send(verb, args[0], args[1], **(args[2] || {}))
  end

  def format_relay_error(error)
    is_relay = Molecule::Providers::HttpRelay.relay_error?(error)
    out = { error: error.message, isRelay: is_relay }
    out.merge!(kind: error.kind, code: error.code, status: error.status) if is_relay
    if error.respond_to?(:response) && error.response
      out.merge!(responseStatus: error.response[:status], responseData: error.response[:data])
    end
    out
  end

  def prepare_supabase(name)
    case name
    when 'has_service_role_false'
      SupabaseAuth.configure(url: 'https://proj.supabase.test', anonKey: 'anon-pub-key')
    when 'has_service_role_true'
      SupabaseAuth.configure(serviceRoleKey: 'svc-role-secret')
    when 'env_vite_fallback'
      SupabaseAuth.reset
    end
  end

  def with_vite_env
    ENV['VITE_SUPABASE_URL'] = 'https://vite.supabase.test'
    ENV['VITE_SUPABASE_PUBLISHABLE_KEY'] = 'vite-pub-key'
    yield
  ensure
    ENV.delete('VITE_SUPABASE_URL')
    ENV.delete('VITE_SUPABASE_PUBLISHABLE_KEY')
  end
end

class CloudHttpTest < Minitest::Test
  HttpRelay = Molecule::Providers::HttpRelay
  SupabaseAuth = Molecule::Providers::SupabaseAuth
  Elasticsearch = Molecule::Providers::Search::Elasticsearch
  Support = CloudHttpSupport
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/cloud_http.mjs'))
  raise 'Published cloud/http providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  ES_METHODS = {
    'createIndex' => :create_index, 'deleteIndex' => :delete_index, 'index' => :index,
    'bulkIndex' => :bulk_index, 'search' => :search, 'delete' => :delete,
    'suggest' => :suggest, 'getDocument' => :get_document
  }.freeze

  def teardown
    Molecule::Bond.reset
    SupabaseAuth.reset
  end

  def test_http_relay
    REF.fetch(:httpRelay).each do |row|
      next verify_auth_for(row) if row[:op] == 'authorizationFor'

      verify_relay(row)
    end
  end

  def test_external_auth_supabase
    SupabaseAuth.reset
    provider = SupabaseAuth.new
    REF.fetch(:supabase).each { |row| verify_supabase(provider, row) }
  end

  def test_search_elasticsearch
    targets = {
      base: Elasticsearch.new(node: 'http://es.test:9200', apiKey: 'es-api-key', indexPrefix: 'pref'),
      basic: Elasticsearch.new(node: 'http://es.test:9200', username: 'elastic', password: 'secret'),
      dead: Elasticsearch.new(node: 'http://es.test:9200', maxRetries: 0)
    }
    REF.fetch(:elasticsearch).each { |row| verify_es(pick_es(targets, row[:name]), row) }
  end

  private

  def verify_auth_for(row)
    actual = row[:args].map { |cred| Molecule::Providers::RelayHelpers.authorization_for(cred) }
    assert_equal row[:outcome], { result: actual }
  end

  def verify_relay(row)
    mock = CloudHttpRelayMock.new(row[:replies])
    client = HttpRelay.new(**Support.relay_options(row[:relayOpts], mock))
    outcome = invoke_relay(client, row)
    assert_relay_calls(row, mock.calls)
    assert_equal row[:outcome], Support.json_roundtrip(outcome), row[:name]
  end

  def assert_relay_calls(row, actual)
    assert_equal Support.normalize_relay_calls(row[:calls]), Support.normalize_relay_calls(actual), row[:name]
  end

  def invoke_relay(client, row)
    return invoke_relay_fetch(client, row[:args]) if row[:useFetch]

    res = Support.call_relay_client(client, row[:op], row[:args])
    { result: { status: res[:status], statusText: res[:statusText], headers: res[:headers], data: res[:data] } }
  rescue StandardError => e
    Support.format_relay_error(e)
  end

  def invoke_relay_fetch(client, args)
    init = args[1] || {}
    init = { method: 'POST', body: StringIO.new('stream') } if init[:streaming]
    { result: client.relay_fetch(args[0], **init) }
  end

  def verify_supabase(provider, row)
    mock = CloudHttpRestMock.new(row[:replies], mode: :supabase)
    Molecule::HTTP.client = mock
    outcome = invoke_supabase(provider, row[:name])
    assert_equal row[:calls], mock.calls, row[:name]
    assert_equal row[:outcome], Support.json_roundtrip(outcome), row[:name]
  end

  def invoke_supabase(provider, name)
    Support.prepare_supabase(name)
    { result: Support::SUPA_OPS.fetch(name).call(provider) }
  rescue StandardError => e
    { error: e.message }
  end

  def pick_es(targets, name)
    return targets[:basic] if name == 'basic_auth_401'
    return targets[:dead] if name == 'connectivity_error'

    targets[:base]
  end

  def verify_es(target, row)
    mock = CloudHttpRestMock.new([row[:reply]], mode: :es)
    Molecule::HTTP.client = mock
    outcome = invoke_es(target, row)
    assert_equal row[:calls], mock.calls, row[:name]
    assert_equal row[:outcome], Support.json_roundtrip(outcome), row[:name]
  end

  def invoke_es(target, row)
    res = target.public_send(ES_METHODS.fetch(row[:op]), *row[:args])
    if row[:op] == 'search' && res.is_a?(Hash)
      assert_operator res[:processingTimeMs], :>=, 0
      res = res.except(:processingTimeMs)
    end
    { result: res }
  rescue StandardError => e
    { error: e.message, errorName: e.is_a?(RangeError) ? 'RangeError' : 'Error' }
  end
end
