# frozen_string_literal: true

require 'ipaddr'
require 'socket'
require 'uri'
require_relative '../../uptime'

module Molecule
  module Providers
    module WebContent
      PRIVATE_TARGET = 'This URL points at a private, loopback or link-local address, so it was not read. ' \
                       'Pass `allowPrivateNetworks: true` to the provider to read pages inside your own network.'

      # Raised when the public-only egress guard blocks a private/loopback/link-local target.
      class PrivateTargetError < StandardError
        def initialize
          super(PRIVATE_TARGET)
        end
      end

      # Public-only address and DNS resolution guard for @molecule/api-web-content-readability.
      module PublicOnly
        module_function

        def bare_host(uri) = uri.hostname.to_s.sub(/\A\[(.*)\]\z/, '\1')

        def assert_public_literal(uri)
          host = bare_host(uri)
          addr = parse_ip(host)
          return unless addr

          family = addr.ipv6? ? 6 : 4
          raise PrivateTargetError unless Molecule::Uptime.dialable?([{ address: host, family: }])
        end

        def refusal?(error)
          return false unless error.is_a?(Exception)
          return true if error.message == PRIVATE_TARGET

          refusal?(error.cause)
        end

        def resolve_public_ip(hostname, resolver = nil)
          addresses = (resolver || method(:system_resolve)).call(hostname)
          raise PrivateTargetError if addresses.empty? || !Molecule::Uptime.dialable?(addresses)

          addresses.first.fetch(:address)
        end

        def system_resolve(hostname)
          Addrinfo.getaddrinfo(hostname, nil, nil, :STREAM).map do |entry|
            { address: entry.ip_address, family: entry.ipv6? ? 6 : 4 }
          end
        end

        def parse_ip(host)
          IPAddr.new(host) if host.match?(/\A[\da-f:.]+\z/i)
        rescue IPAddr::InvalidAddressError
          nil
        end
      end
    end
  end
end
