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
    headers = {}
    while (line = socket.gets) != "\r\n"
      key, value = line.strip.split(': ', 2)
      headers[key.downcase] = value
    end
    body = socket.read(headers['content-length'].to_i)
    echo = JSON.generate([method, path, headers['content-type'], headers['x-test'], body])
    write_response(socket, path, echo)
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
