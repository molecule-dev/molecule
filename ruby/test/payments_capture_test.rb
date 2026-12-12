# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/payments_capture'

class PaymentsCaptureTest < Minitest::Test
  Capture = Molecule::Providers::PaymentsCapture

  def test_lifecycle
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/payments_capture.mjs'))
    assert status.success?
    fixture = JSON.parse(output, symbolize_names: true)
    @provider = simulator(fixture)
    fixture.fetch(:trace).each { |step| compare(step) }
    assert_equal fixture.fetch(:ledger), @provider.captured
  end

  def simulator(fixture)
    Capture.new(ledger: Capture::Ledger.new, catalog: fixture.fetch(:catalog),
                webhook_secret: fixture.fetch(:webhookSecret), strict_catalog: true,
                auto_complete_checkout: false, now: -> { @time })
  end

  def test_atomic_checkout
    provider = Capture.new(ledger: Capture::Ledger.new)
    threads = Array.new(10) { Thread.new { provider.update_subscription(userId: 'u', newProductId: 'p') } }
    assert_equal(1, threads.map(&:value).count { |result| result[:checkoutUrl] })
    check_snapshot(provider)
  end

  def check_snapshot(provider)
    provider.captured[:subscriptions].clear
    assert_equal 1, provider.captured[:subscriptions].length
    provider.clear
    assert provider.captured.values.all?(&:empty?)
  end

  def compare(step)
    @time = step.fetch(:time)
    method = step.fetch(:method).gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    result = execute(method, step.fetch(:args).dup)
    assert_equal [step.fetch(:result)], [JSON.parse(JSON.generate(result), symbolize_names: true)], method
  end

  def execute(method, args)
    kwargs = args.last.is_a?(Hash) && !%w[handle_webhook_event parse_notification].include?(method) ? args.pop : {}
    @provider.public_send(method, *args, **kwargs)
  rescue Capture::Error => e
    [e.error_key, e.status_code, e.message]
  end
end
