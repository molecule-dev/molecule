"""Default translation language catalog and English display names."""

from babel import Locale, UnknownLocaleError

from molecule_api.ai_translation import SupportedLanguage

# Code order and English names follow the original provider's language picker.
LANGUAGE_NAMES = {
    "af": "Afrikaans",
    "am": "Amharic",
    "ar": "Arabic",
    "az": "Azerbaijani",
    "be": "Belarusian",
    "bg": "Bulgarian",
    "bn": "Bangla",
    "bs": "Bosnian",
    "ca": "Catalan",
    "cs": "Czech",
    "cy": "Welsh",
    "da": "Danish",
    "de": "German",
    "el": "Greek",
    "en": "English",
    "es": "Spanish",
    "et": "Estonian",
    "eu": "Basque",
    "fa": "Persian",
    "fi": "Finnish",
    "fil": "Filipino",
    "fr": "French",
    "ga": "Irish",
    "gl": "Galician",
    "gu": "Gujarati",
    "ha": "Hausa",
    "he": "Hebrew",
    "hi": "Hindi",
    "hr": "Croatian",
    "hu": "Hungarian",
    "hy": "Armenian",
    "id": "Indonesian",
    "ig": "Igbo",
    "is": "Icelandic",
    "it": "Italian",
    "ja": "Japanese",
    "ka": "Georgian",
    "kk": "Kazakh",
    "km": "Khmer",
    "kn": "Kannada",
    "ko": "Korean",
    "ky": "Kyrgyz",
    "lo": "Lao",
    "lt": "Lithuanian",
    "lv": "Latvian",
    "mk": "Macedonian",
    "ml": "Malayalam",
    "mn": "Mongolian",
    "mr": "Marathi",
    "ms": "Malay",
    "mt": "Maltese",
    "my": "Burmese",
    "nb": "Norwegian Bokmål",
    "ne": "Nepali",
    "nl": "Dutch",
    "pa": "Punjabi",
    "pl": "Polish",
    "pt": "Portuguese",
    "pt-BR": "Brazilian Portuguese",
    "ro": "Romanian",
    "ru": "Russian",
    "si": "Sinhala",
    "sk": "Slovak",
    "sl": "Slovenian",
    "sq": "Albanian",
    "sr": "Serbian",
    "sv": "Swedish",
    "sw": "Swahili",
    "ta": "Tamil",
    "te": "Telugu",
    "th": "Thai",
    "tr": "Turkish",
    "uk": "Ukrainian",
    "ur": "Urdu",
    "uz": "Uzbek",
    "vi": "Vietnamese",
    "yo": "Yoruba",
    "zh": "Chinese",
    "zh-TW": "Chinese (Taiwan)",
    "zu": "Zulu",
}

_CASE_INSENSITIVE_NAMES = {
    **{tag.lower(): name for tag, name in LANGUAGE_NAMES.items()},
    "en-au": "Australian English",
    "en-ca": "Canadian English",
    "en-gb": "British English",
    "en-us": "American English",
    "es-419": "Latin American Spanish",
    "es-es": "European Spanish",
    "es-mx": "Mexican Spanish",
    "in": "Indonesian",
    "iw": "Hebrew",
    "ji": "Yiddish",
    "pt-pt": "European Portuguese",
    "tl": "Filipino",
    "zh-hans": "Simplified Chinese",
    "zh-hant": "Traditional Chinese",
}


def language_name(code: str, *, fallback: str | None = None) -> str:
    if name := _CASE_INSENSITIVE_NAMES.get(code.lower()):
        return name
    try:
        locale = Locale.parse(code, sep="-", resolve_likely_subtags=False)
        return locale.get_display_name("en") or (fallback or code)
    except (UnknownLocaleError, ValueError):
        return fallback or code


def language_catalog() -> list[SupportedLanguage]:
    return [{"language": code, "name": name} for code, name in LANGUAGE_NAMES.items()]
