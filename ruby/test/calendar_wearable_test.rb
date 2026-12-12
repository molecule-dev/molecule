# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/calendar/google'
require_relative '../lib/molecule/providers/calendar/microsoft'
require_relative '../lib/molecule/providers/wearable/fitbit'
require_relative '../lib/molecule/providers/wearable/oura'

# HTTP error carrying an optional transport error code for parity tests.
class CodedHttpError < Molecule::HTTP::Error
  attr_reader :code

  def initialize(message, response:, code: nil)
    @code = code
    super(message, request: {}, response:)
  end
end

# Runtime error carrying an optional transport error code for parity tests.
class CodedRuntimeError < RuntimeError
  attr_reader :code

  def initialize(message, code: nil)
    @code = code
    super(message)
  end
end

# In-memory WearableCredentialsStore mirror matching calendar_wearable.mjs.
class MemoryCredStore
  def initialize(initial = {})
    @map = initial.transform_keys(&:to_s)
  end

  def read(user_id, provider_name) = @map["#{provider_name}:#{user_id}"]
  def write(provider_name, connection) = @map["#{provider_name}:#{connection[:userId]}"] = connection
  def remove(user_id, provider_name) = @map.delete("#{provider_name}:#{user_id}")
  def snapshot = JSON.parse(JSON.generate(@map), symbolize_names: true)
end

# In-memory FitbitCodeVerifierStore mirror matching calendar_wearable.mjs.
class MemoryVerifierStore
  def initialize
    @map = {}
  end

  def put(key, verifier) = @map[key] = verifier
  def take(key) = @map.delete(key)
  def snapshot = JSON.parse(JSON.generate(@map), symbolize_names: true)
end

# Shared HTTP client mock and deterministic helpers for calendar and wearable tests.
module CalendarWearableHarness
  DETERMINISTIC_BYTES = ->(size) { Array.new(size) { |idx| ((idx * 7) + 13) & 0xff }.pack('C*') }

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
  def patch(url, body = nil, **options) = respond_http('patch', url, body, options)
  def delete(url, **options) = respond_http('delete', url, nil, options)

  private

  def respond_http(method, url, body, options)
    @calls << (body.nil? ? [method, url, options] : [method, url, body, options])
    item = @queue.shift
    raise_if_error(item)
    { data: item }
  end

  def raise_if_error(item)
    return unless item.is_a?(Hash)

    if item[:httpError]
      raise CodedHttpError.new(item[:message] || 'upstream error', response: item[:httpError], code: item[:code])
    end
    return unless item[:throwError]

    raise CodedRuntimeError.new(item[:throwError], code: item[:code])
  end

  def json_norm(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def capture_outcome
    { ok: true, value: yield }
  rescue StandardError => e
    { ok: false, error: e.message }
  end

  def assert_captured_equal(expected, &)
    assert_equal expected, json_norm(capture_outcome(&))
  end
end

# Parity assertions for Google Calendar and Microsoft Calendar providers.
module CalendarChecks
  CALENDAR_OPS = {
    'listCalendars' => :list_calendars, 'listEvents' => :list_events, 'createEvent' => :create_event,
    'updateEvent' => :update_event, 'deleteEvent' => :delete_event, 'findFreeSlots' => :find_free_slots
  }.freeze

  private

  def check_calendar_google(ref)
    check_free_slots_helper(ref[:freeSlots])
    check_calendar_provider(Molecule::Providers::Calendar::Google, ref)
  end

  def check_calendar_microsoft(ref)
    check_calendar_provider(Molecule::Providers::Calendar::Microsoft, ref)
  end

  def check_free_slots_helper(expected)
    blocks = [{ start: '2025-05-01T10:00:00Z', end: '2025-05-01T11:00:00Z' },
              { start: '2025-05-01T10:30:00Z', end: '2025-05-01T12:00:00Z' },
              { start: '2025-05-01T14:00:00Z', end: '2025-05-01T14:15:00Z' }]
    klass = Molecule::Providers::Calendar::Google
    w_start = '2025-05-01T09:00:00Z'
    w_end = '2025-05-01T16:00:00Z'
    assert_equal expected[:normal], klass.compute_free_slots(blocks, w_start, w_end, 30)
    assert_equal expected[:invalid], klass.compute_free_slots([], 'bad', w_end, 30)
    assert_equal expected[:zeroDuration], klass.compute_free_slots([], w_start, w_end, 0)
  end

  def check_calendar_provider(klass, ref)
    default_prov = klass.new(env: {}, now: -> { ref[:nowMs] }, **ref[:providerOpts])
    ref[:cases].each { |row| check_calendar_case(klass, default_prov, ref[:nowMs], row) }
  end

  def check_calendar_case(klass, default_prov, now_ms, row)
    reset_queue(row[:replies])
    prov = row[:customOpts] ? klass.new(env: {}, now: -> { now_ms }, **row[:customOpts]) : default_prov
    actual = capture_outcome { prov.public_send(CALENDAR_OPS.fetch(row[:op]), *row[:args]) }
    assert_case_match(row, actual)
  end

  def reset_queue(replies)
    @calls = []
    @queue = replies.dup
  end

  def assert_case_match(row, actual)
    assert_equal row[:calls], json_norm(@calls), row[:name]
    assert_equal row[:outcome], json_norm(actual), row[:name]
  end
end

# Parity assertions for Fitbit wearable provider.
module FitbitWearableChecks
  private

  def check_wearable_fitbit(ref)
    check_fitbit_init_and_mappers(ref)
    ref[:cases].each { |row| check_fitbit_case(ref, row) }
  end

  def check_fitbit_init_and_mappers(ref)
    klass = Molecule::Providers::Wearable::Fitbit
    redirect = ref.dig(:baseOpts, :redirectUri)
    assert_captured_equal(ref.dig(:initErrors, :missingRedirect)) do
      klass.new(redirectUri: '', credentialsStore: MemoryCredStore.new)
    end
    assert_captured_equal(ref.dig(:initErrors, :missingStore)) do
      klass.new(redirectUri: redirect, credentialsStore: nil)
    end
    check_fitbit_mappers(ref[:mappers])
  end

  def check_fitbit_mappers(expected)
    mapper = Molecule::Providers::Wearable::FitbitMapper
    codec = Molecule::Providers::Wearable::Codec
    stages = %w[wake awake light deep rem restless asleep other].map { |val| mapper.map_sleep_stage(val) }
    assert_equal expected[:stages], stages
    assert_equal expected[:base64Url], codec.base64_url_encode(CalendarWearableHarness::DETERMINISTIC_BYTES.call(16))
    assert_equal expected[:sha256], codec.sha256_base64_url('test-verifier')
  end

  def check_fitbit_case(ref, row)
    @calls = []
    @queue = row[:replies].dup
    creds_store = MemoryCredStore.new(row[:initialCreds])
    verifier_store = row.dig(:extraOpts, :noVerifierStore) ? nil : MemoryVerifierStore.new
    prov = build_fitbit(ref, row[:extraOpts], creds_store, verifier_store)
    actual = capture_outcome { run_fitbit_action(row[:name], prov, verifier_store) }
    assert_fitbit_result(row, actual, creds_store, verifier_store)
  end

  def build_fitbit(ref, extra_opts, creds_store, verifier_store)
    opts = ref[:baseOpts].merge(extra_opts.except(:noVerifierStore))
    Molecule::Providers::Wearable::Fitbit.new(
      env: {}, **opts, credentialsStore: creds_store, codeVerifierStore: verifier_store,
      randomBytes: CalendarWearableHarness::DETERMINISTIC_BYTES, now: -> { ref[:nowMs] }
    )
  end

  def assert_fitbit_result(row, actual, creds_store, verifier_store)
    assert_equal row[:calls], json_norm(@calls), row[:name]
    assert_equal row[:outcome], json_norm(actual), row[:name]
    assert_equal row[:storedCreds], creds_store.snapshot, row[:name]
    assert_fitbit_verifiers(row, verifier_store)
  end

  def assert_fitbit_verifiers(row, verifier_store)
    return assert_nil(verifier_store&.snapshot, row[:name]) if row[:storedVerifiers].nil?

    assert_equal row[:storedVerifiers], verifier_store&.snapshot, row[:name]
  end

  def run_fitbit_action(name, prov, verifier_store)
    return fitbit_auth_flow(prov, verifier_store) if name == 'startAuthorizeAndConnect'

    fitbit_dispatch(name, prov)
  end

  def fitbit_auth_flow(prov, verifier_store)
    started = prov.start_authorize
    verifier = verifier_store.take(started[:state])
    verifier_store.put('auth-code-1', verifier)
    { started:, conn: prov.connect('u1', 'auth-code-1') }
  end

  def fitbit_dispatch(name, prov)
    case name
    when 'publicClientConnectWithVerifier' then prov.connect_with_verifier('u1', 'code-pub', 'ver-pub')
    when 'connectMissingVerifier' then prov.connect('u1', 'unknown-code')
    when 'startAuthorizeNoStore' then prov.start_authorize
    when 'getDailyActivity', 'proactiveRefresh', 'retry401' then prov.get_daily_activity('u1', '2025-05-01')
    else fitbit_dispatch_more(name, prov)
    end
  end

  def fitbit_dispatch_more(name, prov)
    case name
    when 'getDailySleep' then prov.get_daily_sleep('u1', '2025-05-01')
    when 'getDailyHeartRate' then prov.get_daily_heart_rate('u1', '2025-05-01')
    when 'getWeight' then prov.get_weight('u1', { start: '2025-05-01', end: '2025-05-07' })
    when 'refreshConnection', 'malformedTokenResp' then prov.refresh_connection('u1')
    when 'disconnectRevokeFailsStillRemoves' then prov.disconnect('u1')
    when 'missingConnection' then prov.get_daily_activity('nobody', '2025-05-01')
    end
  end
end

# Parity assertions for Oura wearable provider.
module OuraWearableChecks
  private

  def check_wearable_oura(ref)
    check_oura_init(ref)
    check_oura_mappers(ref[:mappers])
    ref[:cases].each { |row| check_oura_case(ref, row) }
  end

  def check_oura_init(ref)
    klass = Molecule::Providers::Wearable::Oura
    redirect = ref.dig(:baseOpts, :redirectUri)
    assert_captured_equal(ref.dig(:initErrors, :missingRedirect)) do
      klass.new(redirectUri: '', credentialsStore: MemoryCredStore.new)
    end
    assert_captured_equal(ref.dig(:initErrors, :missingStore)) do
      klass.new(redirectUri: redirect, credentialsStore: nil)
    end
  end

  def check_oura_mappers(expected)
    mapper = Molecule::Providers::Wearable::OuraMapper
    assert_equal(expected[:digits], %w[1 2 3 4 9].map { |digit| mapper.map_sleep_phase_digit(digit) })
    assert_equal expected[:hypnogram], mapper.decode_oura_hypnogram('1122234', '2025-05-01T23:00:00Z')
    assert_nil mapper.decode_oura_hypnogram('', '2025-05-01T23:00:00Z')
    assert_nil mapper.decode_oura_hypnogram('123', 'not-a-date')
  end

  def check_oura_case(ref, row)
    reset_queue(row[:replies])
    creds_store = MemoryCredStore.new(row[:initialCreds])
    prov = build_oura(ref, row[:extraOpts], creds_store)
    actual = capture_outcome { run_oura_action(row[:name], prov) }
    assert_case_match(row, actual)
    assert_equal row[:storedCreds], creds_store.snapshot, row[:name]
  end

  def build_oura(ref, extra_opts, creds_store)
    Molecule::Providers::Wearable::Oura.new(
      env: {}, **ref[:baseOpts].merge(extra_opts), credentialsStore: creds_store,
      randomBytes: CalendarWearableHarness::DETERMINISTIC_BYTES, now: -> { ref[:nowMs] }
    )
  end

  def run_oura_action(name, prov)
    return oura_dispatch(name, prov) unless name == 'startAuthorizeAndConnect'

    { started: prov.start_authorize, conn: prov.connect('u1', 'oura-code-1') }
  end

  def oura_dispatch(name, prov)
    case name
    when 'getDailyActivity', 'proactiveRefresh', 'retry401' then prov.get_daily_activity('u1', '2025-05-01')
    when 'getDailyActivityEmpty' then prov.get_daily_activity('u1', '2025-05-02')
    when 'getDailySleep' then prov.get_daily_sleep('u1', '2025-05-01')
    when 'getDailyHeartRate' then prov.get_daily_heart_rate('u1', '2025-05-01')
    else oura_dispatch_more(name, prov)
    end
  end

  def oura_dispatch_more(name, prov)
    case name
    when 'getDailyHeartRateEmpty' then prov.get_daily_heart_rate('u1', '2025-05-02')
    when 'getWeight' then prov.get_weight('u1', { start: '2025-05-01', end: '2025-05-07' })
    when 'refreshConnection' then prov.refresh_connection('u1')
    when 'disconnectRevokeFailsStillRemoves' then prov.disconnect('u1')
    when 'missingConnection' then prov.get_daily_activity('nobody', '2025-05-01')
    end
  end
end

class CalendarWearableTest < Minitest::Test
  include CalendarWearableHarness
  include CalendarChecks
  include FitbitWearableChecks
  include OuraWearableChecks

  raw, _, status = Open3.capture3('node', File.join(__dir__, 'reference/calendar_wearable.mjs'))
  raise 'Published calendar/wearable providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_calendar_google = check_calendar_google(REF.fetch(:calendarGoogle))
  def test_calendar_microsoft = check_calendar_microsoft(REF.fetch(:calendarMicrosoft))
  def test_wearable_fitbit = check_wearable_fitbit(REF.fetch(:wearableFitbit))
  def test_wearable_oura = check_wearable_oura(REF.fetch(:wearableOura))
end
