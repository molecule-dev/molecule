# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/streak.mjs'))
  raise 'Published streak service unavailable' unless status.success?

  STREAK = JSON.parse(output)

  def test_streak_service
    database = Molecule::Bond.require(:database)
    @streak_user = database.users.find(signup)
    @streaks = database.streaks
    STREAK.fetch('extra').each do |config, trace|
      trace.each do |op, offset, expected|
        actual = streak_action(config.symbolize_keys, op, offset)
        compare_service_result(expected, actual)
      end
    end
  end

  def test_streak_routes
    streak_sessions
    STREAK.fetch('events').each_with_index do |event, index|
      Molecule::Bond.bond('streak-config', ->(_) { { activity_kind: 'other', freezes_per_period: 2 } }) if index == 6
      @cookie = @streak_sessions.fetch(event['actor'])
      result = streak_request(event)
      assert_equal event.fetch('status'), result.status
      compare_streak(event, JSON.parse(result.body))
    end
  end

  private

  def compare_service_result(expected, actual)
    reference = JSON.generate(expected).gsub(STREAK['users']['owner'], @streak_user.id)
    assert_equal JSON.parse(reference), JSON.parse(ActiveSupport::JSON.encode(actual))
  end

  def streak_sessions
    owner = signup
    @streak_sessions = { 'anon' => '', 'owner' => @cookie }
    other = send_json('POST', '/users', email: 'learner@example.test', password: 'passphrase')
    assert_equal 201, other.status
    capture_cookie(other)
    @streak_sessions['other'] = @cookie
    @streak_ids = { 'owner' => owner, 'other' => JSON.parse(other.body)['user']['id'] }
  end

  def streak_request(event)
    send_json(event['method'], event['path'], event['body'])
  end

  def compare_streak(event, actual)
    expected = event['data'].deep_dup
    state = expected.fetch('state', expected)
    state['user_id'] = @streak_ids.fetch(event['actor']) if state['user_id']
    align_activity_time(state, actual) if state['last_activity_date']
    assert_equal expected, actual
  end

  def align_activity_time(state, actual)
    @record_time ||= actual.fetch('state').fetch('last_activity_date')
    assert_equal @record_time, Time.iso8601(@record_time).utc.iso8601(3)
    state['last_activity_date'] = @record_time
  end

  def streak_action(config, operation, offset)
    time = Time.utc(2025, 1, 2, 3, 4, 5) + Rational(offset, 1000)
    case operation
    when 'read' then @streaks.get_streak(@streak_user.id, config[:activity_kind])
    when 'audit' then @streaks.audit_streak(@streak_user, config, time)
    when 'record' then @streaks.record_activity(@streak_user, config, time)
    when 'freeze' then @streaks.consume_freeze(@streak_user, config)
    end
  end
end
