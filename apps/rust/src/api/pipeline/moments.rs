//! Clip picking — a faithful port of `apps/api/src/pipeline/moments.ts`.
//!
//! The arithmetic is reproduced exactly, so the Rust engine selects the same
//! moments as the TypeScript one for the same source video.

use std::path::Path;

use crate::api::ffmpeg::{probe, run, run_or_throw, RunOptions};
use crate::api::config::config;

#[derive(Debug, Clone)]
pub struct MomentOptions {
    pub count: usize,
    pub target_sec: f64,
    pub min_sec: f64,
    pub max_sec: f64,
    pub scene_threshold: f64,
    pub min_gap_sec: f64,
}

impl Default for MomentOptions {
    fn default() -> Self {
        MomentOptions {
            count: 3,
            target_sec: 30.0,
            min_sec: 12.0,
            max_sec: 60.0,
            scene_threshold: 0.3,
            min_gap_sec: 4.0,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Moment {
    pub start_sec: f64,
    pub end_sec: f64,
    pub score: f64,
    pub reasons: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct AudioProfile {
    /// RMS energy per analysis window (100 ms).
    pub energy: Vec<f64>,
    /// True where the window looks like speech.
    pub speech: Vec<bool>,
    pub window_sec: f64,
    pub noise_floor: f64,
    pub speech_floor: f64,
}

/// Decode the audio track to mono 16 kHz PCM and profile it.
pub async fn profile_audio(file: &str, tmp_dir: &Path) -> Result<AudioProfile, String> {
    let raw = tmp_dir.join("audio.pcm");
    let ffmpeg = config().media.ffmpeg.clone();
    let raw_arg = raw.to_string_lossy().to_string();
    run_or_throw(
        &ffmpeg,
        &[
            "-v",
            "error",
            "-y",
            "-i",
            file,
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "s16le",
            "-acodec",
            "pcm_s16le",
            &raw_arg,
        ],
        &RunOptions {
            timeout_ms: 20 * 60 * 1000,
            ..Default::default()
        },
    )
    .await
    .map_err(|e| e.message)?;

    let buf = std::fs::read(&raw).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_file(&raw);

    let window_sec = 0.1f64;
    let samples_per_window = (16000.0 * window_sec).round() as usize;
    let total = buf.len() / 2;
    let mut energy = Vec::new();

    let mut i = 0usize;
    while i + 1 < total {
        let end = (i + samples_per_window).min(total);
        let mut sum = 0.0f64;
        for j in i..end {
            let offset = j * 2;
            let v = i16::from_le_bytes([buf[offset], buf[offset + 1]]) as f64 / 32768.0;
            sum += v * v;
        }
        energy.push((sum / end.saturating_sub(i).max(1) as f64).sqrt());
        i += samples_per_window;
    }

    let mut sorted = energy.clone();
    sorted.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let pct = |p: f64| -> f64 {
        if sorted.is_empty() {
            return 0.0;
        }
        let idx = ((sorted.len() as f64) * p).floor() as usize;
        sorted[idx.min(sorted.len() - 1)]
    };
    let noise_floor = pct(0.2);
    let speech_floor = pct(0.7);

    let speech = energy
        .iter()
        .map(|e| *e > (noise_floor * 2.2).max(0.008) && *e > speech_floor * 0.45)
        .collect();

    Ok(AudioProfile {
        energy,
        speech,
        window_sec,
        noise_floor,
        speech_floor,
    })
}

/// Timestamps (seconds) where the picture cuts hard.
pub async fn detect_scene_cuts(file: &str, threshold: f64) -> Vec<f64> {
    let ffmpeg = config().media.ffmpeg.clone();
    let filter = format!("select='gt(scene,{threshold})',showinfo");
    let res = run(
        &ffmpeg,
        &[
            "-v",
            "info",
            "-i",
            file,
            "-filter:v",
            &filter,
            "-f",
            "null",
            "-",
        ],
        &RunOptions {
            timeout_ms: 30 * 60 * 1000,
            ..Default::default()
        },
    )
    .await;

    let stderr = match res {
        Ok(r) => r.stderr,
        Err(e) => e.result.stderr,
    };

    let mut cuts = Vec::new();
    let bytes = stderr.as_bytes();
    let needle = b"pts_time:";
    let mut start = 0usize;
    while let Some(pos) = stderr[start..].find("pts_time:") {
        let mut i = start + pos + needle.len();
        let num_start = i;
        while i < bytes.len() && bytes[i].is_ascii_digit() {
            i += 1;
        }
        if i == num_start {
            start = i;
            continue;
        }
        if i < bytes.len() && bytes[i] == b'.' {
            let frac_start = i + 1;
            let mut j = frac_start;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if j > frac_start {
                i = j;
            }
        }
        if let Ok(t) = stderr[num_start..i].parse::<f64>() {
            cuts.push(t);
        }
        start = i;
    }
    cuts.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    cuts
}

fn norm(v: f64, max: f64) -> f64 {
    if max <= 0.0 {
        return 0.0;
    }
    (v / max).max(0.0).min(1.0)
}

/// Score a candidate window.
fn score_window(
    start: f64,
    end: f64,
    audio: &AudioProfile,
    cuts: &[f64],
) -> (f64, Vec<String>) {
    let w0 = (start / audio.window_sec).floor() as usize;
    let w1 = (end / audio.window_sec).ceil().min(audio.energy.len() as f64) as usize;
    let mut reasons: Vec<String> = Vec::new();

    if w1 <= w0 {
        return (0.0, vec!["empty window".to_string()]);
    }

    let mut speech_count = 0usize;
    let mut sum = 0.0f64;
    let mut sum_sq = 0.0f64;
    let mut max_e = 0.0f64;
    for i in w0..w1 {
        let e = audio.energy.get(i).copied().unwrap_or(0.0);
        if audio.speech.get(i).copied().unwrap_or(false) {
            speech_count += 1;
        }
        sum += e;
        sum_sq += e * e;
        max_e = max_e.max(e);
    }
    let n = (w1 - w0) as f64;
    let speech_ratio = speech_count as f64 / n;
    let mean = sum / n;
    let variance = (sum_sq / n - mean * mean).max(0.0);
    let dynamics = norm(variance.sqrt(), 0.22);

    let in_window_cuts = cuts.iter().filter(|c| **c >= start && **c < end).count() as f64;
    let cut_per_min = norm(in_window_cuts / ((end - start) / 60.0), 12.0);

    // A cold open is better when the clip starts right after a short pause.
    let headroom = 12usize.min(w1 - w0);
    let mut silence_run = 0usize;
    let mut quiet_lead = 0usize;
    for i in w0..(w0 + headroom) {
        if audio.speech.get(i).copied().unwrap_or(false) {
            silence_run = 0;
            quiet_lead = i - w0;
            break;
        }
        silence_run += 1;
    }
    let cold_open = if silence_run > 0 {
        1.0
    } else {
        norm(quiet_lead as f64 / 12.0, 1.0)
    };

    let presence = norm(mean, (0.05f64).max(audio.speech_floor));

    let score = 0.30 * speech_ratio
        + 0.20 * dynamics
        + 0.15 * cut_per_min
        + 0.18 * cold_open
        + 0.17 * presence;

    if speech_ratio > 0.55 {
        reasons.push(format!("dense speech ({}%)", (speech_ratio * 100.0).round()));
    }
    if dynamics > 0.45 {
        reasons.push("high dynamic range".to_string());
    }
    if cut_per_min > 0.35 {
        reasons.push("good visual pace".to_string());
    }
    if cold_open > 0.6 {
        reasons.push("clean cold open".to_string());
    }
    if presence > 0.5 {
        reasons.push("strong audio presence".to_string());
    }

    let _ = max_e;
    (score, reasons)
}

/// Snap a cut point to the quietest 100 ms window within ±`radius` seconds.
fn snap_to_quiet(audio: &AudioProfile, t: f64, radius: f64) -> f64 {
    let centre = (t / audio.window_sec).round() as i64;
    let span = (radius / audio.window_sec).round() as i64;
    let mut best = centre;
    let mut best_e = f64::INFINITY;
    let len = audio.energy.len() as i64;
    let mut i = (centre - span).max(0);
    while i <= (centre + span).min(len - 1) {
        let e = audio.energy.get(i as usize).copied().unwrap_or(0.0);
        if e < best_e {
            best_e = e;
            best = i;
        }
        i += 1;
    }
    best as f64 * audio.window_sec
}

/// Pick the strongest moments out of a source video.
pub async fn pick_moments(file: &str, opts: &MomentOptions) -> Result<Vec<Moment>, String> {
    let info = probe(file).await.map_err(|e| e.message)?;
    let duration = info.duration_sec;
    if duration <= 0.0 {
        return Ok(Vec::new());
    }

    let tmp_dir = std::env::temp_dir().join(format!("clipforge-moments-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&tmp_dir).map_err(|e| e.to_string())?;

    let result = pick_moments_inner(file, opts, duration, info.has_audio, &tmp_dir).await;
    let _ = std::fs::remove_dir_all(&tmp_dir);
    result
}

async fn pick_moments_inner(
    file: &str,
    o: &MomentOptions,
    duration: f64,
    has_audio: bool,
    tmp_dir: &Path,
) -> Result<Vec<Moment>, String> {
    let audio = if has_audio {
        Some(profile_audio(file, tmp_dir).await?)
    } else {
        None
    };
    let cuts = detect_scene_cuts(file, o.scene_threshold).await;

    let Some(audio) = audio else {
        // Silent source: fall back to evenly spaced windows over the video.
        let mut moments = Vec::new();
        let span = o.max_sec.min(duration);
        let step = duration / (o.count as f64 + 1.0);
        for i in 1..=o.count {
            let s = (duration - span).min(step * i as f64 - span / 2.0);
            moments.push(Moment {
                start_sec: s.max(0.0),
                end_sec: s.max(0.0) + span,
                score: 0.5,
                reasons: vec!["no audio track — evenly spaced".to_string()],
            });
        }
        return Ok(moments);
    };

    let step_sec = (2.0f64).max(o.target_sec / 6.0);
    let len_sec = o.target_sec;
    let mut candidates: Vec<(f64, f64, f64, Vec<String>)> = Vec::new();

    let mut s = 0.0f64;
    while s + o.min_sec <= duration {
        let e = duration.min(s + len_sec);
        if e - s < o.min_sec {
            break;
        }
        let (score, reasons) = score_window(s, e, &audio, &cuts);
        candidates.push((s, e, score, reasons));
        s += step_sec;
    }

    // Stable sort, descending by score — the same order JavaScript's stable
    // `Array.prototype.sort` produces.
    candidates.sort_by(|a, b| {
        b.2.partial_cmp(&a.2).unwrap_or(std::cmp::Ordering::Equal)
    });

    let mut chosen: Vec<Moment> = Vec::new();
    for c in candidates {
        if chosen.len() >= o.count {
            break;
        }
        let clash = chosen.iter().any(|m| {
            c.0 < m.end_sec + o.min_gap_sec && c.1 > m.start_sec - o.min_gap_sec
        });
        if clash {
            continue;
        }

        let mut start = snap_to_quiet(&audio, c.0, 1.5);
        let mut end = snap_to_quiet(&audio, c.1, 1.5);
        if end - start < o.min_sec {
            start = c.0;
            end = duration.min(c.0 + o.min_sec);
        }
        if end - start > o.max_sec {
            end = start + o.max_sec;
        }
        if end <= start {
            continue;
        }

        chosen.push(Moment {
            start_sec: (start * 100.0).round() / 100.0,
            end_sec: (end * 100.0).round() / 100.0,
            score: (c.2 * 1000.0).round() / 1000.0,
            reasons: c.3,
        });
    }

    chosen.sort_by(|a, b| {
        a.start_sec
            .partial_cmp(&b.start_sec)
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    Ok(chosen)
}

/// Estimate how long each clip is, for UI display.
pub fn moment_duration(m: &Moment) -> f64 {
    ((m.end_sec - m.start_sec) * 10.0).round() / 10.0
}
