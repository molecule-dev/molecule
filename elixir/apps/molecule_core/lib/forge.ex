defmodule Molecule.GitProvider.Forge do
  @moduledoc "Repository discovery for the GitHub, GitLab, Gitea and SmolForge API families."
  @providers %{
    "github" => {"GitHub", "github.com", "x-access-token", "repo", "/api/v3"},
    "gitea" => {"Gitea", "gitea.com", "x-access-token", "write:repository", "/api/v1"},
    "gitlab" =>
      {"GitLab", "gitlab.com", "oauth2", "read_api read_repository write_repository", "/api/v4"},
    "smolforge" => {"SmolForge", "forge.smol.ai", nil, nil, "/api"}
  }
  def descriptor(id) do
    {label, host, user, scope, _} = Map.fetch!(@providers, id)
    base = "https://" <> host

    auth =
      case id do
        "smolforge" ->
          %{kind: "pat", tokensUrl: base <> "/settings/tokens"}

        "gitlab" ->
          %{
            kind: "oauth",
            authorizeUrl: base <> "/oauth/authorize",
            tokenUrl: base <> "/oauth/token",
            scope: scope
          }

        _ ->
          %{
            kind: "oauth",
            authorizeUrl: base <> "/login/oauth/authorize",
            tokenUrl: base <> "/login/oauth/access_token",
            scope: scope
          }
      end

    %{id: id, label: label, defaultHost: host, auth: auth, basicAuthUsername: user}
  end

  def base(id, host) do
    unless Regex.match?(~r/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]{1,5})?\z/, host),
      do: raise(ArgumentError, "Invalid git provider host: " <> Jason.encode!(host))

    if id == "github" and host == "github.com",
      do: "https://api.github.com",
      else: "https://" <> host <> elem(Map.fetch!(@providers, id), 4)
  end

  def headers(id, token) do
    ua = %{"user-agent" => "molecule-dev"}

    h =
      case id do
        "github" -> Map.put(ua, "accept", "application/vnd.github+json")
        "gitlab" -> ua
        _ -> Map.put(ua, "accept", "application/json")
      end

    prefix = if id == "gitea", do: "token ", else: "Bearer "
    if token in [nil, ""], do: h, else: Map.put(h, "authorization", prefix <> token)
  end

  defp get(id, input, path) do
    url = base(id, input.host) <> path
    opts = [method: :get, url: url, headers: headers(id, input.token), receive_timeout: 15_000]

    case Molecule.Services.request(Map.get(input, :options, []), opts) do
      {:ok, data} -> data
      {:error, {:http, status}} -> throw({:http, status})
      _ -> raise "Git provider request failed"
    end
  end

  def list(id, %{page: p, perPage: n} = input) when is_integer(p) and is_integer(n) do
    path =
      case id do
        "github" ->
          "/user/repos?sort=pushed&per_page=#{n}&page=#{p}&affiliation=owner,collaborator,organization_member"

        "gitea" ->
          "/user/repos?limit=#{n}&page=#{p}"

        "gitlab" ->
          "/projects?membership=true&order_by=last_activity_at&sort=desc&per_page=#{n}&page=#{p}&statistics=true"

        "smolforge" ->
          "/repos?per_page=#{n}&page=#{p}"
      end

    data = get(id, input, path)
    rows = if id == "smolforge", do: data["repositories"], else: data
    Enum.map(rows || [], &normalize(id, &1, input.host)) |> Enum.reject(&is_nil/1)
  catch
    {:http, status} -> raise "Git provider returned HTTP #{status}"
  end

  defp encode(path), do: URI.encode(path, fn c -> URI.char_unreserved?(c) or c in ~c"!'()*" end)

  def one(id, input) do
    path =
      if id == "gitlab",
        do: "/projects/" <> encode(input.path) <> "?statistics=true",
        else: "/repos/" <> (String.split(input.path, "/") |> Enum.map_join("/", &encode/1))

    data = get(id, input, path)
    row = if id == "smolforge", do: data["repository"] || data, else: data
    if row, do: normalize(id, row, input.host)
  catch
    {:http, 404} -> nil
    {:http, status} -> raise "Git provider returned HTTP #{status}"
  end

  defp normalize(id, row, host) do
    {name, url, size, updated} =
      case id do
        "gitlab" ->
          bytes = get_in(row, ["statistics", "repository_size"])

          {row["path_with_namespace"], row["http_url_to_repo"],
           if(is_number(bytes), do: floor(bytes / 1024 + 0.5)), row["last_activity_at"]}

        "smolforge" ->
          owner = get_in(row, ["owner", "username"])

          name =
            if owner not in [nil, ""] and row["name"] not in [nil, ""],
              do: owner <> "/" <> row["name"]

          {name, "https://#{host}/#{name}.git", nil, row["updated_at"] || row["created_at"]}

        _ ->
          {row["full_name"], row["clone_url"], row["size"],
           row[if(id == "github", do: "pushed_at", else: "updated_at")]}
      end

    private =
      if id in ["gitlab", "smolforge"] do
        if is_binary(row["visibility"]), do: row["visibility"] != "public"
      else
        if is_boolean(row["private"]), do: row["private"]
      end

    if name not in [nil, ""] and url not in [nil, ""] do
      %{
        fullName: name,
        url: url,
        sizeKb: if(is_number(size), do: size),
        updatedAt: updated,
        private: private,
        defaultBranch: row["default_branch"],
        description: row["description"]
      }
    end
  end

  defmacro __using__(id) do
    quote do
      @behaviour Molecule.GitProvider
      alias Molecule.GitProvider.Forge
      @id unquote(id)
      def descriptor, do: Forge.descriptor(@id)
      def register, do: Molecule.GitProvider.register(Map.put(descriptor(), :module, __MODULE__))
      @impl true
      def api_base_for_host(host), do: Forge.base(@id, host)
      @impl true
      def api_headers(token), do: Forge.headers(@id, token)
      @impl true
      def list_repositories(input), do: Forge.list(@id, input)
      @impl true
      def get_repository(input), do: Forge.one(@id, input)
    end
  end
end

defmodule Molecule.GitProvider.GitHub do
  use Molecule.GitProvider.Forge, "github"
end

defmodule Molecule.GitProvider.GitLab do
  use Molecule.GitProvider.Forge, "gitlab"
end

defmodule Molecule.GitProvider.Gitea do
  use Molecule.GitProvider.Forge, "gitea"
end

defmodule Molecule.GitProvider.SmolForge do
  use Molecule.GitProvider.Forge, "smolforge"
end
