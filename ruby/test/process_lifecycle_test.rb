# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/process_lifecycle'

class ProcessLifecycleTest < Minitest::Test
  API = Molecule::ProcessLifecycle
  CALLS = %i[is_ready is_live is_draining start_draining begin_request in_flight_requests
             run_shutdown_hooks run_warmup is_warm run_drain_hooks].freeze

  class Recorder
    def initialize(id, trace)
      @id = id
      @trace = trace
    end

    API::TYPES.each do |name|
      define_method(name) do |item|
        @trace << [@id, name.to_s, item]
        -> { @trace << [@id, 'remove', name.to_s, item] }
      end
    end

    CALLS.each do |name|
      define_method(name) do |*args|
        @trace << ['call', name.to_s, *args]
        [@id, name.to_s, *args]
      end
    end
  end

  def teardown
    API.reset_registrations_for_tests
    Molecule::Bond.reset
  end

  def test_registrations
    raw, status = Open3.capture2('node', File.join(__dir__, 'reference/lifecycle.mjs'))
    assert status.success?
    @trace = [API.provider?]
    @trace << assert_raises(Molecule::Bond::ConfigurationError) { API.provider }.message
    registrations
    assert_equal JSON.parse(raw), @trace
  end

  def registrations
    API.register_drain_hook('cancelled').call
    early = API::TYPES.reverse.map { |name| API.public_send(name, 'early') }
    install_first
    late = API::TYPES.map { |name| API.public_send(name, 'late') }
    2.times { early.first.call }
    swap
    (early + late).each(&:call)
    reset
  end

  def install_first
    API.provider = Recorder.new(1, @trace)
    @trace << API.provider?
  end

  def swap
    API.provider = Recorder.new(2, @trace)
    CALLS.each do |name|
      args = %i[start_draining run_shutdown_hooks run_drain_hooks].include?(name) ? ['shutdown'] : []
      @trace << API.public_send(name, *args)
    end
  end

  def reset
    API.provider = Recorder.new(3, @trace)
    API.register_warmup_step('before reset')
    API.reset_registrations_for_tests
    API.provider = Recorder.new(4, @trace)
  end
end
