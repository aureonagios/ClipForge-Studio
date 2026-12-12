//! The job runner — a faithful port of
//! `apps/api/src/pipeline/orchestrator.ts`.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};

use super::config::config;
use super::db::{parse_json, Db};
use super::engines;
use super::ffmpeg::probe;
use super::ids::{new_id, now_iso};
use super::integrations::{N8nIntegration, PublishRequest, PublishTarget};
use super::logger;
use super::pipeline::captions::{self, CaptionCue, CaptionStyle};
use super::pipeline::moments::Moment;
use super::pipeline::render;

/// Everything a run needs from its surroundings.
#[derive(Clone)]
pub struct RunEnv {
    pub db: Arc<Mutex<Db>>,
    pub http: reqwest::Client,
}

/// Pull a short title and caption out of the moment using its own signals.
fn build_copy(moment: &Moment, source_title: &str, index: usize) -> (String, String, Vec<String>) {
    let base = source_title.trim();
    let base = if base.is_empty() { "Untitled" } else { base };
    let mm = (moment.start_sec / 60.0).floor() as i64;
    let ss = (moment.start_sec % 60.0).floor() as i64;
    let stamp = format!("{mm}:{ss:02}");
    let angle = moment
        .reasons
        .first()
        .cloned()
        .unwrap_or_else(|| "highlight".to_string());
    let title = format!("{base} — {angle} @ {stamp}");
    let caption = [
        angle.clone(),
        format!("Moment {} from {base}.", index + 1),
        "Watch the full video for the whole story.".to_string(),
    ]
    .join("\n\n");
    let hashtags = vec![
        "shorts".to_string(),
        "clips".to_string(),
        "viral".to_string(),
        "creator".to_string(),
    ];
    (title, caption, hashtags)
}

fn set_job(env: &RunEnv, job_id: &str, patch: &[(&str, Value)]) {
    let mut sets: Vec<String> = Vec::new();
    let mut values: Vec<rusqlite::types::Value> = Vec::new();
    for (k, v) in patch {
        sets.push(format!("{k} = ?"));
        values.push(to_sql(v));
    }
    sets.push("updated_at = ?".into());
    values.push(rusqlite::types::Value::Text(now_iso()));

    let sql = format!(
        "UPDATE jobs SET {} WHERE id = ?",
        sets.join(", ")
    );
    let job_id_value = job_id.to_string();
    let mut params: Vec<&dyn rusqlite::ToSql> = values.iter().map(|v| v as &dyn rusqlite::ToSql).collect();
    params.push(&job_id_value);
    let guard = match env.db.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    guard.execute(&sql, &params);
}

/// Convert a JSON value into a SQLite value.
fn to_sql(value: &Value) -> rusqlite::types::Value {
    match value {
        Value::Null => rusqlite::types::Value::Null,
        Value::Bool(b) => rusqlite::types::Value::Integer(if *b { 1 } else { 0 }),
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                rusqlite::types::Value::Integer(i)
            } else {
                rusqlite::types::Value::Real(n.as_f64().unwrap_or(0.0))
            }
        }
        Value::String(s) => rusqlite::types::Value::Text(s.clone()),
        other => rusqlite::types::Value::Text(other.to_string()),
    }
}

/// Run one job end to end.
pub async fn run_job(env: RunEnv, job_id: String) {
    if let Err(err) = run_job_inner(&env, &job_id).await {
        logger::error("orchestrator", &format!("job {job_id} failed: {err}"));
        set_job(
            &env,
            &job_id,
            &[
                ("status", json!("failed")),
                ("stage", json!("failed")),
                ("error", json!(err.clone())),
            ],
        );
    }
}

async fn run_job_inner(env: &RunEnv, job_id: &str) -> Result<(), String> {
    let cfg = config();
    let job = {
        let guard = env.db.lock().map_err(|e| e.to_string())?;
        guard.get(
            "SELECT * FROM jobs WHERE id = ?1",
            &[&job_id.to_string()],
        )
    };
    let job = job.ok_or_else(|| format!("job {job_id} not found"))?;

    let source_id = job
        .get("source_id")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let source = {
        let guard = env.db.lock().map_err(|e| e.to_string())?;
        guard.get(
            "SELECT * FROM sources WHERE id = ?1",
            &[&source_id],
        )
    };
    let source = source.ok_or_else(|| format!("source {source_id} not found"))?;
    let file_path = source
        .get("file_path")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    if file_path.is_empty() || !Path::new(&file_path).exists() {
        return Err("source media file is missing on disk".into());
    }

    let params: Value = parse_json(job.get("params").and_then(|v| v.as_str()), json!({}));
    let out_dir = cfg.paths.media.join(job_id);
    std::fs::create_dir_all(&out_dir).map_err(|e| e.to_string())?;

    set_job(
        env,
        job_id,
        &[
            ("status", json!("running")),
            ("stage", json!("probing")),
            ("progress", json!(0.05)),
            ("error", json!(null)),
        ],
    );

    let info = probe(&file_path).await.map_err(|e| e.message)?;
    set_job(env, job_id, &[("stage", json!("selecting moments")), ("progress", json!(0.15))]);

    let engine_pref = params.get("engine").and_then(|v| v.as_str()).unwrap_or("auto");
    let (engine_id, reason) = engines::select_engine(Some(engine_pref)).await;
    logger::info("orchestrator", &format!("job {job_id} using {engine_id} — {reason}"));

    let rel = |p: &PathBuf| -> String {
        p.strip_prefix(&cfg.paths.media)
            .unwrap_or(p)
            .to_string_lossy()
            .to_string()
    };

    let moment_opts = super::pipeline::moments::MomentOptions {
        count: params
            .get("count")
            .and_then(|v| v.as_u64())
            .unwrap_or(super::pipeline::moments::MomentOptions::default().count as u64)
            as usize,
        target_sec: params
            .get("targetSec")
            .and_then(|v| v.as_f64())
            .unwrap_or(super::pipeline::moments::MomentOptions::default().target_sec),
        min_sec: params
            .get("minSec")
            .and_then(|v| v.as_f64())
            .unwrap_or(super::pipeline::moments::MomentOptions::default().min_sec),
        max_sec: params
            .get("maxSec")
            .and_then(|v| v.as_f64())
            .unwrap_or(super::pipeline::moments::MomentOptions::default().max_sec),
        ..Default::default()
    };

    let moments = if engine_id == "digiclip" {
        super::pipeline::moments::pick_moments(&file_path, &moment_opts).await?
    } else {
        super::pipeline::moments::pick_moments(&file_path, &moment_opts).await?
    };
    if moments.is_empty() {
        return Err("no moments found in the source video".into());
    }
    set_job(env, job_id, &[("stage", json!("rendering")), ("progress", json!(0.3))]);

    // Transcript — optional, degrades to "no burned captions".
    let subtitle_file = params
        .get("subtitleFile")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let mut cues: Option<Vec<CaptionCue>> = None;
    if let Some(sub) = subtitle_file.as_ref() {
        cues = captions::transcribe(&file_path, Some(sub), None).await;
    }

    let job_mode = job.get("mode").and_then(|v| v.as_str()).unwrap_or("clips");
    let want_long = params
        .get("generateLong")
        .and_then(|v| v.as_bool())
        .unwrap_or(job_mode == "long" || job_mode == "both");
    let total_units = moments.len() + usize::from(want_long);
    let mut done = 0usize;

    let headline = params
        .get("headline")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let progress_bar = params
        .get("progressBar")
        .and_then(|v| v.as_bool())
        .unwrap_or(true);
    let fit = params
        .get("fit")
        .and_then(|v| v.as_str())
        .unwrap_or("blur")
        .to_string();
    let aspect = params
        .get("aspect")
        .and_then(|v| v.as_str())
        .unwrap_or("9:16")
        .to_string();
    let source_title = source
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    for (i, moment) in moments.iter().enumerate() {
        let base = format!("clip_{:02}", i + 1);
        let out_file = out_dir.join(format!("{base}.mp4"));
        let thumb = out_dir.join(format!("{base}.jpg"));

        let render_opts = render::ShortRenderOptions {
            start_sec: moment.start_sec,
            end_sec: moment.end_sec,
            subtitle_file: None,
            headline: headline.clone(),
            progress_bar,
            logo_file: None,
            width: Some(cfg.media.default_width),
            height: Some(cfg.media.default_height),
            fit: Some(fit.clone()),
            crf: None,
        };
        render::render_short(&file_path, &out_file.to_string_lossy(), &render_opts).await?;

        // Captions are burned in as a second pass when a transcript exists.
        let mut srt_path: Option<String> = None;
        if let Some(all_cues) = cues.as_ref() {
            let clip_cues: Vec<CaptionCue> = all_cues
                .iter()
                .filter(|c| c.end > moment.start_sec && c.start < moment.end_sec)
                .map(|c| CaptionCue {
                    start: (c.start - moment.start_sec).max(0.0),
                    end: (c.end - moment.start_sec).max(0.1),
                    text: c.text.clone(),
                    words: c.words.clone(),
                })
                .collect();
            if !clip_cues.is_empty() {
                let (srt, ass) = captions::write_caption_files(
                    &out_dir.to_string_lossy(),
                    &base,
                    &clip_cues,
                    &CaptionStyle::default(),
                );
                srt_path = Some(srt.clone());
                let burn = render::ShortRenderOptions {
                    subtitle_file: Some(ass),
                    ..render_opts.clone()
                };
                render::render_short(&file_path, &out_file.to_string_lossy(), &burn).await?;
            }
        }

        let _ = render::render_thumbnail(
            &file_path,
            &thumb.to_string_lossy(),
            moment.start_sec + 1.0,
        )
        .await;

        let (title, caption, hashtags) = build_copy(moment, &source_title, i);
        let clip_id = new_id("clip");

        {
            let guard = env.db.lock().map_err(|e| e.to_string())?;
            guard.execute(
                r#"INSERT INTO clips (id, job_id, source_id, kind, aspect, start_sec, end_sec, duration_sec,
                   score, hook, title, caption, hashtags, file_path, thumb_path, srt_path, engine, meta, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19)"#,
                &[
                    &clip_id,
                    &job_id.to_string(),
                    &source_id,
                    &"short",
                    &aspect,
                    &to_sql(&json!(moment.start_sec)),
                    &to_sql(&json!(moment.end_sec)),
                    &to_sql(&json!(((moment.end_sec - moment.start_sec) * 100.0).round() / 100.0)),
                    &to_sql(&json!(moment.score)),
                    &moment.reasons.join(", "),
                    &title,
                    &caption,
                    &serde_json::to_string(&hashtags).unwrap_or_default(),
                    &rel(&out_file),
                    &rel(&thumb),
                    &srt_path.as_ref().map(|s| rel(&PathBuf::from(s))).unwrap_or_default(),
                    &engine_id,
                    &json!({ "reasons": moment.reasons, "captions": if srt_path.is_some() { "burned" } else { "none" } }).to_string(),
                    &now_iso(),
                ],
            );
            // The clip belongs to whoever asked for the job. Without this the
            // clip stays unowned, and an unowned row is shared -- so every
            // person in the studio would see every clip.
            // The clip belongs to whoever asked for the job. Without this the
            // clip stays unowned, and an unowned row is shared -- so every
            // person in the studio would see every clip.
            let owner = super::auth::owner_of(&guard, "job", job_id);
            super::auth::claim(&guard, "clip", &clip_id, owner.as_deref());
        }

        done += 1;
        let progress = 0.3 + 0.6 * (done as f64 / total_units.max(1) as f64);
        set_job(env, job_id, &[("progress", json!(progress))]);
    }

    if want_long {
        let out_file = out_dir.join("longform.mp4");
        let chapter_opts = captions::CaptionCueOptions {
            subtitle_file: None,
            chapters: moments
                .iter()
                .enumerate()
                .map(|(i, m)| captions::Chapter {
                    start_sec: m.start_sec,
                    label: format!("Moment {}", i + 1),
                })
                .collect(),
        };
        render::render_long(&file_path, &out_file.to_string_lossy(), &chapter_opts).await?;
        let (_title, caption, hashtags) = build_copy(&moments[0], &source_title, 0);
        let clip_id = new_id("clip");
        {
            let guard = env.db.lock().map_err(|e| e.to_string())?;
            guard.execute(
                r#"INSERT INTO clips (id, job_id, source_id, kind, aspect, start_sec, end_sec, duration_sec,
                   score, hook, title, caption, hashtags, file_path, engine, meta, created_at)
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17)"#,
                &[
                    &clip_id,
                    &job_id.to_string(),
                    &source_id,
                    &"long",
                    &"16:9",
                    &to_sql(&json!(0)),
                    &to_sql(&json!(info.duration_sec)),
                    &to_sql(&json!(info.duration_sec)),
                    &to_sql(&json!(1)),
                    &"full video",
                    &format!("{source_title} — full cut"),
                    &caption,
                    &serde_json::to_string(&hashtags).unwrap_or_default(),
                    &rel(&out_file),
                    &engine_id,
                    &json!({ "captions": "none" }).to_string(),
                    &now_iso(),
                ],
            );
            let owner = super::auth::owner_of(&guard, "job", job_id);
            super::auth::claim(&guard, "clip", &clip_id, owner.as_deref());
        }
        done += 1;
        let progress = 0.3 + 0.6 * (done as f64 / total_units.max(1) as f64);
        set_job(env, job_id, &[("progress", json!(progress))]);
    }

    set_job(
        env,
        job_id,
        &[
            ("status", json!("done")),
            ("stage", json!("complete")),
            ("progress", json!(1)),
        ],
    );

    // Hand the finished clips to the workflow engine.
    let clips = {
        let guard = env.db.lock().map_err(|e| e.to_string())?;
        guard.all(
            "SELECT id, file_path, title, caption, kind FROM clips WHERE job_id = ?1",
            &[&job_id.to_string()],
        )
    };
    for c in clips {
        let file_path = c.get("file_path").and_then(|v| v.as_str()).unwrap_or_default();
        let payload = json!({
            "clipId": c.get("id"),
            "title": c.get("title"),
            "caption": c.get("caption"),
            "fileUrl": format!("{}/media/{file_path}", super::config::clipforge_url()),
            "kind": c.get("kind"),
            "jobId": job_id,
        });
        N8nIntegration::on_clip_ready(&env.http, &payload).await;
    }

    Ok(())
}

/// The publish payload a clip row produces.
pub fn publish_request(
    clip: &Value,
    provider: &str,
    integration_id: &str,
    account: Option<&str>,
    scheduled_at: Option<&str>,
) -> PublishRequest {
    let hashtags = parse_json(
        clip.get("hashtags").and_then(|v| v.as_str()),
        Vec::<String>::new(),
    );
    PublishRequest {
        clip_id: clip.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        file_url: format!(
            "{}/media/{}",
            super::config::clipforge_url(),
            clip.get("file_path").and_then(|v| v.as_str()).unwrap_or_default()
        ),
        title: clip.get("title").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        caption: clip.get("caption").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        hashtags,
        target: PublishTarget {
            provider: provider.to_string(),
            integration_id: integration_id.to_string(),
            account: account.map(|s| s.to_string()),
        },
        publish_at: scheduled_at.map(|s| s.to_string()),
        kind: clip.get("kind").and_then(|v| v.as_str()).map(|s| s.to_string()),
    }
}
