# frozen_string_literal: true

require 'uri'

module Molecule
  module Utilities
    # Memoized HTTP/HTTPS proxy configuration matching @molecule/api-proxy-agent.
    module ProxyAgent
      DEFAULT_PORTS = { 'ftp' => 21, 'gopher' => 70, 'http' => 80, 'https' => 443, 'ws' => 80, 'wss' => 443 }.freeze

      # Represents a reusable proxy connection configuration for a target protocol.
      class Agent
        attr_reader :proxy_url, :protocol, :keep_alive

        def initialize(proxy_url:, protocol:, keep_alive:)
          @proxy_url = proxy_url
          @protocol = protocol
          @keep_alive = keep_alive
          @destroyed = false
        end

        def destroyed? = @destroyed

        def destroy
          @destroyed = true
        end

        def net_http_options
          uri = URI(@proxy_url)
          { p_addr: uri.hostname, p_port: uri.port,
            p_user: uri.user && URI.decode_www_form_component(uri.user),
            p_pass: uri.password && URI.decode_www_form_component(uri.password) }
        end
      end

      @cache = {}

      class << self
        def get_proxy_url(target_url, env: ENV)
          parsed = parse_uri(target_url)
          return nil unless parsed&.scheme && parsed.host && !parsed.host.empty?

          proto = parsed.scheme.downcase
          return nil unless should_proxy_host?(parsed.host.downcase, effective_port(parsed, proto), env)

          resolve_proxy_env(proto, env)
        end

        def should_proxy?(target_url, env: ENV)
          !get_proxy_url(target_url, env:).nil?
        end

        def get_proxy_agent(target_url, env: ENV, **options)
          proxy_url = get_proxy_url(target_url, env:)
          return nil unless proxy_url

          keep_alive = options.key?(:keepAlive) ? options[:keepAlive] : options.fetch(:keep_alive, true)
          protocol = target_url.start_with?('https:') ? 'https' : 'http'
          @cache["#{proxy_url}|#{protocol}|#{keep_alive}"] ||= Agent.new(proxy_url:, protocol:, keep_alive:)
        end

        def get_proxy_agents(target_url, **)
          agent = get_proxy_agent(target_url, **)
          return nil unless agent

          target_url.start_with?('https:') ? { httpsAgent: agent } : { httpAgent: agent }
        end

        def reset_proxy_agents
          @cache.each_value(&:destroy)
          @cache.clear
        end

        private

        def parse_uri(raw)
          return nil unless raw.is_a?(String) && !raw.empty?

          URI.parse(raw)
        rescue URI::InvalidURIError
          nil
        end

        def effective_port(uri, proto)
          uri.port || DEFAULT_PORTS[proto] || 0
        end

        def read_env(env, key)
          env[key.downcase] || env[key.upcase] || ''
        end

        def resolve_proxy_env(proto, env)
          proxy = read_env(env, "#{proto}_proxy")
          proxy = read_env(env, 'all_proxy') if proxy.empty?
          return nil if proxy.empty?

          proxy.include?('://') ? proxy : "#{proto}://#{proxy}"
        end

        def should_proxy_host?(hostname, port, env)
          no_proxy = read_env(env, 'no_proxy').downcase
          return true if no_proxy.empty?
          return false if no_proxy == '*'

          no_proxy.split(/[,\s]/).none? { |entry| matches_no_proxy?(entry, hostname, port) }
        end

        def matches_no_proxy?(entry, hostname, port)
          return false if entry.empty?

          match = /\A(.+):(\d+)\z/.match(entry)
          host_part = match ? match[1] : entry
          port_part = match ? match[2].to_i : 0
          return false if port_part != 0 && port_part != port

          match_hostname?(hostname, host_part)
        end

        def match_hostname?(hostname, pattern)
          return hostname == pattern unless /\A[.*]/.match?(pattern)

          suffix = pattern.start_with?('*') ? pattern[1..] : pattern
          hostname.end_with?(suffix)
        end
      end
    end
  end
end
