# frozen_string_literal: true

require 'json'
require_relative '../backends/local'
require_relative '../core/edit_excerpt'
require_relative '../core/part2_bridge'
require_relative '../core/utilities'
require_relative 'package_guards'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Single-file reader implementing all DWIM behaviors (directory listing, ENOENT parent listing,
        # binary refusal, empty-read verification, HTML outline, and windowing).
        class SingleFileReader
          def initialize(ctx, raw_path, window = nil, ceiling = nil)
            @ctx = ctx
            @raw_path = raw_path
            @window = window
            @max_chars = ceiling || UtilitiesConstants::MAX_READ_RETURN_CHARS
          end

          def execute
            arg_err = UtilitiesPaths.path_arg_error(@raw_path, 'read_file')
            return { error: arg_err } if arg_err

            @path = @ctx.resolve(@raw_path)
            symlink_err = @ctx.check_symlink(@path)
            return { error: symlink_err } if symlink_err

            @dist_note = PackageGuards.molecule_dist_read_note(@path)
            read_and_format
          rescue StandardError => e
            handle_read_error(e)
          end

          private

          def noted(result)
            @dist_note ? result.merge(distNote: @dist_note) : result
          end

          def read_and_format
            content = Backends::BackendAdapter.read_file(@ctx.backend, @path)
            return handle_empty(content) if !content.is_a?(String) || content.empty?

            binary = check_binary_and_size(content)
            return binary if binary

            outline = maybe_html_outline(content)
            return outline if outline

            format_text_content(content)
          end

          def handle_empty(_content)
            verdict = @ctx.classify_empty_read(@path, 'read_file')
            return verdict if verdict.key?(:error)

            res = { path: @path, content: @ctx.sanitize_file_content(verdict[:content], @path) }
            res[:empty] = true if verdict[:content].empty?
            res[:note] = verdict[:note] if verdict[:note]
            noted(res)
          end

          def check_binary_and_size(content)
            binary_kind = @ctx.binary_file_kind(@path, content)
            return binary_error(binary_kind, content) if binary_kind
            return nil unless content.length > UtilitiesConstants::MAX_READ_SIZE

            kb = (content.length / 1024.0).round
            mb = UtilitiesConstants::MAX_READ_SIZE / 1024 / 1024
            { error: "File too large (#{kb}KB). Maximum is #{mb}MB." }
          end

          def binary_error(kind, content)
            bytes = @ctx.probe_file_size(@path) || content.length
            kb = [1, (bytes / 1024.0).round].max
            { error: "#{@path} is a binary file (#{kind}, #{kb} KB). " \
                     'read_file returns text only — to look at a page use screenshot_preview; to inspect an ' \
                     'image you produced, measure it in a script and print the numbers (its size, pixel counts).' }
          end

          # Shapes text, line windows, and large HTML outlines for a single read.
          module ContentFormatting
            private

            def maybe_html_outline(content)
              return nil unless Utilities.slice_lines(content, @window).nil? &&
                                content.length > UtilitiesConstants::MAX_HTML_INLINE_CHARS &&
                                @ctx.outline_large_html&.call

              outline = Utilities.html_outline(content, @path)
              return nil unless outline

              build_outline_result(content, outline)
            end

            def build_outline_result(content, outline)
              total_lines = content.split("\n", -1).length
              kb = (content.length / 1024.0).round
              bridge = /<!--\s*mol:[a-z0-9-]+-(?:bridge|shim)/.match?(content) ? bridge_note : ''
              noted({ path: @path, content: @ctx.sanitize_file_content(outline, @path), outline: true,
                      bytes: content.length, totalLines: total_lines, note: outline_note(kb, total_lines) + bridge })
            end

            def outline_note(kilobytes, total_lines)
              "Outlined, not returned whole: a #{kilobytes} KB HTML document is its tags plus a lot of " \
                'plumbing, and the tags are what matter. The whole file is ONE call — ' \
                "read_file {path, offset: 1, limit: #{total_lines}} — and any line range works the same way."
            end

            def bridge_note
              ' The `mol:*-bridge` scripts the IDE injects belong to the platform, not to the app: ' \
                'leave them as they are.'
            end

            def format_text_content(content)
              small = Utilities.slice_lines(content, @window)
              paged_before = paged_before?(small)
              sent_whole = @ctx.whole_returned[@path] == content
              if return_whole_small_file?(content, small, paged_before, sent_whole)
                return whole_small_result(content, small)
              end

              windowed = Utilities.slice_lines(content, effective_window(content, small))
              return format_windowed_result(content, windowed, sent_whole) if windowed

              noted({ path: @path, content: @ctx.sanitize_file_content(content, @path) })
            end

            def paged_before?(window)
              return false unless window&.[](:truncated)

              !@ctx.windowed_reads.add?(@path)
            end

            def return_whole_small_file?(content, small, paged_before, sent_whole)
              small&.[](:truncated) && paged_before && !sent_whole &&
                Utilities.serialized_chars(content) <= [UtilitiesConstants::SMALL_FILE_WHOLE_CHARS, @max_chars].min
            end

            def whole_small_result(content, small)
              @ctx.whole_returned[@path] = content
              kb = (content.length / 1024.0).round
              noted(
                { path: @path, content: @ctx.sanitize_file_content(content, @path),
                  offset: 1, lines: small[:totalLines], totalLines: small[:totalLines],
                  note: "The whole file is returned (#{kb} KB, #{small[:totalLines]} lines): " \
                        'a file this small fits in one call, so it is not paged.' }
              )
            end

            def effective_window(content, small)
              return @window unless small.nil? && Utilities.serialized_chars(content) > @max_chars

              { offset: 1, limit: Utilities.lines_within_serialized(content, @max_chars) }
            end

            def format_windowed_result(content, windowed, sent_whole)
              res = { path: @path, content: @ctx.sanitize_file_content(windowed[:text], @path),
                      offset: windowed[:offset], lines: windowed[:lines], totalLines: windowed[:totalLines] }
              if windowed[:truncated]
                res[:truncated] = true
                res[:note] = truncated_window_note(content, windowed, sent_whole)
              end
              noted(res)
            end

            def truncated_window_note(content, windowed, sent_whole)
              offset, count, total = windowed.values_at(:offset, :lines, :totalLines)
              span = "Lines #{offset}-#{offset + count - 1} of #{total}"
              return "#{span}; the whole file, unchanged, was returned earlier in this conversation." if sent_whole
              if Utilities.serialized_chars(content) <= UtilitiesConstants::MAX_READ_RETURN_CHARS
                return "#{span}. The whole file is #{(content.length / 1024.0).round} KB and fits in ONE call — " \
                       'read it again with no offset/limit instead of paging.'
              end

              "#{span}. Next window: offset #{offset + count}, limit #{count}."
            end
          end

          include ContentFormatting

          def handle_read_error(error)
            message = strip_read_prefix(error.message.to_s)
            dir_res = maybe_read_directory(message)
            return dir_res if dir_res

            return handle_not_found if /No such file or directory|does not exist|ENOENT/i.match?(message)

            { error: UtilitiesPaths.directory_read_hint(message, @path) || "Failed to read #{@path}: #{message}" }
          end

          def strip_read_prefix(raw)
            prefix = "Failed to read #{@path}: "
            raw.start_with?(prefix) ? raw[prefix.length..] : raw
          end

          def maybe_read_directory(message)
            return nil unless UtilitiesPaths.directory_read_hint(message, @path)

            entries = Backends::BackendAdapter.read_dir(@ctx.backend, @path)
            { path: @path, isDirectory: true,
              note: "#{@path} is a directory, not a file — returning its contents. " \
                    "read_file a specific entry inside it to see that file's content.",
              entries: entries.map { |e| { name: Support.lookup(e, :name), type: Support.lookup(e, :type) } } }
          rescue StandardError
            nil
          end

          def handle_not_found
            pkg = %r{node_modules/(@molecule/[^/]+)/}.match(@path)&.[](1)
            if pkg
              return { error: "No such file: #{@path}. Read #{pkg}'s documentation with " \
                              "read_molecule_doc(\"#{pkg}\") instead of looking for it in node_modules." }
            end

            parent = @path.sub(%r{/[^/]*\z}, '')
            parent = '/' if parent.empty?
            listing = parent_listing_text(parent)
            { error: "No such file: #{@path}. #{listing} Read one of the real entries (or use find_files) — " \
                     'do not guess paths.' }
          end

          def parent_listing_text(parent)
            entries = Backends::BackendAdapter.read_dir(@ctx.backend, parent)
            names = entries.first(40).map do |entry|
              "#{Support.lookup(entry, :name)}#{'/' if Support.lookup(entry, :type) == 'directory'}"
            end
            return "The directory #{parent} exists but is EMPTY." if names.empty?

            more = entries.length > 40 ? ', …' : ''
            "The directory #{parent} exists and contains: #{names.join(', ')}#{more}."
          rescue StandardError
            "The directory #{parent} does not exist either."
          end
        end

        # Batch `read_file` handler when `input[:paths]` is an array.
        class BatchFileReader
          def initialize(ctx, input)
            @ctx = ctx
            @input = input
            @requested = Array(Support.lookup(input, :paths)).map(&:to_s).reject(&:empty?)
            @explicit_window = !Support.lookup(input, :offset).nil? || !Support.lookup(input, :limit).nil?
            @files = []
            @not_returned = []
          end

          def execute
            if @requested.empty?
              return { error: 'read_file got an empty "paths" array. Pass "path" for one file, or "paths" with at ' \
                              'least one path for several.' }
            end

            collect_entries
            pack_result
          end

          private

          def collect_entries
            @requested.each_with_index do |req_path, index|
              next record_missing(req_path, :count) if index >= UtilitiesConstants::MAX_BATCH_READ_FILES

              room = remaining_room
              next record_missing(req_path, :budget) if room <= 0

              one = SingleFileReader.new(@ctx, req_path, @input, room).execute
              next record_missing(req_path, :budget) if one[:truncated] == true && !@explicit_window && !@files.empty?

              @files << one
            end
          end

          def remaining_room
            UtilitiesConstants::MAX_READ_CALL_CHARS - JSON.generate(@files).length -
              UtilitiesConstants::READ_RESULT_ENVELOPE_CHARS
          end

          def record_missing(req_path, reason)
            @not_returned << { path: @ctx.resolve(req_path), reason: }
          end

          def pack_result
            result = build_payload
            while !@not_returned.empty? && !@files.empty? &&
                  JSON.generate(result).length > UtilitiesConstants::MAX_READ_CALL_CHARS
              last = @files.pop
              @not_returned.unshift({ path: last[:path].to_s, reason: :budget })
              result = build_payload
            end
            result
          end

          def build_payload
            missing_entries = @not_returned.map { |n| { path: n[:path], error: entry_error(n[:reason]) } }
            out = { files: @files + missing_entries }
            out[:note] = batch_note unless @not_returned.empty?
            out
          end

          def entry_error(reason)
            if reason == :count
              "not returned: one read_file call returns at most #{UtilitiesConstants::MAX_BATCH_READ_FILES} files. " \
                'Read this file in its own read_file call.'
            else
              kb = (UtilitiesConstants::MAX_READ_CALL_CHARS / 1024.0).round
              "not returned: this call goes in order and has reached the #{kb} KB one read_file result carries. " \
                'Read this file in its own read_file call.'
            end
          end

          def batch_note
            windowed = @files.count { |f| f[:truncated] == true }
            lead = batch_note_lead(windowed, returned_file_size)
            "#{lead}Not returned — read these next, in this order, in further read_file calls: " \
              "#{@not_returned.map { |n| n[:path] }.join(', ')}."
          end

          def returned_file_size
            returned_chars = @files.sum { |f| f[:content].is_a?(String) ? f[:content].length : 0 }
            kb = (returned_chars / 1024.0).round
            cap_kb = (UtilitiesConstants::MAX_READ_CALL_CHARS / 1024.0).round
            "#{kb} KB of the #{cap_kb} KB one read_file result carries"
          end

          def batch_note_lead(windowed, size)
            if windowed.positive?
              "Returned #{@files.length} of #{@requested.length} files (#{size}); the #{windowed} marked " \
                'truncated is a first window — its own note names the next one. '
            else
              "Returned whole: #{@files.length} of #{@requested.length} files (#{size}). "
            end
          end
        end

        # Implements `write_file` with single-call sandbox batching, redaction-mask guard, and excerpts.
        class FileWriter
          def initialize(ctx, input)
            @ctx = ctx
            @input = input
          end

          def execute
            err = validate_input
            return { error: err } if err

            @path = @ctx.resolve_write(Support.lookup(@input, :path))
            @content = Support.lookup(@input, :content).to_s
            return size_error if @content.length > UtilitiesConstants::MAX_WRITE_SIZE

            perform_write
          end

          private

          def validate_input
            UtilitiesPaths.empty_call_error(@input, 'write_file') ||
              UtilitiesPaths.path_arg_error(Support.lookup(@input, :path), 'write_file')
          end

          def size_error
            kb = (@content.length / 1024.0).round
            mb = UtilitiesConstants::MAX_WRITE_SIZE / 1024 / 1024
            { error: "Content too large (#{kb}KB). Maximum is #{mb}MB." }
          end

          def perform_write
            mask_allowed = Support.lookup(@input, :intentional_redaction_placeholder) == true
            one_call = @ctx.replace_in_one_call(@path, @content, mask_allowed)
            return { error: PackageGuards::OUTSIDE_WORKSPACE_ERROR } if one_call&.[](:refused)

            before = one_call ? { error: nil } : @ctx.read_before_write(@path)
            return { error: before[:error] } if before[:error]

            finish_write(one_call, before, mask_allowed)
          rescue StandardError => e
            { error: "Failed to write #{@path}: #{e.message}" }
          end

          def finish_write(one_call, before, mask_allowed)
            old_content = resolve_old_content(one_call, before)
            if !one_call && @ctx.redact_secrets? && !mask_allowed
              mask = UtilitiesRedaction.added_redaction_mask(@content, old_content || '')
              return { error: @ctx.redaction_mask_error(@path, mask) } unless mask.nil?
            end
            commit_and_build_response(one_call, old_content)
          end

          def resolve_old_content(one_call, before)
            return one_call[:oldContent] if one_call
            return before[:content] if before.key?(:content)

            Backends::BackendAdapter.read_file(@ctx.backend, @path)
          rescue StandardError
            nil
          end

          def commit_and_build_response(one_call, old_content)
            @ctx.on_file_diff&.call({ path: @path, oldContent: old_content, newContent: @content })
            checked = one_call ? one_call[:check] : @ctx.write_and_check(@path, @content)
            @ctx.call_after_write(@path)
            final = reread_after_hook
            @ctx.on_file_change&.call({ type: old_content.nil? ? 'created' : 'modified', path: @path })
            build_response(old_content, final, checked)
          end

          def reread_after_hook
            return @content unless @ctx.on_after_write

            Backends::BackendAdapter.read_file(@ctx.backend, @path)
          rescue StandardError
            @content
          end

          def build_response(old_content, final, checked)
            res = { path: @path, ok: true, diff: @ctx.compute_diff(old_content, final),
                    totalLines: EditExcerpt.count_lines(final) }
            echo = EditExcerpt.render_small_file(final)
            res[:excerpt] = @ctx.sanitize_file_content(echo, @path) unless echo.nil?
            res.merge(@ctx.syntax_error_after_write(@path, checked))
          end
        end

        # Entrypoints for `list_files`, `read_file`, `write_file`, `create_directory`, `rename_file`, `delete_file`.
        module FileTools
          class << self
            def list_files(ctx, input)
              path = ctx.resolve(Support.lookup(input, :path).to_s)
              symlink_err = ctx.check_symlink(path)
              return { error: symlink_err } if symlink_err

              PackageGuards.list_files_result(path, Backends::BackendAdapter.read_dir(ctx.backend, path))
            rescue StandardError => e
              handle_list_error(ctx, path, e.message.to_s)
            end

            def read_file(ctx, input)
              empty_err = UtilitiesPaths.empty_call_error(input, 'read_file')
              return { error: empty_err } if empty_err
              return BatchFileReader.new(ctx, input).execute if Support.lookup(input, :paths).is_a?(Array)

              SingleFileReader.new(ctx, Support.lookup(input, :path), input).execute
            end

            def write_file(ctx, input)
              FileWriter.new(ctx, input).execute
            end

            def create_directory(ctx, input)
              path = ctx.resolve_write(Support.lookup(input, :path).to_s)
              parent = parent_dir(path, ctx.root)
              symlink_err = ctx.check_symlink(parent)
              return { error: symlink_err } if symlink_err

              Backends::BackendAdapter.run(ctx.backend, "mkdir -p #{UtilitiesRedaction.shell_quote(path)}")
              ctx.on_file_change&.call({ type: 'created', path: })
              { path:, ok: true }
            rescue StandardError => e
              { error: "Failed to create directory #{path}: #{e.message}" }
            end

            def rename_file(ctx, input)
              old_path = ctx.resolve_write(Support.lookup(input, :old_path).to_s)
              new_path = ctx.resolve_write(Support.lookup(input, :new_path).to_s)
              err = ctx.check_symlink(old_path) || ctx.check_symlink(parent_dir(new_path, ctx.root))
              return { error: err } if err

              move_file(ctx, old_path, new_path)
            rescue StandardError => e
              { error: "Failed to rename #{old_path}: #{e.message}" }
            end

            def delete_file(ctx, input)
              path = ctx.resolve_write(Support.lookup(input, :path).to_s)
              symlink_err = ctx.check_symlink(path)
              return { error: symlink_err } if symlink_err

              Backends::BackendAdapter.delete_file(ctx.backend, path)
              ctx.on_file_change&.call({ type: 'deleted', path: })
              { path:, ok: true }
            rescue StandardError => e
              { error: "Failed to delete #{path}: #{e.message}" }
            end

            private

            def handle_list_error(ctx, path, message)
              return { error: "Failed to list #{path}: #{message}" } unless missing_dir_error?(message)

              parent = path.sub(%r{/[^/]*\z}, '')
              parent = '/' if parent.empty?
              list_missing_parent(ctx, path, parent)
            end

            def missing_dir_error?(message)
              /No such file or directory|cannot access|does not exist|ENOENT/i.match?(message)
            end

            def list_missing_parent(ctx, path, parent)
              siblings = Backends::BackendAdapter.read_dir(ctx.backend, parent)
              names = siblings.first(40).map do |entry|
                "#{Support.lookup(entry, :name)}#{'/' if Support.lookup(entry, :type) == 'directory'}"
              end
              listed = names.empty? ? '(nothing)' : names.join(', ')
              more = siblings.length > 40 ? ', …' : ''
              { error: "No such directory: #{path}. #{parent} contains: #{listed}#{more}." }
            rescue StandardError
              { error: "No such directory: #{path} (and #{parent} does not exist either)." }
            end

            def parent_dir(path, root)
              idx = path.rindex('/')
              idx&.positive? ? path[0...idx] : root
            end

            def move_file(ctx, old_path, new_path)
              target_dir = new_path[0...(new_path.rindex('/') || 0)]
              Backends::BackendAdapter.run(ctx.backend, "mkdir -p #{UtilitiesRedaction.shell_quote(target_dir)}")
              Backends::BackendAdapter.run(
                ctx.backend,
                "mv #{UtilitiesRedaction.shell_quote(old_path)} #{UtilitiesRedaction.shell_quote(new_path)}"
              )
              ctx.on_file_change&.call({ type: 'deleted', path: old_path })
              ctx.on_file_change&.call({ type: 'created', path: new_path })
              { old_path:, new_path:, ok: true }
            end
          end
        end
      end
    end
  end
end
