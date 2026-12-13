# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/utilities/recurring_schedule'

class RecurrenceTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/recurrence.mjs'))
  raise 'Published recurrence engine unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)
  API = Molecule::RecurringSchedule

  def test_invalid
    REF.fetch(:errors).each do |rule, expected|
      assert_equal expected, assert_raises(ArgumentError) { API.new(rule) }.message
    end
  end

  def test_windows
    REF.fetch(:cases).each do |rule, window, events, following|
      schedule = API.new(rule)
      actual = schedule.expand(start: window[:start], finish: window[:end], max_occurrences: 10)
      assert_equal events, actual, rule.inspect
      assert_equal [following], [schedule.next_occurrence(window[:start])], rule.inspect
    end
  end
end
