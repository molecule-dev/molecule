# frozen_string_literal: true

require 'uri'
require_relative 'hermetic'

module Molecule
  module Utilities
    module GitWorkspace
      # Live network check confirming whether a remote holds HEAD, failing closed.
      module HeadOnRemote
        SCHEME_RE = %r{\A([A-Za-z][A-Za-z0-9+.-]*)://}

        module_function

        def head_on_remote?(exec, repo_path, remote, options = {})
          head_sha = read_head_sha(exec, repo_path)
          return false unless head_sha

          workspace_root = extract_workspace_root(options)
          return false if workspace_root && !remote_outside_workspace?(exec, repo_path, remote, workspace_root)

          remote_has_sha?(exec, repo_path, remote, head_sha)
        rescue StandardError
          false
        end

        def extract_workspace_root(options)
          return nil unless options.is_a?(Hash)

          options[:workspaceRoot] || options['workspaceRoot']
        end

        def read_head_sha(exec, repo_path)
          head = Git.run_git_allow_fail(exec, %w[rev-parse --verify HEAD], repo_path)
          return nil unless Git.exit_code(head).zero?

          sha = Git.stdout_of(head).strip
          sha.empty? ? nil : sha
        end

        def remote_outside_workspace?(exec, repo_path, remote, workspace_root)
          expanded = Git.run_git_allow_fail(exec, ['ls-remote', '--get-url', '--', remote], repo_path)
          return false unless Git.exit_code(expanded).zero?

          location = classify_remote_url(Git.stdout_of(expanded))
          return false if location[:kind] == 'undecidable'
          return true if location[:kind] == 'offsite'

          inside_resolved(exec, workspace_root, File.expand_path(location[:path], repo_path)) == 'outside'
        end

        def remote_has_sha?(exec, repo_path, remote, head_sha)
          listed = Git.run_git_allow_fail(exec, ['ls-remote', '--heads', '--tags', '--', remote], repo_path)
          return false unless Git.exit_code(listed).zero?

          Git.stdout_of(listed).split("\n").any? do |line|
            tab = line.index("\t")
            tab&.positive? && line[0...tab].strip == head_sha
          end
        end

        def classify_remote_url(url)
          trimmed = url.to_s.strip
          return { kind: 'undecidable' } if trimmed.empty?

          match = SCHEME_RE.match(trimmed)
          return classify_scheme_url(trimmed, match) if match

          classify_path_or_scp(trimmed)
        end

        def classify_scheme_url(trimmed, match)
          return { kind: 'offsite' } unless match[1].downcase == 'file'

          after_scheme = trimmed[match[0].length..]
          first_slash = after_scheme.index('/')
          raw_path = first_slash ? after_scheme[first_slash..] : ''
          return { kind: 'undecidable' } if raw_path.empty?

          { kind: 'local', path: URI.decode_uri_component(raw_path) }
        rescue ArgumentError
          { kind: 'undecidable' }
        end

        def classify_path_or_scp(trimmed)
          colon = trimmed.index(':')
          slash = trimmed.index('/')
          return { kind: 'offsite' } if colon && (slash.nil? || colon < slash)

          { kind: 'local', path: trimmed }
        end

        def inside_resolved(exec, workspace_root, candidate)
          return 'inside' if PathUtils.inside?(workspace_root, candidate)

          real_root = Shell.real_path(exec, workspace_root)
          real_candidate = Shell.real_path(exec, candidate)
          return 'unknown' if real_root.nil? || real_candidate.nil?

          PathUtils.inside?(real_root, real_candidate) ? 'inside' : 'outside'
        end
      end
    end
  end
end
