# frozen_string_literal: true

require_relative '../http'

module Molecule
  module Providers
    # Git repository discovery via the application's HTTP bond.
    module Git
      # Validate the host before attaching authorization.
      class Base
        HOST = /\A[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::\d{1,5})?\z/
        attr_reader :id, :label, :default_host, :basic_auth_username

        def initialize(label, suffix, scope, host: nil, username: 'x-access-token')
          @label = label
          @id = label.downcase
          @default_host = host || "#{@id}.com"
          @basic_auth_username = username
          @suffix = suffix
          @scope = scope
        end

        def auth
          base = "https://#{default_host}/login/oauth"
          { kind: 'oauth', authorizeUrl: "#{base}/authorize", tokenUrl: "#{base}/access_token", scope: @scope }
        end

        def api_base_for_host(host)
          raise ArgumentError, "Invalid git provider host: #{JSON.generate(host)}" unless HOST.match?(host)

          "https://#{host}/api#{@suffix}"
        end

        def api_headers(token)
          headers = { 'user-agent' => 'molecule-dev', 'accept' => accept }.compact
          headers['authorization'] = "#{scheme} #{token}" unless token.to_s.empty?
          headers
        end

        def list_repositories(host:, page:, per_page:, token: nil)
          url = api_base_for_host(host) + listing(page, per_page)
          data = fetch(url, token)
          Array(repositories(data)).filter_map { |repo| normalize(repo, host) }
        end

        def get_repository(host:, path:, token: nil)
          url = api_base_for_host(host) + repository_path(path)
          data = fetch(url, token)
          normalize(repository(data), host) if data
        rescue Molecule::HTTP::Error => e
          raise unless e.response&.fetch(:status) == 404

          nil
        end

        private

        def fetch(url, token)
          Molecule::HTTP.get(url, headers: api_headers(token), timeout: 15_000).fetch(:data)
        end

        def repositories(data) = data
        def repository(data) = data
        def scheme = 'Bearer'
        def accept = 'application/json'
        def updated(repo) = repo[:updated_at]

        def repository_path(path)
          "/repos/#{path.split('/', -1).map { |segment| Molecule::HTTP.encode(segment) }.join('/')}"
        end

        def visibility(repo)
          repo[:visibility] != 'public' if repo[:visibility].is_a?(String)
        end

        def normalize(repo, _host)
          return if repo[:full_name].to_s.empty? || repo[:clone_url].to_s.empty?

          private_flag = repo[:private] if [true, false].include?(repo[:private])
          size = repo[:size] if repo[:size].is_a?(Numeric)
          project(repo, repo[:full_name], repo[:clone_url], private_flag, size)
        end

        def project(repo, name, url, hidden, size)
          { fullName: name, url: url, private: hidden, defaultBranch: repo[:default_branch],
            sizeKb: size, updatedAt: updated(repo), description: repo[:description] }
        end
      end

      # GitHub.com and Enterprise use different API bases.
      class GitHub < Base
        def initialize
          super('GitHub', '/v3', 'repo')
        end

        def api_base_for_host(host)
          host == default_host ? 'https://api.github.com' : super
        end

        private

        def accept = 'application/vnd.github+json'
        def updated(repo) = repo[:pushed_at]

        def listing(page, count)
          "/user/repos?sort=pushed&per_page=#{count}&page=#{page}&affiliation=owner,collaborator,organization_member"
        end
      end

      # Gitea expects token authentication and limit pagination.
      class Gitea < Base
        def initialize
          super('Gitea', '/v1', 'write:repository')
        end

        private

        def scheme = 'token'
        def listing(page, count) = "/user/repos?limit=#{count}&page=#{page}"
      end

      # GitLab addresses projects by the escaped namespace path.
      class GitLab < Base
        def initialize
          super('GitLab', '/v4', 'read_api read_repository write_repository', username: 'oauth2')
        end

        def auth
          { kind: 'oauth', authorizeUrl: 'https://gitlab.com/oauth/authorize',
            tokenUrl: 'https://gitlab.com/oauth/token', scope: @scope }
        end

        private

        def accept = nil
        def updated(repo) = repo[:last_activity_at]
        def repository_path(path) = "/projects/#{Molecule::HTTP.encode(path)}?statistics=true"

        def listing(page, count)
          '/projects?membership=true&order_by=last_activity_at&sort=desc' \
            "&per_page=#{count}&page=#{page}&statistics=true"
        end

        def normalize(repo, _host)
          name = repo[:path_with_namespace]
          url = repo[:http_url_to_repo]
          return if name.to_s.empty? || url.to_s.empty?

          bytes = repo.dig(:statistics, :repository_size)
          size = (bytes / 1024.0).round if bytes.is_a?(Numeric)
          project(repo, name, url, visibility(repo), size)
        end
      end

      # SmolForge returns wrapped repositories and uses personal tokens.
      class SmolForge < Base
        def initialize
          super('SmolForge', '', nil, host: 'forge.smol.ai', username: nil)
        end

        def auth = { kind: 'pat', tokensUrl: 'https://forge.smol.ai/settings/tokens' }

        private

        def listing(page, count) = "/repos?per_page=#{count}&page=#{page}"
        def repositories(data) = data&.dig(:repositories)
        def repository(data) = data[:repository] || data
        def updated(repo) = repo[:updated_at] || repo[:created_at]

        def normalize(repo, host)
          owner = repo.dig(:owner, :username)
          return if owner.to_s.empty? || repo[:name].to_s.empty?

          name = "#{owner}/#{repo[:name]}"
          project(repo, name, "https://#{host}/#{name}.git", visibility(repo), nil)
        end
      end
    end
  end
end
