# frozen_string_literal: true

require 'aws-sdk-translate'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/translations/amazon'

class AmazonTranslateTest < Minitest::Test
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/amazon-translate.mjs'))
  raise 'Published Amazon translation provider unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    @client = Aws::Translate::Client.new(region: 'us-west-1', stub_responses: true)
    @client.stub_responses(:translate_text, ->(context) { translate_response(context.params) })
    @client.stub_responses(:list_languages, languages: [{ language_code: 'en', language_name: 'English' },
                                                        { language_code: 'fr', language_name: 'fr' }])
    @provider = Molecule::Providers::Translations::Amazon.new(client: @client, region: 'us-west-1')
  end

  def test_amazon
    assert_equal REF[:region], @provider.region
    REF.fetch(:events).each { |event| assert_equal event.slice(:result, :error), perform(event[:arg]) }
    compare_usage
  end

  private

  def compare_usage
    assert_equal REF[:characters], @provider.usage[:characterCount]
    assert_equal Float::INFINITY, @provider.usage[:characterLimit]
    assert_equal REF[:languages], @provider.get_supported_languages
    assert_equal(REF.fetch(:calls), @client.api_requests.map { |event| aws_fields(event[:params]) })
  end

  def perform(arg)
    { result: @provider.translate(arg) }
  rescue RuntimeError => e
    { error: e.message }
  end

  def translate_response(params)
    language = params[:source_language_code]
    text = params[:text].gsub(/\{\{(\d+)\}\}/, '{{ \1 }}')
    { translated_text: text, source_language_code: language == 'auto' ? 'en' : language,
      target_language_code: params[:target_language_code] }
  end

  def aws_fields(params)
    params.to_h do |name, value|
      key = name.to_s.split('_').map(&:capitalize).join.to_sym
      [key, value.is_a?(Hash) ? aws_fields(value) : value]
    end
  end
end
