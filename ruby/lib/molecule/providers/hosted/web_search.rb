# frozen_string_literal: true

require_relative 'service'

module Molecule
  module Providers
    module Hosted
      # The broker handles the requested result count and locale.
      class WebSearch < Service
        KIND = 'search'
        SCOPE = 'web-search'
        LIMIT = 'Queries are limited to 400 characters.'

        def search(query, options = nil)
          validate_size(query, 400, 'query')
          filters = (options || {}).slice(:count, :country, :searchLang)
          request('web-search/search', query:, **filters.reject { |key, value| key != :count && value.to_s.empty? })
        end
      end
    end
  end
end
