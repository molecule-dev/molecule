# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/xml_sitemap'

class XmlSitemapTest < Minitest::Test
  API = Molecule::Providers::XmlSitemap

  def test_xml
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/xml_sitemap.mjs'))
    assert status.success?
    @fixture = JSON.parse(output, symbolize_names: true)
    @fixture.fetch(:results).each { |options, *expected| compare(options, expected) }
    helpers(API.new)
  end

  def compare(options, expected)
    provider = API.new(pretty: options[:pretty], xsl_url: options[:xslUrl])
    @fixture.fetch(:urls).each { |url| provider.add_url(url) }
    actual = generate(provider)
    expected.zip(actual).each { |npm, ruby| assert_equal npm, ruby }
  end

  def generate(provider)
    [provider.generate, provider.generate, provider.generate_index(@fixture.fetch(:index)),
     provider.rss(@fixture.fetch(:rss)), provider.atom(@fixture.fetch(:atom))]
  end

  def helpers(provider)
    feed = @fixture.fetch(:rss)
    assert_equal @fixture.fetch(:helpers), [provider.xml_element('a', feed[:title], href: feed[:link]),
                                            provider.xml_self_closing('br', {}), provider.to_rfc822('invalid')]
  end
end
