//! The language-model client.
//!
//! Any OpenAI-compatible endpoint works: OpenAI, Groq, Together, LM Studio,
//! Ollama's `/v1` shim, or a gateway in front of them. The base URL, the key
//! and the model come from the environment, so the same build talks to a
//! cloud model or to a model running on the machine next to the API.

use serde_json::{json, Value};

use super::config::config;

/// The chat client.
pub struct Llm {
    pub base: String,
    pub key: String,
    pub model: String,
    pub client: reqwest::Client,
}

impl Llm {
    pub fn from_config() -> Llm {
        let cfg = config();
        Llm {
            base: cfg.llm.base_url.trim_end_matches('/').to_string(),
            key: cfg.llm.api_key.clone(),
            model: cfg.llm.model.clone(),
            client: reqwest::Client::builder()
                .timeout(std::time::Duration::from_secs(180))
                .build()
                .unwrap_or_default(),
        }
    }

    /// Whether a model is reachable at all.
    ///
    /// A local model needs no key, so a loopback base URL counts as
    /// configured on its own.
    pub fn configured(&self) -> bool {
        if !self.key.is_empty() {
            return true;
        }
        let base = self.base.to_ascii_lowercase();
        base.contains("localhost") || base.contains("127.0.0.1") || base.contains("0.0.0.0")
    }

    /// One completion, with the tools the model may call.
    ///
    /// Returns the assistant message — its text and, when the model wants to
    /// act, its tool calls.
    pub async fn complete(&self, messages: &[Value], tools: &[Value]) -> Result<Value, String> {
        let mut body = json!({
            "model": self.model,
            "messages": messages,
            "temperature": 0.2,
            "stream": false,
        });
        if !tools.is_empty() {
            body["tools"] = Value::Array(tools.to_vec());
            body["tool_choice"] = json!("auto");
        }

        let mut request = self
            .client
            .post(format!("{}/chat/completions", self.base))
            .header("Content-Type", "application/json")
            .json(&body);
        if !self.key.is_empty() {
            request = request.header("Authorization", format!("Bearer {}", self.key));
        }

        let response = request.send().await.map_err(|e| e.to_string())?;
        let status = response.status();
        let text = response.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            return Err(format!("the model answered HTTP {}: {}", status.as_u16(), &text[..text.len().min(300)]));
        }
        let parsed: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
        if parsed
            .get("choices")
            .and_then(|c| c.get(0))
            .and_then(|c| c.get("message"))
            .is_none()
        {
            return Err("the model returned no message".to_string());
        }
        Ok(parsed["choices"][0]["message"].clone())
    }
}

/// A short description of the model, for the status page.
pub fn describe() -> Value {
    let cfg = config();
    let llm = Llm::from_config();
    json!({
        "configured": llm.configured(),
        "model": cfg.llm.model,
        "baseUrl": cfg.llm.base_url,
        "local": !cfg.llm.api_key.is_empty()
            && (cfg.llm.base_url.contains("localhost") || cfg.llm.base_url.contains("127.0.0.1")),
    })
}
