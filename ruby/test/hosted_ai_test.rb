# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

require_relative 'reference/hosted'

class HostedAiTest < Minitest::Test
  include HostedReference

  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted-ai.mjs'))
  raise 'Published hosted AI providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  FACTORIES = Hosted::AI_FACTORIES
  PREFIX = 'ai-'
  INPUT = :input

  def outcome(provider, method, input)
    input = input.merge(audio: input[:audio].pack('C*')) if method == 'transcribe'
    result = provider.public_send(method, input)
    result[:audio] = result[:audio].bytes if method == 'synthesize'
    { result: }
  rescue Hosted::ServiceError => e
    { message: e.message, status: e.status, errorKey: e.error_key }.compact
  end

  def test_speech = verify('speech', Hosted::Speech, 120_000)
  def test_image_generation = verify('image-generation', Hosted::ImageGeneration, 120_000)
  def test_decisions = verify('decisions', Hosted::Decisions, 30_000)
end
