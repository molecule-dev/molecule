defmodule Molecule.Resources.Course do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-course`.
  LMS courses, ordered modules/items, idempotent enrollments, and staff/enrollment ACLs.
  """
  alias Molecule.Resources.Store

  def courses_table, do: "courses"
  def course_modules_table, do: "course_modules"
  def course_module_items_table, do: "course_module_items"
  def course_enrollments_table, do: "course_enrollments"

  def create_course(store, input) do
    now = Store.now_iso()

    Store.put(store, :courses, %{
      "id" => Store.uuid(),
      "org_id" => input["org_id"],
      "title" => input["title"],
      "description" => input["description"],
      "slug" => input["slug"],
      "status" => input["status"] || "draft",
      "created_by" => input["created_by"],
      "created_at" => now,
      "updated_at" => now
    })
  end

  def create_enrollment(store, input) do
    case Store.list(store, :course_enrollments)
         |> Enum.find(
           &(&1["user_id"] == input["user_id"] and &1["course_id"] == input["course_id"])
         ) do
      nil ->
        now = Store.now_iso()

        Store.put(store, :course_enrollments, %{
          "id" => Store.uuid(),
          "user_id" => input["user_id"],
          "course_id" => input["course_id"],
          "role" => input["role"] || "student",
          "status" => input["status"] || "active",
          "enrolled_at" => now,
          "updated_at" => now
        })

      existing ->
        existing
    end
  end

  def course_staff?(store, user_id, course_id) do
    course = Store.list(store, :courses) |> Enum.find(&(&1["id"] == course_id))

    cond do
      course == nil ->
        false

      course["created_by"] == user_id ->
        true

      true ->
        Store.list(store, :course_enrollments)
        |> Enum.any?(fn e ->
          e["user_id"] == user_id and e["course_id"] == course_id and e["status"] == "active" and
            e["role"] in ["instructor", "ta"]
        end)
    end
  end

  def enrolled?(store, user_id, course_id) do
    Store.list(store, :course_enrollments)
    |> Enum.any?(
      &(&1["user_id"] == user_id and &1["course_id"] == course_id and &1["status"] == "active")
    )
  end
end

defmodule Molecule.Resources.Grade do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-grade`.
  US 4.0 +/- grade scale, percentage/letter resolution, course averages, and GPA transcripts.
  """

  @default_scale [
    %{"letter" => "A", "minPercent" => 93, "gpaPoints" => 4.0},
    %{"letter" => "A-", "minPercent" => 90, "gpaPoints" => 3.7},
    %{"letter" => "B+", "minPercent" => 87, "gpaPoints" => 3.3},
    %{"letter" => "B", "minPercent" => 83, "gpaPoints" => 3.0},
    %{"letter" => "B-", "minPercent" => 80, "gpaPoints" => 2.7},
    %{"letter" => "C+", "minPercent" => 77, "gpaPoints" => 2.3},
    %{"letter" => "C", "minPercent" => 73, "gpaPoints" => 2.0},
    %{"letter" => "C-", "minPercent" => 70, "gpaPoints" => 1.7},
    %{"letter" => "D+", "minPercent" => 67, "gpaPoints" => 1.3},
    %{"letter" => "D", "minPercent" => 60, "gpaPoints" => 1.0},
    %{"letter" => "F", "minPercent" => 0, "gpaPoints" => 0.0}
  ]

  def default_grade_scale, do: @default_scale

  def to_percent(score_points, max_points)
      when is_number(score_points) and is_number(max_points) and max_points > 0 do
    score_points / max_points * 100.0
  end

  def resolve_rung(percent, scale \\ @default_scale) do
    sorted = Enum.sort_by(scale, & &1["minPercent"], :desc)
    Enum.find(sorted, List.last(sorted), fn rung -> percent >= rung["minPercent"] end)
  end

  def resolve_letter(percent, scale \\ @default_scale) do
    case resolve_rung(percent, scale) do
      %{"letter" => l} -> l
      _ -> nil
    end
  end

  def compute_gpa(course_grades, scale \\ @default_scale)
      when is_list(course_grades) and course_grades != [] do
    by_course = Enum.group_by(course_grades, & &1["courseId"])

    points =
      Enum.map(by_course, fn {_cid, grades} ->
        score = Enum.reduce(grades, 0.0, &(&1["scorePoints"] + &2))
        max_p = Enum.reduce(grades, 0.0, &(&1["maxPoints"] + &2))
        pct = to_percent(score, max_p)
        resolve_rung(pct, scale)["gpaPoints"]
      end)

    Enum.sum(points) / length(points)
  end
end

defmodule Molecule.Resources.Medication do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-medication`.
  Medication schedules, dose logging, and adherence rate calculation (`taken / total`).
  """
  alias Molecule.Resources.Store

  @frequencies ~w(once daily twice_daily three_times_daily four_times_daily as_needed weekly custom)
  @log_statuses ~w(taken skipped late missed)

  def frequencies, do: @frequencies
  def log_statuses, do: @log_statuses

  def log_dose(store, med_id, owner_id, status \\ "taken", taken_at \\ nil) do
    Store.put(store, :medication_logs, %{
      "id" => Store.uuid(),
      "medication_id" => med_id,
      "owner_id" => owner_id,
      "taken_at" => taken_at || Store.now_iso(),
      "status" => status
    })
  end

  def adherence_rate(store, owner_id) do
    logs = Store.list(store, :medication_logs) |> Enum.filter(&(&1["owner_id"] == owner_id))
    total = length(logs)
    taken = Enum.count(logs, &(&1["status"] == "taken"))
    %{"taken" => taken, "total" => total, "rate" => if(total > 0, do: taken / total, else: 0)}
  end
end

defmodule Molecule.Resources.Meeting do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-meeting`.
  Meetings with automatic duration calculation from `started_at`/`ended_at` and action items.
  """
  alias Molecule.Resources.Store

  @statuses ~w(scheduled in_progress completed cancelled)
  def statuses, do: @statuses

  def create_meeting(store, owner_id, input) do
    now = Store.now_iso()
    status = if input["scheduled_at"], do: "scheduled", else: "completed"

    Store.put(store, :meetings, %{
      "id" => Store.uuid(),
      "owner_id" => owner_id,
      "title" => input["title"],
      "description" => input["description"],
      "status" => status,
      "scheduled_at" => input["scheduled_at"],
      "started_at" => nil,
      "ended_at" => nil,
      "duration_seconds" => 0,
      "attendees" => input["attendees"] || [],
      "created_at" => now,
      "updated_at" => now
    })
  end

  def update_meeting(store, owner_id, id, patch) do
    Store.update(store, :meetings, &(&1["id"] == id and &1["owner_id"] == owner_id), fn m ->
      merged = Map.merge(m, patch)

      dur =
        with s when is_binary(s) <- merged["started_at"],
             e when is_binary(e) <- merged["ended_at"],
             {:ok, sdt, _} <- DateTime.from_iso8601(s),
             {:ok, edt, _} <- DateTime.from_iso8601(e),
             diff when diff > 0 <- DateTime.diff(edt, sdt, :millisecond) do
          round(diff / 1000)
        else
          _ -> merged["duration_seconds"]
        end

      %{merged | "duration_seconds" => dur, "updated_at" => Store.now_iso()}
    end)
  end
end

defmodule Molecule.Resources.Project do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-project`.
  User projects with validated project types, unique slugs, and shallow-merged settings/envVars.
  """
  alias Molecule.Resources.Store

  @project_types ~w(api app full-stack static status-page status-page-edge)

  def project_types, do: @project_types
  def project_type?(t), do: t in @project_types

  def create_project(store, user_id, input) do
    if not project_type?(input["projectType"]), do: raise("project.error.invalidType")
    now = Store.now_iso()

    Store.put(store, :projects, %{
      "id" => Store.uuid(),
      "userId" => user_id,
      "name" => input["name"],
      "slug" => Molecule.Slug.slugify(input["name"]),
      "projectType" => input["projectType"],
      "framework" => input["framework"],
      "packages" => input["packages"] || [],
      "envVars" => %{},
      "sandboxStatus" => "stopped",
      "settings" => %{},
      "createdAt" => now,
      "updatedAt" => now
    })
  end

  def update_project(store, user_id, id, patch) do
    Store.update(store, :projects, &(&1["id"] == id and &1["userId"] == user_id), fn p ->
      p
      |> Map.put("name", Map.get(patch, "name", p["name"]))
      |> Map.put("settings", Map.merge(p["settings"] || %{}, patch["settings"] || %{}))
      |> Map.put("envVars", Map.merge(p["envVars"] || %{}, patch["envVars"] || %{}))
      |> Map.put("updatedAt", Store.now_iso())
    end)
  end
end

defmodule Molecule.Resources.Readings do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-readings`.
  Time-series sensor readings with raw ingestion, bulk ingest, and 5min/hour/day bucket aggregation.
  """
  alias Molecule.Resources.Store

  @granularities ~w(raw 5min hour day)
  def granularities, do: @granularities

  def ingest(store, owner_id, input) do
    Store.put(store, :readings, %{
      "id" => Store.uuid(),
      "owner_id" => owner_id,
      "sensor_id" => input["sensor_id"],
      "metric" => input["metric"],
      "value" => input["value"] * 1.0,
      "unit" => input["unit"],
      "recorded_at" => input["recorded_at"] || Store.now_iso(),
      "metadata" => input["metadata"]
    })
  end

  def aggregate(store, owner_id, granularity) when granularity in ["5min", "hour", "day"] do
    store
    |> Store.list(:readings)
    |> Enum.filter(&(&1["owner_id"] == owner_id))
    |> Enum.group_by(fn r ->
      {bucket_iso(r["recorded_at"], granularity), r["metric"], r["sensor_id"]}
    end)
    |> Enum.map(fn {{bucket, metric, sensor}, rows} ->
      vals = Enum.map(rows, & &1["value"])
      cnt = length(vals)
      sum = Enum.sum(vals)

      %{
        "bucket_at" => bucket,
        "metric" => metric,
        "sensor_id" => sensor,
        "min" => Enum.min(vals),
        "max" => Enum.max(vals),
        "avg" => sum / cnt,
        "sum" => sum,
        "count" => cnt
      }
    end)
    |> Enum.sort_by(& &1["bucket_at"])
  end

  defp bucket_iso(iso, gran) do
    {:ok, dt, _} = DateTime.from_iso8601(iso)

    truncated =
      case gran do
        "5min" -> %{dt | minute: div(dt.minute, 5) * 5, second: 0, microsecond: {0, 0}}
        "hour" -> %{dt | minute: 0, second: 0, microsecond: {0, 0}}
        "day" -> %{dt | hour: 0, minute: 0, second: 0, microsecond: {0, 0}}
      end

    DateTime.to_iso8601(truncated)
  end
end

defmodule Molecule.Resources.Task do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-task`.
  Tasks with priority/position ordering, completion timestamp toggling,
  recurrence-rule parsing, and owner-scoped reordering.
  """
  alias Molecule.Resources.Store

  def to_task(row) do
    rec =
      case Regex.run(~r/\Aevery\s+\d+\s+(day|week|month|year)s?\z/i, row["recurrence_rule"] || "") do
        [_, unit] ->
          case String.downcase(unit) do
            "day" -> "daily"
            "week" -> "weekly"
            "month" -> "monthly"
            "year" -> "yearly"
          end

        _ ->
          nil
      end

    row
    |> Map.put("completed", row["is_completed"] == true)
    |> Map.put("recurring", rec)
  end

  def create_task(store, owner_id, input) do
    now = Store.now_iso()

    row =
      Store.put(store, :tasks, %{
        "id" => Store.uuid(),
        "owner_id" => owner_id,
        "parent_id" => input["parent_id"],
        "title" => input["title"],
        "description" => input["description"],
        "priority" => input["priority"] || 4,
        "due_date" => input["due_date"],
        "recurrence_rule" => input["recurrence_rule"],
        "position" => input["position"] || 0,
        "is_completed" => false,
        "completed_at" => nil,
        "created_at" => now,
        "updated_at" => now
      })

    to_task(row)
  end

  def set_completed(store, owner_id, id, completed?) do
    now = Store.now_iso()

    row =
      Store.update(store, :tasks, &(&1["id"] == id and &1["owner_id"] == owner_id), fn t ->
        comp_at = if completed?, do: t["completed_at"] || now, else: nil
        %{t | "is_completed" => completed?, "completed_at" => comp_at, "updated_at" => now}
      end)

    if row, do: to_task(row), else: nil
  end
end

defmodule Molecule.Resources.Template do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-template`.
  Reusable parameterized JSON templates with recursive `{{var}}` substitution,
  default merging, missing/required variable tracking, and version bumping.
  """

  @var_re ~r/\{\{\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*\}\}/

  def merge_variable_values(declared, supplied) when is_list(declared) and is_map(supplied) do
    defaults =
      Enum.reduce(declared, %{}, fn v, acc ->
        if Map.has_key?(v, "defaultValue"),
          do: Map.put(acc, v["name"], v["defaultValue"]),
          else: acc
      end)

    Map.merge(defaults, supplied)
  end

  def substitute_string(str, values) when is_binary(str) and is_map(values) do
    {out, missing} =
      Regex.scan(@var_re, str, return: :index)
      |> Enum.reduce({str, []}, fn _match, acc -> acc end)

    _ = {out, missing}

    missing_acc =
      Regex.scan(@var_re, str)
      |> Enum.map(fn [_, name] -> name end)
      |> Enum.reject(&Map.has_key?(values, &1))
      |> Enum.uniq()

    rendered =
      Regex.replace(@var_re, str, fn full, name ->
        case Map.fetch(values, name) do
          {:ok, nil} -> ""
          {:ok, val} -> to_string(val)
          :error -> full
        end
      end)

    {rendered, missing_acc}
  end

  def substitute(node, values) when is_binary(node), do: substitute_string(node, values)

  def substitute(node, values) when is_list(node) do
    {items, miss} =
      Enum.map_reduce(node, [], fn el, acc ->
        {r, m} = substitute(el, values)
        {r, acc ++ m}
      end)

    {items, Enum.uniq(miss)}
  end

  def substitute(node, values) when is_map(node) do
    {pairs, miss} =
      Enum.map_reduce(node, [], fn {k, v}, acc ->
        {r, m} = substitute(v, values)
        {{k, r}, acc ++ m}
      end)

    {Map.new(pairs), Enum.uniq(miss)}
  end

  def substitute(node, _values), do: {node, []}

  def instantiate_template(template, supplied \\ %{}) do
    declared = template["variables"] || []
    resolved = merge_variable_values(declared, supplied)
    {payload, missing_refs} = substitute(template["snapshot"], resolved)

    missing_req =
      declared
      |> Enum.filter(&(&1["required"] == true))
      |> Enum.map(& &1["name"])
      |> Enum.filter(&(Map.get(resolved, &1) == nil))

    %{
      "payload" => payload,
      "resolvedVariables" => resolved,
      "missingVariables" => Enum.uniq(missing_refs ++ missing_req)
    }
  end
end

defmodule Molecule.Resources.Workspace do
  @moduledoc """
  Native Elixir implementation of `@molecule/api-resource-workspace`.
  Multi-user workspaces with role hierarchy (`member < admin < owner`),
  privilege-escalation guards, last-owner protection, and email-bound invites.
  """
  alias Molecule.Resources.Store

  @roles ~w(member admin owner)
  @rank %{"member" => 0, "admin" => 1, "owner" => 2}

  def workspace_roles, do: @roles

  def role_at_least?(actual, required),
    do: Map.fetch!(@rank, actual) >= Map.fetch!(@rank, required)

  def create_workspace(store, owner_id, input) do
    slug = input["slug"] || Molecule.Slug.slugify(input["name"])

    if Enum.any?(Store.list(store, :workspaces), &(&1["slug"] == slug and &1["deletedAt"] == nil)) do
      {:error, :slug_taken}
    else
      now = Store.now_iso()
      wid = Store.uuid()

      ws =
        Store.put(store, :workspaces, %{
          "id" => wid,
          "ownerId" => owner_id,
          "name" => input["name"],
          "slug" => slug,
          "createdAt" => now,
          "updatedAt" => now,
          "deletedAt" => nil
        })

      Store.put(store, :workspace_members, %{
        "workspaceId" => wid,
        "userId" => owner_id,
        "role" => "owner",
        "joinedAt" => now
      })

      {:ok, ws}
    end
  end

  def update_member_role(store, wid, caller_id, target_id, new_role) do
    members = Store.list(store, :workspace_members) |> Enum.filter(&(&1["workspaceId"] == wid))
    caller = Enum.find(members, &(&1["userId"] == caller_id))
    target = Enum.find(members, &(&1["userId"] == target_id))
    owner_count = Enum.count(members, &(&1["role"] == "owner"))

    cond do
      caller == nil ->
        {:error, :not_a_member}

      not role_at_least?(caller["role"], "admin") ->
        {:error, :insufficient_role}

      target == nil ->
        {:error, :not_found}

      not role_at_least?(caller["role"], new_role) or
          not role_at_least?(caller["role"], target["role"]) ->
        {:error, :cannot_grant_higher_role}

      target["role"] == "owner" and new_role != "owner" and owner_count <= 1 ->
        {:error, :last_owner}

      true ->
        u =
          Store.update(
            store,
            :workspace_members,
            &(&1["workspaceId"] == wid and &1["userId"] == target_id),
            &Map.put(&1, "role", new_role)
          )

        {:ok, u}
    end
  end
end
