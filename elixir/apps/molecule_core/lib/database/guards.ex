defmodule Molecule.Database.Guards do
  @moduledoc "Validate query shapes before handing them to the selected store."
  @operators "=, !=, >, <, >=, <=, in, not_in, like, ilike, is_null, is_not_null"
  @label "findMany(table, options)"
  defp shape(nil), do: "null"
  defp shape(:undefined), do: "a undefined"
  defp shape(v) when is_list(v), do: "an array"
  defp shape(v) when is_number(v), do: "a number"
  defp shape(v) when is_boolean(v), do: "a boolean"
  defp shape(v) when is_binary(v), do: "a string"
  defp shape(_), do: "a non-plain object"
  defp text(v), do: is_binary(v) and v != ""
  defp reject(msg), do: raise(ArgumentError, msg)
  def where(value, caller), do: conditions(value, "#{caller}(table, where)")
  def optional(:undefined), do: :ok
  def optional(value), do: where(value, "count")

  defp conditions(:undefined, label),
    do:
      reject(
        "#{label} is required and must be an ARRAY of { field, operator, value } conditions; got undefined. Pass [] only when you mean to match every row."
      )

  defp conditions(value, label) when is_map(value) do
    hint =
      if Map.has_key?(value, "where"),
        do:
          " The object has a `where` key — that is the findMany options shape. findMany takes { where: [...] }; findOne, count, updateMany and deleteMany take the condition array itself.",
        else:
          " It looks like a single condition or a key map. Pass an ARRAY of conditions, e.g. [{ field: 'status', operator: '=', value: 'active' }]."

    reject(
      "#{label} must be an ARRAY of { field, operator, value } conditions, not an object." <> hint
    )
  end

  defp conditions(value, label) when not is_list(value),
    do:
      reject(
        "#{label} must be an ARRAY of { field, operator, value } conditions; got #{shape(value)}."
      )

  defp conditions(list, label) do
    for {item, i} <- Enum.with_index(list) do
      at = "#{label}[#{i}]"

      unless is_map(item),
        do: reject("#{at} must be an object like { field, operator, value }; got #{shape(item)}.")

      unless text(item["field"]),
        do:
          reject(
            "#{at}.field must be a non-empty column name string; got #{shape(Map.get(item, "field", :undefined))}."
          )

      unless text(item["operator"]),
        do:
          reject(
            "#{at}.operator must be one of: #{@operators}; got #{shape(Map.get(item, "operator", :undefined))}."
          )
    end

    :ok
  end

  def find_many(:undefined), do: :ok

  def find_many(v) when is_list(v),
    do:
      reject(
        "#{@label}: the second argument must be an options OBJECT like { where: [{ field, operator, value }] }, not a bare condition array. findOne and count take the condition array itself; findMany wraps it in `where` — did you mean { where: [...] }?"
      )

  def find_many(v) when not is_map(v),
    do:
      reject(
        "#{@label}: the second argument must be an object like { where: [...] } (or omitted); got #{shape(v)}."
      )

  def find_many(v) do
    unexpected = Map.keys(v) -- ~w(where orderBy limit offset select)

    if unexpected != [] do
      hint =
        cond do
          Enum.any?(unexpected, &(&1 in ~w(field operator value))) ->
            " The object looks like a single condition: conditions go in an ARRAY under `where`, e.g. { where: [{ field, operator, value }] }."

          Enum.any?(unexpected, &(&1 in ~w(conditions filter filters))) ->
            " Filters belong under `where`: { where: [{ field, operator, value }] }."

          true ->
            " A filter is silently ignored unless it is under `where`; the options are where, orderBy, limit, offset and select."
        end

      list = Enum.map_join(unexpected, ", ", &"\"#{&1}\"")
      reject("#{@label}: unknown option(s) #{list}." <> hint)
    end

    if Map.has_key?(v, "where"), do: conditions(v["where"], @label <> ".where")

    if Map.has_key?(v, "orderBy") do
      unless is_list(v["orderBy"]),
        do:
          reject(
            "#{@label}.orderBy must be an ARRAY of { field, direction } objects; got #{shape(v["orderBy"])}."
          )

      for {o, i} <- Enum.with_index(v["orderBy"]),
          not is_map(o) or not text(o["field"]),
          do:
            reject(
              "#{@label}.orderBy[#{i}] must be an object like { field: 'createdAt', direction: 'desc' }."
            )
    end

    if Map.has_key?(v, "select") do
      unless is_list(v["select"]),
        do:
          reject("#{@label}.select must be an ARRAY of column names; got #{shape(v["select"])}.")

      for {col, i} <- Enum.with_index(v["select"]),
          not text(col),
          do:
            reject(
              "#{@label}.select[#{i}] must be a non-empty column name string; got #{shape(col)}."
            )
    end

    :ok
  end
end
