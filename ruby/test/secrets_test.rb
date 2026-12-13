# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'open3'
require_relative '../lib/molecule/secrets'
require_relative '../lib/molecule/providers/environment'

module SecretFixtures
  API = Molecule::Secrets
  ENV_PROVIDER = Molecule::Providers::Environment
  KEYS = %w[MLCL_LOCAL_ONE MLCL_LOCAL_TWO MLCL_LOCAL_THREE MLCL_LOCAL_FOUR].freeze
  ENTRIES = [{ key: KEYS[0], pattern: '^valid$' }, { key: KEYS[1], required: true },
             { key: KEYS[2], helpUrl: 'https://example.test', description: 'test key' },
             { key: KEYS[3], required: false }].freeze
  ESCAPED = "café\n\t\\\"# end"
  Service = Data.define(:service, :secrets)

  def fixture
    paths = %w[base override].map { |file| File.join(@dir, file) }
    File.write(paths.first, "# comment\n#{KEYS[0]}=base\n#{KEYS[1]}=second\n")
    File.write(paths.last, "#{KEYS[0]}='layer'\n")
    paths
  end

  def reference
    path = File.join(__dir__, 'reference/secrets.mjs')
    input = JSON.generate(entries: ENTRIES, layers: fixture, escaped: ESCAPED)
    output, status = Open3.capture2('node', path, stdin_data: input)
    raise 'Published secret reference failed' unless status.success?

    JSON.parse(output)
  end

  def check(key, actual)
    assert_equal @expected.fetch(key), JSON.parse(JSON.generate(actual))
  end

  def setup
    @before = ENV.to_h
    KEYS.each { |key| ENV.delete(key) }
    ENV[KEYS.first] = 'environment'
    @dir = Dir.mktmpdir
    @expected = reference
    @layers = fixture
    @provider = ENV_PROVIDER.new(layers: @layers)
    API.register_secrets(ENTRIES)
  end

  def teardown
    ENV.replace(@before)
    FileUtils.remove_entry(@dir)
    Molecule::Bond.reset
  end
end

class SecretsTest < Minitest::Test
  include SecretFixtures

  def test_registry
    check('common', API::DATA.fetch('common'))
    check('registered', API.definitions(KEYS + ['UNDEFINED_TEST_492']))
    service = Service.new('demo', ENTRIES)
    API.register_provisioner(service)
    assert_same service, API.provisioner('demo')
    check('service', API.provisioner_for(KEYS.first).service)
    assert_includes API.provisioners, service
  end

  def test_validation
    check('fromEnv', API.get(KEYS.first))
    API.provider = @provider
    check('validations', API.validate(ENTRIES))
    check('configured', API.configured?(ENTRIES))
    check('required', assert_raises(KeyError) { API.get_required(KEYS[2]) }.message)
  end

  def test_problem
    error = API.config_not_configured_error(KEYS[2], 'sample')
    check('problem', [error.message, error.error_key, error.status_code])
  end

  def test_report
    API.provider = @provider
    logs = []
    logger = Object.new
    %i[info warn].each { |key| logger.define_singleton_method(key) { |text| logs << text } }
    Molecule::Bond.bond(:logger, logger)
    report = API.log_config_report(API.build_config_report(KEYS))
    check('report', report)
    check('logs', logs)
    refute_includes JSON.generate(report), 'environment'
  end

  def test_layers
    API.provider = @provider
    check('many', API.get_many(KEYS).compact)
    check('override', ENV_PROVIDER.new(layers: @layers, override: true).get_many(KEYS).compact)
    API.resolve_all(KEYS)
    check('synced', ENV.fetch(KEYS[1]))
    assert_equal 'environment', ENV.fetch(KEYS[0])
  end

  def test_writes
    path = @layers.last
    @provider.set(KEYS[2], ESCAPED)
    check('mode', File.stat(path).mode & 0o777)
    check('serialized', File.read(path))
    check('read', ENV_PROVIDER.new(layers: @layers, override: true).get(KEYS[2]))
    check_delete(path)
  end

  def check_delete(path)
    @provider.delete(KEYS[2])
    check('after', File.read(path))
    refute ENV.key?(KEYS[2])
  end

  def test_invalid
    errors = [['1BAD', 'value'], ['BAD-KEY', 'value'], ['BAD', "v\0x"]].map do |key, value|
      assert_raises(TypeError) { @provider.set(key, value) }.message
    end
    check('errors', errors)
  end
end
