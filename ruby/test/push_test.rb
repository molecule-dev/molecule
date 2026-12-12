# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/push_notifications'

class PushTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/push.mjs'))
  raise 'Published push reference unavailable' unless status.success?

  REF = JSON.parse(output, symbolize_names: true)
  API = Molecule::PushNotifications
  Adapter = Struct.new(:name, :calls) do
    def send(*args) = { name:, args: }
    def send_many(*args) = calls << args
    def configure(config) = calls << config
    def public_key = name
    def generate_vapid_keys = { publicKey: name }
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_devices
    assert_equal REF[:before], [API.provider?, API.native_provider?('fcm')]
    check_targets(:missing)
    API.provider = Adapter.new('web', [])
    %w[fcm apn].each { |platform| API.set_native_provider(platform, Adapter.new(platform, [])) }
    assert_equal REF[:after], [API.provider?, API.native_provider?('fcm')]
    check_targets(:sent)
  end

  def test_web
    calls = []
    API.provider = Adapter.new('web', calls)
    API.configure(a: 1)
    API.send_many([REF[:targets].first[:pushSubscription]], { title: 'T' }, { ttl: 1 })
    assert_equal REF[:calls], calls
  end

  def test_keys
    API.provider = Adapter.new('web', [])
    keys = [API.public_key, API.fetch_public_key, API.generate_vapid_keys]
    replacement = Adapter.new('new', [])
    replacement.define_singleton_method(:fetch_public_key) { 'remote' }
    API.provider = replacement
    assert_equal REF[:keys], keys << API.fetch_public_key
  end

  private

  def check_targets(key)
    results = API.send_to_devices(REF[:targets], { title: 'T' }, { ttl: 1 })
    results.each { |item| item[:error] = item[:error].message if item[:error] }
    assert_equal REF.fetch(key), results
  end
end
