# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule'

class ServiceInterfacesTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/services.mjs'))
  raise 'Published reference failed' unless status.success?

  REFERENCE = JSON.parse(output)
  Store = Struct.new(:data) do
    def get(key, default = nil) = data.fetch(key, default)
    def get_required(key) = data.fetch(key)
    def has?(key) = data.key?(key)
    def delete(key) = data.key?(key).tap { data.delete(key) }

    def set(key, value, **)
      data[key] = value
    end
  end

  def teardown
    %i[cache config email].each { |slot| Molecule::Bond.unexpect_bond(slot) }
    Molecule::Bond.reset
  end

  def test_config
    require_relative '../lib/molecule/config'
    config = Molecule::Config
    missing('config', config)
    config.provider = Store.new({ 'key' => 'example' })
    REFERENCE.fetch('values').each { |values| check_conversion(config, values) }
    assert_equal 'example', config.get_required('key')
    assert config.has?('key')
    assert_raises(ArgumentError) { config.validate([]) }
  end

  def test_cache
    require_relative '../lib/molecule/cache'
    cache = Molecule::Cache
    missing('cache', cache)
    cache.provider = Store.new({})
    cache.set('false', false)
    trace = [cache.get('false'), cache.has?('false'), cache.get_or_set('false') { 42 }, cache.delete('false'),
             cache.get_or_set('false') { 42 }, cache.get('false')]
    assert_equal REFERENCE.fetch('cacheTrace'), trace
  end

  def test_email
    require_relative '../lib/molecule/emails'
    missing('email', Molecule::Emails)
    deliveries = []
    transport = Object.new
    transport.define_singleton_method(:send_mail) { |**message| deliveries << message }
    Molecule::Emails.transport = transport
    Molecule::Emails.send_mail(subject: 'one')
    change_transport(deliveries)
    Molecule::Emails.send_mail(subject: 'two')
    assert_equal(REFERENCE.fetch('deliveries'), deliveries.map { |item| item.transform_keys(&:to_s) })
  end

  def test_activity
    require_relative '../lib/molecule/activity'
    activity = Molecule::Activity
    trace = [activity.sink?, activity.sink]
    activity.record('id' => 'ignored')
    sink = Object.new
    sink.define_singleton_method(:record) { |event| trace << event }
    activity.sink = sink
    trace << activity.sink?
    activity.record('id' => 'collected')
    assert_equal REFERENCE.fetch('activityTrace'), trace
  end

  private

  def missing(name, interface)
    refute interface.provider?
    error = assert_raises(Molecule::Bond::ConfigurationError) { interface.provider }
    assert_equal REFERENCE.fetch(name), error.message
  end

  def check_conversion(config, values)
    value = values.first
    config.provider.set('test', value) if value
    key = value ? 'test' : 'absent'
    actual = [value, config.get_string(key, 'missing'), config.get_number(key, 42), config.get_boolean(key, true),
              config.get_json(key, 'missing')]
    assert_equal values, actual
  end

  def change_transport(deliveries)
    transport = Object.new
    transport.define_singleton_method(:send_mail) { |**message| deliveries << message.merge(updated: true) }
    Molecule::Bond.bond(:email, transport)
  end
end
