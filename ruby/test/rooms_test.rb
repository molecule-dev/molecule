# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'

class RoomsTest < Minitest::Test
  def test_rooms
    npm, status = Open3.capture2('node', File.join(__dir__, 'reference/rooms.mjs'))
    assert status.success?
    compare(JSON.parse(npm))
  end

  def compare(fixture)
    input = JSON.generate(fixture.except('events'))
    ruby, status = Open3.capture2(RbConfig.ruby, File.join(__dir__, 'reference/rooms.rb'), stdin_data: input)
    assert status.success?
    assert_equal fixture.fetch('events'), JSON.parse(ruby)
  end
end
