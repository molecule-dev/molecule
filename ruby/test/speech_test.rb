# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'timeout'
require_relative '../lib/molecule/providers'

class SpeechTest < Minitest::Test
  Speech = Molecule::Providers::Speech
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/speech.mjs'))
  raise 'Published speech providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_openai
    REF.fetch(:openai).each { |trace| compare_audio(Speech::OpenAI, trace) }
  end

  def test_elevenlabs
    REF.fetch(:elevenlabs).each { |trace| compare_audio(Speech::ElevenLabs, trace) }
  end

  def test_live_stream
    Molecule::HTTP.client = Molecule::HTTP::DEFAULT
    with_audio_server { |server, gate| check_audio_stream(server, gate) }
  end

  def get(url, **opts) = exchange('GET', url, nil, opts)
  def post(url, body, **opts) = exchange('POST', url, body, opts)

  private

  def with_audio_server
    server = TCPServer.new('127.0.0.1', 0)
    gate = Thread::Queue.new
    worker = Thread.new { stream_audio(server, gate) }
    yield server, gate
  ensure
    gate << true
    server.close
    worker.value
  end

  def check_audio_stream(server, gate)
    provider = Speech::ElevenLabs.new(apiKey: 'fixture', baseUrl: "http://127.0.0.1:#{server.addr[1]}")
    parts = Timeout.timeout(5) { consume_stream(provider, gate) }
    assert_equal 'abcdef', parts.join
    assert_operator parts.size, :>=, 2
  end

  def consume_stream(provider, gate)
    provider.synthesize_stream(text: 'hello').map do |part|
      gate << true
      part
    end
  end

  def stream_audio(server, gate)
    socket = server.accept
    header = +''
    header << socket.gets until header.end_with?("\r\n\r\n")
    socket.read(header[/content-length: (\d+)/i, 1].to_i)
    socket.write("HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabc")
    gate.pop
    socket.write('def')
  ensure
    socket&.close
  end

  def exchange(verb, url, body, opts)
    status, payload = @trace.fetch(:replies).fetch(@calls.length)
    headers = opts.fetch(:headers).transform_keys(&:to_sym)
    body = decode_form(body, headers.delete(:'content-type')) if body.is_a?(String)
    @calls << [url, verb, headers, body]
    data = audio_data(payload)
    { status:, data:, headers: { 'retry-after' => '0', 'content-type' => 'audio/test' } }
  end

  def audio_data(payload)
    case payload
    when Array then payload.pack('C*')
    when String then payload
    else JSON.generate(payload)
    end
  end

  def decode_form(body, content_type)
    boundary = content_type.split('boundary=').last
    body.split("--#{boundary}")[1...-1].map do |part|
      headers, data = part.delete_suffix("\r\n").split("\r\n\r\n", 2)
      name = headers[/name="([^"]+)"/, 1]
      filename = headers[/filename="([^"]+)"/, 1]
      filename ? [name, filename, headers[/Content-Type: (.+)/, 1], data.bytes] : [name, data]
    end
  end

  def compare_audio(klass, trace)
    @trace = trace
    @calls = []
    actual = execute_speech(klass, trace)
    assert_equal trace.fetch(:calls), @calls
    assert_equal trace.slice(:error, :result), actual
  end

  def execute_speech(klass, trace)
    provider = klass.new(**trace.fetch(:config), sleeper: ->(seconds) { assert_equal 0, seconds })
    method = trace.fetch(:method).gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    result = provider.public_send(method, *([trace[:arg]] unless method == 'list_voices'))
    encode_audio(result)
  rescue RuntimeError => e
    { error: e.message }
  end

  def encode_audio(result)
    result = result.to_a.join.bytes if result.is_a?(Enumerator)
    result[:audio] = result[:audio].bytes if result.is_a?(Hash) && result[:audio]
    { result: }
  end
end
