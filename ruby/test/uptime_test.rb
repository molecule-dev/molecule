# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/uptime'

# Serve the same bytes to both implementations, including a redirect loop and a truncated match.
module UptimeFixture
  def serve(server)
    loop do
      socket = server.accept
      respond(socket)
    rescue Errno::EPIPE, Errno::ECONNRESET
      next
    ensure
      socket&.close
    end
  rescue IOError
    nil
  end

  def respond(socket)
    method, path = socket.gets.split
    loop { break if socket.gets == "\r\n" }
    body = path == '/large' ? "#{'x' * 1_000_000}end" : 'hello'
    code, target = { '/move' => [303, '/'], '/loop' => [302, '/loop'], '/fail' => [500, nil],
                     '/refuse' => [302, 'file:///test'] }.fetch(path, [200, nil])
    socket.write("HTTP/1.1 #{code} Status\r\nServer: contract\r\nX-Private: hidden\r\n")
    socket.write("Location: #{target}\r\n") if target
    socket.write("Content-Type: text/plain\r\nContent-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n")
    socket.write(body) unless method == 'HEAD'
  end
end

class UptimeTest < Minitest::Test
  include UptimeFixture

  API = Molecule::Uptime
  SCRIPT = File.join(__dir__, 'reference/uptime.mjs')
  output, status = Open3.capture2('node', SCRIPT)
  raise 'Published uptime unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)
  Molecule::Bond.unexpect_bond(:uptime)

  def teardown
    Molecule::Bond.reset
  end

  def test_validation
    assert_equal REF[:missing], assert_raises(Molecule::Bond::ConfigurationError) { API.provider }.message
    REF[:validation].each { |spec, expected| assert_equal expected, API.validate(spec) }
    REF[:statuses].each { |spec, obs, expected| assert_equal expected, API.derive(obs, spec) }
  end

  def test_addresses
    REF[:addresses].each do |ip, v4, v6, bytes|
      assert_equal [v4, v6, bytes], [API.public_ipv4?(ip), API.public_ipv6?(ip), API.ipv6_bytes(ip)], ip
    end
    refute API.dialable?([{ address: '8.8.8.8', family: 4 }, { address: '::1', family: 6 }])
    assert_nil API.resolve_public_address('127.0.0.1')
  end

  def test_http
    server = TCPServer.new('127.0.0.1', 0)
    worker = Thread.new { serve(server) }
    output, status = Open3.capture2('node', SCRIPT, "http://127.0.0.1:#{server.addr[1]}")
    assert status.success?
    JSON.parse(output).fetch('probes').each { |row| compare(row) }
  ensure
    server&.close
    worker&.join
  end

  def install(row)
    API.provider = Molecule::Providers::UptimeFetch.new(allow_private_targets: row.fetch('allowPrivateTargets'))
  end

  def normalized(result) = JSON.parse(JSON.generate(result))

  def compare(row)
    install(row)
    result = API.probe(row.fetch('spec').transform_keys(&:to_sym))
    assert Time.iso8601(result.delete(:checkedAt))
    assert_equal row['timed'], !result.delete(:latencyMs).nil?
    assert_equal row['result'], normalized(result)
  end
end
