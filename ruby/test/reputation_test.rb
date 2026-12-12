# frozen_string_literal: true

require 'open3'
require_relative 'rails_test'

class RailsTest
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/reputation.mjs'))
  raise 'Published reputation service unavailable' unless status.success?

  REPUTATION = JSON.parse(output)

  def test_reputation
    @scores = Molecule::Bond.require(:database).reputation
    @score_ids = {}
    check_levels
    check_operations
  end

  private

  def check_levels
    REPUTATION['extra']['levels'].each do |score, thresholds, expected|
      assert_equal expected, @scores.compute_level(score, thresholds)
    end
  end

  def check_operations
    events = REPUTATION.fetch('events').dup
    read_profiles(events, 2)
    ops = REPUTATION['extra']['ops'].dup
    ops.shift(4).each { |operation| score_operation(*operation) }
    read_profiles(events, 4)
    ops.each { |operation| score_operation(*operation) }
    read_profiles(events, 2)
  end

  def read_profiles(events, count)
    events.shift(count).each do |event|
      response = send_json(event['method'], event['path'])
      assert_equal event.fetch('status'), response.status
      score_result(event['data'], JSON.parse(response.body))
    end
  end

  def score_operation(name, args, expected)
    actual = @scores.public_send(name.underscore, *args)
    score_result(expected, JSON.parse(ActiveSupport::JSON.encode(actual)))
  end

  def score_result(expected, actual)
    return assert_equal expected, actual unless expected.is_a?(Array) || expected.is_a?(Hash)

    assert_equal expected.class, actual.class
    rows = Array.wrap(expected.deep_dup)
    values = Array.wrap(actual)
    assert_equal rows.size, values.size
    rows.zip(values).each { |left, right| score_row(left, right) }
  end

  def score_row(left, right)
    if left['id']
      assert_match(Molecule::Middleware::Validation::Schema::UUID, right.fetch('id'))
      left['id'] = @score_ids[left['id']] ||= right.fetch('id')
    end
    check_dates(left, right)
    assert_equal left, right
  end

  def check_dates(left, right)
    %w[awardedAt updatedAt createdAt].each do |key|
      next unless left.key?(key) && left[key] != '1970-01-01T00:00:00.000Z'

      [left, right].each do |row|
        value = row.delete(key)
        assert_equal value, Time.iso8601(value).utc.iso8601(3)
        assert_operator Time.iso8601(value), :>, Time.at(0)
      end
    end
  end
end
