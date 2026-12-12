# frozen_string_literal: true

require 'digest'
require 'json'
require_relative '../../registries/project_archive'
require_relative 'tar'

module Molecule
  module Providers
    module ProjectArchive
      # Manifest schema parsing and read-back verification for project archive artifacts.
      module ArtifactParsers
        MANIFEST_ENTRY = 'manifest.json'
        PART_PREFIX = 'parts/'
        MIN_READABLE_FORMAT_VERSION = 3
        MANIFEST_KEYS = %w[formatVersion projectId createdAt parts entries metadata].freeze
        MANIFEST_PARTS_KEYS = %w[count bytes sha256].freeze
        MANIFEST_ENTRY_KEYS = %w[path bytes kind meta].freeze

        # Strict closed-schema parser for manifest.json.
        class ManifestParser
          def initialize(content, storage_id)
            @content = content
            @storage_id = storage_id
          end

          def parse
            raw = decode_json
            validate_top_shape!(raw)
            assert_closed_keys!(raw, MANIFEST_KEYS, MANIFEST_ENTRY)
            assert_closed_keys!(raw['parts'], MANIFEST_PARTS_KEYS, "#{MANIFEST_ENTRY} \"parts\"")
            validate_entries!(raw['entries'])
            validate_version!(raw['formatVersion'])
            normalize_manifest(raw)
          end

          private

          def decode_json
            JSON.parse(@content.to_s.dup.force_encoding(Encoding::UTF_8))
          rescue JSON::ParserError, Encoding::InvalidByteSequenceError
            raise "Project archive \"#{@storage_id}\" has an unreadable #{MANIFEST_ENTRY}: it is not valid JSON."
          end

          def validate_top_shape!(raw)
            return if valid_top_fields?(raw) && valid_parts_hash?(raw['parts']) &&
                      optional_string_map?(raw['metadata'])

            raise "Project archive \"#{@storage_id}\" has a malformed #{MANIFEST_ENTRY}."
          end

          def valid_top_fields?(raw)
            raw.is_a?(Hash) && raw['formatVersion'].is_a?(Numeric) && raw['projectId'].is_a?(String) &&
              raw['createdAt'].is_a?(String) && raw['entries'].is_a?(Array)
          end

          def valid_parts_hash?(parts)
            parts.is_a?(Hash) && parts['count'].is_a?(Numeric) && parts['bytes'].is_a?(Numeric) &&
              parts['sha256'].is_a?(String)
          end

          def optional_string_map?(val)
            val.nil? || (val.is_a?(Hash) && val.values.all?(String))
          end

          def validate_entries!(entries)
            entries.each_with_index do |entry, idx|
              unless valid_entry_row?(entry)
                raise "Project archive \"#{@storage_id}\" has a malformed #{MANIFEST_ENTRY}: index row #{idx} is " \
                      'not { path: string, bytes: number, kind?: string, meta?: Record<string, string> }.'
              end
              assert_closed_keys!(entry, MANIFEST_ENTRY_KEYS, "#{MANIFEST_ENTRY} index row #{idx}")
            end
          end

          def valid_entry_row?(entry)
            entry.is_a?(Hash) && entry['path'].is_a?(String) && entry['bytes'].is_a?(Numeric) &&
              (entry['kind'].nil? || entry['kind'].is_a?(String)) && optional_string_map?(entry['meta'])
          end

          def assert_closed_keys!(hash, allowed, what)
            undeclared = hash.keys.reject { |k| allowed.include?(k) }
            return if undeclared.empty?

            bad = undeclared.map { |k| "\"#{Tar.describe_path(k)}\"" }.join(', ')
            ok = allowed.map { |k| "\"#{k}\"" }.join(', ')
            raise "Project archive \"#{@storage_id}\" has a malformed #{what}: it carries the undeclared key(s) " \
                  "#{bad}. A manifest carries exactly #{ok} — anything else sits OUTSIDE manifest.parts.sha256 " \
                  '(which digests a fixed field list) yet still reaches the caller on RestoreResult.manifest, ' \
                  'which makes it an unauthenticated instruction to the restore path.'
          end

          def validate_version!(version)
            if version > Molecule::ProjectArchive::ARCHIVE_FORMAT_VERSION
              raise "Project archive \"#{@storage_id}\" uses format version #{version}, but this provider " \
                    "understands at most version #{Molecule::ProjectArchive::ARCHIVE_FORMAT_VERSION}. " \
                    'Upgrade @molecule/api-project-archive-object-storage.'
            end
            return unless version < MIN_READABLE_FORMAT_VERSION

            raise old_version_error(version)
          end

          def old_version_error(version)
            "Project archive \"#{@storage_id}\" uses format version #{version}, which this provider cannot read " \
              "(the oldest readable layout is version #{MIN_READABLE_FORMAT_VERSION}): version 1 laid " \
              'its content out as privileged "source"/"database" channels rather than the generic ' \
              "\"#{PART_PREFIX}\" one, and version 2 carried an \"excluded\" manifest field that no " \
              'longer exists and that its digest covered. Restore it with the provider version that wrote it, ' \
              'or extract it by hand — it is a plain tar.gz.'
          end

          def normalize_manifest(raw)
            out = { formatVersion: raw['formatVersion'], projectId: raw['projectId'], createdAt: raw['createdAt'],
                    parts: raw['parts'].transform_keys(&:to_sym),
                    entries: raw['entries'].map { |e| normalize_entry(e) } }
            out[:metadata] = raw['metadata'].dup unless raw['metadata'].nil?
            out
          end

          def normalize_entry(entry)
            row = { path: entry['path'], bytes: entry['bytes'] }
            row[:kind] = entry['kind'] unless entry['kind'].nil?
            row[:meta] = entry['meta'].dup unless entry['meta'].nil?
            row
          end
        end

        # Non-throwing five-step read-back verifier for archive().
        class ArtifactVerifier
          def initialize(input)
            @artifact = input[:artifact].to_s.b
            @sha256 = input[:sha256]
            @expected_parts = input[:parts]
            @storage_id = input[:storageId] || input[:storage_id]
            @max_artifact = input[:maxArtifactBytes] || Artifact::DEFAULT_MAX_ARTIFACT_BYTES
            @max_uncompressed = input[:maxUncompressedBytes] || Artifact::DEFAULT_MAX_UNCOMPRESSED_BYTES
            @report = { downloaded: true, checksumMatched: false, manifestParsed: false,
                        entriesMatched: false, digestMatched: false }
          end

          def verify
            return @report unless check_checksum?

            manifest, parts = parse_and_collect
            return @report unless check_part_count?(parts, manifest) && check_part_bytes?(parts, manifest)

            check_parts_digest(parts, manifest)
            @report
          rescue StandardError => e
            @report[:error] = "Verification of \"#{@storage_id}\" failed: #{e.message}"
            @report
          end

          private

          def check_checksum?
            actual = Artifact.sha256_hex(@artifact)
            if actual != @sha256
              @report[:error] = "Checksum mismatch reading back \"#{@storage_id}\": uploaded sha256 #{@sha256}, " \
                                "storage returned #{actual} (#{@artifact.bytesize} bytes). " \
                                'The stored artifact is corrupt.'
              return false
            end
            @report[:checksumMatched] = true
          end

          def parse_and_collect
            entries = ArtifactUnpacker.unpack(@artifact, @storage_id, @max_artifact, @max_uncompressed)
            manifest = ArtifactUnpacker.manifest_from(entries, @storage_id)
            @report[:manifestParsed] = true
            [manifest, ArtifactUnpacker.collect_parts(entries, @storage_id)]
          end

          def check_part_count?(parts, manifest)
            if parts.length != manifest[:parts][:count] || parts.length != @expected_parts
              @report[:error] = "Part count mismatch in \"#{@storage_id}\": archived #{@expected_parts}, " \
                                "manifest declares #{manifest[:parts][:count]}, artifact contains #{parts.length}."
              return false
            end
            @report[:entriesMatched] = true
          end

          def check_part_bytes?(parts, manifest)
            actual = Artifact.total_bytes(parts)
            return true if actual == manifest[:parts][:bytes]

            @report[:error] = "Part byte total mismatch in \"#{@storage_id}\": manifest declares " \
                              "#{manifest[:parts][:bytes]} bytes, the unpacked artifact holds #{actual}. " \
                              'The artifact does not contain what it claims to.'
            false
          end

          def check_parts_digest(parts, manifest)
            labelled = ArtifactReconciler.reconcile_parts(parts, manifest, @storage_id)
            actual = Artifact.parts_digest(labelled, Artifact.header_of(manifest))
            if actual == manifest[:parts][:sha256]
              @report[:digestMatched] = true
            else
              @report[:error] = digest_mismatch_msg(manifest[:parts][:sha256], actual)
            end
          end

          def digest_mismatch_msg(declared, actual)
            "Parts digest mismatch in \"#{@storage_id}\": manifest declares #{declared}, the unpacked artifact " \
              "digests to #{actual}. Either the parts were re-packed or corrupted, or the manifest RELABELLED one " \
              '(its kind/meta/bytes) — the digest covers the part bytes AND the index the caller routes on, so ' \
              'this artifact is NOT the project as archived.'
          end
        end
      end

      # Unpacks gzipped tarballs, rejects stowaways, parses manifest, and collects parts.
      module ArtifactUnpacker
        MANIFEST_ENTRY = ArtifactParsers::MANIFEST_ENTRY
        PART_PREFIX = ArtifactParsers::PART_PREFIX

        module_function

        def unpack(artifact, storage_id, max_artifact_bytes, max_uncompressed_bytes)
          buf = artifact.to_s.b
          if buf.bytesize > max_artifact_bytes
            raise "Project archive \"#{storage_id}\" is #{buf.bytesize} bytes, over the maxArtifactBytes " \
                  "cap of #{max_artifact_bytes} bytes. It was NOT decompressed."
          end

          inflated = Tar.gunzip_bytes(buf, { maxUncompressedBytes: max_uncompressed_bytes })
          check_inflated_size!(inflated, storage_id, max_uncompressed_bytes)
          entries = Tar.parse_tar(inflated, { maxUncompressedBytes: max_uncompressed_bytes })
          assert_no_stowaway_members!(entries, storage_id)
          entries
        end

        def check_inflated_size!(inflated, storage_id, max_uncompressed_bytes)
          return unless inflated.bytesize > max_uncompressed_bytes

          raise "Project archive \"#{storage_id}\" decompresses to #{inflated.bytesize} bytes, over the " \
                "maxUncompressedBytes cap of #{max_uncompressed_bytes} bytes."
        end

        def assert_no_stowaway_members!(entries, storage_id)
          entries.each do |entry|
            raise dir_member_error(storage_id, entry[:path]) if entry[:type] == 'directory'
            next if entry[:path] == MANIFEST_ENTRY || entry[:path].start_with?(PART_PREFIX)

            raise stowaway_error(storage_id, entry[:path])
          end
        end

        def dir_member_error(storage_id, path)
          "Project archive \"#{storage_id}\" contains the DIRECTORY member \"#{Tar.describe_path(path)}\". " \
            'This provider writes no directory members at all, so one is evidence the artifact was re-packed ' \
            'elsewhere — and nothing counts, digests, verifies or restores it, while an extractor still creates ' \
            "it. It is REFUSED rather than silently ignored, wherever it sits, \"#{PART_PREFIX}\" included."
        end

        def stowaway_error(storage_id, path)
          "Project archive \"#{storage_id}\" contains the member \"#{Tar.describe_path(path)}\", which is " \
            "outside the only two namespaces an artifact may use (\"#{MANIFEST_ENTRY}\" and \"#{PART_PREFIX}\"). " \
            'Nothing counts, digests, verifies, or restores such a member, so it is REFUSED rather than silently ' \
            'ignored — this artifact was written or re-packed by something other than this provider.'
        end

        def manifest_from(entries, storage_id)
          entry = entries.find { |candidate| candidate[:path] == MANIFEST_ENTRY }
          raise "Project archive \"#{storage_id}\" is missing its #{MANIFEST_ENTRY} entry." unless entry

          ArtifactParsers::ManifestParser.new(entry[:content], storage_id).parse
        end

        def collect_parts(entries, storage_id)
          parts = []
          seen = {}
          entries.each do |entry|
            next if entry[:type] == 'directory' || !entry[:path].start_with?(PART_PREFIX)

            parts << extract_part(entry, seen, storage_id)
          end
          Artifact.sort_by_path(parts)
        end

        def extract_part(entry, seen, storage_id)
          path = entry[:path].delete_prefix(PART_PREFIX)
          validate_restored_part_path!(path, storage_id)
          check_part_collision!(seen, path, storage_id)
          { path:, content: entry[:content], mode: Artifact.normalize_mode(entry[:mode]) }
        end

        def validate_restored_part_path!(path, storage_id)
          Tar.assert_safe_part_path(path)
        rescue StandardError => e
          raise "Project archive \"#{storage_id}\" contains an unsafe part path: #{e.message}"
        end

        def check_part_collision!(seen, path, storage_id)
          key = Tar.path_collision_key(path)
          prev = seen[key]
          if prev
            raise "Project archive \"#{storage_id}\" contains colliding part paths " \
                  "\"#{Tar.describe_path(prev)}\" and \"#{Tar.describe_path(path)}\": they normalise to the same " \
                  'file and would overwrite each other on restore.'
          end
          seen[key] = path
        end
      end

      # Reconciles unpacked parts against manifest.entries and verifies counts, bytes, and digest.
      module ArtifactReconciler
        MANIFEST_ENTRY = ArtifactParsers::MANIFEST_ENTRY

        module_function

        def reconcile_parts(parts, manifest, storage_id)
          entries = manifest[:entries]
          if entries.length != manifest[:parts][:count]
            raise "Project archive \"#{storage_id}\" has an inconsistent #{MANIFEST_ENTRY}: it declares " \
                  "#{manifest[:parts][:count]} part(s) but indexes #{entries.length}."
          end

          index = build_entry_index(entries, storage_id)
          parts.map { |part| attach_labels(part, index, storage_id) }
        end

        def build_entry_index(entries, storage_id)
          entries.each_with_object({}) do |entry, map|
            if map.key?(entry[:path])
              raise "Project archive \"#{storage_id}\" indexes the part path \"#{Tar.describe_path(entry[:path])}\" " \
                    "twice in its #{MANIFEST_ENTRY}."
            end
            map[entry[:path]] = entry
          end
        end

        def attach_labels(part, index, storage_id)
          entry = index[part[:path]]
          unless entry
            raise "Project archive \"#{storage_id}\" contains a part at \"#{Tar.describe_path(part[:path])}\" that " \
                  "its #{MANIFEST_ENTRY} does not index, so nothing records what it is."
          end
          check_part_size!(part, entry, storage_id)
          build_reconciled_part(part, entry)
        end

        def check_part_size!(part, entry, storage_id)
          len = part[:content].to_s.bytesize
          return if entry[:bytes] == len

          raise "Project archive \"#{storage_id}\" declares #{entry[:bytes]} byte(s) for the part at " \
                "\"#{Tar.describe_path(part[:path])}\", the artifact holds #{len}."
        end

        def build_reconciled_part(part, entry)
          out = { path: part[:path], content: part[:content], mode: part[:mode] }
          out[:kind] = entry[:kind] unless entry[:kind].nil?
          out[:meta] = entry[:meta].dup unless entry[:meta].nil?
          out
        end

        def check_counts_and_bytes!(parts, manifest, storage_id)
          if parts.length != manifest[:parts][:count]
            raise "Project archive \"#{storage_id}\" is incomplete: its manifest declares " \
                  "#{manifest[:parts][:count]} part(s), the artifact holds #{parts.length}. " \
                  'Refusing to restore half a project.'
          end
          actual = Artifact.total_bytes(parts)
          return if actual == manifest[:parts][:bytes]

          raise "Project archive \"#{storage_id}\" is truncated or tampered: its manifest declares " \
                "#{manifest[:parts][:bytes]} part byte(s), the artifact holds #{actual}."
        end

        def check_digest!(reconciled, manifest, storage_id)
          digest = Artifact.parts_digest(reconciled, Artifact.header_of(manifest))
          return if digest == manifest[:parts][:sha256]

          raise "Project archive \"#{storage_id}\" failed its parts digest check: the manifest declares " \
                "#{manifest[:parts][:sha256]}, the unpacked parts digest to #{digest}. Either the artifact was " \
                're-packed or corrupted, or its manifest RELABELLED a part (kind/meta/bytes) or re-wrote its ' \
                'header (projectId/createdAt/metadata) — refusing to trust it either way.'
        end
      end

      # Artifact layout, framed partsDigest, and public validation/verification entry points.
      module Artifact
        MANIFEST_ENTRY = ArtifactParsers::MANIFEST_ENTRY
        PART_PREFIX = ArtifactParsers::PART_PREFIX
        DEFAULT_PART_MODE = 0o644
        MODE_MASK = 0o777
        DEFAULT_MAX_ARTIFACT_BYTES = 512 * 1024 * 1024
        DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024
        INDEX_DIGEST_MARKER = "\0manifest-entries\0"
        HEADER_DIGEST_MARKER = "\0manifest-header\0"

        module_function

        def sha256_hex(data) = Digest::SHA256.hexdigest(data.to_s.b)
        def normalize_mode(mode) = (mode.nil? ? DEFAULT_PART_MODE : mode) & MODE_MASK
        def sort_by_path(parts) = parts.sort_by { |part| part[:path] }
        def total_bytes(parts) = parts.sum { |part| part[:content].to_s.bytesize }

        def entries_index_of(parts)
          sort_by_path(parts).map do |part|
            entry = { path: part[:path], bytes: part[:content].to_s.bytesize }
            entry[:kind] = part[:kind] unless part[:kind].nil?
            entry[:meta] = part[:meta].transform_keys(&:to_s) unless part[:meta].nil?
            entry
          end
        end

        def canonical_index(entries)
          JSON.generate(entries.map do |e|
            meta = e[:meta]
            [e[:path], e[:bytes], e[:kind], meta ? sorted_pairs(meta) : nil]
          end)
        end

        def canonical_header(header)
          meta = header[:metadata]
          JSON.generate([header[:formatVersion], header[:projectId], header[:createdAt],
                         header[:count], header[:bytes], meta ? sorted_pairs(meta) : nil])
        end

        def sorted_pairs(hash)
          str_map = hash.transform_keys(&:to_s)
          str_map.keys.sort.map { |k| [k, str_map[k]] }
        end

        def header_of(manifest)
          parts = manifest[:parts]
          header = { formatVersion: manifest[:formatVersion], projectId: manifest[:projectId],
                     createdAt: manifest[:createdAt], count: parts[:count], bytes: parts[:bytes] }
          header[:metadata] = manifest[:metadata].transform_keys(&:to_s) unless manifest[:metadata].nil?
          header
        end

        def parts_digest(parts, header)
          sorted = sort_by_path(parts)
          sha = Digest::SHA256.new
          sorted.each { |part| update_part_hash(sha, part) }
          update_framed(sha, INDEX_DIGEST_MARKER, canonical_index(entries_index_of(sorted)))
          update_framed(sha, HEADER_DIGEST_MARKER, canonical_header(header))
          sha.hexdigest
        end

        def update_part_hash(sha, part)
          content = part[:content].to_s.b
          sha.update(part[:path].encode(Encoding::UTF_8).b)
          sha.update("\0#{part[:mode].to_s(8)}\0#{content.bytesize}\0")
          sha.update(content)
          sha.update("\0")
        end

        def update_framed(sha, marker, json)
          bytes = json.encode(Encoding::UTF_8).b
          sha.update(marker.b)
          sha.update("#{bytes.bytesize}\0")
          sha.update(bytes)
        end

        def unverified(error)
          { downloaded: false, checksumMatched: false, manifestParsed: false,
            entriesMatched: false, digestMatched: false, error: }
        end

        def validate_artifact(artifact, storage_id, max_artifact_bytes, max_uncompressed_bytes)
          entries = ArtifactUnpacker.unpack(artifact, storage_id, max_artifact_bytes, max_uncompressed_bytes)
          manifest = ArtifactUnpacker.manifest_from(entries, storage_id)
          parts = ArtifactUnpacker.collect_parts(entries, storage_id)
          ArtifactReconciler.check_counts_and_bytes!(parts, manifest, storage_id)
          reconciled = ArtifactReconciler.reconcile_parts(parts, manifest, storage_id)
          ArtifactReconciler.check_digest!(reconciled, manifest, storage_id)
          { manifest:, parts: reconciled }
        end

        def verify_artifact_bytes(input)
          ArtifactParsers::ArtifactVerifier.new(input.transform_keys(&:to_sym)).verify
        end
      end
    end
  end
end
