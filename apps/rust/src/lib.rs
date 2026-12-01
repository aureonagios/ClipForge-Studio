//! ClipForge Studio — the workflow engine.
//!
//! This crate replaces the n8n runtime with a Rust implementation that speaks
//! the same `/api/v1` contract, so the dashboard's existing n8n integration
//! keeps working without a single change.

pub mod api;
pub mod engine;
pub mod expr;
pub mod model;
pub mod nodes;
pub mod store;

pub use model::{Item, RunStatus, StepRecord, Workflow, WorkflowNode};
