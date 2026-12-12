# frozen_string_literal: true

require 'json'
require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Mixin injected into passive sandbox subclasses to expose read_descriptor without connect.
        module PassiveDescriptorMixin
          def read_descriptor
            JSON.generate(
              sandboxId: Dispatch.read_attr(self, :sandboxId, :sandbox_id),
              sandboxDomain: Dispatch.read_attr(self, :sandboxDomain, :sandbox_domain),
              envdAccessToken: Dispatch.read_attr(self, :envdAccessToken, :envd_access_token),
              envdVersion: @mol_envd_version
            )
          end
        end

        # Adapts a native/injected SDK module into the unified client contract, including
        # passive sandbox subclassing and strict Sandbox.list() shape normalization.
        module SdkAdapter
          module_function

          def e2b_passive_sandbox_class(sdk_sandbox)
            Class.new(sdk_sandbox) do
              include PassiveDescriptorMixin

              def initialize(opts = {})
                super
                @mol_envd_version = Dispatch.read_attr(opts, :envdVersion, :envd_version)
              end
            end
          end

          def normalize_list_result(raw)
            rows = extract_list_rows(raw)
            rows.filter_map { |item| project_list_row(item) }
          end

          def extract_list_rows(raw)
            return raw if raw.is_a?(Array)
            return drain_pager(raw) if Dispatch.supports?(raw, :next_items, :nextItems)
            return envelope_sandboxes(raw) if envelope_sandboxes(raw)
            return raw.to_a if !raw.is_a?(Hash) && raw.respond_to?(:each)

            raise_unrecognized_list(raw)
          end

          def envelope_sandboxes(raw)
            return nil unless raw.is_a?(Hash)

            rows = Dispatch.read_attr(raw, :sandboxes)
            rows.is_a?(Array) ? rows : nil
          end

          def project_list_row(item)
            sid = Dispatch.read_attr(item, :sandboxId, :sandbox_id)
            return nil unless sid

            {
              sandboxId: sid,
              state: Dispatch.read_attr(item, :state),
              name: Dispatch.read_attr(item, :name),
              volumeMounts: Dispatch.read_attr(item, :volumeMounts, :volume_mounts)
            }
          end

          def drain_pager(pager)
            out = []
            loop do
              out.concat(Array(Dispatch.invoke(pager, %i[next_items nextItems])))
              break unless Dispatch.read_attr(pager, :has_next, :hasNext, :has_next?)
            end
            out
          end

          def raise_unrecognized_list(raw)
            seen = serialize_preview(raw)[0, 200]
            raise Error,
                  "e2b: Sandbox.list() returned a shape this adapter cannot read (#{seen}) — " \
                  'refusing to answer an empty listing, since every consumer of it reads emptiness as absence'
          end

          def serialize_preview(raw)
            JSON.generate(raw)
          rescue StandardError
            raw.class.name
          end

          def wrap_sdk(sdk, api_key)
            loaded = sdk.respond_to?(:call) ? sdk.call : sdk
            cls = Dispatch.read_attr(loaded, :Sandbox, :sandbox)
            raise Error, 'e2b: SDK does not expose Sandbox' unless cls

            sandbox_cls = cls.is_a?(Class) ? e2b_passive_sandbox_class(cls) : cls
            SdkClientWrapper.new(loaded, sandbox_cls, api_key)
          end
        end

        # Structural client wrapper over a loaded E2B SDK object/module.
        class SdkClientWrapper
          def initialize(sdk, sandbox_cls, api_key)
            @sandbox_cls = sandbox_cls
            @volume_cls = Dispatch.read_attr(sdk, :Volume, :volume)
            @not_found_cls = Dispatch.read_attr(sdk, :SandboxNotFoundError, :sandbox_not_found_error)
            @file_not_found_cls = Dispatch.read_attr(sdk, :NotFoundError, :not_found_error)
            @api_key = api_key
          end

          def create(template_id, opts = {}) = Dispatch.invoke(@sandbox_cls, %i[create], template_id, merge_key(opts))
          def connect(id, opts = nil) = Dispatch.invoke(@sandbox_cls, %i[connect], id, merge_key(opts))
          def kill(id, opts = {}) = Dispatch.invoke(@sandbox_cls, %i[kill], id, merge_key(opts))
          def get_info(id, opts = {}) = Dispatch.invoke(@sandbox_cls, %i[get_info getInfo], id, merge_key(opts))

          def list(opts = {})
            SdkAdapter.normalize_list_result(Dispatch.invoke(@sandbox_cls, %i[list], merge_key(opts)))
          end

          def read_handle(serialized)
            parsed = JSON.parse(serialized, symbolize_names: true)
            native = @sandbox_cls.new(parsed.merge(apiKey: @api_key))
            {
              sandboxId: Dispatch.read_attr(native, :sandboxId, :sandbox_id),
              readFile: ->(path) { Dispatch.invoke(native.files, %i[read], path, { format: 'bytes' }) }
            }
          end

          def create_volume(name) = invoke_volume(:create, name, { apiKey: @api_key })
          def list_volumes = invoke_volume(:list, { apiKey: @api_key })
          def destroy_volume(volume_id) = invoke_volume(:destroy, volume_id, { apiKey: @api_key })

          def create_snapshot(sandbox_id, name)
            Dispatch.invoke(@sandbox_cls, %i[create_snapshot createSnapshot], sandbox_id, { apiKey: @api_key, name: })
          end

          def list_snapshots(opts = {})
            pager = Dispatch.invoke(@sandbox_cls, %i[list_snapshots listSnapshots], merge_key(opts))
            pager.is_a?(Array) ? pager : collect_snapshot_pages(pager, opts)
          end

          def delete_snapshot(snapshot_id)
            Dispatch.invoke(@sandbox_cls, %i[delete_snapshot deleteSnapshot], snapshot_id, { apiKey: @api_key })
          end

          def not_found?(error)
            @not_found_cls.is_a?(Module) ? error.is_a?(@not_found_cls) : error.is_a?(SandboxNotFoundError)
          end

          def file_not_found?(error)
            @file_not_found_cls.is_a?(Module) ? error.is_a?(@file_not_found_cls) : error.is_a?(NotFoundError)
          end

          alias is_not_found not_found?
          alias is_file_not_found file_not_found?

          private

          def merge_key(opts) = { apiKey: @api_key }.merge(Dispatch.normalize_hash(opts))

          def invoke_volume(method_name, *)
            raise Error, 'E2B client does not expose the volume API' unless @volume_cls

            Dispatch.invoke(@volume_cls, [method_name], *)
          end

          def collect_snapshot_pages(pager, opts)
            out = []
            limit = Dispatch.pick_opt(Dispatch.normalize_hash(opts), :limit)
            loop do
              out.concat(Dispatch.invoke(pager, %i[next_items nextItems]))
              break unless Dispatch.read_attr(pager, :has_next, :hasNext, :has_next?) && !limit
            end
            out
          end
        end
      end
    end
  end
end
