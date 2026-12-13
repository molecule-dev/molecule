# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/loggers/pino'
require_relative '../lib/molecule/providers/loggers/winston'
require_relative '../lib/molecule/providers/queue/sqs'

# In-memory writable sink for logger tests.
class MemoryLogSink
  attr_reader :chunks

  def initialize = @chunks = []

  def write(chunk)
    @chunks << chunk
    chunk.bytesize
  end

  def parsed = @chunks.map { |chunk| JSON.parse(chunk, symbolize_names: true) }
end

# Fake SQS HTTP transport recording signed AWS JSON 1.0 requests and returning canned replies.
class FakeSqsTransport
  QUEUE_URLS = %w[http://sqs.local/000/jobs http://sqs.local/000/events.fifo].freeze

  attr_reader :calls

  def initialize = @calls = []

  def call(_url, headers, raw_body)
    target = headers['x-amz-target'].to_s.delete_prefix('AmazonSQS.')
    body = raw_body.empty? ? {} : JSON.parse(raw_body)
    @calls << { target:, body:, signed: headers['authorization'].to_s.start_with?('AWS4-HMAC-SHA256 ') }
    respond(target, body)
  end

  private

  def respond(target, body)
    case target
    when 'GetQueueUrl' then reply_queue_url(body['QueueName'])
    when 'GetQueueAttributes' then reply_queue_attributes(body)
    when 'CreateQueue' then [200, JSON.generate(QueueUrl: "http://sqs.local/000/#{body['QueueName']}")]
    when 'ListQueues' then [200, JSON.generate(QueueUrls: QUEUE_URLS)]
    else respond_message_ops(target, body)
    end
  end

  def respond_message_ops(target, body)
    case target
    when 'SendMessage' then [200, JSON.generate(MessageId: "srv-#{@calls.length}")]
    when 'SendMessageBatch' then reply_batch(body['Entries'])
    when 'ReceiveMessage' then reply_receive
    else [200, '{}']
    end
  end

  def reply_queue_url(name)
    return reply_missing_url(name) if %w[missing-strict missing-auto].include?(name)

    [200, JSON.generate(QueueUrl: "http://sqs.local/000/#{name}")]
  end

  def reply_missing_url(name)
    return [200, JSON.generate(QueueUrl: 'http://sqs.local/000/missing-auto')] if auto_created?(name)

    [400, JSON.generate(__type: 'com.amazonaws.sqs#QueueDoesNotExist',
                        message: 'The specified queue does not exist.')]
  end

  def auto_created?(name)
    name == 'missing-auto' && @calls.any? { |c| c[:target] == 'CreateQueue' && c[:body]['QueueName'] == name }
  end

  def reply_queue_attributes(body)
    if (body['AttributeNames'] || []).include?('QueueArn')
      return [200, JSON.generate(Attributes: { QueueArn: 'arn:aws:sqs:us-east-1:000:dead-q' })]
    end

    [200, JSON.generate(Attributes: { ApproximateNumberOfMessages: '7' })]
  end

  def reply_batch(entries)
    ok = entries.map { |entry| { Id: entry['Id'], MessageId: "batch-#{entry['Id']}" } }
    [200, JSON.generate(Successful: ok)]
  end

  def reply_receive
    messages = [
      { MessageId: 'm-json', ReceiptHandle: 'rh-1', Body: JSON.generate(ok: true),
        MessageAttributes: { priority: { DataType: 'Number', StringValue: '5' } },
        Attributes: { ApproximateReceiveCount: '2', SentTimestamp: '1700000000000' } },
      { MessageId: 'm-raw', ReceiptHandle: 'rh-2', Body: 'plain text',
        Attributes: { ApproximateReceiveCount: '1' } }
    ]
    [200, JSON.generate(Messages: messages)]
  end
end

# Parity checks for @molecule/api-logger-pino.
module PinoChecks
  def verify_pino(ref)
    sink = MemoryLogSink.new
    log = Molecule::Providers::Loggers::Pino.create_logger(name: 'orders', level: :debug, destination: sink)
    emit_pino_samples(log, build_error('db timeout'))
    verify_pino_child(sink)
    actual = { records: sink.parsed.map { |rec| normalize_pino(rec) }, **check_pino_modes }
    assert_equal ref, normalize_json(actual)
  end

  def emit_pino_samples(log, err)
    log.trace('dropped')
    log.debug('booting')
    log.info('listening on', 8080)
    log.info('request', { method: 'GET', status: 200 })
    log.warn({ reqId: 'r-1' }, 'slow query', 250)
    log.error('query failed', err)
    log.error('wrapped failure', { error: err, code: 500 })
    log.error(err)
    log.info
  end

  def verify_pino_child(sink)
    child_sink = MemoryLogSink.new
    base = Molecule::Providers::Loggers::Pino.create_logger(name: 'orders', destination: child_sink)
    base.child(requestId: 'req-9').info('scoped')
    assert_equal 'req-9', child_sink.parsed.first[:requestId]
    assert_equal 7, sink.chunks.length
  end

  def check_pino_modes
    silent_sink = MemoryLogSink.new
    Molecule::Providers::Loggers::Pino.create_logger(level: :silent, destination: silent_sink).error('never')
    pass_sink = MemoryLogSink.new
    Molecule::Providers::Loggers::Pino.create_logger(destination: pass_sink).trace('all-through')
    { silentCount: silent_sink.chunks.length, passThroughLevels: pass_sink.parsed.map { |r| [r[:level], r[:msg]] } }
  end

  def normalize_pino(rec)
    out = rec.except(:time, :pid, :hostname, :err, :error).merge(hasMeta: pino_meta?(rec))
    out[:err] = summarize_err(rec[:err], 'db timeout') if rec[:err]
    out[:error] = summarize_err(rec[:error], 'db timeout') if rec[:error]
    out
  end

  def pino_meta?(rec)
    rec[:time].is_a?(Integer) && rec[:pid].is_a?(Integer) && rec[:hostname].is_a?(String)
  end
end

# Parity checks for @molecule/api-logger-winston.
module WinstonChecks
  def verify_winston(ref)
    all_sink, err_sink = run_winston_primary
    actual = { allLines: all_sink.parsed.map { |r| normalize_winston(r) },
               errLines: err_sink.parsed.map { |r| normalize_winston(r) },
               **check_winston_modes }
    assert_equal ref, normalize_json(actual)
  end

  def run_winston_primary
    all_sink = MemoryLogSink.new
    err_sink = MemoryLogSink.new
    log = Molecule::Providers::Loggers::Winston.create_logger(
      level: :debug, format: 'json',
      transports: [{ type: 'stream', options: { stream: all_sink } },
                   { type: 'stream', level: :error, options: { stream: err_sink } },
                   { type: 'stream', level: :silent, options: { stream: MemoryLogSink.new } }]
    )
    emit_winston_samples(log, build_error('disk full'))
    [all_sink, err_sink]
  end

  def emit_winston_samples(log, err)
    log.trace('dropped')
    log.debug('booting')
    log.info('port', 3000)
    log.info('request', { method: 'POST', ok: true })
    log.warn('warn', { code: 429 })
    log.error('write failed', err)
    log.error('wrapped', { error: err })
    log.error(err)
    log.info
  end

  def check_winston_modes
    silent_sink = MemoryLogSink.new
    winston_stream(silent_sink, level: :silent).error('suppressed')
    trace_sink = MemoryLogSink.new
    winston_stream(trace_sink).trace('traced')
    { silentCount: silent_sink.chunks.length,
      traceLevels: trace_sink.parsed.map { |r| [r[:level], r[:message]] },
      **check_winston_console_and_errors }
  end

  def check_winston_console_and_errors
    console_sink = MemoryLogSink.new
    winston_stream(console_sink, format: 'console').info('hello console', { a: 1 })
    bad_cfg = { transports: [{ type: 'stream', options: {} }] }
    bad_err = capture_error { Molecule::Providers::Loggers::Winston.create_logger(**bad_cfg) }
    { consoleMatches: /\A\d{2}:\d{2}:\d{2} .*info.*: hello console \{"a":1\}/.match?(console_sink.chunks.first),
      badStreamErr: bad_err }
  end

  def winston_stream(sink, **)
    transports = [{ type: 'stream', options: { stream: sink } }]
    Molecule::Providers::Loggers::Winston.create_logger(**, transports:)
  end

  def normalize_winston(rec)
    out = rec.except(:timestamp, :stack, :error).merge(
      hasTs: rec[:timestamp].is_a?(String),
      hasStack: rec[:stack].is_a?(String) && rec[:stack].include?('disk full')
    )
    out[:error] = summarize_err(rec[:error], 'disk full') if rec[:error]
    out
  end
end

# Parity checks for @molecule/api-queue-sqs.
module SqsChecks
  CREDS = { region: 'us-east-1', accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
            endpoint: 'http://127.0.0.1:4566' }.freeze

  def verify_sqs(ref)
    transport = FakeSqsTransport.new
    provider = Molecule::Providers::SqsQueueProvider.new(**CREDS, transport:)
    actual = exercise_sqs_queues(provider, transport)
    assert_equal ref, normalize_json(actual)
  end

  def exercise_sqs_queues(provider, transport)
    std_q, fifo_q, queue_list = setup_sqs_queues(provider)
    sends = exercise_sqs_sends(std_q, fifo_q)
    recvs = exercise_sqs_receive_and_admin(provider, std_q)
    missing = exercise_sqs_missing_and_auto(provider, transport)
    provider.close
    { calls: transport.calls, queueList: queue_list, **sends, **recvs, **missing }
  end

  def setup_sqs_queues(provider)
    std_q = provider.create_queue(
      'jobs', visibilityTimeout: 45.9, messageRetentionSeconds: 86_400,
              maxMessageSize: 65_536, deadLetterQueue: { name: 'dead-q', maxReceiveCount: 4 }
    )
    fifo_q = provider.create_queue('events', fifo: true)
    [std_q, fifo_q, provider.list_queues]
  end

  def exercise_sqs_sends(std_q, fifo_q)
    std_id = std_q.send_message(id: 'id-1', body: { task: 'email' },
                                attributes: { attempts: 3, kind: 'welcome' }, delaySeconds: 15)
    fifo_id = fifo_q.send_message(id: 'fifo-1', body: { seq: 1 }, groupId: 'grp-a')
    batch_ids = std_q.send_batch(Array.new(12) { |idx| { id: "b-#{idx}", body: { i: idx } } })
    { stdId: std_id, fifoId: fifo_id, batchIds: batch_ids }
  end

  def exercise_sqs_receive_and_admin(provider, std_q)
    empty_recv = std_q.receive(maxMessages: 0)
    received = std_q.receive(maxMessages: 25, visibilityTimeout: 60, waitTimeSeconds: 5)
    settle_deliveries(received)
    queue_size = std_q.size
    std_q.purge
    provider.delete_queue('jobs')
    { emptyRecv: empty_recv, received: received.map { |m| map_delivery(m) }, queueSize: queue_size }
  end

  def settle_deliveries(received)
    received[0].ack
    received[0].ack
    received[0].nack
    received[1].nack
    received[1].ack
  end

  def map_delivery(msg)
    { id: msg.id, body: msg.body, receiptHandle: msg.receipt_handle, attributes: msg.attributes,
      receiveCount: msg.receive_count, sentTimestamp: msg.sent_timestamp&.getutc&.iso8601(3) }
  end

  def exercise_sqs_missing_and_auto(provider, transport)
    strict_err = capture_sqs_err_name { provider.queue('missing-strict').send_message(body: 1) }
    auto = Molecule::Providers::SqsQueueProvider.new(**CREDS, transport:, autoCreateQueues: true)
    auto_id = auto.queue('missing-auto').send_message(id: 'a-1', body: { hi: 1 })
    auto.close
    { strictErrName: strict_err, autoId: auto_id }
  end

  def capture_sqs_err_name
    yield
    nil
  rescue Molecule::Providers::SqsServiceError => e
    e.name
  end
end

# Published-npm parity tests for logger-pino, logger-winston, and queue-sqs.
class LoggersSqsTest < Minitest::Test
  include PinoChecks
  include WinstonChecks
  include SqsChecks

  raw, err, status = Open3.capture3('node', File.join(__dir__, 'reference/loggers_sqs.mjs'))
  raise "Published loggers_sqs reference failed: #{err}" unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    @silent_logger = Object.new
    Molecule::Logger::LEVELS.take(5).each { |lvl| @silent_logger.define_singleton_method(lvl) { |*| nil } }
    Molecule::Logger.logger = @silent_logger
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_logger_pino = verify_pino(REF.fetch(:loggerPino))
  def test_logger_winston = verify_winston(REF.fetch(:loggerWinston))
  def test_queue_sqs = verify_sqs(REF.fetch(:queueSqs))

  private

  def summarize_err(entry, expected_msg)
    { message: entry[:message], hasStack: entry[:stack].is_a?(String) && entry[:stack].include?(expected_msg) }
  end

  def build_error(message)
    raise message
  rescue RuntimeError => e
    e
  end

  def normalize_json(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def capture_error
    yield
    nil
  rescue StandardError => e
    e.message
  end
end
