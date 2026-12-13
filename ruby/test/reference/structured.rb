# frozen_string_literal: true

require_relative '../../lib/molecule/interfaces/ai'
require_relative '../../lib/molecule/providers/structured/classification'
require_relative '../../lib/molecule/providers/structured/decisions'

# No network calls. Both providers receive identical scripted chat events.
class ScriptedChat
  API = Molecule::Providers::Structured

  def initialize
    Molecule::Ai.register('fixture', self)
    Molecule::Ai.provider = self
  end

  def replay(item)
    @calls = []
    @reply = item[:reply]
    { calls: @calls, outcome: invoke(item[:input], item[:config]) }
  end

  def invoke(input, config)
    return API::Classification.new.classify(input) unless config

    options = config.slice(:temperature, :model).merge(ai_provider: config[:aiProvider])
    API::Decisions.new(**options).decide(input)
  rescue RuntimeError => e
    { error: e.message }
  end

  def chat(**request)
    @calls << request
    return [{ type: 'error', message: 'fixture error' }] unless @reply

    usage = { inputTokens: 9, outputTokens: 4, extra: 3 }
    [{ type: 'text', content: @reply[0, 3] }, { type: 'thinking', content: 'ignored' },
     { type: 'text', content: @reply[3..].to_s }, { type: 'done', usage: }]
  end
end

adapter = ScriptedChat.new
puts JSON.generate(JSON.parse($stdin.read, symbolize_names: true).map { |item| adapter.replay(item) })
