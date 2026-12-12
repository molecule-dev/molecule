# frozen_string_literal: true

require 'minitest/autorun'
require 'tmpdir'
require 'open3'
require_relative '../lib/molecule/providers/summaries/llm'

class SummarizationTest < Minitest::Test
  API = Molecule::Providers::Summaries
  Text = API::Text

  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/summarization.mjs'))
  raise 'Published summarizer unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_text
    REF[:text].each do |row|
      raw, cleaned, count, first, two, complete, short = row
      assert_equal cleaned, Text.clean_summary(raw)
      assert_equal count, Text.count_words(raw)
      assert_equal first, Text.first_sentences(raw, 1)
      assert_equal two, Text.first_sentences(raw, 2)
      assert_equal complete, Text.meets_cap?(raw)
      assert_equal short, Text.meets_cap?(raw, 3)
    end
  end

  def test_summarize
    Dir.mktmpdir do |dir|
      @path = File.join(dir, 'cache.json')
      REF[:cases].each { |item| compare(item) }
    end
  end

  def chat(**request)
    @calls << request
    reply = @replies.fetch(@calls.size - 1)
    return [{ type: 'error', message: 'no quota' }] unless reply

    usage = { inputTokens: @calls.size, outputTokens: 4, extra: @calls.size }
    [{ type: 'thinking', content: 'ignored' }, { type: 'text', content: reply[0, 3] },
     { type: 'text', content: reply[3..].to_s }, { type: 'done', usage: }]
  end

  private

  def compare(item)
    @calls = []
    @replies = item[:replies]
    File.write(@path, '{')
    cache = API::Cache.new(@path)
    assert_equal item[:outcome], invoke(cache, item[:input])
    cache.save
    assert_equal item[:saved], File.read(@path)
    check_hit(item) if item[:hit]
    assert_equal item[:calls], @calls
  end

  def check_hit(item)
    reloaded = API::Cache.new(@path)
    input = item[:input].merge(text: 'Apples ripen.')
    assert_equal item[:hit], reloaded.summarize(input, summarizer: self)
  end

  def invoke(cache, input)
    cache.summarize(input, summarizer: API::Llm.new(ai_provider: self, model: 'fixture'))
  rescue RuntimeError => e
    { error: e.message }
  end
end
