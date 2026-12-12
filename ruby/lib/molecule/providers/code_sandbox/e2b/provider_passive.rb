# frozen_string_literal: true

require_relative 'errors'

module Molecule
  module Providers
    module CodeSandbox
      module E2B
        # Passive read-only file handle returned by E2B::Provider#read_only.
        class PassiveReader
          def initialize(id:, reader:, readable_fn:, gate:, file_not_found_fn:)
            @id = id
            @reader = reader
            @readable_fn = readable_fn
            @gate = gate
            @file_not_found_fn = file_not_found_fn
          end

          def read_file_bytes(path)
            raise Error, 'Passive sandbox files unavailable' unless @readable_fn.call

            @gate.after_snapshots(@id) { @reader.call(path) }
          rescue StandardError => e
            raise FileAccessError.new("Sandbox file not found: #{path}", code: 'ENOENT') if @file_not_found_fn.call(e)

            raise
          end
        end

        # Passive handle persistence and read-only access mixin for E2B::Provider.
        module ProviderPassive
          def read_only(id)
            client_ref = client
            return nil unless Dispatch.supports?(client_ref, :get_info, :getInfo)

            readable = -> { passive_readable?(client_ref, id) }
            return nil unless readable.call

            reader = resolve_passive_reader(client_ref, id)
            return nil unless reader

            PassiveReader.new(
              id:, reader:, readable_fn: readable, gate: @snapshot_gate,
              file_not_found_fn: ->(err) { file_not_found_error?(client_ref, err) }
            )
          end

          private

          def remember_read_handle(sbx)
            sid = Dispatch.read_attr(sbx, :sandboxId, :sandbox_id).to_s
            @read_handles[sid] = sbx
            return unless @read_handle_store && Dispatch.supports?(sbx, :read_descriptor, :readDescriptor)

            descriptor = Dispatch.invoke(sbx, %i[read_descriptor readDescriptor])
            Dispatch.invoke(@read_handle_store, %i[set], sid, descriptor)
          rescue StandardError
            nil
          end

          def passive_readable?(client_ref, id)
            info = @snapshot_gate.after_snapshots(id) { Dispatch.invoke(client_ref, %i[get_info getInfo], id) }
            lifecycle = Dispatch.read_attr(info, :lifecycle)
            auto_resume = Dispatch.read_attr(lifecycle, :autoResume, :auto_resume)
            Dispatch.read_attr(info, :state) == 'running' && auto_resume == false
          end

          def resolve_passive_reader(client_ref, id)
            live = @read_handles[id]
            return live_reader(live) if live

            restored_reader(client_ref, id)
          end

          def live_reader(handle)
            lambda do |path|
              Dispatch.invoke(Dispatch.read_attr(handle, :files), %i[read], path,
                              { format: 'bytes', requestTimeoutMs: 10_000 })
            end
          end

          def restored_reader(client_ref, id)
            return nil unless @read_handle_store && Dispatch.supports?(client_ref, :read_handle, :readHandle)

            serialized = Dispatch.invoke(@read_handle_store, %i[get], id)
            return nil unless serialized

            restored = Dispatch.invoke(client_ref, %i[read_handle readHandle], serialized)
            unless Dispatch.read_attr(restored, :sandboxId, :sandbox_id).to_s == id
              raise Error, 'Passive sandbox handle identity mismatch'
            end

            ->(path) { Dispatch.invoke(restored, %i[read_file readFile], path) }
          end

          def file_not_found_error?(client_ref, error)
            if Dispatch.supports?(client_ref, :is_file_not_found?, :is_file_not_found, :isFileNotFound)
              matched = Dispatch.invoke(client_ref, %i[is_file_not_found? is_file_not_found isFileNotFound], error)
              return matched ? true : false
            end

            error.is_a?(NotFoundError)
          end
        end
      end
    end
  end
end
