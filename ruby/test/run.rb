# frozen_string_literal: true

require 'json'
require 'minitest'

# A skipped, filtered out or renamed contract cannot support a parity claim.
class EvidenceReporter < Minitest::AbstractReporter
  def initialize
    super
    evidence = JSON.parse(File.read(File.expand_path('../parity-evidence.json', __dir__)))
    @pending = evidence.values.flat_map { |port| port.fetch('checks') }
  end

  def record(result)
    return unless result.passed? && result.assertions.positive?

    @pending.delete_if do |check|
      check.fetch('case') == "#{result.klass}##{result.name}" &&
        File.expand_path(check.fetch('path'), File.dirname(__dir__)) == File.expand_path(result.source_location.first)
    end
  end

  def report
    @pending.each { |check| warn "Missing passing evidence for #{check.fetch('case')}" }
  end

  def passed?
    @pending.empty?
  end
end

module Minitest
  def self.plugin_evidence_init(_options)
    reporter << EvidenceReporter.new
  end
end

Minitest.load_plugins
Minitest.extensions << 'evidence'
Dir[File.join(__dir__, '**/*_test.rb')].each { |file| require file }
