# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'
require_relative 'reference/hosted'

class HostedMonitorTest < Minitest::Test
  include HostedReference

  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted-monitor.mjs'))
  raise 'Published uptime provider unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  FACTORIES = Hosted::FACTORIES
  PREFIX = ''
  INPUT = :args

  def outcome(provider, method, args)
    operation = method.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    { result: provider.public_send(operation, *args) }
  rescue Hosted::ServiceError => e
    { message: e.message, status: e.status, errorKey: e.error_key }.compact
  end

  def test_monitor = verify('uptime', Hosted::Monitor, 45_000)
end
