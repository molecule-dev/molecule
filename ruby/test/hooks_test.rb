# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers'

class HooksTest < Minitest::Test
  Hooks = Molecule::Providers::Hooks
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hooks.mjs'), err: File::NULL)
  raise 'Published webhook providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  UUID = /\A[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z/

  def call(url, body, headers, timeout)
    @calls << [url, 'POST', headers.transform_keys(&:to_sym), body]
    @timeouts << timeout
    @calls.size == 1 ? 503 : 204
  end

  def test_http = exercise(Hooks::Provider, :http)
  def test_queue = exercise(Hooks::Queued, :queue)

  private

  def exercise(klass, key)
    @calls = []
    @timeouts = []
    @provider = klass.new(**REF[:config], transport: self)
    hook = register
    result = deliver(hook)
    assert_equal [1234] * 3, @timeouts
    result[:blocked] = blocked(klass)
    assert_equal normalize(REF[:results].fetch(key)), normalize(result)
  end

  def register
    hook = @provider.register(REF[:target], [REF[:event]], REF[:options])
    assert_equal [hook], @provider.list
    assert_empty @provider.dispatch('other', {})
    hook
  end

  def deliver(hook)
    receipt = @provider.dispatch(REF[:event], REF[:payload]).fetch(0)
    first = logs(hook[:id])
    retried = @provider.retry(receipt[:deliveryId])
    all = logs(hook[:id])
    page = @provider.get_delivery_log(hook[:id], limit: 1, offset: 1)
    { hook:, receipt:, retry: retried, first:, all:, page:, calls: @calls, errors: errors(hook, receipt) }
  end

  def errors(hook, receipt)
    @provider.unregister(hook[:id])
    assert_empty @provider.list
    [assert_raises(RuntimeError) { @provider.unregister('unknown') }.message,
     assert_raises(RuntimeError) { @provider.retry('missing') }.message,
     assert_raises(RuntimeError) { @provider.retry(receipt[:deliveryId]) }.message.sub(hook[:id], 'hook')]
  end

  def logs(id)
    @provider.drain if @provider.respond_to?(:drain)
    @provider.get_delivery_log(id)
  end

  def blocked(klass)
    @provider = klass.new
    hook = @provider.register('http://127.0.0.1:1/', [REF[:event]], retryCount: 0)
    @provider.dispatch(REF[:event], REF[:payload])
    logs(hook[:id]).fetch(0).fetch(:status)
  end

  def normalize(result)
    @ids = {}
    data = JSON.parse(JSON.generate(result), symbolize_names: true)
    [data[:hook], data[:receipt], data[:retry], *data[:first], *data[:all], *data[:page]].each do |row|
      normalize_row(row)
    end
    normalize_calls(data[:calls])
    data
  end

  def normalize_calls(calls)
    calls.each do |_, _, headers, _|
      key = :'x-webhook-delivery-id'
      headers[key] = identifier(headers[key]) if headers.key?(key)
    end
  end

  def normalize_row(row)
    %i[id webhookId deliveryId deliveryKey].each { |key| row[key] = identifier(row[key]) if row.key?(key) }
    assert Time.parse(row.delete(:createdAt)) if row.key?(:createdAt)
    assert_operator row.delete(:duration), :>=, 0 if row.key?(:duration)
  end

  def identifier(id)
    assert_match UUID, id
    @ids[id] ||= @ids.size
  end
end

class HookTransportTest < Minitest::Test
  Hooks = Molecule::Providers::Hooks

  def test_private_targets
    transport = Hooks::Transport.new
    %w[http://127.0.0.1 http://[::1] http://10.0.0.1 http://localhost ftp://example.org].each do |url|
      assert_equal 0, transport.call(url, '{}', {}, 1000)
    end
  end

  def test_post_transport
    server = TCPServer.new('127.0.0.1', 0)
    receiver = Thread.new { receive(server) }
    send_post(server)
    headers, body = receiver.value
    assert_match %r{POST /orders[?]source=test HTTP/1.1}, headers
    assert_match(/X-Test: example/i, headers)
    assert_equal 'sample', body
  ensure
    server&.close
    receiver&.kill
  end

  private

  def send_post(server)
    url = "http://hooks.example.org:#{server.addr[1]}/orders?source=test"
    client = Hooks::Transport.new
    client.stub(:resolve_public_address, { address: '127.0.0.1' }) do
      assert_equal 302, client.call(url, 'sample', { 'X-Test' => 'example' }, 2000)
    end
  end

  def receive(server)
    socket = server.accept
    headers = socket.gets("\r\n\r\n")
    body = socket.read(headers[/Content-Length: (\d+)/i, 1].to_i)
    socket.write("HTTP/1.1 302 Found\r\nLocation: /next\r\nContent-Length: 0\r\n\r\n")
    [headers, body]
  ensure
    socket&.close
  end
end
