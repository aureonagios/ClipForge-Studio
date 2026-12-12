//! The ClipForge API — a Rust port of the Express app in `apps/api`.
//!
//! The routes, the JSON shapes, the SQLite schema and the environment
//! variables are all reproduced exactly, so the dashboard, the desktop shell
//! and the Android shell cannot tell the two runtimes apart.

pub mod auth;
pub mod config;
pub mod db;
pub mod engines;
pub mod ffmpeg;
pub mod http;
pub mod ids;
pub mod integrations;
pub mod logger;
pub mod orchestrator;
pub mod pipeline;
pub mod queue;
pub mod agent;
pub mod automaton;
pub mod llm;
pub mod routes;
pub mod scheduler;
pub mod social;
pub mod security;
