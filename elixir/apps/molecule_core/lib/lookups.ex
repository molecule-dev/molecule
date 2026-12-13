defmodule Molecule.Lookup do
  @moduledoc false
  defmodule Error do
    defexception [:name, :message, :status, :code, :retry_after_seconds]
  end

  def get(opts, url, user_agent \\ nil) do
    headers = [{"accept", "application/json"}]
    headers = if user_agent, do: [{"user-agent", user_agent} | headers], else: headers

    request =
      [
        url: url,
        headers: headers,
        retry: false,
        receive_timeout: opts[:timeout] || 10000,
        decode_body: false
      ]
      |> Keyword.merge(Keyword.take(opts, [:plug]))
      |> Molecule.Services.connection()

    case Req.get!(request) do
      %{status: status, body: body} when status in 200..299 ->
        Jason.decode!(body)

      %{status: 429} = response when is_binary(user_agent) ->
        value = List.first(Req.Response.get_header(response, "retry-after"))

        raise Error,
          name: "OpenFoodFactsRateLimitedError",
          message: "Open Food Facts API rate limit exceeded (HTTP 429)",
          code: "RATE_LIMITED",
          retry_after_seconds: retry(value)

      %{status: status} ->
        {name, label} =
          if user_agent, do: {"OpenFoodFacts", "Open Food Facts"}, else: {"RxNorm", "RxNorm"}

        raise Error,
          name: name <> "HttpError",
          status: status,
          message: "#{label} API request failed with status #{status}"
    end
  end

  defp retry(nil), do: nil

  defp retry(s) do
    if String.trim(s) != "" do
      case Molecule.Config.number(s) do
        n when is_number(n) and n >= 0 ->
          floor(n)

        _ ->
          case Req.Utils.parse_http_date(String.trim(s)) do
            {:ok, date} ->
              max(0, ceil(DateTime.diff(date, DateTime.utc_now(), :millisecond) / 1000))

            _ ->
              nil
          end
      end
    end
  rescue
    _ -> nil
  end

  def segment(id), do: URI.encode(id, &(URI.char_unreserved?(&1) or &1 in ~c"!*'()"))

  def query(pairs),
    do: URI.encode_query(pairs) |> String.replace("~", "%7E") |> String.replace("%2A", "*")
end

defmodule Molecule.DrugDatabase.RxNorm do
  def name, do: "rxnorm"
  @behaviour Molecule.DrugDatabase
  alias Molecule.Lookup
  @brand ~w(BN SBD SBDC SBDF SBDG)
  @generic ~w(IN PIN MIN SCD SCDC SCDF SCDG)
  defp fetch(opts, path) do
    base =
      opts[:base_url] || System.get_env("RXNORM_BASE_URL") || "https://rxnav.nlm.nih.gov/REST"

    Lookup.get(opts, String.replace_suffix(base, "/", "") <> path)
  end

  defp valid?(v), do: is_binary(v) and v != ""
  defp nonempty(v), do: if(valid?(v), do: v)

  defp records(groups, types \\ nil),
    do:
      for(
        g <- groups || [],
        is_nil(types) or g["tty"] in types,
        r <- g["conceptProperties"] || [],
        do: r
      )

  defp match_record(r) do
    name = r["name"] || ""

    %{
      id: r["rxcui"] || "",
      name: name,
      genericName: if(r["tty"] in @generic, do: name),
      brandName: if(r["tty"] in @brand, do: name),
      source: "rxnorm"
    }
  end

  @impl true
  def search_drug(opts, q) do
    if String.trim(q) == "" do
      []
    else
      data = fetch(opts, "/drugs.json?" <> Lookup.query(name: q))
      Enum.map(records(data["drugGroup"]["conceptGroup"]), &match_record/1)
    end
  end

  defp related(opts, path) do
    data = fetch(opts, path <> "/related.json?tty=IN+SBD+SCD+DF+BN")
    data["relatedGroup"]["conceptGroup"]
  rescue
    _ -> []
  end

  defp first(groups, types), do: nonempty(List.first(records(groups, types))["name"])
  @impl true
  def get_drug(opts, id) do
    path = "/rxcui/" <> Lookup.segment(id)
    p = fetch(opts, path <> "/properties.json")["properties"]

    if valid?(p["rxcui"]) do
      groups = related(opts, path)
      row = match_record(p)

      Map.merge(row, %{
        genericName: nonempty(row.genericName) || first(groups, ~w(IN PIN MIN SCD)),
        brandName: nonempty(row.brandName) || first(groups, ~w(BN SBD)),
        dosageForms: for(r <- records(groups, ["DF"]), valid?(r["name"]), do: r["name"]),
        ingredients:
          for(
            r <- records(groups, ~w(IN PIN MIN)),
            valid?(r["name"]),
            do: %{name: r["name"], id: nonempty(r["rxcui"]), strength: nil}
          )
      })
    end
  end

  @impl true
  def get_nd_cs(opts, id) do
    data = fetch(opts, "/rxcui/" <> Lookup.segment(id) <> "/ndcs.json")
    Enum.filter(data["ndcGroup"]["ndcList"]["ndc"] || [], &valid?/1)
  end

  defp severity(raw) do
    case String.downcase(String.trim(raw || "")) do
      v when v in ~w(high severe contraindicated) -> "high"
      v when v in ~w(moderate medium) -> "moderate"
      v when v in ~w(low minor) -> "low"
      _ -> "unknown"
    end
  end

  @impl true
  def check_interactions(_, ids) when length(ids) < 2, do: []

  def check_interactions(opts, ids) do
    data = fetch(opts, "/interaction/list.json?" <> Lookup.query(rxcuis: Enum.join(ids, " ")))

    for group <- data["fullInteractionTypeGroup"] || [],
        entry <- group["fullInteractionType"] || [],
        pair <- entry["interactionPair"] || [] do
      ids =
        for c <- pair["interactionConcept"] || [],
            id = c["minConceptItem"]["rxcui"],
            valid?(id),
            do: id

      fallback = for c <- entry["minConcept"] || [], valid?(c["rxcui"]), do: c["rxcui"]

      %{
        drugIds: if(length(ids) >= 2, do: ids, else: fallback),
        severity: severity(pair["severity"]),
        description: pair["description"] || "",
        sources: List.wrap(nonempty(group["sourceName"]))
      }
    end
  rescue
    e in Lookup.Error -> if e.status in [404, 410, 503], do: [], else: reraise(e, __STACKTRACE__)
  end
end

defmodule Molecule.NutritionDatabase.OpenFoodFacts do
  def name, do: "open-food-facts"
  @behaviour Molecule.NutritionDatabase
  alias Molecule.Lookup

  @fields ~w(code _id product_name product_name_en brands image_front_url image_url ingredients_text ingredients_text_en serving_size serving_quantity product_quantity_unit quantity nutriments)
  defp fetch(opts, path) do
    base =
      opts[:base_url] || System.get_env("OPEN_FOOD_FACTS_BASE_URL") ||
        "https://world.openfoodfacts.org"

    agent =
      opts[:user_agent] || System.get_env("OPEN_FOOD_FACTS_USER_AGENT") ||
        "OpenFoodFactsClient/1.0"

    Lookup.get(opts, base <> path, agent)
  end

  defp number(s) when is_binary(s), do: number(Molecule.Config.number(s))
  defp number(n) when is_number(n), do: n
  defp number(_), do: nil

  defp facts(data, suffix, amount, unit) do
    get = fn key -> number(data[key <> "_" <> suffix]) end

    sodium =
      cond do
        n = get.("sodium") -> n * 1000
        salt = get.("salt") -> salt / 2.5 * 1000
        true -> nil
      end

    %{
      referenceQuantity: amount,
      referenceUnit: unit,
      calories: get.("energy-kcal"),
      protein: get.("proteins"),
      fat: get.("fat"),
      saturatedFat: get.("saturated-fat"),
      carbs: get.("carbohydrates"),
      sugar: get.("sugars"),
      fiber: get.("fiber"),
      sodium: sodium
    }
  end

  defp serving(product, unit) do
    quantity = number(product["serving_quantity"])

    if is_number(quantity) and quantity > 0 do
      data = facts(product["nutriments"], "serving", quantity, unit)

      if Enum.any?(Map.drop(data, [:referenceQuantity, :referenceUnit]), fn {_, v} ->
           is_number(v)
         end) do
        Map.put(data, :serving, %{
          quantity: quantity,
          unit: unit,
          label: String.trim(product["serving_size"] || "")
        })
      end
    end
  end

  defp text(product, key),
    do:
      Enum.find(
        [product[key], product[key <> "_en"]],
        "",
        &(is_binary(&1) and String.trim(&1) != "")
      )

  defp nonempty(s), do: if(is_binary(s) and s != "", do: s)

  defp map_product(p) do
    liquid =
      String.downcase(p["product_quantity_unit"] || "") in ["l", "ml"] or
        Regex.match?(~r/\b(ml|cl|dl|l|liter|litre)\b/i, p["quantity"] || "")

    unit = if liquid, do: "ml", else: "g"
    brand = (p["brands"] || "") |> String.split(",", parts: 2) |> hd() |> String.trim()

    %{
      id: p["code"] || p["_id"] || "",
      name: text(p, "product_name"),
      brand: nonempty(brand),
      barcode: nonempty(p["code"]),
      nutrition: facts(p["nutriments"], "100g", 100, unit),
      perServing: serving(p, unit),
      imageUrl: nonempty(p["image_front_url"]) || nonempty(p["image_url"]),
      ingredientsText: text(p, "ingredients_text"),
      source: "open-food-facts"
    }
  end

  @impl true
  def search_food(opts, query, options) do
    params =
      Lookup.query(
        search_terms: query,
        json: 1,
        page_size: options["limit"] || 20,
        page: options["page"] || 1,
        fields: Enum.join(@fields, ",")
      )

    data = fetch(opts, "/cgi/search.pl?" <> params)
    Enum.map(data["products"] || [], &map_product/1)
  end

  @impl true
  def get_food_by_barcode(opts, id), do: get_food(opts, id)
  @impl true
  def get_food(opts, id) do
    case fetch(opts, "/api/v2/product/" <> Lookup.segment(id) <> ".json") do
      %{"status" => 1, "product" => p} when is_map(p) -> map_product(p)
      _ -> nil
    end
  end
end
