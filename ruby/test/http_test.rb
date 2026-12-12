# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/http_fetch'

module HttpFixture
  def serve
    loop do
      socket = @server.accept
      next unless (line = socket.gets)

      respond(socket, line)
    rescue Errno::EPIPE, Errno::ECONNRESET
      # The client may abort a request.
    ensure
      socket&.close
    end
  rescue IOError
    nil
  end

  def respond(socket, request)
    method, path = request.split
    headers = read_headers(socket)
    return socket.wait_readable(2) if path == '/slow'

    body = socket.read(headers['content-length'].to_i)
    echo = JSON.generate([method, path, headers['content-type'], headers['x-test'], body])
    write_response(socket, path, echo)
  end

  def read_headers(socket)
    headers = {}
    while (line = socket.gets) != "\r\n"
      key, value = line.strip.split(': ', 2)
      headers[key.downcase] = value
    end
    headers
  end

  def write_response(socket, path, echo)
    code, body = { '/empty' => [204, ''], '/fail' => [422, echo], '/message' => [200, 'plain'],
                   '/move' => [302, ''] }.fetch(path, [200, echo])
    socket.write("HTTP/1.1 #{code} Status\r\n")
    socket.write("Location: /target\r\n") if code == 302
    socket.write("Content-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n#{body}")
  end
end

class HttpTest < Minitest::Test
  include HttpFixture

  API = Molecule::HTTP

  def setup
    @server = TCPServer.new('127.0.0.1', 0)
    @url = "http://127.0.0.1:#{@server.addr[1]}"
    @thread = Thread.new { serve }
  end

  def teardown
    @server.close
    @thread.join
    Molecule::Bond.reset
  end

  def test_bounded_streams
    options = { response_limits: { success: 5, error: 2 }, responseType: 'text' }
    [API::DEFAULT, Molecule::Providers::HttpFetch.new].each do |client|
      assert_equal 'plain', client.get("#{@url}/message", **options)[:data]
      assert_equal 200, assert_raises(API::ResponseLimit) { client.get(@url, **options) }.status
      assert_equal 422, assert_raises(API::ResponseLimit) { client.get("#{@url}/fail", **options) }.status
    end
  end

  def test_abort
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/http_abort.mjs'), @url)
    assert status.success?
    actual = [API::DEFAULT, Molecule::Providers::HttpFetch.new].flat_map do |client|
      %i[timeout abort both].map { |mode| cancel(client, mode) }
    end
    assert_equal JSON.parse(output), JSON.parse(JSON.generate(actual))
  end

  def cancel(client, mode)
    options = cancellation_options(mode)
    timer = schedule_abort(options[:signal]) if options[:signal]
    execute_cancel(client, options)
  ensure
    timer&.join
  end

  def cancellation_options(mode)
    signal = API::Signal.new
    options = {}
    options[:timeout] = 60 unless mode == :abort
    options[:signal] = signal unless mode == :timeout
    options
  end

  def schedule_abort(signal)
    Thread.new do
      sleep 0.02
      signal.abort
    end
  end

  def execute_cancel(client, options)
    client.get("#{@url}/slow", **options)
  rescue API::AbortError => e
    ['AbortError', e.message, false, nil]
  rescue API::Error => e
    ['Error', e.message, e.timeout?, e.request]
  end

  def test_transport
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/http.mjs'), @url)
    assert status.success?
    check_traces(JSON.parse(output, symbolize_names: true))
  end

  def check_traces(fixture)
    fixture.fetch(:traces).each do |trace|
      API.client = Molecule::Providers::HttpFetch.new if trace.fetch(:bonded)
      assert_equal trace.fetch(:bonded), API.client?
      fixture.fetch(:operations).zip(trace.fetch(:trace)).each { |operation, result| compare(operation, result) }
    end
  end

  def compare(operation, expected)
    method, path, *args = operation
    options = args.pop.merge(baseURL: @url)
    actual = execute(method == 'del' ? 'delete' : method, path, args, options)
    assert_equal expected, JSON.parse(JSON.generate(actual), symbolize_names: true), operation.inspect
  end

  def execute(method, path, args, options)
    API.public_send(method, path, *args, **options)
  rescue API::Error => e
    [e.message, e.response]
  rescue JSON::ParserError
    'invalid'
  end
end
