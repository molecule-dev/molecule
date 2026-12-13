# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative 'deployment_assertions'
require_relative '../lib/molecule'

class InterfacesTest < Minitest::Test
  include DeploymentAssertions

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/interfaces.mjs'))
  raise 'Published interfaces unavailable' unless status.success?

  JSON.parse(output, symbolize_names: true).each do |name, expected|
    define_method("test_#{name.to_s.tr('-', '_')}") do
      slot = name == :'agent-run' ? 'agent-runtime' : name.to_s
      load File.expand_path("../lib/molecule/interfaces/#{name.to_s.tr('-', '_')}.rb", __dir__)
      core = Molecule.const_get(name.to_s.split('-').map(&:capitalize).join)
      error = assert_raises(Molecule::Bond::ConfigurationError) { Molecule::Bond.validate_bonds }
      assert_includes error.message, slot
      assert_equal expected, exercise(core, slot)
      check_features(name)
    ensure
      clear_slots(name, slot)
    end
  end

  def clear_slots(name, slot)
    Molecule::Bond.unbond_all('content-classifier') if name == :'content-moderation'
    Molecule::Bond.unexpect_bond(slot)
    Molecule::Bond.unbond_all(slot)
  end

  def check_features(name)
    check_image_estimates if name == :ai
    check_capabilities if name == :'model-hosting'
  end

  def check_image_estimates
    instance = Object.new
    def instance.estimate_image_input_tokens(image) = image

    [-1, nil, Float::NAN, Float::INFINITY].each do |bound|
      input = { known: true, upper_bound_tokens: bound }
      assert_equal({ known: false }, Molecule::Ai.estimate_image_input_tokens(instance, input))
    end
    valid = { known: true, upper_bound_tokens: 0 }
    assert_equal valid, Molecule::Ai.estimate_image_input_tokens(instance, valid)
  end

  private

  def exercise(core, slot)
    trace = [capture(core)]
    register_named(core, trace) if core.respond_to?(:register)
    core.provider = 'explicit'
    trace << capture(core)
    Molecule::Bond.bond(slot, 'external')
    trace << capture(core)
    core.provider = nil
    trace << capture(core)
    classify(core, trace) if core.respond_to?(:classifier)
    trace
  end

  def classify(core, trace)
    core.classifier = 'first'
    trace << capture(core)
    core.classifier = nil
    trace << capture(core)
  end

  def register_named(core, trace)
    %w[first second].each do |id|
      core.register(id, id)
      trace << capture(core)
    end
  end

  def capture(core)
    state = { required: required(core), current: core.provider, has: core.provider? }
    state[:classifier] = classifier_state(core) if core.respond_to?(:classifier)
    state[:channels] = channels(core) if core.respond_to?(:require_provider_by_name)
    return state unless core.respond_to?(:providers)

    state.merge(names: core.providers.keys, first: core.provider_by_name('first'), hasSecond: core.provider?('second'))
  end

  def classifier_state(core)
    [core.classifier, core.classifier?, core.require_classifier]
  rescue Molecule::Bond::ConfigurationError => e
    [core.classifier, core.classifier?, e.message]
  end

  def channels(core)
    %w[first missing].map do |id|
      core.require_provider_by_name(id)
    rescue Molecule::Bond::ConfigurationError => e
      e.message
    end
  end

  def required(core)
    core.require_provider
  rescue Molecule::Bond::ConfigurationError => e
    e.message
  end
end
