use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::Arc,
};

use molecule_api::bond::Registry;
use molecule_api_media_streaming::{
    LocalMedia, MediaError, MediaInput, StreamOptions, StreamProtocol, StreamSegment,
    TranscodeProfile, TranscodeVariant, create_stream, generate_manifest, get_provider,
    get_segment, has_provider,
    hls::{
        HlsConfig, HlsProvider, PlaylistOptions, PlaylistType, master_playlist, media_playlist,
        resolve_within_base, safe_component,
    },
    set_provider, transcode,
};
use uuid::Uuid;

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
