# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/sql/pool'
require_relative '../lib/molecule/providers/sql/store'
require_relative '../lib/molecule/resources/messaging_booking/registry'

# Replays resource requests using each implementation's generated IDs.
class MessagingBookingScenarioRunner
  RESOURCES = Molecule::Resources::MessagingBooking
  USERS = { 'owner' => '11111111-1111-4111-8111-111111111111',
            'peer' => '22222222-2222-4222-8222-222222222222',
            'other' => '33333333-3333-4333-8333-333333333333' }.freeze

  def initialize(router)
    @router = router
    @trace = {}
  end

  def run(steps)
    steps.each { |label, *arguments| @trace[label] = dispatch(*arguments) }
    @trace
  end

  def dispatch(method, path, actor = nil, body = {}, query = {})
    req = RESOURCES::Request.new(method:, path: resolve(path), body: resolve(body), query:)
    locals = actor ? { session: { userId: USERS.fetch(actor) } } : {}
    res = @router.dispatch(req, RESOURCES::Response.new(locals:))
    { 'status' => res.status_code, 'headers' => res.headers, 'data' => JSON.parse(JSON.generate(res.body)) }
  end

  def resolve(input)
    case input
    when String
      input.gsub(/\$(\w+)\.(\w+)/) { @trace.fetch(Regexp.last_match(1)).fetch('data').fetch(Regexp.last_match(2)) }
    when Array then input.map { |value| resolve(value) }
    when Hash then input.transform_values { |value| resolve(value) }
    else input
    end
  end
end

# Normalize generated IDs and wall-clock timestamps for full response comparison.
module MessagingBookingTraceSupport
  TIME_FIELDS = %w[createdAt updatedAt editedAt deletedAt lastMessageAt created_at updated_at].freeze

  def assert_trace_match(expected, actual)
    assert_equal expected.keys, actual.keys
    reference_ids = {}
    ruby_ids = {}
    expected.each do |label, response|
      assert_equal normalize(response, reference_ids), normalize(actual.fetch(label), ruby_ids), "Step #{label}"
    end
  end

  def normalize(value, ids, key = nil)
    case value
    when Hash then value.to_h { |field, entry| [field, normalize(entry, ids, field)] }
    when Array then value.map { |entry| normalize(entry, ids) }
    when String then normalize_string(value, ids, key)
    else value
    end
  end

  def normalize_string(value, ids, key)
    if TIME_FIELDS.include?(key)
      Time.parse(value)
      return '<time>'
    end
    return value unless MessagingBookingScenarioRunner::RESOURCES::DateSupport.guid?(value)
    return value if MessagingBookingScenarioRunner::USERS.value?(value)

    ids[value] ||= "uuid-#{ids.size + 1}"
  end
end

# Ruby versus published npm parity for messaging and booking resources.
class ResourcesMessagingBookingTest < Minitest::Test
  include MessagingBookingTraceSupport

  MB = Molecule::Resources::MessagingBooking
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/resources_messaging_booking.mjs'))
  raise 'Published messaging and booking reference unavailable' unless status.success?

  REF = JSON.parse(output)

  def setup
    @pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = @pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(@pool)
  end

  def teardown
    @pool.close
    Molecule::Bond.reset
  end

  def test_thread
    assert_resource('thread', MB::Thread, MB::Registry.build_declarative_router(MB::Thread))
  end

  def test_message
    assert_resource('message', MB::Message, MB::Message.mount_routes)
  end

  def test_review
    assert_resource('review', MB::Review, MB::Review.mount_routes)
  end

  def test_event_type
    assert_resource('event_type', MB::EventType, MB::EventType.create_event_type_router)
  end

  def test_meeting
    assert_resource('meeting', MB::Meeting, MB::Meeting.create_meeting_router)
  end

  def test_booking
    assert_resource('booking', MB::Booking, MB::Booking.mount_routes)
  end

  def test_property
    assert_resource('property', MB::Property, MB::Property.mount_routes)
  end

  private

  def assert_resource(name, resource, router)
    resource.prepare
    scenario = REF.fetch(name)
    assert_trace_match(scenario.fetch('trace'), MessagingBookingScenarioRunner.new(router).run(scenario.fetch('steps')))
  end
end
