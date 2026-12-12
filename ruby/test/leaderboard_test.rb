# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

class LeaderboardTest < Minitest::Test
  def test_leaderboard
    npm, status = Open3.capture2('node', File.join(__dir__, 'reference/leaderboard.mjs'))
    assert status.success?
    fixture = JSON.parse(npm)
    actual = execute(fixture)
    compare_boards(fixture, actual)
  end

  private

  def compare_boards(fixture, actual)
    fixture.fetch('boards').zip(actual.fetch('boards')).each do |expected, row|
      assert_equal expected.slice('rows', 'period'), row
    end
    fixture.fetch('ops').zip(actual.fetch('ops')).each { |op, result| assert_equal [op.last], [result] }
    assert_equal fixture.fetch('saved'), actual.fetch('saved')
  end

  def payload(fixture)
    input = fixture.except('saved')
    input['boards'] = input.fetch('boards').map { |item| item.slice('options', 'aggregation') }
    input['ops'] = input.fetch('ops').map { |op| op.take(2) }
    JSON.generate(input)
  end

  def execute(fixture)
    path = File.join(__dir__, 'reference/leaderboard.rb')
    output, status = Open3.capture2(RbConfig.ruby, path, stdin_data: payload(fixture))
    assert status.success?
    JSON.parse(output)
  end
end
