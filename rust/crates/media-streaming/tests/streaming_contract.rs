use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use async_trait::async_trait;
use molecule_api::{
    bond::{Configure, Registry},
    i18n::{I18N, TranslateOptions, Translator, Values},
};
use molecule_api_media_streaming::{
    LocalMedia, MEDIA_STREAMING, MediaError, MediaInput, StreamManifest, StreamOptions,
    StreamProtocol, StreamSegment, StreamingConfig, StreamingProvider, TranscodeProfile,
    TranscodeResult, TranscodeVariant, create_stream, expect_provider, generate_manifest,
    get_provider, get_segment, has_provider,
    hls::{
        HlsConfig, HlsProvider, PlaylistOptions, PlaylistType, master_playlist, media_playlist,
        resolve_within_base, safe_component,
    },
    register_provider, set_provider, transcode,
};
use serde_json::json;
use uuid::Uuid;

struct Translations;

impl Translator for Translations {
    fn translate(&self, key: &str, _: Option<&Values>, _: TranslateOptions<'_>) -> String {
        format!("rust-{key}")
    }
}

struct TestStreaming;

#[async_trait]
impl StreamingProvider for TestStreaming {
    async fn create_stream(
        &self,
        input: MediaInput<'_>,
        options: StreamOptions,
    ) -> Result<StreamManifest, MediaError> {
        assert!(matches!(input, MediaInput::Bytes(b"rust-media")));
        assert_eq!(options.protocol, Some(StreamProtocol::Dash));
        assert_eq!(options.segment_duration, Some(3.0));
        assert_eq!(options.output_path, Some(PathBuf::from("rust-dir")));
        Ok(StreamManifest {
            id: "rust-media".into(),
            protocol: StreamProtocol::Dash,
            manifest_uri: "/rust-media/index.mpd".into(),
            duration: 3.0,
            segments: vec![StreamSegment {
                index: 0,
                duration: 3.0,
                uri: "/rust-media/segment.m4s".into(),
            }],
        })
    }

    async fn transcode(
        &self,
        input: MediaInput<'_>,
        profiles: &[TranscodeProfile],
    ) -> Result<TranscodeResult, MediaError> {
        assert!(matches!(input, MediaInput::File(_)));
        assert_eq!(profiles, &[profile("rust-small", 64, 48)]);
        Err(MediaError::Timeout)
    }

    fn generate_manifest(
        &self,
        segments: &[StreamSegment],
        options: StreamOptions,
    ) -> Result<String, MediaError> {
        assert_eq!(options, StreamOptions::default());
        assert_eq!(segments[0].uri, "/rust-media/segment.m4s");
        Ok("rust-generated-manifest".into())
    }

    async fn get_segment(&self, stream_id: &str, index: usize) -> Result<Vec<u8>, MediaError> {
        assert_eq!((stream_id, index), ("rust-media", 0));
        Ok(b"rust-segment".to_vec())
    }
}

#[tokio::test]
async fn streaming_core_delegates_bytes_files_and_options_and_localizes_missing_provider() {
    let registry = Registry::default();
    expect_provider(&registry);
    assert!(registry.validate_bonds().is_err());
    assert_eq!(
        get_provider(&registry).err().unwrap().to_string(),
        "Media streaming provider not configured. Bond one first using bond('media-streaming', provider)."
    );
    registry.bond(I18N, Arc::new(Translations));
    assert_eq!(
        get_segment(&registry, "rust-media", 0)
            .await
            .unwrap_err()
            .to_string(),
        "rust-mediaStreaming.error.noProvider"
    );
    let provider: Arc<dyn StreamingProvider> = Arc::new(TestStreaming);
    registry.bond(MEDIA_STREAMING, provider.clone());
    assert!(registry.validate_bonds().is_ok());
    assert!(has_provider(&registry));
    assert!(Arc::ptr_eq(&get_provider(&registry).unwrap(), &provider));
    registry.configure(Configure {
        strict: Some(true),
        ..Configure::default()
    });
    assert!(register_provider(&registry, Arc::new(TestStreaming)).is_err());
    assert!(!has_provider(&Registry::default()));

    let options = serde_json::from_value(
        json!({"protocol":"dash","segmentDuration":3.0,"outputPath":"rust-dir"}),
    )
    .unwrap();
    let manifest = create_stream(&registry, MediaInput::Bytes(b"rust-media"), options)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&manifest).unwrap(),
        json!({
            "id":"rust-media","protocol":"dash","manifestUri":"/rust-media/index.mpd","duration":3.0,
            "segments":[{"index":0,"duration":3.0,"uri":"/rust-media/segment.m4s"}]
        })
    );
    assert_eq!(
        generate_manifest(&registry, &manifest.segments, StreamOptions::default()).unwrap(),
        "rust-generated-manifest"
    );
    assert_eq!(
        get_segment(&registry, "rust-media", 0).await.unwrap(),
        b"rust-segment"
    );

    let temp = TempRoot::new();
    let input = temp.0.join("rust-source");
    fs::write(&input, b"rust-media").unwrap();
    let input = LocalMedia::open(&temp.0, &input).await.unwrap();
    assert_eq!(
        transcode(
            &registry,
            MediaInput::File(&input),
            &[profile("rust-small", 64, 48)]
        )
        .await,
        Err(MediaError::Timeout)
    );
    let config = json!({"segmentDuration":3.0,"protocol":"hls","outputBasePath":"rust-dir"});
    assert_eq!(
        serde_json::to_value(serde_json::from_value::<StreamingConfig>(config.clone()).unwrap())
            .unwrap(),
        config
    );
}

#[test]
fn hls_playlists_match_wire_text_and_reject_invalid_atoms() {
    let mut segments = [StreamSegment {
        index: 0,
        duration: 5.125,
        uri: "rust-seg-000.ts".into(),
    }];
    let event = PlaylistOptions {
        version: Some(5),
        target_duration: None,
        playlist_type: PlaylistType::Event,
        media_sequence: 4,
    };
    assert_eq!(
        media_playlist(&segments, event).unwrap(),
        concat!(
            "#EXTM3U\n#EXT-X-VERSION:5\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:4\n",
            "#EXT-X-PLAYLIST-TYPE:EVENT\n#EXTINF:5.125000,\nrust-seg-000.ts\n#EXT-X-ENDLIST\n",
        ),
    );
    let empty = media_playlist(&[], PlaylistOptions::default()).unwrap();
    assert!(empty.contains("#EXT-X-TARGETDURATION:0\n"));
    assert!(empty.contains("#EXT-X-PLAYLIST-TYPE:VOD\n"));
    let precise = media_playlist(&precision_segments(), PlaylistOptions::default()).unwrap();
    assert!(precise.contains("#EXTINF:0.000000,\n/rust-precision/0.ts\n"));
    assert!(precise.contains("#EXTINF:0.007813,\n/rust-precision/1.ts\n"));
    assert!(precise.contains("#EXTINF:0.023438,\n/rust-precision/2.ts\n"));
    segments[0].duration = f64::INFINITY;
    assert_eq!(
        media_playlist(&segments, event),
        Err(MediaError::InvalidSegment)
    );
    segments[0].duration = 1.0;
    segments[0].uri = "rust-seg\n#EXT-X-ENDLIST".into();
    assert_eq!(
        media_playlist(&segments, event),
        Err(MediaError::InvalidSegment)
    );

    let mut variants = [TranscodeVariant {
        profile: "rust-small".into(),
        uri: "rust-small/index.m3u8".into(),
        width: 128,
        height: 96,
        bitrate: 123_000,
    }];
    assert_eq!(
        master_playlist(&variants).unwrap(),
        "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=123000,RESOLUTION=128x96,NAME=\"rust-small\"\nrust-small/index.m3u8\n",
    );
    variants[0].profile = "rust-name\"".into();
    assert_eq!(master_playlist(&variants), Err(MediaError::InvalidProfile));
    assert!(safe_component("rust_hls.1"));
    for invalid in ["", ".", "..", "a/b", "a\\b", "space ", "a\0b", "ü"] {
        assert!(!safe_component(invalid));
        assert!(resolve_within_base(Path::new("rust-media"), &[invalid]).is_err());
    }
    assert_eq!(
        resolve_within_base(Path::new("rust-media"), &["rust-hls", "seg-001.ts"]).unwrap(),
        Path::new("rust-media/rust-hls/seg-001.ts"),
    );
}

#[tokio::test]
async fn media_provider_rejects_input_and_output_outside_configured_scope() {
    let temp = TempRoot::new();
    let allowed = temp.0.join("rust-allowed");
    let outside = temp.0.join("rust-outside");
    fs::create_dir(&allowed).unwrap();
    fs::create_dir(&outside).unwrap();
    let source = outside.join("rust-private-fixture");
    fs::write(&source, b"fixture").unwrap();
    assert!(matches!(
        LocalMedia::open(&allowed, &source).await,
        Err(MediaError::InvalidInput)
    ));
    assert!(matches!(
        LocalMedia::open(&allowed, Path::new("rust-relative")).await,
        Err(MediaError::InvalidInput)
    ));
    #[cfg(unix)]
    {
        let symlink = allowed.join("rust-linked");
        std::os::unix::fs::symlink(&source, &symlink).unwrap();
        assert!(matches!(
            LocalMedia::open(&allowed, &symlink).await,
            Err(MediaError::InvalidInput)
        ));
    }

    let registry = Registry::default();
    assert!(!has_provider(&registry));
    assert!(matches!(
        get_provider(&registry),
        Err(MediaError::MissingProvider)
    ));
    assert!(matches!(
        get_segment(&registry, "rust-unknown", 0).await,
        Err(MediaError::MissingProvider)
    ));

    let provider = HlsProvider::new(HlsConfig {
        output_base_path: allowed.clone(),
        ffmpeg_path: temp.0.join("rust-no-ffmpeg"),
        ..HlsConfig::default()
    })
    .await
    .unwrap();
    set_provider(&registry, Arc::new(provider));
    assert!(has_provider(&registry));
    assert!(matches!(
        create_stream(
            &registry,
            MediaInput::Bytes(b"fixture"),
            StreamOptions {
                output_path: Some(outside),
                ..StreamOptions::default()
            }
        )
        .await,
        Err(MediaError::InvalidOutput)
    ));
    let failure = create_stream(
        &registry,
        MediaInput::Bytes(b"fixture"),
        StreamOptions::default(),
    )
    .await;
    assert_eq!(failure, Err(MediaError::ToolUnavailable));
    assert!(matches!(
        get_segment(&registry, "../rust-outside", 0).await,
        Err(MediaError::InvalidSegment)
    ));
    assert!(matches!(
        get_segment(&registry, "rust-unknown", 0).await,
        Err(MediaError::SegmentNotFound)
    ));

    let mut invalid = profile("rust-video", 128, 96);
    invalid.name = "../rust-outside".into();
    assert!(matches!(
        transcode(&registry, MediaInput::Bytes(b"fixture"), &[invalid]).await,
        Err(MediaError::InvalidProfile)
    ));
    let synthetic = [StreamSegment {
        index: 0,
        duration: 4.0,
        uri: "rust-seg.ts".into(),
    }];
    assert!(
        generate_manifest(&registry, &synthetic, StreamOptions::default())
            .unwrap()
            .contains("#EXT-X-TARGETDURATION:6")
    );
}

#[tokio::test]
#[ignore = "requires locally installed real FFmpeg with libx264"]
async fn hls_live_ffmpeg_segments_and_transcodes_local_media() {
    let temp = TempRoot::new();
    let video = temp.0.join("rust-synthetic-video.mp4");
    let status = Command::new("ffmpeg")
        .args([
            "-nostdin",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "testsrc2=size=128x96:rate=10",
            "-t",
            "2.3",
            "-c:v",
            "libx264",
            "-g",
            "10",
            "-keyint_min",
            "10",
            "-pix_fmt",
            "yuv420p",
        ])
        .arg(&video)
        .status()
        .expect("run fixture FFmpeg");
    assert!(status.success());
    let output = temp.0.join("rust-output");
    let custom = output.join("rust-override");
    fs::create_dir_all(&custom).unwrap();
    let registry = Registry::default();
    set_provider(
        &registry,
        Arc::new(
            HlsProvider::new(HlsConfig {
                output_base_path: output.clone(),
                segment_duration: 1.0,
                hls_version: 4,
                ..HlsConfig::default()
            })
            .await
            .unwrap(),
        ),
    );

    let bytes = fs::read(&video).unwrap();
    let manifest = create_stream(
        &registry,
        MediaInput::Bytes(&bytes),
        StreamOptions {
            output_path: Some(custom.clone()),
            ..StreamOptions::default()
        },
    )
    .await
    .unwrap();
    assert_eq!(manifest.protocol, StreamProtocol::Hls);
    assert!(manifest.segments.len() >= 2);
    #[allow(clippy::cast_precision_loss)]
    let configured_duration = manifest.segments.len() as f64;
    assert_eq!(manifest.duration, configured_duration);
    assert_eq!(
        manifest.manifest_uri,
        format!("/{}/index.m3u8", manifest.id)
    );
    let segment = get_segment(&registry, &manifest.id, 0).await.unwrap();
    assert_eq!(segment[0], 0x47);
    assert_eq!(segment.len() % 188, 0);
    assert!(!custom.join(&manifest.id).join("input.tmp").exists());
    assert!(
        fs::read_to_string(custom.join(&manifest.id).join("index.m3u8"))
            .unwrap()
            .contains("#EXT-X-ENDLIST")
    );
    let status = Command::new("ffmpeg")
        .args(["-nostdin", "-loglevel", "error", "-i"])
        .arg(custom.join(&manifest.id).join("seg-000.ts"))
        .args(["-f", "null", "-"])
        .status()
        .expect("decode real HLS media");
    assert!(status.success());

    let local = LocalMedia::open(&temp.0, &video).await.unwrap();
    let profiles = [
        profile("rust-small", 64, 48),
        profile("rust-large", 128, 96),
    ];
    let result = transcode(&registry, MediaInput::File(&local), &profiles)
        .await
        .unwrap();
    assert_eq!(
        result.master_manifest_uri,
        format!("/{}/master.m3u8", result.id)
    );
    assert_eq!(result.variants.len(), 2);
    let master = fs::read_to_string(output.join(&result.id).join("master.m3u8")).unwrap();
    for (profile, variant) in profiles.iter().zip(&result.variants) {
        assert_eq!(variant.profile, profile.name);
        assert_eq!(
            (variant.width, variant.height),
            (profile.width, profile.height)
        );
        assert!(master.contains(&variant.uri));
        assert!(
            output
                .join(&result.id)
                .join(&profile.name)
                .join("index.m3u8")
                .is_file()
        );
    }
    if let Some(published) = std::env::var_os("MOLECULE_TEST_HLS_JS_MODULE") {
        let reference_output = temp.0.join("rust-published-output");
        let reference_override = reference_output.join("rust-override");
        let report = Command::new("node")
            .env_clear()
            .env("PATH", std::env::var_os("PATH").unwrap())
            .arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/hls-reference.mjs"))
            .arg(published)
            .arg(&video)
            .arg(&reference_output)
            .arg(&reference_override)
            .arg(serde_json::to_string(&profiles).unwrap())
            .output()
            .unwrap();
        assert!(report.status.success(), "published HLS fixture failed");
        let published: serde_json::Value = serde_json::from_slice(&report.stdout).unwrap();
        let reference_manifest = published["manifest"]["id"].as_str().unwrap();
        let reference_result = published["result"]["id"].as_str().unwrap();
        let normalize = |content: &str, stream: &str| content.replace(stream, "rust-stream");
        let generated = generate_manifest(
            &registry,
            &manifest.segments,
            StreamOptions {
                segment_duration: Some(2.0),
                ..Default::default()
            },
        )
        .unwrap();
        let event = media_playlist(
            &manifest.segments,
            PlaylistOptions {
                playlist_type: PlaylistType::Event,
                media_sequence: 12,
                ..Default::default()
            },
        )
        .unwrap();
        for (field, native, native_id, reference_id) in [
            (
                "generated",
                generated,
                manifest.id.as_str(),
                reference_manifest,
            ),
            ("event", event, manifest.id.as_str(), reference_manifest),
            ("master", master, result.id.as_str(), reference_result),
        ] {
            assert_eq!(
                normalize(&native, native_id),
                normalize(published[field].as_str().unwrap(), reference_id)
            );
        }
        let native = fs::read_to_string(custom.join(&manifest.id).join("index.m3u8")).unwrap();
        assert_eq!(native, published["playlist"].as_str().unwrap());
        assert_eq!(
            media_playlist(&precision_segments(), PlaylistOptions::default()).unwrap(),
            published["precision"].as_str().unwrap()
        );
        let normalize_json = |value: &serde_json::Value, id| {
            serde_json::from_str::<serde_json::Value>(&normalize(&value.to_string(), id)).unwrap()
        };
        let published_manifest: StreamManifest =
            serde_json::from_value(published["manifest"].clone()).unwrap();
        assert_eq!(
            normalize_json(&json!(manifest), &manifest.id),
            normalize_json(&json!(published_manifest), reference_manifest)
        );
        assert_eq!(
            normalize_json(&json!(result), &result.id),
            normalize_json(&published["result"], reference_result)
        );
        for segment in &manifest.segments {
            let native = get_segment(&registry, &manifest.id, segment.index)
                .await
                .unwrap();
            let path = reference_override
                .join(reference_manifest)
                .join(format!("seg-{:03}.ts", segment.index));
            assert_eq!(native, fs::read(path).unwrap());
        }
    }
}

fn precision_segments() -> [StreamSegment; 4] {
    std::array::from_fn(|index| StreamSegment {
        index,
        duration: [-0.0, 0.007_812_5, 0.023_437_5, 1.000_000_49][index],
        uri: format!("/rust-precision/{index}.ts"),
    })
}

fn profile(name: &str, width: u32, height: u32) -> TranscodeProfile {
    TranscodeProfile {
        name: name.into(),
        width,
        height,
        video_bitrate: 120_000,
        audio_bitrate: 48_000,
        codec: None,
    }
}

struct TempRoot(PathBuf);

impl TempRoot {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("rust-media-contract-{}", Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for TempRoot {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
