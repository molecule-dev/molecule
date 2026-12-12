# frozen_string_literal: true

require 'json'
require_relative 'errors'
require_relative 'http_sandbox'
require_relative 'sdk_adapter'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Payload serialization and response normalization helpers for E2B::HttpClient.
        module HttpClientHelpers
          module_function

          def build_create_body(template_id, norm)
            body = {
              templateID: template_id,
              timeout: ((norm[:timeoutMs] || 3_600_000).to_f / 1000.0).ceil,
              envVars: norm[:envs] || {},
              metadata: norm[:metadata] || {}
            }
            apply_lifecycle_body(body, norm[:lifecycle])
            body[:volumeMounts] = norm[:volumeMounts] if norm[:volumeMounts]
            body
          end

          def apply_lifecycle_body(body, lifecycle)
            return unless lifecycle.is_a?(Hash)

            on_timeout = lifecycle[:onTimeout]
            auto_pause = on_timeout.is_a?(Hash) ? on_timeout[:action] == 'pause' : on_timeout == 'pause'
            body[:autoPause] = auto_pause
            body[:autoPauseMemory] = on_timeout[:keepMemory] if on_timeout.is_a?(Hash) && on_timeout.key?(:keepMemory)
            body[:autoResume] = lifecycle[:autoResume] if lifecycle.key?(:autoResume)
          end

          def normalize_sandbox_info(data, fallback_id)
            {
              sandboxId: data[:sandboxID] || data[:sandboxId] || fallback_id,
              templateId: data[:templateID] || data[:templateId],
              state: data[:state], metadata: data[:metadata] || {},
              startedAt: data[:startedAt], endAt: data[:endAt],
              lifecycle: data[:lifecycle] || { autoResume: data[:autoResume] == true },
              volumeMounts: data[:volumeMounts]
            }
          end

          def normalize_list_payload(data)
            return data.map { |row| normalize_list_row(row) } if data.is_a?(Array)
            return data unless data.is_a?(Hash) && data[:sandboxes].is_a?(Array)

            { sandboxes: data[:sandboxes].map { |row| normalize_list_row(row) } }
          end

          def normalize_list_row(row)
            row.is_a?(Hash) ? row.merge(sandboxId: row[:sandboxId] || row[:sandboxID]) : row
          end

          def normalize_snapshot(data)
            { snapshotId: data[:snapshotID] || data[:snapshotId] || data[:id], names: data[:names] }
          end

          def snapshot_query(opts)
            params = []
            params << "name=#{Molecule::HTTP.encode(opts[:name])}" if opts[:name]
            params << "limit=#{Molecule::HTTP.encode(opts[:limit])}" if opts[:limit]
            params.empty? ? '' : "?#{params.join('&')}"
          end
        end

        # Volume and snapshot REST methods for E2B::HttpClient.
        module HttpClientResources
          def create_volume(name)
            data = api_json('POST', '/volumes', body: { name: })
            { name: data[:name] || name, volumeId: data[:volumeID] || data[:volumeId] || data[:id] }
          end

          def list_volumes
            rows = api_json('GET', '/volumes')
            Array(rows).map { |v| { name: v[:name], volumeId: v[:volumeID] || v[:volumeId] || v[:id] } }
          end

          def destroy_volume?(volume_id)
            res = api_raw('DELETE', "/volumes/#{encode(volume_id)}")
            return false if res[:status] == 404
            raise Error, "E2B destroyVolume failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            true
          end

          alias destroy_volume destroy_volume?

          def create_snapshot(sandbox_id, name)
            data = api_json('POST', "/sandboxes/#{encode(sandbox_id)}/snapshots", body: { name: })
            HttpClientHelpers.normalize_snapshot(data)
          end

          def list_snapshots(opts = {})
            query = HttpClientHelpers.snapshot_query(Dispatch.normalize_hash(opts))
            data = api_json('GET', "/snapshots#{query}")
            rows = data.is_a?(Hash) ? (data[:snapshots] || data[:items] || []) : Array(data)
            rows.map { |s| HttpClientHelpers.normalize_snapshot(s) }
          end

          def delete_snapshot?(snapshot_id)
            res = api_raw('DELETE', "/snapshots/#{encode(snapshot_id)}")
            return false if res[:status] == 404
            raise Error, "E2B deleteSnapshot failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            true
          end

          alias delete_snapshot delete_snapshot?
        end

        # Pure-Ruby REST adapter for E2B's control-plane API (supports injectable http: transport).
        class HttpClient
          include HttpClientResources

          attr_reader :domain, :api_url

          def initialize(api_key:, domain: 'e2b.app', api_url: nil, http: nil)
            @api_key = api_key
            @domain = domain
            @api_url = (api_url || "https://api.#{domain}").sub(%r{/+\z}, '')
            @transport = HttpTransport.new(http:)
          end

          def create(template_id, opts = {})
            body = HttpClientHelpers.build_create_body(template_id, Dispatch.normalize_hash(opts))
            HttpSandbox.new(api_json('POST', '/v2/sandboxes', body:), client: self, transport: @transport)
          end

          def connect(id, opts = nil)
            timeout_ms = Dispatch.pick_opt(Dispatch.normalize_hash(opts), :timeoutMs, :timeout_ms)
            body = timeout_ms ? { timeout: (timeout_ms.to_f / 1000.0).ceil } : {}
            data = api_json('POST', "/v2/sandboxes/#{encode(id)}/connect", body:, not_found: :sandbox)
            HttpSandbox.new(data.merge(sandboxId: data[:sandboxID] || data[:sandboxId] || id),
                            client: self, transport: @transport)
          end

          def get_info(id, _opts = nil)
            data = api_json('GET', "/sandboxes/#{encode(id)}", not_found: :sandbox)
            HttpClientHelpers.normalize_sandbox_info(data, id)
          end

          def list(_opts = nil)
            SdkAdapter.normalize_list_result(HttpClientHelpers.normalize_list_payload(api_json('GET', '/v2/sandboxes')))
          end

          def kill?(id, _opts = nil)
            res = api_raw('DELETE', "/sandboxes/#{encode(id)}")
            return false if res[:status] == 404
            raise Error, "E2B kill failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            true
          end

          alias kill kill?

          def pause?(id)
            res = api_raw('POST', "/sandboxes/#{encode(id)}/pause")
            return false if res[:status] == 409
            raise SandboxNotFoundError, "Sandbox #{id} not found" if res[:status] == 404
            raise Error, "E2B pause failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]

            true
          end

          alias pause pause?

          def update_timeout(id, duration_ms)
            api_json('POST', "/sandboxes/#{encode(id)}/timeout",
                     body: { timeout: (duration_ms.to_f / 1000.0).ceil }, not_found: :sandbox)
            nil
          end

          alias set_timeout update_timeout

          def update_network(id, opts)
            api_json('PUT', "/sandboxes/#{encode(id)}/network", body: opts, not_found: :sandbox)
            nil
          end

          def running?(id)
            get_info(id)[:state] == 'running'
          rescue SandboxNotFoundError
            false
          end

          def read_handle(serialized)
            sbx = HttpSandbox.new(JSON.parse(serialized, symbolize_names: true), client: self, transport: @transport)
            { sandboxId: sbx.sandbox_id, readFile: ->(path) { sbx.files.read(path, format: 'bytes') } }
          end

          def not_found?(error) = error.is_a?(SandboxNotFoundError)
          def file_not_found?(error) = error.is_a?(NotFoundError)
          alias is_not_found not_found?
          alias is_file_not_found file_not_found?

          private

          def encode(val) = Molecule::HTTP.encode(val)

          def api_headers(has_body: false)
            headers = { 'X-API-KEY' => @api_key }
            headers['Content-Type'] = 'application/json' if has_body
            headers
          end

          def api_raw(method, path, body: nil)
            @transport.request(method, "#{@api_url}#{path}", headers: api_headers(has_body: !body.nil?), body:)
          end

          def api_json(method, path, body: nil, not_found: nil)
            res = api_raw(method, path, body:)
            raise SandboxNotFoundError, "Sandbox not found (#{path})" if not_found == :sandbox && res[:status] == 404
            raise Error, "E2B API #{method} #{path} failed (HTTP #{res[:status]}): #{res[:body]}" unless res[:ok]
            return {} if res[:body].to_s.strip.empty?

            JSON.parse(res[:body], symbolize_names: true)
          end
        end
      end
    end
  end
end
