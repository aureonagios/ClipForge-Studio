//! The Rust twin of the Node pipeline test suite.
//!
//! These are the same assertions the Node tests make about the pure
//! helpers, ported so both runtimes are held to the same behaviour.

use clipforge_wf::api::pipeline::captions::{
    parse_subtitle_file, to_ass, to_srt, CaptionCue, CaptionStyle, Word,
};
use clipforge_wf::api::pipeline::ingest::detect_platform;
use clipforge_wf::api::pipeline::render::{
    estimate_text_width, escape_draw_text, find_font, fit_headline,
};

#[test]
fn fit_headline_wraps_a_long_headline_onto_more_than_one_line() {
    let (lines, _) = fit_headline("THE MOMENT THAT CHANGED EVERYTHING", 1080, 64.0, 22.0);
    assert!(lines.len() >= 2, "expected 2+ lines, got {}", lines.len());
    assert!(lines.iter().all(|l| !l.is_empty()));
}

#[test]
fn fit_headline_keeps_a_short_headline_on_one_line() {
    let (lines, font_size) = fit_headline("Short", 1080, 64.0, 22.0);
    assert_eq!(lines.len(), 1);
    assert_eq!(font_size, 64.0);
}

#[test]
fn fit_headline_never_lets_the_text_exceed_the_safe_width() {
    let safe = 1080.0 * 0.86;
    for text in [
        "THE MOMENT THAT CHANGED EVERYTHING",
        "THE ULTIMATE GUIDE TO GOING VIRAL IN 2026",
        "A",
        "SUPERCALIFRAGILISTICEXPIALIDOCIOUS",
    ] {
        let (lines, font_size) = fit_headline(text, 1080, 64.0, 22.0);
        for line in &lines {
            assert!(
                estimate_text_width(line, font_size) <= safe + 1.0,
                "{line} at {font_size}px is wider than {safe}px"
            );
        }
    }
}

#[test]
fn fit_headline_caps_the_number_of_lines() {
    let long = "one two three four five six seven eight nine ten eleven twelve thirteen";
    let (lines, _) = fit_headline(long, 1080, 64.0, 22.0);
    assert!(lines.len() <= 3, "expected at most 3 lines, got {}", lines.len());
}

#[test]
fn escape_draw_text_escapes_the_characters_ffmpeg_treats_specially() {
    let out = escape_draw_text("100% sure: it's fine");
    assert!(out.contains("\\%"));
    assert!(out.contains("\\:"));
    assert!(out.contains("\\'"));
}

#[test]
fn escape_draw_text_leaves_a_real_newline_intact() {
    // A backslash-n would be eaten by the filtergraph tokenizer and drawtext
    // would render a literal "n" instead of a line break.
    assert_eq!(escape_draw_text("a\nb"), "a\nb");
}

#[test]
fn a_system_font_is_available_for_the_headline_overlay() {
    assert!(
        find_font().is_some(),
        "no TTF font found — headline rendering would be skipped"
    );
}

#[test]
fn parse_subtitle_file_reads_an_srt() {
    let srt = [
        "1",
        "00:00:01,000 --> 00:00:04,000",
        "Hello there",
        "",
        "2",
        "00:00:05,500 --> 00:00:09,250",
        "Second line",
    ]
    .join("\n");
    let cues = parse_subtitle_file(&srt);
    assert_eq!(cues.len(), 2);
    assert_eq!(cues[0].start, 1.0);
    assert_eq!(cues[0].end, 4.0);
    assert_eq!(cues[0].text, "Hello there");
    assert_eq!(cues[1].start, 5.5);
    assert_eq!(cues[1].end, 9.25);
}

#[test]
fn parse_subtitle_file_reads_a_webvtt() {
    let vtt = ["WEBVTT", "", "00:00:02.000 --> 00:00:03.500", "From a vtt file"].join("\n");
    let cues = parse_subtitle_file(&vtt);
    assert_eq!(cues.len(), 1);
    assert_eq!(cues[0].start, 2.0);
    assert_eq!(cues[0].text, "From a vtt file");
}

#[test]
fn to_srt_round_trips_through_parse_subtitle_file() {
    let cues = vec![
        CaptionCue {
            start: 0.0,
            end: 1.25,
            text: "First".into(),
            words: None,
        },
        CaptionCue {
            start: 2.5,
            end: 4.0,
            text: "Second".into(),
            words: None,
        },
    ];
    let parsed = parse_subtitle_file(&to_srt(&cues));
    assert_eq!(parsed.len(), 2);
    assert_eq!(parsed[1].text, "Second");
}

#[test]
fn to_ass_produces_a_karaoke_track_with_word_timings() {
    let cues = vec![CaptionCue {
        start: 0.0,
        end: 1.0,
        text: "go now".into(),
        words: Some(vec![
            Word {
                start: 0.0,
                end: 0.4,
                word: "go".into(),
            },
            Word {
                start: 0.4,
                end: 1.0,
                word: "now".into(),
            },
        ]),
    }];
    let ass = to_ass(&cues, &CaptionStyle::default());
    assert!(ass.contains("[V4+ Styles]"));
    assert!(ass.contains("Dialogue: 0"));
    assert!(ass.contains("\\k40"), "expected a 40-centisecond karaoke tag");
}

#[test]
fn detect_platform_recognises_the_platforms_people_actually_paste() {
    assert_eq!(
        detect_platform("https://www.youtube.com/watch?v=abc"),
        Some("youtube".into())
    );
    assert_eq!(detect_platform("https://youtu.be/abc"), Some("youtube".into()));
    assert_eq!(
        detect_platform("https://www.twitch.tv/someone"),
        Some("twitch".into())
    );
    assert_eq!(detect_platform("https://vimeo.com/12345"), Some("vimeo".into()));
    assert_eq!(detect_platform("https://cdn.example.com/video.mp4"), None);
}
