# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'timeout'
require_relative '../../lib/molecule/providers/queue'

class RabbitTest < Minitest::Test
  def setup
    @provider = Molecule::Providers::RabbitQueue.new
    @name = SecureRandom.uuid
    @queue = @provider.queue(@name)
  end

  def teardown
    @provider.delete_queue(@name)
    @provider.close
  end

  def test_bidirectional
    attributes = { 'trace' => 'hello', 'count' => 3, 'flag' => false }
    body = { 'values' => [1, nil, 'café'] }
    @queue.send_message(id: 'ruby', body:, attributes:)
    assert_equal({ 'id' => 'ruby', 'body' => body, 'attributes' => attributes, 'receiveCount' => 1 }, exchange)
    response = @queue.receive.first
    assert_equal 'node', response.id
    assert_equal attributes, response.attributes
    assert_equal body, response.body
    response.ack
    assert_empty @queue.receive
  end

  def test_redelivery
    @queue.send_message(body: 'retry')
    item = @queue.receive.first
    item.nack
    item.ack
    again = @queue.receive.first
    assert_equal item.id, again.id
    refute_equal item.receipt_handle, again.receipt_handle
    again.ack
    assert_equal 0, @queue.size
  end

  def test_subscribe
    seen = Thread::Queue.new
    cancel = @queue.subscribe(max_messages: 1) do |delivery|
      seen << delivery.body
      raise 'retry' if delivery.body == 'bad'
    end
    @queue.send_batch([{ body: 'bad' }, { body: 'good' }])
    assert_equal %w[bad bad good], Timeout.timeout(5) { Array.new(3) { seen.pop } }.sort
  ensure
    cancel&.call
  end

  private

  def exchange
    output, status = Open3.capture2('node', File.join(__dir__, '../reference/rabbit.mjs'), @name)
    assert status.success?
    JSON.parse(output)
  end
end
