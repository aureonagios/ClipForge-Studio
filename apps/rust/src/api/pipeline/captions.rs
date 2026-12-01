//! Captions — a faithful port of `apps/api/src/pipeline/captions.ts`.

use std::path::Path;

use crate::api::config::config;
use crate::api::ffmpeg::{run, run_or_throw, RunOptions};

#[derive(Debug, Clone)]
pub struct Word {
    pub start: f64,
    pub end: f64,
    pub word: String,
}

#[derive(Debug, Clone)]
pub struct CaptionCue {
    pub start: f64,
    pub end: f64,
    pub text: String,
    pub words: Option<Vec<Word>>,
}

#[derive(Debug, Clone)]
pub struct CaptionStyle {
    pub mode: String,
    pub font_name: String,
    pub font_size: u32,
    pub primary: String,
    pub highlight: String,
    pub outline: u32,
    pub shadow: u32,
    pub margin_v: u32,
}

impl Default for CaptionStyle {
    fn default() -> Self {
        CaptionStyle {
            mode: "karaoke".into(),
            font_name: "DejaVu Sans".into(),
            font_size: 64,
            primary: "#FFFFFF".into(),
            highlight: "#FFD400".into(),
            outline: 4,
            shadow: 1,
            margin_v: 260,
        }
    }
}

/// The options the long-form render takes.
#[derive(Debug, Clone, Default)]
pub struct CaptionCueOptions {
    pub subtitle_file: Option<String>,
    pub chapters: Vec<Chapter>,
}

#[derive(Debug, Clone)]
pub struct Chapter {
    pub start_sec: f64,
    pub label: String,
}

fn pad(n: i64, width: usize) -> String {
    format!("{n:0width$}")
}

fn srt_time(t: f64) -> String {
    let ms = (t * 1000.0).round().max(0.0) as i64;
    let h = ms / 3_600_000;
    let m = (ms % 3_600_000) / 60_000;
    let s = (ms % 60_000) / 1000;
    let milli = ms % 1000;
    format!(
        "{}:{}:{},{}",
        pad(h, 2),
        pad(m, 2),
        pad(s, 2),
        pad(milli, 3)
    )
}

fn ass_time(t: f64) -> String {
    let cs = (t * 100.0).round().max(0.0) as i64;
    let h = cs / 360_000;
    let m = (cs % 360_000) / 6000;
    let s = (cs % 6000) / 100;
    let c = cs % 100;
    format!("{h}:{}:{}.{}", pad(m, 2), pad(s, 2), pad(c, 2))
}

pub fn to_srt(cues: &[CaptionCue]) -> String {
    let mut out = String::new();
    for (i, c) in cues.iter().enumerate() {
        // Every cue is followed by a blank line, so the file round-trips
        // through the block parser.
        out.push_str(&format!(
            "{}\n{} --> {}\n{}\n\n",
            i + 1,
            srt_time(c.start),
            srt_time(c.end),
            c.text.trim()
        ));
    }
    out
}

/// Group words into readable caption lines.
#[allow(dead_code)]
fn group_words(words: &[Word], max_chars: usize, max_lines: usize) -> Vec<CaptionCue> {
    let mut cues: Vec<CaptionCue> = Vec::new();
    let mut cur: Vec<Word> = Vec::new();

    let flush = |cur: &mut Vec<Word>, cues: &mut Vec<CaptionCue>| {
        if cur.is_empty() {
            return;
        }
        let mut lines: Vec<String> = Vec::new();
        let mut line = String::new();
        for w in cur.iter() {
            let candidate = if line.is_empty() {
                w.word.clone()
            } else {
                format!("{line} {}", w.word)
            };
            if candidate.chars().count() > max_chars && !line.is_empty() {
                lines.push(line);
                line = w.word.clone();
            } else {
                line = candidate;
            }
        }
        if !line.is_empty() {
            lines.push(line);
        }
        let text = lines.into_iter().take(max_lines).collect::<Vec<_>>().join("\n");
        cues.push(CaptionCue {
            start: cur[0].start,
            end: cur[cur.len() - 1].end,
            text,
            words: Some(cur.clone()),
        });
        cur.clear();
    };

    for w in words {
        cur.push(w.clone());
        let len: usize = cur.iter().map(|x| x.word.chars().count() + 1).sum();
        let dur = w.end - w.start;
        if (len > max_chars * max_lines || dur > 3.5) && cur.len() > 1 {
            flush(&mut cur, &mut cues);
        }
    }
    flush(&mut cur, &mut cues);
    cues
}

/// Build an ASS subtitle file with word-level karaoke highlighting.
pub fn to_ass(cues: &[CaptionCue], style: &CaptionStyle) -> String {
    let header = vec![
        "[Script Info]".to_string(),
        "ScriptType: v4.00+".to_string(),
        "WrapStyle: 0".to_string(),
        "ScaledBorderAndShadow: yes".to_string(),
        "YCbCr Matrix: TV.709".to_string(),
        "PlayResX: 1080".to_string(),
        "PlayResY: 1920".to_string(),
        String::new(),
        "[V4+ Styles]".to_string(),
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding".to_string(),
        format!("Style: Main,{},{},{},{},&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,{},{},2,80,80,{},1", style.font_name, style.font_size, style.primary, style.highlight, style.outline, style.shadow, style.margin_v),
        String::new(),
        "[Events]".to_string(),
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text".to_string(),
    ];

    let events: Vec<String> = cues
        .iter()
        .map(|c| {
            let text = render_cue_text(c, style);
            format!(
                "Dialogue: 0,{},{},Main,,0,0,0,,{}",
                ass_time(c.start),
                ass_time(c.end),
                text
            )
        })
        .collect();

    let mut lines = header;
    lines.extend(events);
    lines.push(String::new());
    lines.join("\n")
}

fn render_cue_text(cue: &CaptionCue, style: &CaptionStyle) -> String {
    let safe = |s: &str| s.replace('\n', "\\N");
    let words = cue.words.as_ref();
    if style.mode != "karaoke" || words.map(|w| w.is_empty()).unwrap_or(true) {
        return format!("{{\\c{}}}{}", style.primary, safe(&cue.text));
    }
    let mut out = String::new();
    for w in words.unwrap() {
        let dur_cs = ((w.end - w.start) * 100.0).round().max(1.0) as i64;
        out.push_str(&format!("{{\\c{}\\k{}}}{} ", style.highlight, dur_cs, safe(&w.word)));
    }
    out.push_str(&format!("{{\\c{}}}", style.primary));
    out.trim().to_string()
}

/// Parse an SRT or WebVTT file into cues.
pub fn parse_subtitle_file(text: &str) -> Vec<CaptionCue> {
    let mut cues = Vec::new();
    let normalised: String = text
        .lines()
        .filter(|l| !l.trim_start().starts_with("WEBVTT"))
        .collect::<Vec<_>>()
        .join("\n")
        .replace('\r', "");

    // Blocks are separated by a blank line — the JavaScript original splits on
    // /\n\s*\n/, so a line with only whitespace also ends a block.
    let mut blocks: Vec<String> = Vec::new();
    let mut current: Vec<&str> = Vec::new();
    for line in normalised.lines() {
        if line.trim().is_empty() {
            if !current.is_empty() {
                blocks.push(current.join("\n"));
                current.clear();
            }
        } else {
            current.push(line);
        }
    }
    if !current.is_empty() {
        blocks.push(current.join("\n"));
    }

    for block in blocks {
        let block = block.trim();
        if block.is_empty() {
            continue;
        }
        let Some((start, end, after)) = find_time_pair(block) else {
            continue;
        };
        let body = block[after..].trim();
        if body.is_empty() {
            continue;
        }
        cues.push(CaptionCue {
            start: to_sec(&start),
            end: to_sec(&end),
            text: body.replace('\n', " "),
            words: None,
        });
    }
    cues
}

/// Find `hh:mm:ss,mmm --> hh:mm:ss,mmm` and return the two stamps plus the
/// offset just after the second one.
fn find_time_pair(text: &str) -> Option<(String, String, usize)> {
    let arrow = text.find("-->")?;
    // The first stamp can be preceded by the cue number, so look for it
    // anywhere in the left half — the same way the original regex did.
    let left = &text[..arrow];
    let (start, _rest) = find_stamp(left)?;

    let right_raw = &text[arrow + 3..];
    let right = right_raw.trim_start();
    // The whitespace between the arrow and the stamp still counts towards the
    // offset of the cue body in the original block.
    let trimmed = right_raw.len() - right.len();

    let (end, after) = read_stamp(right)?;
    Some((start, end, arrow + 3 + trimmed + after))
}

/// The first timestamp in `text`, if there is one.
fn find_stamp(text: &str) -> Option<(String, usize)> {
    for i in 0..text.len() {
        if !text.is_char_boundary(i) {
            continue;
        }
        if let Some(stamp) = read_stamp(&text[i..]) {
            return Some(stamp);
        }
    }
    None
}

/// Read a `hh:mm:ss,mmm` stamp, returning it and the offset after it.
fn read_stamp(text: &str) -> Option<(String, usize)> {
    let bytes = text.as_bytes();
    let mut i = 0usize;
    let mut digits = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() && digits < 2 {
        i += 1;
        digits += 1;
    }
    if digits == 0 || i >= bytes.len() || bytes[i] != b':' {
        return None;
    }
    i += 1;
    let mut count = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() && count < 2 {
        i += 1;
        count += 1;
    }
    if count != 2 || i >= bytes.len() || bytes[i] != b':' {
        return None;
    }
    i += 1;
    count = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() && count < 2 {
        i += 1;
        count += 1;
    }
    if count != 2 || i >= bytes.len() || (bytes[i] != b',' && bytes[i] != b'.') {
        return None;
    }
    i += 1;
    count = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() && count < 3 {
        i += 1;
        count += 1;
    }
    if count == 0 {
        return None;
    }
    Some((text[..i].to_string(), i))
}

fn to_sec(stamp: &str) -> f64 {
    let normalised = stamp.replace(',', ".");
    let mut parts = normalised.split(':');
    let h: f64 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
    let m: f64 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
    let s: f64 = parts.next().and_then(|v| v.parse().ok()).unwrap_or(0.0);
    h * 3600.0 + m * 60.0 + s
}

/// Transcribe a media file — the same provider order as the TypeScript API.
pub async fn transcribe(
    file: &str,
    subtitle_file: Option<&str>,
    engine_transcript: Option<&str>,
) -> Option<Vec<CaptionCue>> {
    if let Some(path) = subtitle_file {
        if Path::new(path).exists() {
            if let Ok(text) = std::fs::read_to_string(path) {
                let cues = parse_subtitle_file(&text);
                if !cues.is_empty() {
                    return Some(cues);
                }
            }
        }
    }
    if let Some(text) = engine_transcript {
        let cues = parse_subtitle_file(text);
        if !cues.is_empty() {
            return Some(cues);
        }
    }

    // Local whisper CLI (openai-whisper or whisper.cpp's `whisper-cli`).
    for bin in ["whisper", "whisper-cli", "whisper-cpp"] {
        let probe = run("which", &[bin], &RunOptions::default()).await;
        let available = matches!(&probe, Ok(r) if r.code == 0);
        if !available {
            continue;
        }
        let out = format!("{file}.{bin}.srt");
        let of_base = format!("{file}.{bin}");
        let res = run_or_throw(
            bin,
            &["-f", file, "-osrt", "-of", &of_base, "-l", "auto"],
            &RunOptions {
                timeout_ms: 60 * 60 * 1000,
                ..Default::default()
            },
        )
        .await;
        if res.is_err() {
            continue;
        }
        if Path::new(&out).exists() {
            if let Ok(text) = std::fs::read_to_string(&out) {
                let cues = parse_subtitle_file(&text);
                if !cues.is_empty() {
                    return Some(cues);
                }
            }
        }
    }

    // OpenAI-compatible transcription endpoint.
    let cfg = config();
    if !cfg.llm.api_key.is_empty() {
        let url = format!("{}/audio/transcriptions", cfg.llm.base_url);
        let res = run(
            "curl",
            &[
                "-sS",
                "-X",
                "POST",
                &url,
                "-H",
                &format!("Authorization: Bearer {}", cfg.llm.api_key),
                "-H",
                "Content-Type: multipart/form-data",
                "-F",
                &format!("file=@{file}"),
                "-F",
                "model=whisper-1",
                "-F",
                "response_format=vtt",
            ],
            &RunOptions {
                timeout_ms: 30 * 60 * 1000,
                ..Default::default()
            },
        )
        .await;
        if let Ok(r) = res {
            if r.code == 0 && !r.stdout.trim().is_empty() {
                let cues = parse_subtitle_file(&r.stdout);
                if !cues.is_empty() {
                    return Some(cues);
                }
            }
        }
    }

    None
}

/// Write an SRT and an ASS file next to the clip.
pub fn write_caption_files(
    out_dir: &str,
    base_name: &str,
    cues: &[CaptionCue],
    style: &CaptionStyle,
) -> (String, String) {
    let srt = format!("{out_dir}/{base_name}.srt");
    let ass = format!("{out_dir}/{base_name}.ass");
    let _ = std::fs::write(&srt, to_srt(cues));
    let _ = std::fs::write(&ass, to_ass(cues, style));
    (srt, ass)
}
