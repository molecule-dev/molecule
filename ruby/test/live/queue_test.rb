# frozen_string_literal: true

require 'minitest/autorun'
require_relative '../../lib/molecule/providers/queue'

class QueueTest < Minitest::Test
  def test_fifo
    [Molecule::Providers::MemoryQueue, Molecule::Providers::RedisQueue].each do |adapter|
      exercise(adapter.new)
    end
  end

  private

  def exercise(provider)
    queue = SecureRandom.hex
    ids = %w[first second].map { |body| provider.send_message(queue, body:) }
    messages = Array.new(2) { provider.receive(queue) }
    assert_equal(ids, messages.map { |message| message.fetch('id') })
    assert_equal(%w[first second], messages.map { |message| message.fetch('body') })
    assert_nil provider.receive(queue)
  ensure
    provider.close if provider.respond_to?(:close)
  end
end
