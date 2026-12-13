# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/capture_network'

class CaptureTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/capture.mjs'))
  raise 'Published capture packages unavailable' unless status.success?

  REF = JSON.parse(output)
  P = Molecule::Providers
  UUID = /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/
  TIME = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/

  def setup
    @events = []
    @sink = Object.new
    events = @events
    @sink.define_singleton_method(:record) { |event| events << event }
    Molecule::Activity.sink = @sink
    @env = %w[VAPID_PUBLIC_KEY MOLECULE_ACTIVITY_URL MOLECULE_ACTIVITY_MODE].to_h { |key| [key, ENV.fetch(key, nil)] }
  end

  def teardown
    @env.each { |key, value| ENV[key] = value }
    Molecule::Bond.reset
    Molecule::Analytics.reset_failure_throttle
  end

  def test_email
    exercise('email', P::Capture, :send_mail) do |provider|
      provider.send_mail(from: 'a@example.test', to: [{ address: 'b@example.test' }, 'c@example.test'],
                         subject: 'News', text: 'Hi')
    end
  end

  def test_sms
    exercise('sms', P::SmsCapture, :send) { |p| p.send('+15550100', 'hello', { tag: 'sample' }) }
    real = Object.new
    real.define_singleton_method(:send) do |to, *|
      raise 'bad' if to == 'bad'

      { to:, status: to == 'fail' ? 'failed' : 'sent' }
    end
    messages = %w[ok bad fail].map { |to| { to:, message: 'msg' } }
    compare('smsExtra', [P::SmsCapture.new.get_status('abc'), P::SmsCapture.new(real).send_bulk(messages)])
  end

  def test_push
    exercise('push', P::PushCapture, :send) do |p|
      p.send({ endpoint: 'https://example.test' }, { title: 'Title' }, { ttl: 1 })
    end
    ENV['VAPID_PUBLIC_KEY'] = 'sample'
    push = P::PushCapture.new
    error = assert_raises(RuntimeError) { push.generate_vapid_keys }
    bulk = push.send_many([{ endpoint: 'a' }, { endpoint: 'b' }], { title: 't' })
    compare('pushExtra', [error.message, push.public_key, push.fetch_public_key, bulk])
  end

  def test_channel
    exercise('channel', P::ChannelCapture, :send_message) { |p| p.send_message('abc', { text: 'msg' }) }
    channel = P::ChannelCapture.new
    compare('channelExtra', [channel.name, channel.parse_inbound({ a: 1 }),
                             channel.verify_webhook_signature({}, 'body'), channel.list_supported_features])
  end

  def test_webhook
    exercise('webhook', P::WebhookCapture, :dispatch) { |p| p.dispatch('renewed', { id: 'a' }) }
    webhook = P::WebhookCapture.new
    compare('webhookExtra', [webhook.register('url', ['e'], { secret: 'sample' }), webhook.retry('retry'),
                             webhook.get_delivery_log('a'), webhook.list])
  end

  def test_setup
    compare('setup', %w[off tee capture].map { |mode| configure(mode) })
  end

  private

  def configure(mode)
    real = transport(:send)
    Molecule::Bond.bond(:sms, real)
    ENV['MOLECULE_ACTIVITY_URL'] = mode == 'off' ? '' : 'http://127.0.0.1:1'
    ENV['MOLECULE_ACTIVITY_MODE'] = mode
    Molecule::ActivityCapture.setup
    sms = Molecule::Bond.get(:sms)
    configured = Molecule::Activity.sink?
    Molecule::Activity.sink = @sink
    [sms.equal?(real), configured, Molecule::Bond.bonded?(:channel), sms.send('n', 'msg')]
  end

  def transport(method, fail: false)
    target = Object.new
    target.define_singleton_method(method) do |*|
      raise 'test failure' if fail

      { ok: true }
    end
    target
  end

  def exercise(key, adapter, method)
    outcomes = [nil, transport(method), transport(method, fail: true)].map do |real|
      yield adapter.new(real)
    rescue RuntimeError => e
      e.message
    end
    assert_equal 3, @events.map { |item| item[:id] }.uniq.size
    compare(key, { events: @events, outcomes: })
  end

  def compare(key, actual)
    assert_equal normalize(REF.fetch(key)), normalize(actual)
  end

  def normalize(value)
    ids = {}
    JSON.parse(JSON.generate(value).gsub(UUID) { |id| ids[id] ||= "id#{ids.size}" }.gsub(TIME, 'timestamp'))
  end
end
