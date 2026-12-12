# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

require_relative 'reference/hosted'

class HostedMediaTest < Minitest::Test
  include HostedReference

  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted-media.mjs'))
  raise 'Published hosted media providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  FACTORIES = Hosted::MEDIA_FACTORIES
  PREFIX = ''
  INPUT = :args

  def outcome(provider, method, args)
    args = args.dup
    args[0] = args[0].pack('C*') if provider.is_a?(Hosted::Image)
    result = provider.public_send(method.gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }, *args)
    { result: result.is_a?(String) ? result.bytes : result }
  rescue Hosted::ServiceError => e
    { message: e.message, status: e.status, errorKey: e.error_key }.compact
  end

  def test_image = verify('image', Hosted::Image, 30_000)
  def test_screenshots = verify('screenshots', Hosted::Screenshots, 60_000)
  def test_web_content = verify('web-content', Hosted::WebContent, 60_000)
end
