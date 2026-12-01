//! Rendering — a faithful port of `apps/api/src/pipeline/render.ts`.
//!
//! The ffmpeg filter chains are reproduced character for character, so the
//! Rust API produces the same video as the TypeScript one.

use std::path::Path;

use crate::api::config::config;
use crate::api::ffmpeg::{escape_filter_path, has_audio_stream, run_or_throw, RunOptions};

const FONT_CANDIDATES: &[&str] = &[
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    "/usr/share/fonts/liberation/LiberationSans-Bold.ttf",
    "C:\\Windows\\Fonts\\arialbd.ttf",
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
];

pub fn find_font() -> Option<String> {
    FONT_CANDIDATES
        .iter()
        .find(|f| Path::new(f).exists())
        .map(|f| f.to_string())
}

/// Escape text for an ffmpeg `drawtext` filter.
pub fn escape_draw_text(t: &str) -> String {
    t.replace('\\', "\\\\")
        .replace(':', "\\:")
        .replace('\'', "\\'")
        .replace('%', "\\%")
}

/// Per-character advance widths for a bold grotesque face, in em units.
fn advance_em(ch: char) -> f64 {
    match ch {
        'A'..='Z' => match ch {
            'I' => 0.33,
            _ => 0.72,
        },
        'i' | 'j' | 'l' => 0.30,
        'a'..='z' => match ch {
            'm' | 'w' => 0.88,
            _ => 0.62,
        },
        '0'..='9' => 0.64,
        ' ' => 0.33,
        '.' | ',' => 0.32,
        '!' => 0.36,
        '?' => 0.6,
        '\'' => 0.26,
        '-' => 0.4,
        ':' => 0.34,
        '&' => 0.78,
        '@' => 1.0,
        _ => 0.62,
    }
}

/// Estimated rendered width of `text` at `font_size`, in pixels.
pub fn estimate_text_width(text: &str, font_size: f64) -> f64 {
    let mut em = 0.0;
    for ch in text.chars() {
        em += advance_em(ch);
    }
    em * font_size
}

/// Wrap a headline into lines and pick a font size that actually fits.
pub fn fit_headline(text: &str, frame_width: u32, max_font: f64, min_font: f64) -> (Vec<String>, f64) {
    let clean = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if clean.is_empty() {
        return (Vec::new(), max_font);
    }

    let safe_width = frame_width as f64 * 0.86;
    let max_chars = ((safe_width / (max_font * 0.68)).floor() as usize).max(8);

    let mut lines: Vec<String> = Vec::new();
    let mut line = String::new();
    for w in clean.split(' ') {
        let candidate = if line.is_empty() {
            w.to_string()
        } else {
            format!("{line} {w}")
        };
        if candidate.chars().count() > max_chars && !line.is_empty() {
            lines.push(line);
            line = w.to_string();
        } else {
            line = candidate;
        }
    }
    if !line.is_empty() {
        lines.push(line);
    }

    let capped: Vec<String> = lines.into_iter().take(3).collect();
    let widest = capped
        .iter()
        .map(|l| estimate_text_width(l, max_font))
        .fold(f64::MIN, f64::max);
    let font_size = ((safe_width / widest) * max_font)
        .floor()
        .max(min_font)
        .min(max_font);

    (capped, font_size)
}

#[derive(Debug, Clone, Default)]
pub struct ShortRenderOptions {
    pub start_sec: f64,
    pub end_sec: f64,
    pub subtitle_file: Option<String>,
    pub headline: Option<String>,
    pub progress_bar: bool,
    pub logo_file: Option<String>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// `blur` (padded) or `crop` (filled).
    pub fit: Option<String>,
    pub crf: Option<u32>,
}

#[derive(Debug, Clone)]
pub struct RenderResult {
    pub file: String,
    pub duration_sec: f64,
    pub width: u32,
    pub height: u32,
}

/// Render a vertical (9:16) short.
pub async fn render_short(
    input: &str,
    output: &str,
    opts: &ShortRenderOptions,
) -> Result<RenderResult, String> {
    let cfg = config();
    let width = opts.width.unwrap_or(cfg.media.default_width);
    let height = opts.height.unwrap_or(cfg.media.default_height);
    let duration = (opts.end_sec - opts.start_sec).max(0.5);
    let font = find_font();

    let mut filters: Vec<String> = Vec::new();

    if opts.fit.as_deref() == Some("crop") {
        filters.push(format!(
            "[0:v]scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height}[base]"
        ));
    } else {
        // The blurred backdrop is built at a quarter of the target resolution
        // and scaled back up at the end.
        let back_width = (width as f64 / 4.0).round().max(160.0) as u32;
        let back_height = (height as f64 / 4.0).round().max(280.0) as u32;
        // The blur radius has to shrink with the frame, or the backdrop turns
        // into a flat colour instead of a soft one.
        let sigma = ((26.0 * back_width as f64) / width as f64).max(2.0);

        filters.push("[0:v]split=2[bgsrc][fgsrc]".to_string());
        let chain = format!(
            "[bgsrc]scale={back_width}:{back_height}:force_original_aspect_ratio=increase,crop={back_width}:{back_height},gblur=sigma={:.1},scale={width}:{height},eq=brightness=-0.10:saturation=0.85[bg]",
            sigma
        );
        filters.push(chain);
        filters.push(format!(
            "[fgsrc]scale={width}:-2:force_original_aspect_ratio=decrease[fg]"
        ));
        filters.push("[bg][fg]overlay=(W-w)/2:(H-h)/2[base]".to_string());
    }

    let mut last = "base".to_string();

    if let Some(logo) = opts.logo_file.as_ref() {
        if Path::new(logo).exists() {
            filters.push(format!("[{last}]scale=140:-1[logo]"));
            filters.push(format!("[{last}][logo]overlay=W-40-140:40[logoed]"));
            last = "logoed".to_string();
        }
    }

    if opts.progress_bar {
        filters.push(format!("[{last}]drawbox=x=0:y=ih-16:w=iw:h=16:color=black@0.45:t=fill[barbg]"));
        filters.push(format!(
            "[barbg][1:v]overlay=x='-2*main_w*(1-min(1,t/{:.3}))':y=main_h-16:eval=frame[bar]",
            duration
        ));
        last = "bar".to_string();
    }

    if let Some(headline) = opts.headline.as_ref() {
        if let Some(font_path) = font.as_ref() {
            let (lines, font_size) = fit_headline(headline, width, 64.0, 22.0);
            if !lines.is_empty() {
                let text = escape_draw_text(&lines.join("\n"));
                let draw = format!(
                    "[{last}]drawtext=fontfile='{font_path}':text='{text}':fontcolor=white:fontsize={font_size}:borderw=3:bordercolor=black@0.85:x=(w-text_w)/2:y=h*0.12:line_spacing=12[hl]"
                );
                filters.push(draw);
                last = "hl".to_string();
            }
        }
    }

    if let Some(subtitle) = opts.subtitle_file.as_ref() {
        if Path::new(subtitle).exists() {
            let sub = escape_filter_path(subtitle);
            filters.push(format!("[{last}]subtitles=filename='{sub}'[subs]"));
            last = "subs".to_string();
        }
    }

    filters.push(format!("[{last}]format=yuv420p[vout]"));

    let mut args: Vec<String> = vec![
        "-v".into(),
        "error".into(),
        "-y".into(),
        "-ss".into(),
        format!("{}", opts.start_sec.max(0.0)),
        "-to".into(),
        format!("{}", opts.end_sec),
        "-i".into(),
        input.into(),
    ];

    if opts.progress_bar {
        args.push("-f".into());
        args.push("lavfi".into());
        args.push("-i".into());
        args.push(format!(
            "color=c=0xFFD400:s={}x16:r=30:d={:.3}",
            width * 2,
            duration
        ));
    }

    args.push("-filter_complex".into());
    args.push(filters.join(";"));
    args.push("-map".into());
    args.push("[vout]".into());

    let has_audio = has_audio_stream(input).await;
    if has_audio {
        args.push("-map".into());
        args.push("0:a:0".into());
        args.push("-af".into());
        args.push(format!(
            "loudnorm=I={}:TP={}:LRA=11,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo",
            cfg.media.loudness_lufs, cfg.media.loudness_tp
        ));
    }

    args.push("-c:v".into());
    args.push("libx264".into());
    args.push("-preset".into());
    args.push("veryfast".into());
    args.push("-crf".into());
    args.push(format!("{}", opts.crf.unwrap_or(21)));
    args.push("-profile:v".into());
    args.push("high".into());
    args.push("-level".into());
    args.push("4.1".into());
    args.push("-r".into());
    args.push("30".into());
    args.push("-g".into());
    args.push("60".into());
    args.push("-pix_fmt".into());
    args.push("yuv420p".into());
    args.push("-movflags".into());
    args.push("+faststart".into());
    if has_audio {
        args.push("-c:a".into());
        args.push("aac".into());
        args.push("-b:a".into());
        args.push("160k".into());
        args.push("-ar".into());
        args.push("48000".into());
        args.push("-ac".into());
        args.push("2".into());
    }
    args.push("-t".into());
    args.push(format!("{duration}"));
    args.push(output.into());

    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    run_or_throw(
        &cfg.media.ffmpeg.clone(),
        &arg_refs,
        &RunOptions {
            timeout_ms: 60 * 60 * 1000,
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.message)?;

    Ok(RenderResult {
        file: output.to_string(),
        duration_sec: duration,
        width,
        height,
    })
}

/// Render the long-form cut: the full source, loudness-normalised.
pub async fn render_long(
    input: &str,
    output: &str,
    opts: &crate::api::pipeline::captions::CaptionCueOptions,
) -> Result<RenderResult, String> {
    let cfg = config();
    let mut filters: Vec<String> = Vec::new();
    if let Some(subtitle) = opts.subtitle_file.as_ref() {
        if Path::new(subtitle).exists() {
            filters.push(format!(
                "[0:v]subtitles=filename='{}'[vout]",
                escape_filter_path(subtitle)
            ));
        } else {
            filters.push("[0:v]format=yuv420p[vout]".to_string());
        }
    } else {
        filters.push("[0:v]format=yuv420p[vout]".to_string());
    }

    let mut args: Vec<String> = vec![
        "-v".into(),
        "error".into(),
        "-y".into(),
        "-i".into(),
        input.into(),
        "-filter_complex".into(),
        filters.join(";"),
        "-map".into(),
        "[vout]".into(),
    ];

    if has_audio_stream(input).await {
        args.push("-map".into());
        args.push("0:a:0".into());
        args.push("-af".into());
        args.push(format!(
            "loudnorm=I={}:TP={}:LRA=11,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo",
            cfg.media.loudness_lufs, cfg.media.loudness_tp
        ));
    }

    args.push("-c:v".into());
    args.push("libx264".into());
    args.push("-preset".into());
    args.push("veryfast".into());
    args.push("-crf".into());
    args.push("22".into());
    args.push("-profile:v".into());
    args.push("high".into());
    args.push("-pix_fmt".into());
    args.push("yuv420p".into());
    args.push("-movflags".into());
    args.push("+faststart".into());
    if has_audio_stream(input).await {
        args.push("-c:a".into());
        args.push("aac".into());
        args.push("-b:a".into());
        args.push("192k".into());
        args.push("-ac".into());
        args.push("2".into());
    }
    args.push(output.into());

    let arg_refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    run_or_throw(
        &cfg.media.ffmpeg.clone(),
        &arg_refs,
        &RunOptions {
            timeout_ms: 4 * 60 * 60 * 1000,
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.message)?;

    let dur = duration_of(input).await;
    Ok(RenderResult {
        file: output.to_string(),
        duration_sec: dur,
        width: 0,
        height: 0,
    })
}

async fn duration_of(input: &str) -> f64 {
    crate::api::ffmpeg::probe(input)
        .await
        .map(|p| p.duration_sec)
        .unwrap_or(0.0)
}

/// Grab a poster frame.
pub async fn render_thumbnail(input: &str, output: &str, at_sec: f64) -> Result<String, String> {
    let ffmpeg = config().media.ffmpeg.clone();
    let at = format!("{}", at_sec.max(0.0));
    run_or_throw(
        &ffmpeg,
        &[
            "-v",
            "error",
            "-y",
            "-ss",
            &at,
            "-i",
            input,
            "-frames:v",
            "1",
            "-q:v",
            "3",
            output,
        ],
        &RunOptions {
            timeout_ms: 5 * 60 * 1000,
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.message)?;
    Ok(output.to_string())
}
