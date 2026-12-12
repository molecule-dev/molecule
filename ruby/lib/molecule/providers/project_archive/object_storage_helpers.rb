# frozen_string_literal: true

require 'json'
require 'stringio'
require 'time'
require_relative '../../bond'
require_relative 'artifact'
require_relative 'tar'

module Molecule
  module Providers
    module ProjectArchive
      # Part validation, normalization, and tar.gz packing helpers for ObjectStorage.
      module ObjectStoragePacking
        private

        def normalize_parts(inp)
          parts = Artifact.sort_by_path(inp[:parts].map { |p| p.transform_keys(&:to_sym) })
          check_part_counts!(inp[:projectId], parts, inp[:minParts])
          normalized = validate_and_dedupe_parts(inp[:projectId], parts)
          check_required_paths!(inp[:projectId], normalized, inp[:requiredPaths])
          check_uncompressed_cap!(inp[:projectId], normalized)
          normalized
        end

        def check_part_counts!(project_id, parts, raw_min)
          min = resolve_min_parts(raw_min)
          unless min.is_a?(Integer) && min >= 0
            raise "Refusing to archive project \"#{project_id}\": minParts must be a non-negative integer, " \
                  "received #{raw_min}."
          end
          check_empty_and_floor!(project_id, parts, min)
        end

        def resolve_min_parts(raw_min)
          return raw_min unless raw_min.nil?

          @allow_empty ? 0 : 1
        end

        def check_empty_and_floor!(project_id, parts, min)
          raise zero_min_error(project_id) if min.zero? && !@allow_empty
          raise empty_parts_error(project_id) if parts.empty? && !@allow_empty
          return unless parts.length < min

          raise "Refusing to archive project \"#{project_id}\": the part set holds #{parts.length} part(s), " \
                "fewer than the required minimum of #{min}. A partial workspace walk is not an archive."
        end

        def zero_min_error(project_id)
          "Refusing to archive project \"#{project_id}\": minParts: 0 asks for an archive of nothing, " \
            'which requires createProjectArchiveProvider({ allowEmpty: true }).'
        end

        def empty_parts_error(project_id)
          "Refusing to archive project \"#{project_id}\": the part set is EMPTY. An empty archive " \
            'round-trips and verifies perfectly while proving nothing, so a workspace walk that silently ' \
            'returned [] would look like a good backup. Fix the walk, or configure the provider with ' \
            'allowEmpty: true if an empty project is expected.'
        end

        def validate_and_dedupe_parts(project_id, parts)
          seen = {}
          parts.map do |part|
            validate_part_path!(project_id, part[:path])
            check_part_collision!(project_id, seen, part[:path])
            build_normalized_part(part)
          end
        end

        def validate_part_path!(project_id, path)
          Tar.assert_safe_part_path(path)
        rescue StandardError => e
          raise "Refusing to archive project \"#{project_id}\": unsafe part path — #{e.message}"
        end

        def check_part_collision!(project_id, seen, path)
          key = Tar.path_collision_key(path)
          prev = seen[key]
          if prev
            raise "Refusing to archive project \"#{project_id}\": part paths \"#{prev}\" and \"#{path}\" " \
                  'collide — they normalise to the same file and one would overwrite the other on restore.'
          end
          seen[key] = path
        end

        def build_normalized_part(part)
          out = { path: part[:path], content: part[:content].to_s.b, mode: Artifact.normalize_mode(part[:mode]) }
          out[:kind] = part[:kind] unless part[:kind].nil?
          out[:meta] = part[:meta].transform_keys(&:to_s) unless part[:meta].nil?
          out
        end

        def check_required_paths!(project_id, normalized, required)
          return if required.nil? || required.empty?

          present = normalized.to_set { |p| p[:path] }
          missing = required.reject { |path| present.include?(path) }
          return if missing.empty?

          raise "Refusing to archive project \"#{project_id}\": required path(s) missing from the part set: " \
                "#{missing.join(', ')}. A project without them is not restorable."
        end

        def check_uncompressed_cap!(project_id, normalized)
          bytes = Artifact.total_bytes(normalized)
          return unless bytes > @max_uncompressed_bytes

          raise "Refusing to archive project \"#{project_id}\": #{bytes} bytes of parts exceed the " \
                "maxUncompressedBytes cap of #{@max_uncompressed_bytes} bytes. Archive fewer parts (git " \
                'already knows which files are disposable) or raise the cap.'
        end
      end

      # Builds manifest, tar entries, and gzipped artifact payloads.
      module ObjectStorageTarPack
        private

        def pack_artifact(inp, parts)
          manifest = build_manifest(inp, parts)
          entries = build_tar_entries(manifest, parts)
          artifact = Tar.gzip_bytes(Tar.create_tar(entries))
          check_artifact_cap!(inp[:projectId], artifact)
          [manifest, artifact]
        end

        def build_manifest(inp, parts)
          header = build_header(inp, parts)
          manifest = { formatVersion: header[:formatVersion], projectId: header[:projectId],
                       createdAt: header[:createdAt],
                       parts: { count: header[:count], bytes: header[:bytes],
                                sha256: Artifact.parts_digest(parts, header) },
                       entries: Artifact.entries_index_of(parts) }
          manifest[:metadata] = header[:metadata] unless header[:metadata].nil?
          manifest
        end

        def build_header(inp, parts)
          header = { formatVersion: Molecule::ProjectArchive::ARCHIVE_FORMAT_VERSION,
                     projectId: inp[:projectId], createdAt: Time.now.utc.iso8601(3),
                     count: parts.length, bytes: Artifact.total_bytes(parts) }
          header[:metadata] = inp[:metadata].transform_keys(&:to_s) unless inp[:metadata].nil?
          header
        end

        def build_tar_entries(manifest, parts)
          manifest_bytes = JSON.pretty_generate(manifest).encode(Encoding::UTF_8).b
          entries = [{ path: Artifact::MANIFEST_ENTRY, content: manifest_bytes }]
          parts.each do |part|
            entries << { path: "#{Artifact::PART_PREFIX}#{part[:path]}", content: part[:content], mode: part[:mode] }
          end
          entries
        end

        def check_artifact_cap!(project_id, artifact)
          return unless artifact.bytesize > @max_artifact_bytes

          raise "Refusing to upload the project archive for \"#{project_id}\": the artifact is " \
                "#{artifact.bytesize} bytes, over the maxArtifactBytes cap of #{@max_artifact_bytes} bytes."
        end
      end

      # Bounded streaming download and uploads-provider method adaptation helpers.
      module ObjectStorageDownload
        private

        def download_or_raise(uploads, storage_id, project_id)
          artifact = download_artifact(uploads, storage_id)
          return artifact if artifact

          raise "No project archive found at \"#{storage_id}\" (restoring into project \"#{project_id}\")."
        end

        def download_artifact(uploads, storage_id)
          unless supports_get_file?(uploads)
            raise "The bonded uploads provider does not implement getFile(), so project archive \"#{storage_id}\" " \
                  'cannot be read back. Bond an uploads provider that supports reads ' \
                  '(e.g. @molecule/api-uploads-s3 or @molecule/api-uploads-filesystem).'
          end

          stream = fetch_stream(uploads, storage_id)
          stream ? read_stream(stream, storage_id) : nil
        end

        def read_stream(stream, storage_id)
          out = String.new(encoding: Encoding::ASCII_8BIT)
          read_chunks_capped(stream, out, storage_id)
          out
        ensure
          close_quietly(stream)
        end

        def close_quietly(stream)
          stream.close if stream.respond_to?(:close) && !(stream.respond_to?(:closed?) && stream.closed?)
        end

        def read_chunks_capped(stream, out, storage_id)
          if stream.respond_to?(:read)
            while (chunk = stream.read(65_536))
              append_bounded_chunk!(out, chunk.b, stream, storage_id)
            end
          elsif stream.respond_to?(:each)
            stream.each { |chunk| append_bounded_chunk!(out, chunk.to_s.b, stream, storage_id) }
          else
            append_bounded_chunk!(out, stream.to_s.b, stream, storage_id)
          end
        end

        def append_bounded_chunk!(out, chunk, stream, storage_id)
          if out.bytesize + chunk.bytesize > @max_artifact_bytes
            close_quietly(stream)
            raise "Project archive \"#{storage_id}\" exceeds the maxArtifactBytes cap of #{@max_artifact_bytes} " \
                  "bytes: the read was ABORTED after #{out.bytesize} byte(s), when the next chunk of " \
                  "#{chunk.bytesize} byte(s) would have crossed the cap, so the artifact was never fully buffered. " \
                  'Raise maxArtifactBytes if this artifact is legitimately that large.'
          end
          out << chunk
        end

        def supports_get_file?(uploads) = uploads.respond_to?(:get_file) || uploads.respond_to?(:getFile)

        def fetch_stream(uploads, storage_id)
          uploads.respond_to?(:get_file) ? uploads.get_file(storage_id) : uploads.getFile(storage_id)
        end

        def delete_via_uploads(uploads, storage_id)
          uploads.respond_to?(:delete_file) ? uploads.delete_file(storage_id) : uploads.deleteFile(storage_id)
        end
      end

      # Upload, read-back verification, and orphan cleanup helpers.
      module ObjectStorageIO
        include ObjectStorageTarPack
        include ObjectStorageDownload

        UPLOAD_FIELDNAME = 'archive'
        ARTIFACT_MIME_TYPE = 'application/gzip'

        private

        def upload_artifact(uploads, project_id, artifact)
          info = { filename: "#{project_id}.tar.gz", encoding: 'binary', mimeType: ARTIFACT_MIME_TYPE }
          file = uploads.upload(UPLOAD_FIELDNAME, StringIO.new(artifact), info)
          id = file.is_a?(Hash) ? (file[:id] || file['id']) : nil
          return id unless id.to_s.empty?

          raise "The bonded uploads provider returned no id for the project archive of \"#{project_id}\", " \
                'so the artifact cannot be located, verified, restored, or deleted.'
        rescue StandardError => e
          raise e if e.message.start_with?('The bonded uploads provider returned no id')

          raise "Failed to upload the project archive for \"#{project_id}\": #{e.message}"
        end

        def build_archive_result(uploads, ctx)
          can_read = supports_get_file?(uploads)
          verification = run_verification(uploads, ctx, can_read)
          verified = all_verified?(verification)
          orphan = orphan_outcome(uploads, ctx, verified, @verify_on_archive && can_read)
          { projectId: ctx[:project_id], storageId: ctx[:storage_id], manifest: ctx[:manifest],
            bytes: ctx[:artifact].bytesize, verified:, verification:, orphanCleanup: orphan }
        end

        def orphan_outcome(uploads, ctx, verified, attempted)
          return { attempted: false, deleted: false } if verified || !attempted

          delete_orphan(uploads, ctx[:storage_id], ctx[:project_id])
        end

        def run_verification(uploads, ctx, can_read)
          return skipped_verification unless @verify_on_archive
          return missing_get_file_verification(ctx[:storage_id]) unless can_read

          verify_from_storage(uploads, ctx[:storage_id], Artifact.sha256_hex(ctx[:artifact]), ctx[:part_count])
        rescue StandardError => e
          Artifact.unverified("Verification of \"#{ctx[:storage_id]}\" failed: #{e.message}")
        end

        def verify_from_storage(uploads, storage_id, sha256, part_count)
          stream = fetch_stream(uploads, storage_id)
          unless stream
            return Artifact.unverified(
              "Storage returned no object at \"#{storage_id}\" immediately after the upload — the archive is missing."
            )
          end

          Artifact.verify_artifact_bytes(artifact: read_stream(stream, storage_id), sha256:, parts: part_count,
                                         storageId: storage_id, maxArtifactBytes: @max_artifact_bytes,
                                         maxUncompressedBytes: @max_uncompressed_bytes)
        end

        def skipped_verification
          Artifact.unverified('Verification was skipped (verifyOnArchive: false), so this archive is NOT verified. ' \
                              'Do not release the live project on this result.')
        end

        def missing_get_file_verification(storage_id)
          Artifact.unverified('The bonded uploads provider does not implement getFile(), so the archive at ' \
                              "\"#{storage_id}\" could not be read back and CANNOT be considered verified.")
        end

        def all_verified?(report)
          report[:downloaded] && report[:checksumMatched] && report[:manifestParsed] &&
            report[:entriesMatched] && report[:digestMatched]
        end

        def delete_orphan(uploads, storage_id, project_id)
          delete_via_uploads(uploads, storage_id)
          Bond.logger.debug('project-archive: deleted the unverified archive artifact rather than leaving it orphaned',
                            { projectId: project_id, storageId: storage_id })
          { attempted: true, deleted: true }
        rescue StandardError => e
          Bond.logger.warn('project-archive: could not delete the unverified archive artifact — it is now an orphan ' \
                           'in the bucket and must be removed by its storage id',
                           { projectId: project_id, storageId: storage_id, error: e })
          { attempted: true, deleted: false, error: e.message }
        end
      end
    end
  end
end
