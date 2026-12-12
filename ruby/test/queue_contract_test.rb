# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'timeout'
require_relative '../lib/molecule/providers/queue'

class QueueContractTest < Minitest::Test
  output, errors, status = Open3.capture3('node', File.join(__dir__, 'reference/queue.mjs'))
  raise errors unless status.success?

  REF = JSON.parse(output)

  def setup
    require_relative '../lib/molecule/queue'
    @api = Molecule::Queue
    @provider = Molecule::Providers::MemoryQueue.new(handler_failure_redelivery_delay_seconds: 0)
    @api.provider = @provider
    @fifo = @provider.create_queue('tasks', fifo: true)
  end

  def teardown
    @provider.close
    Molecule::Bond.unexpect_bond(:queue)
    Molecule::Bond.unbond(:queue)
  end

  def test_facade
    assert_equal REF.fetch('same'), @api.queue('tasks').equal?(@fifo)
    @api.provider = nil
    refute @api.provider?
    error = assert_raises(Molecule::Bond::ConfigurationError) { @api.provider }
    assert_equal REF.fetch('error'), error.message
  end

  def test_fifo
    enqueue
    leased = @api.receive('tasks')
    assert_equal REF.fetch('first'), extract(leased)
    assert_equal REF.fetch('blocked'), extract(@fifo.receive)
    retry_delivery(leased.first)
    finish_fifo(leased.last)
  end

  def finish_fifo(delivery)
    delivery.ack
    assert_equal REF.fetch('last'), extract(@fifo.receive)
    @fifo.purge
    assert_equal REF.fetch('purged'), @fifo.size
  end

  def test_dead_letter
    stuck = @provider.create_queue('bad', dead_letter_queue: { name: 'dead', max_receive_count: 1 })
    stuck.send_message(id: 'stuck', body: 'bad')
    stuck.receive(visibility_timeout: 0)
    stuck.receive
    assert_equal REF.fetch('dead'), extract(@api.receive('dead'))
    assert_equal REF.fetch('names'), @provider.list_queues
  end

  def test_close
    @provider.delete_queue('tasks')
    error = assert_raises(RuntimeError) { @fifo.send_message(body: 1) }
    assert_equal REF.fetch('closed'), error.message
    assert_equal REF.fetch('after'), @fifo.receive
    @provider.close
    assert_equal REF.fetch('remaining'), @provider.list_queues
  end

  def test_subscription
    calls = Thread::Queue.new
    stop = @api.subscribe('subscription') do |delivery|
      calls << delivery.receive_count
      raise 'test failure' if delivery.receive_count == 1
    end
    @api.send_message('subscription', body: 1)
    assert_equal REF.fetch('calls'), Timeout.timeout(3) { [calls.pop, calls.pop] }
  ensure
    stop&.call
  end

  def test_delay_and_retention
    @fifo.send_message(body: 42, delay_seconds: 0.02)
    assert_equal 42, @fifo.receive(wait_time_seconds: 1).first.body
    expired = @provider.create_queue('expired', message_retention_seconds: 0)
    expired.send_message(body: 1)
    assert_empty expired.receive
    assert_equal 0, expired.size
  end

  private

  def enqueue
    item = { body: { name: 'one' }, group_id: 'g', id: '1', deduplication_id: 'dup', attributes: { attempt: true } }
    ids = [@api.send_message('tasks', **item), @api.send_message('tasks', **item, id: 'dup')]
    assert_equal REF.fetch('ids'), ids
    item[:body][:name] = 'mutated'
    batch = [{ id: '2', body: 2, group_id: 'g' }, { id: '3', body: 3, group_id: 'other' }]
    assert_equal REF.fetch('batch'), @fifo.send_batch(batch)
  end

  def retry_delivery(previous)
    previous.body['name'] = 'edited'
    previous.nack
    current = @fifo.receive.first
    assert_equal REF.fetch('retry'), extract([current])
    assert_equal REF.fetch('renewed'), current.receipt_handle != previous.receipt_handle
    settle(previous, current)
  end

  def settle(previous, current)
    previous.ack
    assert_equal REF.fetch('size'), @fifo.size
    current.ack
  end

  def extract(batch)
    batch.map { |item| [item.id, item.body, item.attributes, item.receive_count] }
  end
end
