# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule'
require_relative 'realtime_checks'

class CoreTest < Minitest::Test
  include RealtimeChecks

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/core.mjs'))
  raise 'Cannot load published provider interfaces' unless status.success?

  JSON.parse(output).each do |name, trace|
    define_method("test_#{name.tr('-', '_')}") do
      load File.expand_path("../lib/molecule/core/#{name.tr('-', '_')}.rb", __dir__)
      core = Molecule.const_get(name.split('-').map(&:capitalize).join)
      check_missing(name, core, trace)
      check_calls(name, core, trace)
      check_replacement(name, core, trace)
      check_unsupported(core, trace)
      check_helpers(name, core, trace)
    ensure
      Molecule::Bond.unexpect_bond(name)
      Molecule::Bond.unbond(name)
    end
  end

  ALIASES = {
    'getRooms' => 'rooms',
    'setUser' => 'scope_user', 'getAllStatuses' => 'all_statuses',
    'setTenant' => 'select_tenant', 'getTenant' => 'tenant', 'getTenantMiddleware' => 'tenant_middleware',
    'setFlag' => 'save_flag', 'getAllFlags' => 'all_flags'
  }.freeze

  private

  def check_helpers(name, core, trace)
    check_pending if name == 'realtime'
    trace.fetch('validation', []).each { |item, valid| assert_equal valid, core.validation_error?(item) }
    refute core.supports_reply if name == 'emails-inbound'
  end

  def check_missing(name, core, trace)
    assert_equal trace.fetch('before'), core.provider?
    error = assert_raises(Molecule::Bond::ConfigurationError) { core.provider }
    assert_equal trace.fetch('error'), error.message
    assert_nil core.get_optional_provider if trace.key?('optional')
    check_idle(core, trace)
    check_expectations(name, trace)
  end

  def check_idle(core, trace)
    return unless trace.key?('idle')

    assert_equal trace.fetch('idle'), [core.leader?, core.leadership_state, core.release_leadership]
  end

  def check_expectations(name, trace)
    if trace.fetch('required')
      problem = assert_raises(Molecule::Bond::ConfigurationError) { Molecule::Bond.validate_bonds }
      assert_includes problem.message, name
    else
      assert_nil Molecule::Bond.validate_bonds
    end
  end

  def check_calls(name, core, trace)
    calls = trace.fetch('calls')
    refute_empty calls
    instance = recorder(calls)
    core.provider = instance
    assert_equal trace.fetch('installed'), Molecule::Bond.get(name).equal?(instance) && core.provider.equal?(instance)
    check_operations(core, calls)
  end

  def check_operations(core, calls)
    calls.each do |call|
      result = core.public_send(ruby_method(call.fetch('key')), *call.fetch('args'))
      assert_equal call.fetch('received'), @received
      assert_equal [call.fetch('result')], [result]
    end
  end

  def recorder(calls)
    instance = Object.new
    calls.each do |call|
      key = call.fetch('received').fetch('operation')
      record = ->(args) { @received = { 'operation' => key, 'received' => args } }
      instance.define_singleton_method(ruby_method(key, provider: true)) do |*args|
        record.call(args)
      end
    end
    instance
  end

  def ruby_method(key, provider: false)
    return ALIASES.fetch(key) if !provider && ALIASES.key?(key)
    return 'enabled?' if key == 'isEnabled'
    return 'leader?' if key == 'isLeader'

    key.gsub(/([a-z0-9])([A-Z])/, '\1_\2').downcase
  end

  def check_unsupported(core, trace)
    trace.fetch('unsupported').each do |call|
      core.provider = Object.new
      error = assert_raises(Molecule::Bond::ConfigurationError) do
        core.public_send(ruby_method(call.fetch('key')), *call.fetch('args'))
      end
      assert_equal call.fetch('error'), error.message
    end
  end

  def check_replacement(name, core, trace)
    original = core.provider
    Molecule::Bond.bond(name, Object.new)
    assert_equal trace.fetch('replaced'), !original.equal?(core.provider)
    core.provider = nil
    assert_equal trace.fetch('reset'), core.provider?
  end
end
