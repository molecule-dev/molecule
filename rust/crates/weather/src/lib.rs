//! Regional weather conditions normalized to metric units and WMO codes.

mod open_meteo;
mod openweather;

pub use open_meteo::{OpenMeteo, OpenMeteoConfig};
pub use openweather::{
    DEFAULT_BASE_URL as OPENWEATHER_DEFAULT_BASE_URL,
    DEFAULT_TIMEOUT_MS as OPENWEATHER_DEFAULT_TIMEOUT_MS, OpenWeather, OpenWeatherConfig,
    create_openweather_provider, openweather_code_to_wmo,
};

const DEFAULT_FORECAST_DAYS: usize = 7;
const DEFAULT_HOURLY_HOURS: usize = 24;

/// Developer-facing English summary for the wire-level WMO weather code.
pub const fn summarize_wmo(code: u16) -> &'static str {
    match code {
        0 => "Clear sky",
        1 => "Mainly clear",
        2 => "Partly cloudy",
        3 => "Overcast",
        45 | 48 => "Fog",
        51 => "Light drizzle",
        53 => "Moderate drizzle",
        55 => "Dense drizzle",
        56 | 57 => "Freezing drizzle",
        61 => "Light rain",
        63 => "Moderate rain",
        65 => "Heavy rain",
        66 | 67 => "Freezing rain",
        71 => "Light snow",
        73 => "Moderate snow",
        75 => "Heavy snow",
        77 => "Snow grains",
        80 => "Light rain showers",
        81 => "Moderate rain showers",
        82 => "Violent rain showers",
        85 => "Light snow showers",
        86 => "Heavy snow showers",
        95 => "Thunderstorm",
        96 | 99 => "Thunderstorm with hail",
        _ => "Unknown",
    }
}
