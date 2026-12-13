# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'timeout'
require_relative '../../lib/molecule/providers/queue'

class RedisQueueTest < Minitest::Test
  def setup
    @provider = Molecule::Providers::RedisQueue.new
    @name = SecureRandom.uuid
    @queue = @provider.queue(@name)
  end

  def teardown
    @provider.delete_queue(@name)
    @provider.close
  end

  def test_exchange
    @queue.send_message(body: 'first', id: 'ruby-first')
    @queue.send_message(body: 'second', attributes: { flag: true }, deduplication_id: 'ruby-second')
    @queue.send_message(body: 'ignored', deduplication_id: 'ruby-second')
    trace = exchange('exchange')
    assert_equal [%w[ruby-second second] + [{ 'flag' => true }, 1], ['ruby-first', 'first', nil, 1]],
                 trace.fetch('seen')
    assert_equal %w[ruby-second ruby-first], trace.fetch('peek')
    check_node_messages(trace.fetch('sent'))
  end

  def test_node_worker
    @queue.send_message(body: 'delayed', id: 'later', attributes: { retry: true }, delay_seconds: 0.1)
    assert_equal ['later', 'delayed', { 'retry' => true }, 1], exchange('worker')
    assert_equal 0, @queue.size
  end

  def test_worker
    calls = Thread::Queue.new
    @queue.send_message(id: 'job', body: 'test')
    cancel = @queue.subscribe do |message|
      calls << [message.body, message.receive_count]
      message.receive_count == 1 ? message.nack : message.ack
    end
    assert_equal [['test', 1], ['test', 2]], Timeout.timeout(5) { [calls.pop, calls.pop] }
    cancel.call
    assert_equal 0, @queue.size
  end

  private

  def exchange(mode)
    path = File.join(__dir__, '../reference/redis-queue.mjs')
    output, status = Open3.capture2('node', path, @name, mode)
    assert status.success?
    JSON.parse(output.lines.last)
  end

  def check_node_messages(ids)
    assert_equal 2, @queue.size
    messages = @queue.receive
    assert_equal ids.reverse, messages.map(&:id)
    assert_equal({ 'hello' => '世界' }, messages.first.body)
    assert_equal({ 'flag' => false }, messages.first.attributes)
    settle(messages.first)
  end

  def settle(item)
    item.nack
    assert_equal item.id, @queue.receive(max_messages: 1).first.id
    item.ack
    assert_equal 1, @queue.size
    @queue.purge
    assert_empty @queue.receive
  end
end
