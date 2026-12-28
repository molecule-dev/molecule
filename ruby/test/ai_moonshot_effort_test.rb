# frozen_string_literal: true

require 'minitest/autorun'
require_relative '../lib/molecule/providers/ai/chat_vendors'

# kimi-k3.2-flash takes five reasoning_effort levels where the other Kimi K3 ids take
# three. Only a level the CATALOG model documents is sent: Moonshot answers an
# undocumented one with 200 and ignores it, so the turn would run at the upstream
# default, max (the provider's own Model Parameter Reference, every level served live
# 2026-12-28).
class AiMoonshotEffortTest < Minitest::Test
  CASES = [
    ['kimi-k3.2-flash', 'low', 'low'],
    ['kimi-k3.2-flash', 'medium', 'medium'],
    ['kimi-k3.2-flash', 'high', 'high'],
    ['kimi-k3.2-flash', 'xhigh', 'xhigh'],
    ['kimi-k3.2-flash', 'max', 'max'],
    ['kimi-k3.1-pro', 'medium', nil],
    ['kimi-k3.1-pro-highspeed', 'xhigh', nil],
    ['kimi-k3', 'medium', nil]
  ].freeze

  def test_only_the_levels_each_k3_model_documents_are_sent
    CASES.each { |model, effort, sent| assert_effort_sent(model, effort, sent) }
  end

  def test_the_levels_are_read_from_the_catalog_id_not_a_rehost_alias
    # A re-host maps the catalog id to its own. The gate must still see the catalog id,
    # or a forced-thinking K3 model on that host is sent the K2.x `thinking: disabled`.
    params = { model: 'kimi-k3.2-flash', messages: [{ role: 'user', content: 'hi' }],
               thinking: { type: 'enabled', budgetTokens: 8000, effort: 'xhigh' } }
    body = Molecule::Providers::Ai::ChatVendors.build_chat_body(
      'moonshot', params, model: 'moonshotai/Kimi-K3.2-Flash', max_tokens: 64, config: {}
    )

    assert_equal 'moonshotai/Kimi-K3.2-Flash', body[:model]
    assert_equal 'xhigh', body[:reasoning_effort]
    refute body.key?(:thinking)
  end

  private

  def assert_effort_sent(model, effort, sent)
    body = {}
    thinking = { type: 'enabled', budgetTokens: 8000, effort: effort }
    Molecule::Providers::Ai::VendorRules.moonshot_thinking(body, thinking, model)

    if sent.nil?
      assert_nil body[:reasoning_effort], "#{model} #{effort}"
    else
      assert_equal sent, body[:reasoning_effort], "#{model} #{effort}"
    end
    refute body.key?(:thinking), "#{model} #{effort} must not send the K2.x thinking param"
  end
end
