# frozen_string_literal: true

require 'uri'
require_relative '../../uptime'

module Molecule
  module Providers
    module Pdf
      # Egress guard for headless-browser PDF rendering.
      module Egress
        OFFLINE_SCHEMES = %w[data blob about].freeze

        module_function

        def admits_target?(uri)
          return true if OFFLINE_SCHEMES.include?(uri.scheme)
          return false unless %w[http https].include?(uri.scheme)

          host = uri.hostname.to_s.sub(/\A\[(.*)\]\z/, '\1')
          !Molecule::Uptime.resolve_public_address(host).nil?
        rescue StandardError
          false
        end

        def judged?(url, admit)
          uri = URI.parse(url.to_s)
          admit.call(uri) ? true : false
        rescue StandardError
          false
        end

        def guard_page(page, admit = nil)
          checker = admit || method(:admits_target?)
          on_request = lambda do |request|
            handle_request(request, checker)
          end
          page.set_request_interception(true)
          page.on('request', on_request)
          -> { page.off('request', on_request) }
        end

        def handle_request(request, checker)
          allowed = judged?(request.url, checker)
          allowed ? request.continue : request.abort('blockedbyclient')
        rescue StandardError
          nil
        end
      end
    end
  end
end
