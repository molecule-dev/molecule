# frozen_string_literal: true

require_relative '../../uploads'
require_relative 'object_storage_helpers'

module Molecule
  module Providers
    module ProjectArchive
      # Object-storage project-archive provider (@molecule/api-project-archive-object-storage).
      class ObjectStorage
        include ObjectStoragePacking
        include ObjectStorageIO

        def initialize(uploads: nil, verify_on_archive: true, allow_empty: false,
                       max_artifact_bytes: Artifact::DEFAULT_MAX_ARTIFACT_BYTES,
                       max_uncompressed_bytes: Artifact::DEFAULT_MAX_UNCOMPRESSED_BYTES)
          @uploads = uploads
          @verify_on_archive = verify_on_archive
          @allow_empty = allow_empty
          @max_artifact_bytes = max_artifact_bytes
          @max_uncompressed_bytes = max_uncompressed_bytes
        end

        def self.create_project_archive_provider(**opts)
          normalized = opts.transform_keys(&:to_sym)
          new(
            uploads: normalized[:uploads],
            verify_on_archive: normalized.fetch(:verifyOnArchive, normalized.fetch(:verify_on_archive, true)),
            allow_empty: normalized.fetch(:allowEmpty, normalized.fetch(:allow_empty, false)),
            max_artifact_bytes: normalized[:maxArtifactBytes] || normalized[:max_artifact_bytes] ||
                                Artifact::DEFAULT_MAX_ARTIFACT_BYTES,
            max_uncompressed_bytes: normalized[:maxUncompressedBytes] || normalized[:max_uncompressed_bytes] ||
                                    Artifact::DEFAULT_MAX_UNCOMPRESSED_BYTES
          )
        end

        def self.provider = @provider ||= create_project_archive_provider

        def archive(input)
          inp = input.transform_keys(&:to_sym)
          uploads = resolve_uploads
          parts = normalize_parts(inp)
          manifest, artifact = pack_artifact(inp, parts)
          storage_id = upload_artifact(uploads, inp[:projectId], artifact)
          ctx = { project_id: inp[:projectId], storage_id:, manifest:, artifact:, part_count: parts.length }
          build_archive_result(uploads, ctx)
        end

        def restore(input)
          inp = input.transform_keys(&:to_sym)
          storage_id = require_storage_id!(inp)
          artifact = download_or_raise(resolve_uploads, storage_id, inp[:projectId])
          validated = Artifact.validate_artifact(artifact, storage_id, @max_artifact_bytes, @max_uncompressed_bytes)
          { projectId: inp[:projectId], manifest: validated[:manifest],
            parts: validated[:parts].map { |p| restore_part(p) } }
        end

        def status(storage_id)
          artifact = download_artifact(resolve_uploads, storage_id)
          return nil unless artifact

          validated = Artifact.validate_artifact(artifact, storage_id, @max_artifact_bytes, @max_uncompressed_bytes)
          manifest = validated[:manifest]
          { projectId: manifest[:projectId], storageId: storage_id, archivedAt: manifest[:createdAt],
            bytes: artifact.bytesize, manifest: }
        end

        def remove(storage_id)
          if storage_id.to_s.empty?
            raise 'remove() requires the storageId that archive() minted and returned. ' \
                  'Refusing to call deleteFile() with an empty id.'
          end

          delete_via_uploads(resolve_uploads, storage_id)
          nil
        end

        private

        def resolve_uploads = @uploads || Uploads.provider

        def require_storage_id!(inp)
          storage_id = inp[:storageId]
          return storage_id unless storage_id.to_s.empty?

          raise 'restore() requires the storageId that archive() minted and returned ' \
                "(project \"#{inp[:projectId]}\"). " \
                'There is no id to derive from a project id — persist the one archive() gave you.'
        end

        def restore_part(part)
          out = { path: part[:path], content: part[:content], mode: part[:mode] }
          out[:kind] = part[:kind] unless part[:kind].nil?
          out[:meta] = part[:meta] unless part[:meta].nil?
          out
        end
      end
    end
  end
end
