defmodule Molecule.ProjectArchive.ObjectStorage do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-project-archive-object-storage`.

  Produces and validates byte-reproducible v3 POSIX ustar `.tar.gz` project archives
  with framed SHA-256 `partsDigest`, strict path/collision/stowaway validation,
  read-back verification, and orphan cleanup on failed verification.
  """
  @format_version 3
  @min_readable_version 3
  @default_max_artifact_bytes 512 * 1024 * 1024
  @default_max_uncompressed_bytes 2 * 1024 * 1024 * 1024
  @root_keys MapSet.new([
               "formatVersion",
               "projectId",
               "createdAt",
               "parts",
               "entries",
               "metadata"
             ])
  @parts_keys MapSet.new(["count", "bytes", "sha256"])
  @entry_keys MapSet.new(["path", "bytes", "kind", "meta"])

  def name, do: "object-storage"
  def format_version, do: @format_version
  def min_readable_version, do: @min_readable_version

  # ── Path safety & normalization ──────────────────────────────────────────

  def describe_path(path) when is_binary(path) do
    escaped =
      path
      |> :binary.bin_to_list()
      |> Enum.map_join("", fn b ->
        if b < 0x20 or b == 0x7F do
          "\\x" <> String.pad_leading(Integer.to_string(b, 16) |> String.downcase(), 2, "0")
        else
          <<b>>
        end
      end)

    if String.length(escaped) > 120 do
      String.slice(escaped, 0, 120) <> "..."
    else
      escaped
    end
  end

  def assert_safe_part_path!(path) when is_binary(path) do
    cond do
      path == "" ->
        raise "Archive part path must not be empty"

      String.contains?(path, "\0") ->
        raise "Archive part path contains NUL byte: #{describe_path(path)}"

      String.starts_with?(path, "/") or String.starts_with?(path, "\\") ->
        raise "Archive part path must be relative: #{describe_path(path)}"

      Regex.match?(~r/\A[a-zA-Z]:[\/\\]?/, path) ->
        raise "Archive part path must not be drive-qualified: #{describe_path(path)}"

      String.contains?(path, "\\") ->
        raise "Archive part path must use '/' separators, not '\\': #{describe_path(path)}"

      true ->
        segs = String.split(path, "/")

        Enum.each(segs, fn seg ->
          cond do
            seg == "" ->
              raise "Archive part path contains empty segment: #{describe_path(path)}"

            seg == "." or seg == ".." ->
              raise "Archive part path contains dot segment: #{describe_path(path)}"

            String.trim(seg) != seg ->
              raise "Archive part path contains whitespace-padded segment: #{describe_path(path)}"

            true ->
              :ok
          end
        end)

        path
    end
  end

  def assert_safe_part_path!(other),
    do: raise("Archive part path must be a string, got #{inspect(other)}")

  def path_collision_key(path) do
    path |> assert_safe_part_path!() |> :unicode.characters_to_nfc_binary() |> String.downcase()
  end

  # ── v3 Framed SHA-256 partsDigest ────────────────────────────────────────

  def parts_digest(parts, header) when is_list(parts) and is_map(header) do
    sorted = Enum.sort_by(parts, & &1["path"])
    hasher = :crypto.hash_init(:sha256)

    hasher =
      Enum.reduce(sorted, hasher, fn p, h ->
        mode = Bitwise.band(p["mode"] || 0o644, 0o777)
        content = p["content"] || ""
        octal = Integer.to_string(mode, 8)
        size = Integer.to_string(byte_size(content))

        h
        |> :crypto.hash_update(p["path"])
        |> :crypto.hash_update(<<0>>)
        |> :crypto.hash_update(octal)
        |> :crypto.hash_update(<<0>>)
        |> :crypto.hash_update(size)
        |> :crypto.hash_update(<<0>>)
        |> :crypto.hash_update(content)
        |> :crypto.hash_update(<<0>>)
      end)

    entries_payload =
      Enum.map(sorted, fn p ->
        meta_pairs =
          case p["meta"] do
            m when is_map(m) ->
              m |> Enum.sort_by(&elem(&1, 0)) |> Enum.map(fn {k, v} -> [k, v] end)

            _ ->
              nil
          end

        [p["path"], byte_size(p["content"] || ""), p["kind"], meta_pairs]
      end)

    idx_json = Jason.encode!(entries_payload)

    meta_hdr =
      case header["metadata"] do
        m when is_map(m) ->
          m |> Enum.sort_by(&elem(&1, 0)) |> Enum.map(fn {k, v} -> [k, v] end)

        _ ->
          nil
      end

    hdr_json =
      Jason.encode!([
        header["formatVersion"],
        header["projectId"],
        header["createdAt"],
        header["count"],
        header["bytes"],
        meta_hdr
      ])

    hasher
    |> :crypto.hash_update("\0manifest-entries\0")
    |> :crypto.hash_update(Integer.to_string(byte_size(idx_json)))
    |> :crypto.hash_update(<<0>>)
    |> :crypto.hash_update(idx_json)
    |> :crypto.hash_update("\0manifest-header\0")
    |> :crypto.hash_update(Integer.to_string(byte_size(hdr_json)))
    |> :crypto.hash_update(<<0>>)
    |> :crypto.hash_update(hdr_json)
    |> :crypto.hash_final()
    |> Base.encode16(case: :lower)
  end

  # ── POSIX ustar tar writer & strict parser ───────────────────────────────

  def encode_tar(entries) when is_list(entries) do
    blocks =
      Enum.map(entries, fn %{name: name, content: content, mode: mode} ->
        hdr = build_ustar_header(name, byte_size(content), Bitwise.band(mode, 0o777))
        pad_len = rem(512 - rem(byte_size(content), 512), 512)
        [hdr, content, :binary.copy(<<0>>, pad_len)]
      end)

    IO.iodata_to_binary([blocks, :binary.copy(<<0>>, 1024)])
  end

  defp build_ustar_header(full_name, size, mode) do
    {prefix, name} = split_ustar_name(full_name)
    name_f = pad_nul(name, 100)
    mode_f = pad_octal(mode, 7) <> <<0>>
    uid_f = "0000000\0"
    gid_f = "0000000\0"
    size_f = pad_octal(size, 11) <> <<0>>
    mtime_f = "00000000000\0"
    chksum_placeholder = "        "
    typeflag = "0"
    linkname_f = :binary.copy(<<0>>, 100)
    magic_f = "ustar\0"
    version_f = "00"
    uname_f = :binary.copy(<<0>>, 32)
    gname_f = :binary.copy(<<0>>, 32)
    dev_f = :binary.copy(<<0>>, 16)
    prefix_f = pad_nul(prefix, 155)
    pad_f = :binary.copy(<<0>>, 12)

    raw =
      IO.iodata_to_binary([
        name_f,
        mode_f,
        uid_f,
        gid_f,
        size_f,
        mtime_f,
        chksum_placeholder,
        typeflag,
        linkname_f,
        magic_f,
        version_f,
        uname_f,
        gname_f,
        dev_f,
        prefix_f,
        pad_f
      ])

    sum = :binary.bin_to_list(raw) |> Enum.sum()
    chksum_f = pad_octal(sum, 6) <> <<0, ?\s>>
    binary_part(raw, 0, 148) <> chksum_f <> binary_part(raw, 156, 356)
  end

  defp split_ustar_name(full) when byte_size(full) <= 100, do: {"", full}

  defp split_ustar_name(full) do
    segs = String.split(full, "/")

    {prefix, name} =
      Enum.reduce_while(1..(length(segs) - 1), nil, fn split_at, _acc ->
        p = segs |> Enum.take(split_at) |> Enum.join("/")
        n = segs |> Enum.drop(split_at) |> Enum.join("/")

        if byte_size(p) <= 155 and byte_size(n) <= 100 do
          {:halt, {p, n}}
        else
          {:cont, nil}
        end
      end) || raise("Archive entry path too long for ustar header: #{describe_path(full)}")

    {prefix, name}
  end

  defp pad_nul(str, width) do
    len = byte_size(str)

    if len > width,
      do: raise("Field exceeds #{width} bytes"),
      else: str <> :binary.copy(<<0>>, width - len)
  end

  defp pad_octal(n, digits) do
    n |> Integer.to_string(8) |> String.pad_leading(digits, "0")
  end

  def parse_tar(bin, max_uncompressed \\ @default_max_uncompressed_bytes) when is_binary(bin) do
    cond do
      byte_size(bin) == 0 ->
        raise "Tar archive is empty"

      rem(byte_size(bin), 512) != 0 ->
        raise "Tar archive length is not a multiple of 512 bytes"

      byte_size(bin) > max_uncompressed ->
        raise "Tar archive exceeds maxUncompressedBytes"

      true ->
        parse_tar_blocks(bin, 0, [], MapSet.new(), 0, max_uncompressed)
    end
  end

  defp parse_tar_blocks(bin, offset, _acc, _seen, _total, _max) when offset >= byte_size(bin) do
    raise "Tar archive missing end-of-archive zero block"
  end

  defp parse_tar_blocks(bin, offset, acc, seen, total, max) do
    hdr = binary_part(bin, offset, 512)

    if hdr == :binary.copy(<<0>>, 512) do
      Enum.reverse(acc)
    else
      verify_tar_checksum!(hdr)
      magic = binary_part(hdr, 257, 6)

      if magic not in ["ustar\0", "ustar "] do
        raise "Unsupported tar header magic (expected POSIX ustar)"
      end

      typeflag = binary_part(hdr, 156, 1)

      if typeflag not in ["0", <<0>>, "5"] do
        raise "Unsupported tar entry typeflag: #{inspect(typeflag)}"
      end

      name = read_nul_str(binary_part(hdr, 0, 100))
      prefix = read_nul_str(binary_part(hdr, 345, 155))
      full_name = if prefix == "", do: name, else: "#{prefix}/#{name}"
      assert_safe_part_path!(full_name)
      ckey = path_collision_key(full_name)

      if MapSet.member?(seen, ckey) do
        raise "Duplicate or colliding archive entry: #{describe_path(full_name)}"
      end

      mode = hdr |> binary_part(100, 8) |> read_octal() |> Bitwise.band(0o777)
      size = hdr |> binary_part(124, 12) |> read_octal()

      if total + size > max do
        raise "Archive total content exceeds maxUncompressedBytes"
      end

      data_start = offset + 512

      if data_start + size > byte_size(bin) do
        raise "Truncated tar entry: #{describe_path(full_name)}"
      end

      content = binary_part(bin, data_start, size)
      padded = ceil(size / 512) * 512

      entry = %{name: full_name, content: content, mode: mode, typeflag: typeflag}

      parse_tar_blocks(
        bin,
        data_start + padded,
        [entry | acc],
        MapSet.put(seen, ckey),
        total + size,
        max
      )
    end
  end

  defp verify_tar_checksum!(hdr) do
    expected = hdr |> binary_part(148, 8) |> read_octal()
    blanked = binary_part(hdr, 0, 148) <> "        " <> binary_part(hdr, 156, 356)
    unsigned_sum = :binary.bin_to_list(blanked) |> Enum.sum()

    signed_sum =
      :binary.bin_to_list(blanked)
      |> Enum.reduce(0, fn b, acc -> acc + if(b >= 128, do: b - 256, else: b) end)

    if expected != unsigned_sum and expected != signed_sum do
      raise "Invalid tar header checksum"
    end
  end

  defp read_nul_str(bin) do
    case :binary.match(bin, <<0>>) do
      {pos, _} -> binary_part(bin, 0, pos)
      :nomatch -> bin
    end
  end

  defp read_octal(bin) do
    trimmed = bin |> read_nul_str() |> String.trim()
    if trimmed == "", do: 0, else: String.to_integer(trimmed, 8)
  end

  def gunzip_bytes(gz, max_uncompressed \\ @default_max_uncompressed_bytes) when is_binary(gz) do
    if byte_size(gz) < 18 do
      raise "Invalid gzip archive"
    end

    if max_uncompressed < 4_294_967_296 do
      <<isize::unsigned-little-32>> = binary_part(gz, byte_size(gz) - 4, 4)

      if isize > max_uncompressed do
        raise "Gzip ISIZE exceeds maxUncompressedBytes"
      end
    end

    raw = :zlib.gunzip(gz)

    if byte_size(raw) > max_uncompressed do
      raise "Uncompressed archive exceeds maxUncompressedBytes"
    end

    raw
  end

  # ── Pack & Validate Artifact ─────────────────────────────────────────────

  def pack_artifact(input, opts \\ []) do
    allow_empty = Keyword.get(opts, :allow_empty, false)
    max_uncompressed = Keyword.get(opts, :max_uncompressed_bytes, @default_max_uncompressed_bytes)
    max_artifact = Keyword.get(opts, :max_artifact_bytes, @default_max_artifact_bytes)

    project_id = input["projectId"] || raise("projectId is required")
    parts = input["parts"] || []
    min_parts = Map.get(input, "minParts", if(allow_empty, do: 0, else: 1))

    if not is_integer(min_parts) or min_parts < 0,
      do: raise("minParts must be a non-negative integer")

    if min_parts == 0 and not allow_empty, do: raise("minParts: 0 requires allowEmpty: true")

    if parts == [] and not allow_empty,
      do: raise("Refusing to archive empty project without allowEmpty: true")

    if length(parts) < min_parts,
      do: raise("Archive has #{length(parts)} parts, fewer than minParts (#{min_parts})")

    {_seen, total_bytes} =
      Enum.reduce(parts, {MapSet.new(), 0}, fn p, {seen, bytes} ->
        assert_safe_part_path!(p["path"])
        ck = path_collision_key(p["path"])
        if MapSet.member?(seen, ck), do: raise("Duplicate or colliding part path: #{p["path"]}")
        c = p["content"] || ""
        {MapSet.put(seen, ck), bytes + byte_size(c)}
      end)

    if total_bytes > max_uncompressed, do: raise("Total part bytes exceed maxUncompressedBytes")

    part_paths = MapSet.new(parts, & &1["path"])

    Enum.each(input["requiredPaths"] || [], fn req ->
      if not MapSet.member?(part_paths, req) do
        raise "Required archive path missing: #{req}"
      end
    end)

    created_at = input["createdAt"] || DateTime.utc_now() |> DateTime.to_iso8601()
    metadata = input["metadata"]
    sorted = Enum.sort_by(parts, & &1["path"])

    header = %{
      "formatVersion" => @format_version,
      "projectId" => project_id,
      "createdAt" => created_at,
      "count" => length(sorted),
      "bytes" => total_bytes,
      "metadata" => metadata
    }

    digest = parts_digest(sorted, header)

    entries_manifest =
      Enum.map(sorted, fn p ->
        %{
          "path" => p["path"],
          "bytes" => byte_size(p["content"] || "")
        }
        |> then(&if(p["kind"], do: Map.put(&1, "kind", p["kind"]), else: &1))
        |> then(&if(p["meta"], do: Map.put(&1, "meta", p["meta"]), else: &1))
      end)

    manifest =
      %{
        "formatVersion" => @format_version,
        "projectId" => project_id,
        "createdAt" => created_at,
        "parts" => %{"count" => length(sorted), "bytes" => total_bytes, "sha256" => digest},
        "entries" => entries_manifest
      }
      |> then(&if(metadata, do: Map.put(&1, "metadata", metadata), else: &1))

    tar_entries =
      [%{name: "manifest.json", content: Jason.encode!(manifest), mode: 0o644}] ++
        Enum.map(sorted, fn p ->
          %{name: "parts/#{p["path"]}", content: p["content"] || "", mode: p["mode"] || 0o644}
        end)

    gz = tar_entries |> encode_tar() |> :zlib.gzip()

    if byte_size(gz) > max_artifact do
      raise "Compressed archive exceeds maxArtifactBytes"
    end

    %{bytes: gz, manifest: manifest}
  end

  def validate_artifact(gz_bytes, opts \\ []) do
    max_uncompressed = Keyword.get(opts, :max_uncompressed_bytes, @default_max_uncompressed_bytes)
    tar_bytes = gunzip_bytes(gz_bytes, max_uncompressed)
    tar_entries = parse_tar(tar_bytes, max_uncompressed)

    Enum.each(tar_entries, fn e ->
      if e.typeflag == "5" do
        raise "Directory entry not allowed in project archive: #{e.name}"
      end

      if e.name != "manifest.json" and not String.starts_with?(e.name, "parts/") do
        raise "Stowaway member in archive: #{e.name}"
      end
    end)

    manifest_entry =
      Enum.find(tar_entries, &(&1.name == "manifest.json")) ||
        raise("Archive missing manifest.json")

    manifest = Jason.decode!(manifest_entry.content)
    assert_no_undeclared_keys!(manifest, @root_keys, "manifest")
    assert_no_undeclared_keys!(manifest["parts"], @parts_keys, "manifest.parts")

    ver = manifest["formatVersion"]

    if not is_integer(ver) or ver < @min_readable_version or ver > @format_version do
      raise "Unsupported archive formatVersion: #{inspect(ver)} (expected #{@format_version})"
    end

    entries_by_path =
      (manifest["entries"] || [])
      |> Map.new(fn e ->
        assert_no_undeclared_keys!(e, @entry_keys, "manifest.entries[]")
        {e["path"], e}
      end)

    parts =
      tar_entries
      |> Enum.reject(&(&1.name == "manifest.json"))
      |> Enum.map(fn e ->
        rel = String.replace_prefix(e.name, "parts/", "")

        meta_entry =
          Map.get(entries_by_path, rel) ||
            raise("Archive part missing from manifest entries: #{rel}")

        if meta_entry["bytes"] != byte_size(e.content) do
          raise "Byte length mismatch for part #{rel}"
        end

        %{"path" => rel, "content" => e.content, "mode" => Bitwise.band(e.mode, 0o777)}
        |> then(&if(meta_entry["kind"], do: Map.put(&1, "kind", meta_entry["kind"]), else: &1))
        |> then(&if(meta_entry["meta"], do: Map.put(&1, "meta", meta_entry["meta"]), else: &1))
      end)

    if length(parts) != map_size(entries_by_path) do
      raise "Archive part count does not match manifest.entries"
    end

    total_bytes = Enum.reduce(parts, 0, &(&2 + byte_size(&1["content"])))

    if length(parts) != manifest["parts"]["count"] or total_bytes != manifest["parts"]["bytes"] do
      raise "Archive parts count/bytes mismatch"
    end

    expected_digest =
      parts_digest(parts, %{
        "formatVersion" => ver,
        "projectId" => manifest["projectId"],
        "createdAt" => manifest["createdAt"],
        "count" => length(parts),
        "bytes" => total_bytes,
        "metadata" => manifest["metadata"]
      })

    if expected_digest != manifest["parts"]["sha256"] do
      raise "Archive partsDigest SHA-256 verification failed"
    end

    %{"projectId" => manifest["projectId"], "manifest" => manifest, "parts" => parts}
  end

  defp assert_no_undeclared_keys!(map, allowed, label) when is_map(map) do
    Enum.each(Map.keys(map), fn k ->
      if not MapSet.member?(allowed, k) do
        raise "Undeclared key #{inspect(k)} in #{label}"
      end
    end)
  end

  defp assert_no_undeclared_keys!(_, _, label), do: raise("#{label} must be an object")

  def archive(opts, input) do
    uploads = opts[:uploads] || raise("Uploads provider not configured")
    verify_on_archive = Keyword.get(opts, :verify_on_archive, true)
    %{bytes: gz, manifest: manifest} = pack_artifact(input, opts)
    project_id = input["projectId"]

    uploaded =
      uploads.upload.(%{
        "fieldname" => "archive",
        "filename" => "#{project_id}.tar.gz",
        "mimeType" => "application/gzip",
        "content" => gz
      })

    storage_id = uploaded["id"]
    expected_sha = :crypto.hash(:sha256, gz) |> Base.encode16(case: :lower)

    if verify_on_archive and is_function(uploads[:get_file], 1) do
      verification =
        try do
          downloaded = uploads.get_file.(storage_id)
          chk = :crypto.hash(:sha256, downloaded) |> Base.encode16(case: :lower) == expected_sha
          _ = validate_artifact(downloaded, opts)

          %{
            "downloaded" => true,
            "checksumMatched" => chk,
            "manifestParsed" => true,
            "entriesMatched" => true,
            "digestMatched" => true
          }
        rescue
          e ->
            %{
              "downloaded" => false,
              "checksumMatched" => false,
              "manifestParsed" => false,
              "entriesMatched" => false,
              "digestMatched" => false,
              "error" => Exception.message(e)
            }
        end

      if verification["error"] do
        orphan =
          try do
            uploads.delete_file.(storage_id)
            %{"attempted" => true, "deleted" => true}
          rescue
            e -> %{"attempted" => true, "deleted" => false, "error" => Exception.message(e)}
          end

        %{
          "storageId" => storage_id,
          "manifest" => manifest,
          "bytes" => byte_size(gz),
          "verification" => verification,
          "orphanCleanup" => orphan
        }
      else
        %{
          "storageId" => storage_id,
          "manifest" => manifest,
          "bytes" => byte_size(gz),
          "verification" => verification
        }
      end
    else
      %{"storageId" => storage_id, "manifest" => manifest, "bytes" => byte_size(gz)}
    end
  end

  def restore(opts, %{"storageId" => storage_id}) do
    if not is_binary(storage_id) or storage_id == "", do: raise("storageId is required")
    uploads = opts[:uploads] || raise("Uploads provider not configured")
    bytes = uploads.get_file.(storage_id)
    validate_artifact(bytes, opts)
  end

  def status(opts, storage_id) do
    uploads = opts[:uploads] || raise("Uploads provider not configured")

    case uploads.get_file.(storage_id) do
      nil ->
        nil

      bytes ->
        validated = validate_artifact(bytes, opts)
        m = validated["manifest"]

        %{
          "projectId" => m["projectId"],
          "storageId" => storage_id,
          "archivedAt" => m["createdAt"],
          "bytes" => byte_size(bytes),
          "manifest" => m
        }
    end
  end

  def remove(opts, storage_id) do
    if not is_binary(storage_id) or storage_id == "", do: raise("storageId is required")
    uploads = opts[:uploads] || raise("Uploads provider not configured")
    uploads.delete_file.(storage_id)
    :ok
  end
end

defmodule Molecule.ProjectArchive.ExternalState do
  @moduledoc """
  Native Elixir implementations of all 7 `@molecule/api-project-archive-external-state-*` bonds:
  `d1`, `duckdb`, `motherduck`, `mysql`, `postgresql`, `sqlite`, and `pglite`.
  """

  def validate_resolver_list!(val, label) do
    if not is_list(val) or not Enum.all?(val, &(is_binary(&1) and String.trim(&1) != "")) do
      raise "#{label} resolver must return an array of non-empty strings"
    end

    if length(Enum.uniq(val)) != length(val) do
      raise "#{label} resolver returned duplicate entries"
    end

    val
  end

  # ── 1. D1 ────────────────────────────────────────────────────────────────
  defmodule D1 do
    alias Molecule.ProjectArchive.ExternalState
    def kind, do: "d1"

    def validate_db_names!(names) do
      ExternalState.validate_resolver_list!(names, "d1")

      Enum.each(names, fn n ->
        if String.starts_with?(n, "-") or Regex.match?(~r/[\x00-\x1f]/, n) do
          raise "Invalid D1 database name: #{inspect(n)}"
        end
      end)

      names
    end

    def part_path(name), do: "database/d1/#{URI.encode_www_form(name)}.sql"

    def capture(opts, project_id, work_dir) do
      names = validate_db_names!(opts[:database_names].(project_id))
      runner = opts[:runner] || raise("wrangler runner required")

      Enum.map(names, fn name ->
        dump_path = Path.join(work_dir, "#{URI.encode_www_form(name)}.sql")
        mode_flag = if Keyword.get(opts, :remote, true), do: "--remote", else: "--local"
        runner.(["d1", "export", name, mode_flag, "--output", dump_path])
        bytes = File.read!(dump_path)

        if byte_size(bytes) == 0,
          do: raise("wrangler produced 0 bytes — refusing to archive an empty dump.")

        pp = part_path(name)

        %{
          "kind" => "d1",
          "id" => name,
          "part" => pp,
          "meta" => %{"engine" => "d1", "source" => name},
          "content" => bytes
        }
      end)
    end
  end

  # ── 2. DuckDB ────────────────────────────────────────────────────────────
  defmodule DuckDB do
    alias Molecule.ProjectArchive.ExternalState
    def kind, do: "duckdb"
    def part_path(source), do: "database/duckdb/#{URI.encode_www_form(source)}"

    def capture(opts, project_id) do
      paths = ExternalState.validate_resolver_list!(opts[:database_paths].(project_id), "duckdb")

      Enum.each(paths, fn p ->
        if not File.regular?(p), do: raise("DuckDB database file does not exist: #{p}")
      end)

      Enum.flat_map(paths, fn p ->
        main = %{
          "kind" => "duckdb",
          "id" => p,
          "part" => part_path(p),
          "meta" => %{"engine" => "duckdb", "source" => p},
          "content" => File.read!(p)
        }

        wal = p <> ".wal"

        if File.regular?(wal) do
          [
            main,
            %{
              "kind" => "duckdb",
              "id" => wal,
              "part" => part_path(wal),
              "meta" => %{"engine" => "duckdb", "source" => wal},
              "content" => File.read!(wal)
            }
          ]
        else
          [main]
        end
      end)
    end

    def restore(opts, project_id, records) do
      paths = ExternalState.validate_resolver_list!(opts[:database_paths].(project_id), "duckdb")
      allowed = MapSet.new(paths ++ Enum.map(paths, &(&1 <> ".wal")))

      Enum.each(records, fn rec ->
        if not MapSet.member?(allowed, rec["id"]) do
          raise "Unexpected DuckDB archive record id: #{rec["id"]}"
        end

        File.mkdir_p!(Path.dirname(rec["id"]))
        File.write!(rec["id"], rec["content"])
      end)

      :ok
    end
  end

  # ── 3. MotherDuck ────────────────────────────────────────────────────────
  defmodule MotherDuck do
    alias Molecule.ProjectArchive.ExternalState
    def kind, do: "motherduck"

    def normalize_db_name!(raw) when is_binary(raw) do
      stripped = Regex.replace(~r/\Amd:/i, raw, "")

      if stripped == "" or String.trim(stripped) != stripped or stripped in [".", ".."] or
           Regex.match?(~r/[:\/\\?#\0]/, stripped) do
        raise "Invalid MotherDuck database name: #{inspect(raw)}"
      end

      stripped
    end

    def validate_databases!(list) do
      names =
        list
        |> ExternalState.validate_resolver_list!("motherduck")
        |> Enum.map(&normalize_db_name!/1)

      if length(Enum.uniq(names)) != length(names),
        do: raise("Duplicate MotherDuck database name")

      names
    end

    def part_path(db, file), do: "database/motherduck/#{URI.encode_www_form(db)}/#{file}"
  end

  # ── 4. MySQL ─────────────────────────────────────────────────────────────
  defmodule MySQL do
    def kind, do: "mysql"

    def parse_connection(url) when is_binary(url) do
      uri = URI.parse(url)

      if uri.scheme not in ["mysql", "mysql2"] or is_nil(uri.host) do
        raise "a MySQL connection URL could not be parsed"
      end

      db = (uri.path || "") |> String.trim_leading("/")

      if db == "" do
        raise "a MySQL connection URL names no database"
      end

      {user, pass} =
        case uri.userinfo do
          nil ->
            {nil, nil}

          info ->
            case String.split(info, ":", parts: 2) do
              [u, p] -> {URI.decode(u), URI.decode(p)}
              [u] -> {URI.decode(u), nil}
            end
        end

      args =
        ["--host=#{uri.host}"] ++
          if(uri.port, do: ["--port=#{uri.port}"], else: []) ++
          if(user, do: ["--user=#{user}"], else: [])

      env = if pass, do: %{"MYSQL_PWD" => pass}, else: %{}
      %{"database" => db, "args" => args, "env" => env}
    end

    def part_path(db), do: "database/mysql/#{URI.encode_www_form(db)}.sql"
  end

  # ── 5. PostgreSQL ────────────────────────────────────────────────────────
  defmodule PostgreSQL do
    def kind, do: "postgresql"

    def parse_connection(url) when is_binary(url) do
      uri = URI.parse(url)

      if uri.scheme not in ["postgres", "postgresql"] or is_nil(uri.host) do
        raise "a PostgreSQL connection URL could not be parsed"
      end

      db = (uri.path || "") |> String.trim_leading("/")

      if db == "" do
        raise "a PostgreSQL connection URL names no database"
      end

      {user, pass} =
        case uri.userinfo do
          nil ->
            {nil, nil}

          info ->
            case String.split(info, ":", parts: 2) do
              [u, p] -> {URI.decode(u), URI.decode(p)}
              [u] -> {URI.decode(u), nil}
            end
        end

      env =
        %{"PGDATABASE" => db, "PGHOST" => uri.host}
        |> then(&if(uri.port, do: Map.put(&1, "PGPORT", Integer.to_string(uri.port)), else: &1))
        |> then(&if(user, do: Map.put(&1, "PGUSER", user), else: &1))
        |> then(&if(pass, do: Map.put(&1, "PGPASSWORD", pass), else: &1))

      %{"database" => db, "env" => env}
    end

    def part_path(db), do: "database/postgresql/#{URI.encode_www_form(db)}.dump"
  end

  # ── 6. SQLite ────────────────────────────────────────────────────────────
  defmodule SQLite do
    alias Molecule.ProjectArchive.ExternalState
    def kind, do: "sqlite"
    def part_path(source), do: "database/sqlite/#{URI.encode_www_form(source)}.sql"

    def capture(opts, project_id, work_dir) do
      paths = ExternalState.validate_resolver_list!(opts[:database_paths].(project_id), "sqlite")

      Enum.each(paths, fn p ->
        if not File.regular?(p), do: raise("SQLite database file does not exist: #{p}")
      end)

      runner = opts[:runner] || raise("sqlite3 runner required")

      Enum.map(paths, fn p ->
        dest = Path.join(work_dir, "#{URI.encode_www_form(Path.basename(p))}.sql")
        runner.(["--", p, ".dump"], dest)
        bytes = File.read!(dest)

        if byte_size(bytes) == 0,
          do: raise("sqlite3 produced 0 bytes — refusing to archive an empty dump.")

        %{
          "kind" => "sqlite",
          "id" => p,
          "part" => part_path(p),
          "meta" => %{"engine" => "sqlite", "source" => p},
          "content" => bytes
        }
      end)
    end
  end

  # ── 7. PGlite ────────────────────────────────────────────────────────────
  defmodule PGlite do
    alias Molecule.ProjectArchive.ExternalState
    def kind, do: "pglite"
    def dump_format, do: "pglite-datadir-tar-gzip"
    def part_path(data_dir), do: "database/pglite/#{URI.encode_www_form(data_dir)}.tar.gz"

    def validate_data_dirs!(dirs) do
      ExternalState.validate_resolver_list!(dirs, "pglite")

      Enum.map(dirs, fn d ->
        cond do
          d == "memory://" -> "memory://"
          String.contains?(d, "://") -> raise("Unsupported PGlite dataDir scheme: #{d}")
          true -> Path.expand(d)
        end
      end)
    end

    def capture_memory_record do
      %{"kind" => "pglite", "id" => "memory://", "detail" => %{"durable" => false}}
    end
  end
end
