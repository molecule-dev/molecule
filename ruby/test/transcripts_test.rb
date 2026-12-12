# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/transcripts/markdown'
require_relative '../lib/molecule/providers/transcripts/conversation'
require_relative '../lib/molecule/providers/transcripts/autodetect'
require_relative '../lib/molecule/providers/transcripts/claude'
require_relative '../lib/molecule/providers/transcripts/codex'
require_relative '../lib/molecule/providers/transcripts/cline'
require_relative '../lib/molecule/providers/transcripts/opencode'
require_relative '../lib/molecule/providers/transcripts/copilot'
require_relative '../lib/molecule/providers/transcripts/aider'
require_relative '../lib/molecule/providers/transcripts/pi'
require_relative '../lib/molecule/providers/transcripts/gemini'

class TranscriptsTest < Minitest::Test
  Readers = Molecule::Providers::Transcripts
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/transcripts.mjs'))
  raise 'Published transcript readers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_markdown = compare(Readers::MarkdownChat.new)
  def test_cursor = compare(Readers::Cursor.new)
  def test_conversation = compare(Readers::Conversation.new)
  def test_autodetect = compare(Readers::Autodetect.new)

  def test_factories
    REF.each_key do |name|
      slot, factory = Readers::FACTORIES.fetch("agent-transcript-#{name}")
      assert_equal :'agent-transcript', slot
      assert_equal name.to_s, factory.call.format
    end
  end

  def test_claude = compare(Readers::Claude.new)
  def test_codex = compare(Readers::Codex.new)
  def test_cline = compare(Readers::Cline.new)
  def test_opencode = compare(Readers::OpenCode.new)
  def test_copilot = compare(Readers::Copilot.new)
  def test_aider = compare(Readers::Aider.new)
  def test_pi = compare(Readers::Pi.new)
  def test_gemini = compare(Readers::Gemini.new)

  private

  def compare(reader)
    reference = REF.fetch(reader.format.to_sym)
    assert_equal reference.fetch(:label), reader.label
    assert_equal reference.fetch(:format), reader.format
    reference.fetch(:tests).each do |input, detected, expected|
      assert_equal detected, reader.detect(input)
      assert_equal expected, read(reader, input)
    end
  end

  def read(reader, input)
    reader.read(input)
  rescue ArgumentError => e
    e.message
  end
end
