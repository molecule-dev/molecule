# frozen_string_literal: true

# Run separately in a credentialed environment. Only read the vendor's model metadata.
require 'minitest/autorun'
require_relative '../../lib/molecule/providers/chat'

class CatalogTest < Minitest::Test
  Molecule::Providers::Chat::VENDORS.each do |vendor, (prefix, _)|
    define_method("test_#{vendor}") do
      skip 'No credential configured' if ENV.fetch("#{prefix}_API_KEY", '').empty?

      ids = Molecule::Providers::Chat.new(vendor).models
      refute_empty ids
      assert(ids.all? { |id| id.is_a?(String) && !id.empty? })
    rescue StandardError => e
      flunk "Model catalog unavailable (#{e.class})"
    end
  end
end
