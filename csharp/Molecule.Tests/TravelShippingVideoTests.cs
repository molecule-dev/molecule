using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Molecule.Core;
using Xunit;

namespace Molecule.Tests;

public sealed class TravelShippingVideoTests
{
  static JsonElement El(string json)
  {
    using var doc = JsonDocument.Parse(json);
    return doc.RootElement.Clone();
  }

  static async Task<(WebApplication App, string Url)> StartStubAsync(Func<HttpContext, string, (int Status, string Body)> handler)
  {
    var builder = WebApplication.CreateBuilder();
    builder.WebHost.UseUrls("http://127.0.0.1:0");
    var app = builder.Build();
    app.Run(async ctx =>
    {
      using var reader = new StreamReader(ctx.Request.Body, Encoding.UTF8);
      var body = await reader.ReadToEndAsync();
      var (status, resp) = handler(ctx, body);
      ctx.Response.StatusCode = status;
      ctx.Response.ContentType = "application/json";
      await ctx.Response.WriteAsync(resp);
    });
    await app.StartAsync();
    var url = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()!.Addresses.First();
    return (app, url);
  }

  [Fact]
  public async Task AmadeusTravelBondsMatchPublishedContracts()
  {
    var expected = await Published.RunJson("travel-shipping-video-vendors.mjs", "{\"mode\":\"amadeus\"}");
    var (app, url) = await StartStubAsync((ctx, _) => ctx.Request.Path.Value switch
    {
      "/v1/security/oauth2/token" => (200, "{\"access_token\":\"tok-amadeus\",\"expires_in\":1800,\"token_type\":\"Bearer\"}"),
      "/v2/shopping/flight-offers" => (200, "{\"data\":[{\"type\":\"flight-offer\",\"id\":\"offer-1\",\"itineraries\":[{\"duration\":\"PT2H35M\",\"segments\":[{\"departure\":{\"iataCode\":\"JFK\",\"at\":\"2026-07-01T08:00:00\",\"terminal\":\"4\"},\"arrival\":{\"iataCode\":\"ORD\",\"at\":\"2026-07-01T10:35:00\"},\"carrierCode\":\"DL\",\"number\":\"412\",\"aircraft\":{\"code\":\"738\"},\"duration\":\"PT2H35M\"}]}],\"price\":{\"total\":\"199.50\",\"grandTotal\":\"215.00\",\"currency\":\"USD\"},\"travelerPricings\":[{\"travelerId\":\"1\",\"travelerType\":\"ADULT\",\"price\":{\"total\":\"215.00\",\"currency\":\"USD\"},\"fareDetailsBySegment\":[{\"segmentId\":\"1\",\"cabin\":\"BUSINESS\"}]}]}]}"),
      "/v1/shopping/flight-offers/pricing" => (200, "{\"data\":{\"type\":\"flight-offers-pricing\",\"flightOffers\":[{\"type\":\"flight-offer\",\"id\":\"offer-1\",\"itineraries\":[{\"duration\":\"PT2H35M\",\"segments\":[{\"departure\":{\"iataCode\":\"JFK\",\"at\":\"2026-07-01T08:00:00\",\"terminal\":\"4\"},\"arrival\":{\"iataCode\":\"ORD\",\"at\":\"2026-07-01T10:35:00\"},\"carrierCode\":\"DL\",\"number\":\"412\",\"aircraft\":{\"code\":\"738\"},\"duration\":\"PT2H35M\"}]}],\"price\":{\"total\":\"199.50\",\"grandTotal\":\"220.25\",\"currency\":\"USD\"},\"travelerPricings\":[{\"travelerId\":\"1\",\"travelerType\":\"ADULT\",\"price\":{\"total\":\"220.25\",\"currency\":\"USD\"},\"fareDetailsBySegment\":[{\"segmentId\":\"1\",\"cabin\":\"BUSINESS\"}]}]}]}}"),
      "/v1/reference-data/locations/hotels/by-city" => (200, "{\"data\":[{\"hotelId\":\"H1\",\"name\":\"Grand Test Hotel\",\"iataCode\":\"PAR\",\"rating\":\"4\",\"geoCode\":{\"latitude\":48.8566,\"longitude\":2.3522},\"address\":{\"countryCode\":\"FR\",\"cityName\":\"PARIS\",\"lines\":[\"1 Rue Test\"],\"postalCode\":\"75001\"}}]}"),
      "/v3/shopping/hotel-offers" => (200, "{\"data\":[{\"hotel\":{\"hotelId\":\"H1\",\"name\":\"Grand Test Hotel\",\"rating\":4},\"offers\":[{\"id\":\"HO1\",\"checkInDate\":\"2026-07-01\",\"checkOutDate\":\"2026-07-03\",\"rateCode\":\"RAC\",\"guests\":{\"adults\":2},\"room\":{\"description\":{\"text\":\"Deluxe King\"}},\"price\":{\"total\":\"450.00\",\"currency\":\"EUR\"},\"policies\":{\"cancellations\":[{\"numberOfNights\":0}]}}]}]}"),
      "/v1/reference-data/locations/cities" => (200, "{\"data\":[{\"iataCode\":\"PAR\",\"geoCode\":{\"latitude\":48.8566,\"longitude\":2.3522}}]}"),
      "/v1/shopping/activities" => (200, "{\"data\":[{\"id\":\"ACT1\",\"name\":\"Louvre Tour\",\"shortDescription\":\"Skip the line\",\"geoCode\":{\"latitude\":48.8606,\"longitude\":2.3376},\"pictures\":[\"https://img.example/louvre.jpg\"],\"bookingLink\":\"https://book.example/act1\",\"minimumDuration\":\"PT2H\",\"price\":{\"amount\":\"55.00\",\"currencyCode\":\"EUR\"}}]}"),
      _ => (404, "{}"),
    });
    await using var _ = app;
    using var http = new HttpClient();

    var flights = new AmadeusFlights(http, clientId: "cid", clientSecret: "csec", baseUrl: url);
    var offers = await flights.SearchFlights(El("{\"origin\":\"JFK\",\"destination\":\"ORD\",\"departureDate\":\"2026-07-01\",\"adults\":1,\"cabin\":\"business\"}"));
    Assert.True(JsonNode.DeepEquals(expected["offers"]![0], JsonNode.Parse(offers[0].GetRawText())));
    var detail = await flights.GetOffer("offer-1");
    Assert.True(JsonNode.DeepEquals(expected["detail"], JsonNode.Parse(detail.GetRawText())));
    var priced = await flights.PriceOffer("offer-1");
    Assert.Equal(expected["pricedPrice"]!.GetValue<double>(), priced.GetProperty("price").GetDouble(), 4);

    var hotels = new AmadeusHotels(http, clientId: "cid", clientSecret: "csec", baseUrl: url);
    var foundHotels = await hotels.SearchHotels(El("{\"cityCode\":\"PAR\",\"checkInDate\":\"2026-07-01\",\"checkOutDate\":\"2026-07-03\",\"adults\":2}"));
    Assert.True(JsonNode.DeepEquals(expected["foundHotels"]![0], JsonNode.Parse(foundHotels[0].GetRawText())));
    var hotelOffers = await hotels.GetHotelOffers(El("\"H1\""), El("{\"checkInDate\":\"2026-07-01\",\"checkOutDate\":\"2026-07-03\",\"adults\":2}"));
    Assert.True(JsonNode.DeepEquals(expected["hotelOffers"]![0], JsonNode.Parse(hotelOffers[0].GetRawText())));
    var bookEx = await Assert.ThrowsAsync<NotSupportedException>(() => hotels.BookHotel(El("\"HO1\""), El("{}")));
    Assert.Equal(expected["bookErr"]!.GetValue<string>(), bookEx.Message);

    var travel = new AmadeusTravel(http, clientId: "cid", clientSecret: "csec", baseUrl: url);
    var trip = await travel.SearchTripOptions(El("{\"origin\":\"JFK\",\"destination\":\"PAR\",\"departureDate\":\"2026-07-01\",\"returnDate\":\"2026-07-03\",\"includeFlights\":true,\"includeHotels\":true,\"includeActivities\":true}"));
    Assert.True(JsonNode.DeepEquals(expected["trip"]!["flights"], JsonNode.Parse(trip.GetProperty("flights").GetRawText())));
    Assert.True(JsonNode.DeepEquals(expected["trip"]!["activities"], JsonNode.Parse(trip.GetProperty("activities").GetRawText())));
    Assert.Empty(await travel.SearchCars(El("{}")));
  }

  [Fact]
  public async Task ShippingVendorsMatchPublishedContracts()
  {
    var expected = await Published.RunJson("travel-shipping-video-vendors.mjs", "{\"mode\":\"shipping\"}");
    JsonNode? epParcel = null;
    JsonNode? spParcels = null;
    var (app, url) = await StartStubAsync((ctx, body) =>
    {
      var p = string.IsNullOrEmpty(body) ? null : JsonNode.Parse(body);
      return ctx.Request.Path.Value switch
      {
        "/shipments" => SaveAndReturn(() => epParcel = p?["shipment"]?["parcel"], "{\"id\":\"shp_ep_1\",\"rates\":[{\"id\":\"rate_1\",\"carrier\":\"USPS\",\"service\":\"Priority\",\"rate\":\"9.50\",\"currency\":\"USD\",\"delivery_days\":2}]}"),
        "/shipments/shp_ep_1/buy" => (200, "{\"id\":\"shp_ep_1\",\"tracking_code\":\"9400111\",\"postage_label\":{\"label_url\":\"https://labels.example/1.pdf\"},\"selected_rate\":{\"id\":\"rate_1\",\"carrier\":\"USPS\",\"service\":\"Priority\",\"rate\":\"9.50\",\"currency\":\"USD\"}}"),
        "/trackers" => (200, "{\"carrier\":\"USPS\",\"tracking_code\":\"9400111\",\"status\":\"in_transit\",\"tracking_details\":[{\"datetime\":\"2026-07-01T12:00:00Z\",\"status\":\"in_transit\",\"message\":\"Departed\",\"tracking_location\":{\"city\":\"NY\",\"state\":\"NY\",\"country\":\"US\"}}]}"),
        "/shipments/" => SaveAndReturn(() => spParcels = p?["parcels"], "{\"object_id\":\"shp_sp_1\",\"rates\":[{\"object_id\":\"srate_1\",\"provider\":\"UPS\",\"servicelevel\":{\"name\":\"Ground\",\"token\":\"ups_ground\"},\"amount\":\"12.25\",\"currency\":\"USD\",\"estimated_days\":3}]}"),
        "/transactions/" => (200, "{\"object_id\":\"tx_1\",\"status\":\"SUCCESS\",\"tracking_number\":\"1Z999\",\"label_url\":\"https://shippo.example/l.pdf\"}"),
        "/tracks/ups/1Z999" => (200, "{\"carrier\":\"ups\",\"tracking_number\":\"1Z999\",\"tracking_status\":{\"status\":\"TRANSIT\"},\"tracking_history\":[{\"status\":\"PRE_TRANSIT\",\"status_details\":\"Created\",\"status_date\":\"2026-07-01T10:00:00Z\",\"location\":{\"city\":\"LA\",\"state\":\"CA\",\"country\":\"US\"}}]}"),
        _ => (200, "{}"),
      };
      static (int, string) SaveAndReturn(Action save, string resp) { save(); return (200, resp); }
    });
    await using var _ = app;
    using var http = new HttpClient();

    var shipment = El("{\"from\":{\"name\":\"A\",\"street1\":\"1 Main\",\"city\":\"NY\",\"state\":\"NY\",\"postalCode\":\"10001\",\"country\":\"US\"},\"to\":{\"name\":\"B\",\"street1\":\"2 Oak\",\"city\":\"LA\",\"state\":\"CA\",\"postalCode\":\"90001\",\"country\":\"US\"},\"parcels\":[{\"length\":25.4,\"width\":12.7,\"height\":5.08,\"distanceUnit\":\"cm\",\"weight\":1,\"massUnit\":\"kg\"}]}");

    var ep = new EasyPostShipping(http, apiKey: "EZTKtest123", apiUrl: url);
    Assert.Equal(expected["epCarriers"]!.AsArray().Select(n => n!.GetValue<string>()), await ep.ListSupportedCarriers());
    var epQuote = await ep.CreateShipment(shipment);
    Assert.True(JsonNode.DeepEquals(expected["recorded"]!["easypostParcel"], epParcel));
    Assert.True(JsonNode.DeepEquals(expected["epQuote"], JsonNode.Parse(epQuote.GetRawText())));
    var epLabel = await ep.CreateLabel(epQuote.GetProperty("shipmentId").GetString()!, epQuote.GetProperty("rates")[0]);
    Assert.True(JsonNode.DeepEquals(expected["epLabel"], JsonNode.Parse(epLabel.GetRawText())));
    var epTrack = await ep.TrackPackage("usps", "9400111");
    Assert.True(JsonNode.DeepEquals(expected["epTrack"], JsonNode.Parse(epTrack.GetRawText())));
    var multiEx = await Assert.ThrowsAsync<ArgumentException>(() => ep.CreateShipment(El("{\"from\":{\"street1\":\"a\",\"city\":\"b\",\"postalCode\":\"1\",\"country\":\"US\"},\"to\":{\"street1\":\"a\",\"city\":\"b\",\"postalCode\":\"1\",\"country\":\"US\"},\"parcels\":[{\"length\":1,\"width\":1,\"height\":1,\"weight\":1},{\"length\":1,\"width\":1,\"height\":1,\"weight\":1}]}")));
    Assert.Equal(expected["epMultiErr"]!.GetValue<string>(), multiEx.Message);

    var sp = new ShippoShipping(http, apiKey: "shippo_test_abc", apiUrl: url);
    Assert.Equal(expected["spCarriers"]!.AsArray().Select(n => n!.GetValue<string>()), await sp.ListSupportedCarriers());
    var spQuote = await sp.CreateShipment(shipment);
    Assert.True(JsonNode.DeepEquals(expected["recorded"]!["shippoParcels"], spParcels));
    Assert.True(JsonNode.DeepEquals(expected["spQuote"], JsonNode.Parse(spQuote.GetRawText())));
    var spLabel = await sp.CreateLabel(spQuote.GetProperty("shipmentId").GetString()!, spQuote.GetProperty("rates")[0]);
    Assert.True(JsonNode.DeepEquals(expected["spLabel"], JsonNode.Parse(spLabel.GetRawText())));
    var spTrack = await sp.TrackPackage("ups", "1Z999");
    Assert.True(JsonNode.DeepEquals(expected["spTrack"], JsonNode.Parse(spTrack.GetRawText())));
  }

  [Fact]
  public async Task EsignAndKycVendorsMatchPublishedContracts()
  {
    var expected = await Published.RunJson("travel-shipping-video-vendors.mjs", "{\"mode\":\"esign-kyc\"}");
    var (app, url) = await StartStubAsync((ctx, _) => (ctx.Request.Method, ctx.Request.Path.Value) switch
    {
      ("POST", "/v1/identity/verification_sessions") => (200, "{\"id\":\"vs_1\",\"url\":\"https://verify.stripe.com/start/vs_1\",\"expires_at\":1700003600}"),
      ("GET", "/v1/identity/verification_sessions/vs_1") => (200, "{\"id\":\"vs_1\",\"status\":\"verified\",\"type\":\"document\"}"),
      ("POST", "/v1/identity/verification_sessions/vs_1/cancel") => (200, "{\"id\":\"vs_1\",\"status\":\"canceled\",\"type\":\"document\"}"),
      _ => (404, "{}"),
    });
    await using var _ = app;
    using var http = new HttpClient();

    var hs = new HelloSignEsign(http, apiKey: "hs-test-secret", apiBase: url);
    var hash = Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes("hs-test-secret"), Encoding.UTF8.GetBytes("1700000000signature_request_all_signed")));
    var hsPayload = JsonSerializer.Serialize(new
    {
      json = JsonSerializer.Serialize(new
      {
        @event = new { event_time = "1700000000", event_type = "signature_request_all_signed", event_hash = hash },
        signature_request = new
        {
          signature_request_id = "sr_123",
          is_complete = true,
          signatures = new[] { new { signer_email_address = "ada@example.com", status_code = "signed" } },
        },
      }),
    });
    var hsEv = await hs.ProcessWebhook(El("{}"), El(hsPayload));
    Assert.Equal(expected["hsEvent"]!["type"]!.GetValue<string>(), hsEv.GetProperty("type").GetString());
    Assert.Equal(expected["hsEvent"]!["signatureRequestId"]!.GetValue<string>(), hsEv.GetProperty("signatureRequestId").GetString());
    Assert.Equal(expected["hsEvent"]!["signerEmail"]!.GetValue<string>(), hsEv.GetProperty("signerEmail").GetString());

    var kyc = new StripeIdentityKyc(http, secretKey: "sk_test_1", webhookSecret: "whsec_test_1", apiBaseUrl: url);
    var sess = await kyc.CreateVerificationSession(El("{\"userId\":\"u-1\",\"type\":\"document\",\"returnUrl\":\"https://app.example/done\"}"));
    Assert.True(JsonNode.DeepEquals(expected["sess"], JsonNode.Parse(sess.GetRawText())));
    var st = await kyc.GetVerificationStatus("vs_1");
    Assert.True(JsonNode.DeepEquals(expected["st"], JsonNode.Parse(st.GetRawText())));
    var canc = await kyc.CancelVerificationSession("vs_1");
    Assert.True(JsonNode.DeepEquals(expected["canceled"], JsonNode.Parse(canc.GetRawText())));

    var nowSec = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
    var whBody = "{\"id\":\"evt_1\",\"type\":\"identity.verification_session.verified\",\"data\":{\"object\":{\"id\":\"vs_1\",\"type\":\"document\",\"metadata\":{\"molecule_user_id\":\"u-1\"}}}}";
    var whSig = $"t={nowSec},v1={Convert.ToHexStringLower(HMACSHA256.HashData(Encoding.UTF8.GetBytes("whsec_test_1"), Encoding.UTF8.GetBytes($"{nowSec}.{whBody}")))}";
    var whEv = await kyc.ProcessWebhook(El(JsonSerializer.Serialize(new Dictionary<string, string> { ["stripe-signature"] = whSig })), El(JsonSerializer.Serialize(whBody)));
    Assert.Equal(expected["whEvent"]!["type"]!.GetValue<string>(), whEv.GetProperty("type").GetString());
    Assert.Equal(expected["whEvent"]!["sessionId"]!.GetValue<string>(), whEv.GetProperty("sessionId").GetString());
    Assert.Equal(expected["whEvent"]!["userId"]!.GetValue<string>(), whEv.GetProperty("userId").GetString());
  }

  [Fact]
  public async Task VideoVendorsMatchPublishedContracts()
  {
    var expected = await Published.RunJson("travel-shipping-video-vendors.mjs", "{\"mode\":\"video\"}");
    var (app, url) = await StartStubAsync((ctx, _) => (ctx.Request.Method, ctx.Request.Path.Value) switch
    {
      ("POST", "/oauth/token") => (200, "{\"access_token\":\"zoom-tok\",\"expires_in\":3600}"),
      ("POST", "/v2/users/me/meetings") => (200, "{\"id\":987654,\"topic\":\"Standup\",\"type\":2,\"start_time\":\"2026-07-01T15:00:00Z\",\"duration\":30,\"join_url\":\"https://zoom.us/j/987654\",\"settings\":{\"waiting_room\":true,\"custom_flag\":7}}"),
      ("GET", "/v2/meetings/missing") => (404, "{\"message\":\"Not found\"}"),
      ("POST", "/v1/rooms") => (200, "{\"name\":\"room-a\",\"url\":\"https://demo.daily.co/room-a\",\"privacy\":\"private\",\"config\":{\"exp\":1800000000,\"max_participants\":10,\"enable_recording\":\"cloud\"}}"),
      ("POST", "/v1/meeting-tokens") => (200, "{\"token\":\"daily-jwt-1\"}"),
      ("GET", "/v1/recordings") => (200, "{\"data\":[{\"id\":\"rec-1\",\"room_name\":\"room-a\",\"start_ts\":1700000000,\"duration\":42,\"status\":\"finished\",\"download_link\":\"https://dl.example/1.mp4\"}]}"),
      ("POST", "/twirp/livekit.RoomService/CreateRoom") => (200, "{\"name\":\"lk-room\",\"maxParticipants\":8,\"activeRecording\":false}"),
      ("POST", "/twirp/livekit.Egress/ListEgress") => (200, "{\"items\":[{\"egressId\":\"eg-1\",\"roomName\":\"lk-room\",\"status\":3,\"startedAt\":1700000000000000000,\"fileResults\":[{\"location\":\"s3://b/r.mp4\",\"duration\":120000000000}]}]}"),
      _ => (404, "{}"),
    });
    await using var _ = app;
    using var http = new HttpClient();

    var zoom = new ZoomVideoMeetings(http, accountId: "acc", clientId: "cid", clientSecret: "csec", baseUrl: $"{url}/v2", oauthUrl: $"{url}/oauth/token");
    var meeting = await zoom.CreateMeeting(El("{\"topic\":\"Standup\",\"startTime\":\"2026-07-01T15:00:00Z\",\"durationMinutes\":30,\"settings\":{\"waitingRoom\":true,\"extra\":{\"custom_flag\":7}}}"));
    Assert.True(JsonNode.DeepEquals(expected["meeting"], JsonNode.Parse(meeting.GetRawText())));
    Assert.Null(await zoom.GetMeeting("missing"));

    var daily = new DailyCoVideoRooms(http, apiKey: "dk_1", baseUrl: $"{url}/v1");
    var dailyRoom = await daily.CreateRoom(El("{\"name\":\"room-a\",\"privacy\":\"private\",\"maxParticipants\":10,\"recording\":true}"));
    Assert.True(JsonNode.DeepEquals(expected["dailyRoom"], JsonNode.Parse(dailyRoom.GetRawText())));
    Assert.Equal(expected["dailyToken"]!.GetValue<string>(), await daily.CreateMeetingToken("room-a", El("{\"isOwner\":true,\"userName\":\"Ada\"}")));
    var dailyRecs = await daily.ListRecordings("room-a");
    Assert.True(JsonNode.DeepEquals(expected["dailyRecs"]![0], JsonNode.Parse(dailyRecs[0].GetRawText())));

    var lk = new LiveKitVideoRooms(http, host: url, apiKey: "APIkey1", apiSecret: "secret-value-at-least-32-chars-long!");
    var pubEx = await Assert.ThrowsAsync<InvalidOperationException>(() => lk.CreateRoom(El("{\"name\":\"pub\",\"privacy\":\"public\"}")));
    Assert.Equal(expected["lkPublicErr"]!.GetValue<string>(), pubEx.Message);
    var lkRoom = await lk.CreateRoom(El("{\"name\":\"lk-room\",\"maxParticipants\":8}"));
    Assert.Equal(expected["lkRoomPrivacy"]!.GetValue<string>(), lkRoom.GetProperty("privacy").GetString());
    var lkRecs = await lk.ListRecordings("lk-room");
    Assert.True(JsonNode.DeepEquals(expected["lkRecs"]![0], JsonNode.Parse(lkRecs[0].GetRawText())));
    var lkTok = await lk.CreateMeetingToken("lk-room", El("{\"isOwner\":true,\"userName\":\"Ada\"}"));
    var payloadB64 = lkTok.Split('.')[1].Replace('-', '+').Replace('_', '/');
    payloadB64 = payloadB64.PadRight(payloadB64.Length + (4 - payloadB64.Length % 4) % 4, '=');
    var lkPayload = JsonNode.Parse(Encoding.UTF8.GetString(Convert.FromBase64String(payloadB64)))!;
    Assert.True(JsonNode.DeepEquals(expected["lkGrant"], lkPayload["video"]));
    Assert.Equal(("https://livekit.example.com", "wss://livekit.example.com"), LiveKitVideoRooms.NormalizeHost("https://livekit.example.com"));
  }
}
