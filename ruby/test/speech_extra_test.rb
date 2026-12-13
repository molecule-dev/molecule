# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/speech/audio8'
require_relative '../lib/molecule/providers/speech/confucius4'
require_relative '../lib/molecule/providers/speech/llm'
require_relative '../lib/molecule/providers/speech/nemo_speech'
require_relative '../lib/molecule/providers/speech/whistle'
require_relative 'reference/media_form'

# Scripted WebSocket double matching the reference script's onConnect/onSend traces.
module ScriptedSpeechSocket
  # Minimal socket returned by the scripted factory.
  class FakeSocket
    def initialize(script, handlers, sent)
      @script = script
      @handlers = handlers
      @sent = sent
      @index = 0
    end

    def send(data)
      @sent << encode_frame(data)
      steps = @script[:onSend]&.fetch(@index.to_s.to_sym, nil)
      @index += 1
      trigger(steps)
    end

    def close(_code = 1000, _reason = '') = nil

    def trigger(steps)
      Array(steps).each { |step| fire(step) }
    end

    private

    def encode_frame(data)
      if data.encoding == Encoding::BINARY
        return { kind: 'bin', length: data.bytesize, head: data.byteslice(0, 8).bytes }
      end

      parse_text(data)
    end

    def parse_text(data)
      parsed = JSON.parse(data, symbolize_names: true)
      parsed[:requestId] = '<uuid>' if parsed[:requestId].is_a?(String)
      { kind: 'json', data: parsed }
    rescue JSON::ParserError
      { kind: 'text', data: }
    end

    def fire(step)
      return @handlers[:on_open].call if step[:open]
      return @handlers[:on_message].call(format_msg(step[:msg])) if step.key?(:msg)

      fire_terminal(step)
    end

    def fire_terminal(step)
      return @handlers[:on_close].call(step[:close], step[:reason] || '') if step.key?(:close)

      @handlers[:on_error].call(step[:error]) if step.key?(:error)
    end

    def format_msg(msg) = msg.is_a?(String) ? msg : JSON.generate(msg)
  end

  def scripted_factory(script, sent, meta)
    lambda do |url, headers, handlers|
      meta << { url:, headers: headers.transform_keys(&:to_sym) }
      socket = FakeSocket.new(script, handlers, sent)
      Thread.new { socket.trigger(script[:onConnect]) }
      socket
    end
  end
end

# Fake in-process Whistle engine capturing call arguments and returning scripted passes.
class FakeWhistleEngine
  attr_reader :calls

  def initialize(replies)
    @replies = replies.dup
    @calls = []
  end

  def transcribe(pcm, opts = {})
    @calls << { name: 'needle_transcribe', len: pcm.length, lang: opts[:language],
                kw: opts[:keywords], wt: opts[:word_timestamps] ? 1 : 0 }
    @replies.shift
  end

  def stream_process(pcm, opts = {})
    @calls << { name: 'needle_stream_transcribe_process', len: pcm.length,
                lang: opts[:language], kw: opts[:keywords] }
    @replies.shift
  end

  def stream_stop
    @calls << { name: 'needle_stream_transcribe_stop' }
    @replies.shift
  end
end

# Execution and comparison helpers for SpeechExtraTest.
module SpeechExtraHelpers
  private

  def compare_socket_provider(klass, trace)
    sent = []
    meta = []
    factory = scripted_factory(trace.fetch(:script), sent, meta)
    actual = run_socket(klass.new(**trace.fetch(:config), socketFactory: factory), trace)
    assert_equal trace.fetch(:meta), meta
    assert_equal trace.fetch(:sent), sent
    assert_equal trace.slice(:result, :error, :status), actual
  end

  def run_socket(provider, trace)
    { result: call_socket(provider, trace) }
  rescue Molecule::Providers::Speech::Audio8SpeechError,
         Molecule::Providers::Speech::Confucius4SpeechError => e
    { error: e.message, status: e.status }
  rescue StandardError => e
    { error: e.message }
  end

  def call_socket(provider, trace)
    return provider.transcribe(trace.fetch(:arg)) if trace[:method] == 'transcribe'

    arg = trace[:arg] || { chunks: trace[:chunks], params: trace[:params] }
    provider.transcribe_stream(arg.fetch(:chunks), arg.fetch(:params)).to_a
  end

  def compare_llm(trace)
    calls = []
    ai = Object.new
    ai.define_singleton_method(:chat) do |**req|
      calls << req
      trace.fetch(:events)
    end
    actual = run_llm(Molecule::Providers::Speech::Llm.new(**trace.fetch(:config), ai:), trace.fetch(:params))
    assert_equal trace.fetch(:calls), calls
    assert_equal trace.slice(:result, :error, :errorKey), actual
  end

  def run_llm(provider, params)
    { result: provider.transcribe(params) }
  rescue Molecule::Providers::Speech::Llm::ModelError => e
    { error: e.message, errorKey: e.error_key }
  rescue StandardError => e
    { error: e.message }
  end

  def compare_nemo_http(trace)
    @trace = trace
    @calls = []
    actual = run_nemo_http(Molecule::Providers::Speech::NemoSpeech.new(**trace.fetch(:config)), trace)
    assert_equal trace.fetch(:calls), @calls
    assert_equal trace.slice(:result, :error, :status, :code), actual
  end

  def run_nemo_http(provider, trace)
    { result: provider.public_send(trace.fetch(:method), trace.fetch(:arg)) }
  rescue Molecule::Providers::Speech::NemoSpeechError => e
    { error: e.message, status: e.status, code: e.code }.compact
  rescue StandardError => e
    { error: e.message }
  end

  def compare_whistle_wav(item)
    actual = decode_whistle_sample(item.fetch(:bytes))
    assert_equal item.slice(:result, :error, :code), actual
  end

  def decode_whistle_sample(bytes)
    decoded = Molecule::Providers::Speech::WhistleWav.decode_wav_to_mono_16k(bytes)
    { result: { length: decoded[:samples].length, head: decoded[:samples].first(6),
                sampleRate: decoded[:sampleRate], duration: decoded[:duration],
                sourceSampleRate: decoded[:sourceSampleRate] } }
  rescue Molecule::Providers::Speech::WhistleWavError => e
    { error: e.message, code: e.code }
  end

  def compare_whistle(trace)
    engine = FakeWhistleEngine.new(trace.fetch(:replies))
    actual = run_whistle(Molecule::Providers::Speech::Whistle.new(**trace.fetch(:config), engine:), trace)
    assert_equal trace.fetch(:engineCalls), engine.calls
    assert_equal trace.slice(:result, :error, :code), actual
  end

  def run_whistle(provider, trace)
    { result: call_whistle(provider, trace) }
  rescue Molecule::Providers::Speech::WhistleWavError,
         Molecule::Providers::Speech::WhistleEngineError => e
    { error: e.message, code: e.code }
  rescue StandardError => e
    { error: e.message }
  end

  def call_whistle(provider, trace)
    return provider.transcribe(trace.fetch(:arg)) if trace[:method] == 'transcribe'

    arg = trace.fetch(:arg)
    provider.transcribe_stream(arg.fetch(:chunks), arg.fetch(:params)).to_a
  end
end

# Parity tests for audio8, confucius4, llm, nemo-speech and whistle speech providers.
class SpeechExtraTest < Minitest::Test
  include MediaForm
  include ScriptedSpeechSocket
  include SpeechExtraHelpers

  Speech = Molecule::Providers::Speech
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/speech_extra.mjs'))
  raise 'Published extra speech providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def post(url, body, **opts)
    status_code, payload = @trace.fetch(:replies).fetch(@calls.length)
    headers = opts.fetch(:headers).transform_keys { |key| key.to_s.downcase.to_sym }
    decoded = decode_form(body, headers.delete(:'content-type'))
    @calls << [url, 'POST', headers, decoded]
    raise IOError, 'ECONNREFUSED' if status_code.zero?

    { status: status_code, data: payload.is_a?(String) ? payload : JSON.generate(payload), headers: {} }
  end

  def test_audio8
    REF.fetch(:audio8).each { |trace| compare_socket_provider(Speech::Audio8, trace) }
  end

  def test_confucius4
    REF.fetch(:confucius4).each { |trace| compare_socket_provider(Speech::Confucius4, trace) }
  end

  def test_llm
    REF.fetch(:llm).each { |trace| compare_llm(trace) }
  end

  def test_nemo_speech
    REF.fetch(:nemo).each do |trace|
      trace[:kind] == 'http' ? compare_nemo_http(trace) : compare_socket_provider(Speech::NemoSpeech, trace)
    end
  end

  def test_whistle
    REF.fetch(:whistleWav).each { |item| compare_whistle_wav(item) }
    REF.fetch(:whistle).each { |trace| compare_whistle(trace) }
  end
end
