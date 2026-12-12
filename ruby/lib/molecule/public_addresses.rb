# frozen_string_literal: true

require 'ipaddr'
require 'socket'

module Molecule
  # Apply the address policy to every DNS answer before selecting the first.
  module PublicAddresses
    RESERVED = %w[0.0.0.0/8 10.0.0.0/8 127.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12
                  192.168.0.0/16 192.0.0.0/24 192.0.2.0/24 198.18.0.0/15 198.51.100.0/24
                  203.0.113.0/24 224.0.0.0/3].map { |block| IPAddr.new(block) }.freeze
    GLOBAL = IPAddr.new('2000::/3').freeze
    EXCLUDED = %w[2002::/16 2001:db8::/32 2001::/30].map { |block| IPAddr.new(block) }.freeze

    def ipv6_bytes(ip)
      address = parse_address(ip)
      address.hton.bytes if address&.ipv6?
    end

    def public_ipv4?(ip)
      address = parse_address(ip)
      !!address&.ipv4? && RESERVED.none? { |block| block.include?(address) }
    end

    def public_ipv6?(ip)
      address = parse_address(ip)
      return false unless address&.ipv6?
      return public_ipv4?(address.native.to_s) if address.ipv4_mapped?

      GLOBAL.include?(address) && EXCLUDED.none? { |block| block.include?(address) }
    end

    def dialable?(addresses)
      addresses.all? do |item|
        item[:family] == 6 ? public_ipv6?(item[:address]) : public_ipv4?(item[:address])
      end
    end

    def resolve_public_address(host)
      addresses = Addrinfo.getaddrinfo(host, nil, nil, :STREAM).map do |entry|
        { address: entry.ip_address, family: entry.ipv6? ? 6 : 4 }
      end
      addresses.first if dialable?(addresses)
    end

    private

    def parse_address(ip)
      IPAddr.new(ip) if ip.is_a?(String) && ip.match?(/\A[\da-f:.]+\z/i)
    rescue IPAddr::InvalidAddressError
      nil
    end
  end
end
