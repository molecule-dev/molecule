# frozen_string_literal: true

require 'minitest/autorun'
require_relative '../lib/molecule/providers/ai/google'

# gemini-helium carries no version number, so the version-based thinking allow-list does not reach
# it on its own: without its explicit alternative the effort level was silently never sent
# (2026-12-18). A pre-thinking id must still send none - the provider refuses the block there.
class AiGoogleThinkingTest < Minitest::Test
  THINKING = { type: 'enabled', budgetTokens: 8000, effort: 'minimal' }.freeze

  def test_helium_gets_its_thinking_level
    config = thinking_config_for('gemini-helium')

    assert_equal({ includeThoughts: true, thinkingLevel: 'minimal' }, config[:thinkingConfig])
  end

  def test_a_pre_thinking_model_sends_no_thinking_block
    config = thinking_config_for('gemini-2.0-flash')

    refute config.key?(:thinkingConfig)
  end

  def test_defaults_to_the_published_bond_model_when_no_model_is_configured
    without_configured_model do
      # A custom endpoint is keyless, so no credential is needed to construct the provider.
      provider = Molecule::Providers::Ai::Google.new(sleeper: ->(_seconds) {}, baseUrl: 'https://gemini.local-proxy.test')

      # The model the PUBLISHED @molecule/api-ai-google at the version pinned in ruby/package.json
      # defaults to. Ahead of that pin, ai_chat_providers_test.rb replays a model-less request
      # against a package still defaulting to the previous model and fails molecule CI, which
      # blocks the Release that would publish the new one (2026-12-18, gemini-helium). The
      # default moves together with the pin: gemini-helium came in with 1.3.11.
      assert_equal 'gemini-helium', provider.instance_variable_get(:@model)
    end
  end

  private

  def thinking_config_for(model)
    request = Molecule::Providers::Ai::GoogleRequest
    request.generation_config({ messages: [], thinking: THINKING }, model, nil)
  end

  def without_configured_model
    previous = ENV.fetch('GOOGLE_AI_MODEL', nil)
    ENV.delete('GOOGLE_AI_MODEL')
    yield
  ensure
    ENV['GOOGLE_AI_MODEL'] = previous if previous
  end
end
