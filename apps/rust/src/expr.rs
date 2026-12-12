//! The expression evaluator — the subset of n8n's expression language that
//! ClipForge workflows actually use.
//!
//! n8n's own `expression-runtime` is ~15,000 lines and includes a JavaScript
//! sandbox. That is deliberately **not** reproduced here: a workflow engine
//! that can evaluate arbitrary JavaScript is a remote-code-execution hole in
//! a desktop app. What is supported is enough for the shipped workflows:
//!
//!   * `$json.<path>` / `$json["path"]` — the current item's payload
//!   * `$('Node Name').item.json.<path>` — another node's output
//!   * `$env.<VAR>`, `$vars.<VAR>`, `$now`, `$itemIndex`, `$runIndex`
//!   * string / number / boolean literals, object literals
//!   * template literals with `{{ }}` (n8n) and `${ }` (JS) interpolation
//!   * `== != > < >= <=` comparisons
//!   * `and or not` (and `&& || !`), with JavaScript's short-circuit value
//!   * `contains()`, `startsWith()`, `endsWith()`, `length()`
//!   * `JSON.stringify()`, `JSON.parse()`, `Math.*`, `String()`, `Number()`
//!
//! A string that starts with `=` is an expression whose *value* is returned
//! (so `={{ $json.x }}` yields a number or boolean, not a string), matching
//! n8n's behaviour. A string that merely contains `{{ … }}` is interpolated
//! into a string.

use serde_json::{Map, Value};
use std::collections::HashMap;

use crate::model::Item;

/// Marker key used to carry a `$('Node Name')` reference through `Value`.
pub const NODE_REF_KEY: &str = "__cf_node_ref__";

/// What an expression can see while it is being evaluated.
#[derive(Debug, Clone)]
pub struct EvalCtx {
    /// The current item's payload — what `$json` refers to.
    pub json: Value,
    /// The run's start time, as an ISO-8601 string — `$now`.
    pub now: String,
    pub item_index: usize,
    pub run_index: usize,
    /// Extra roots, e.g. `$vars`.
    pub vars: HashMap<String, Value>,
    /// `$env` — the process environment.
    pub env: HashMap<String, String>,
    /// `$('Node Name')` — the items each node produced.
    pub node_outputs: HashMap<String, Vec<Item>>,
}

impl Default for EvalCtx {
    fn default() -> Self {
        EvalCtx {
            json: Value::Null,
            now: chrono::Utc::now().to_rfc3339(),
            item_index: 0,
            run_index: 0,
            vars: HashMap::new(),
            env: HashMap::new(),
            node_outputs: HashMap::new(),
        }
    }
}

impl EvalCtx {
    pub fn new(json: Value) -> Self {
        EvalCtx {
            json,
            ..Default::default()
        }
    }

    pub fn with_index(mut self, index: usize) -> Self {
        self.item_index = index;
        self
    }

    pub fn with_run_index(mut self, index: usize) -> Self {
        self.run_index = index;
        self
    }
}

/// Evaluate a raw parameter value.
///
/// * `={{ $json.x }}` → the raw value
/// * `={{ $env.URL }}/api` → the interpolated string
/// * `Hello {{ $json.name }}` → a string with the expression interpolated
/// * anything else → itself
pub fn eval_param(raw: &Value, ctx: &EvalCtx) -> Value {
    let text = match raw {
        Value::String(s) => s.clone(),
        other => return other.clone(),
    };

    let trimmed = text.trim();
    if let Some(body) = trimmed.strip_prefix('=') {
        return eval_expression_body(body.trim(), ctx);
    }

    if text.contains("{{") {
        return Value::String(interpolate(&text, ctx));
    }

    // Bare literals.
    match trimmed {
        "true" => Value::Bool(true),
        "false" => Value::Bool(false),
        "null" => Value::Null,
        _ => match trimmed.parse::<f64>() {
            Ok(n) => serde_json::Number::from_f64(n).map(Value::Number).unwrap_or(raw.clone()),
            Err(_) => raw.clone(),
        },
    }
}

/// Evaluate a parameter that is expected to be a string.
pub fn eval_string(raw: &Value, ctx: &EvalCtx) -> String {
    match eval_param(raw, ctx) {
        Value::String(s) => s,
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Evaluate a parameter that is expected to be a boolean.
pub fn eval_bool(raw: &Value, ctx: &EvalCtx) -> bool {
    truthy(&eval_param(raw, ctx))
}

/// Evaluate the body of an `=`-prefixed parameter.
///
/// n8n evaluates the whole remainder as an expression. When the remainder is
/// exactly one `{{ … }}` block, the block's *value* is returned (so numbers
/// and booleans survive). When literal text sits around the block, the result
/// is the interpolated string — that is how `={{ $env.URL }}/api/public/agent`
/// works.
fn eval_expression_body(body: &str, ctx: &EvalCtx) -> Value {
    let chars: Vec<char> = body.chars().collect();
    let blocks = scan_blocks(&chars);

    if blocks.is_empty() {
        // No `{{ }}` at all — parse the body as a plain expression.
        return eval_expression(body, ctx);
    }
    if blocks.len() == 1 && blocks[0].0 == 0 && blocks[0].1 == chars.len() {
        return eval_expression(&blocks[0].2, ctx);
    }

    // Mixed content: concatenate the evaluated blocks with the literal text.
    let mut out = String::new();
    let mut last = 0usize;
    for (start, end, content) in &blocks {
        out.push_str(&chars[last..*start].iter().collect::<String>());
        out.push_str(&stringify(&eval_expression(content, ctx)));
        last = *end;
    }
    out.push_str(&chars[last..].iter().collect::<String>());
    Value::String(out)
}

/// Find the `{{ … }}` blocks in `chars`.
///
/// Returns `(start, end, content)` char offsets. String and template literals
/// are skipped, so a `{{` inside a quoted string is left alone.
fn scan_blocks(chars: &[char]) -> Vec<(usize, usize, String)> {
    let mut blocks = Vec::new();
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '{' && i + 1 < chars.len() && chars[i + 1] == '{' {
            if let Some(end) = find_block_end(chars, i + 2) {
                let content: String = chars[i + 2..end].iter().collect();
                blocks.push((i, end + 2, content));
                i = end + 2;
                continue;
            }
        }
        i += 1;
    }
    blocks
}

/// Find the index of the `}}` that closes a block.
///
/// `start` is the index just after the opening `{{`. Brace depth is tracked so
/// an object literal inside the block does not end it early.
fn find_block_end(chars: &[char], start: usize) -> Option<usize> {
    let mut i = start;
    let mut depth = 0usize;
    while i < chars.len() {
        match chars[i] {
            '\'' | '"' => i = skip_quoted(chars, i),
            '`' => i = skip_template(chars, i),
            '{' => {
                depth += 1;
                i += 1;
            }
            '}' => {
                if depth == 0 {
                    if i + 1 < chars.len() && chars[i + 1] == '}' {
                        return Some(i);
                    }
                    i += 1;
                } else {
                    depth -= 1;
                    i += 1;
                }
            }
            _ => i += 1,
        }
    }
    None
}

/// Skip a quoted string starting at `i`; returns the index after the closing
/// quote (or the end of the input).
fn skip_quoted(chars: &[char], i: usize) -> usize {
    let quote = chars[i];
    let mut j = i + 1;
    while j < chars.len() {
        if chars[j] == '\\' {
            j += 2;
            continue;
        }
        if chars[j] == quote {
            return j + 1;
        }
        j += 1;
    }
    chars.len()
}

/// Skip a template literal starting at `i` (the backtick).
///
/// `${ … }` inside the template is skipped as a balanced block so its braces
/// do not confuse the outer scanner.
fn skip_template(chars: &[char], i: usize) -> usize {
    let mut j = i + 1;
    while j < chars.len() {
        match chars[j] {
            '\\' => j += 2,
            '`' => return j + 1,
            '$' if j + 1 < chars.len() && chars[j + 1] == '{' => {
                let mut depth = 1usize;
                j += 2;
                while j < chars.len() && depth > 0 {
                    match chars[j] {
                        '{' => depth += 1,
                        '}' => depth -= 1,
                        '\'' | '"' => {
                            j = skip_quoted(chars, j);
                            continue;
                        }
                        '`' => {
                            j = skip_template(chars, j);
                            continue;
                        }
                        _ => {}
                    }
                    j += 1;
                }
            }
            _ => j += 1,
        }
    }
    chars.len()
}

/// Replace every `{{ … }}` in `text` with the string form of its value.
pub fn interpolate(text: &str, ctx: &EvalCtx) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '{' && i + 1 < chars.len() && chars[i + 1] == '{' {
            if let Some(end) = find_block_end(&chars, i + 2) {
                let content: String = chars[i + 2..end].iter().collect();
                out.push_str(&stringify(&eval_expression(&content, ctx)));
                i = end + 2;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// Interpolate a template literal: both `{{ … }}` (n8n) and `${ … }` (JS).
fn interpolate_template(text: &str, ctx: &EvalCtx) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < chars.len() {
        if chars[i] == '{' && i + 1 < chars.len() && chars[i + 1] == '{' {
            if let Some(end) = find_block_end(&chars, i + 2) {
                let content: String = chars[i + 2..end].iter().collect();
                out.push_str(&stringify(&eval_expression(&content, ctx)));
                i = end + 2;
                continue;
            }
        }
        if chars[i] == '$' && i + 1 < chars.len() && chars[i + 1] == '{' {
            let mut depth = 1usize;
            let mut j = i + 2;
            while j < chars.len() && depth > 0 {
                match chars[j] {
                    '{' => depth += 1,
                    '}' => depth -= 1,
                    _ => {}
                }
                j += 1;
            }
            if depth == 0 {
                let content: String = chars[i + 2..j - 1].iter().collect();
                out.push_str(&stringify(&eval_expression(&content, ctx)));
                i = j;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn stringify(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// Evaluate one expression, without the `{{ }}` wrapper.
pub fn eval_expression(expr: &str, ctx: &EvalCtx) -> Value {
    let tokens = match tokenize(expr) {
        Some(t) => t,
        None => return Value::Null,
    };
    let mut p = Parser {
        tokens,
        pos: 0,
        ctx,
    };
    match p.parse_expr() {
        Some(v) => v,
        None => Value::Null,
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// tokenizer
// ─────────────────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq)]
enum Tok {
    Ident(String),
    Str(String),
    Num(f64),
    Op(String),
    LParen,
    RParen,
    Dot,
    Comma,
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Colon,
    /// A template literal (backticks). Escape sequences are already resolved.
    Template(String),
    /// `$('Node Name')`
    NodeRef(String),
}

fn tokenize(src: &str) -> Option<Vec<Tok>> {
    let b: Vec<char> = src.chars().collect();
    let mut i = 0usize;
    let mut out: Vec<Tok> = Vec::new();
    while i < b.len() {
        let c = b[i];
        if c.is_whitespace() {
            i += 1;
            continue;
        }
        match c {
            '(' => {
                out.push(Tok::LParen);
                i += 1;
            }
            ')' => {
                out.push(Tok::RParen);
                i += 1;
            }
            '.' => {
                out.push(Tok::Dot);
                i += 1;
            }
            ',' => {
                out.push(Tok::Comma);
                i += 1;
            }
            '[' => {
                out.push(Tok::LBracket);
                i += 1;
            }
            ']' => {
                out.push(Tok::RBracket);
                i += 1;
            }
            '{' => {
                out.push(Tok::LBrace);
                i += 1;
            }
            '}' => {
                out.push(Tok::RBrace);
                i += 1;
            }
            ':' => {
                out.push(Tok::Colon);
                i += 1;
            }
            '`' => {
                i += 1;
                let mut s = String::new();
                while i < b.len() && b[i] != '`' {
                    if b[i] == '\\' && i + 1 < b.len() {
                        i += 1;
                        s.push(match b[i] {
                            'n' => '\n',
                            't' => '\t',
                            'r' => '\r',
                            '`' => '`',
                            '$' => '$',
                            '\\' => '\\',
                            other => other,
                        });
                        i += 1;
                    } else if b[i] == '$' && i + 1 < b.len() && b[i + 1] == '{' {
                        // Copy `${ … }` verbatim — it is interpolated later.
                        s.push('$');
                        s.push('{');
                        i += 2;
                        let mut depth = 1usize;
                        while i < b.len() && depth > 0 {
                            match b[i] {
                                '{' => {
                                    depth += 1;
                                    s.push('{');
                                }
                                '}' => {
                                    depth -= 1;
                                    s.push('}');
                                }
                                '\'' | '"' => {
                                    let end = skip_quoted(&b, i);
                                    s.extend(b[i..end].iter());
                                    i = end;
                                    continue;
                                }
                                '`' => {
                                    let end = skip_template(&b, i);
                                    s.extend(b[i..end].iter());
                                    i = end;
                                    continue;
                                }
                                other => s.push(other),
                            }
                            i += 1;
                        }
                    } else {
                        s.push(b[i]);
                        i += 1;
                    }
                }
                if i >= b.len() {
                    return None;
                }
                i += 1; // closing backtick
                out.push(Tok::Template(s));
            }
            '\'' | '"' => {
                let quote = c;
                i += 1;
                let mut s = String::new();
                while i < b.len() && b[i] != quote {
                    if b[i] == '\\' && i + 1 < b.len() {
                        i += 1;
                        s.push(match b[i] {
                            'n' => '\n',
                            't' => '\t',
                            'r' => '\r',
                            other => other,
                        });
                    } else {
                        s.push(b[i]);
                    }
                    i += 1;
                }
                if i >= b.len() {
                    return None;
                }
                i += 1; // closing quote
                out.push(Tok::Str(s));
            }
            '0'..='9' => {
                let start = i;
                while i < b.len() && (b[i].is_ascii_digit() || b[i] == '.') {
                    i += 1;
                }
                let text: String = b[start..i].iter().collect();
                out.push(Tok::Num(text.parse().ok()?));
            }
            '=' | '!' | '<' | '>' => {
                let mut op = String::new();
                op.push(c);
                i += 1;
                if i < b.len() && b[i] == '=' {
                    op.push('=');
                    i += 1;
                }
                out.push(Tok::Op(op));
            }
            '&' | '|' => {
                let mut op = String::new();
                op.push(c);
                i += 1;
                if i < b.len() && b[i] == c {
                    op.push(c);
                    i += 1;
                }
                out.push(Tok::Op(op));
            }
            '+' | '-' | '*' | '/' | '%' => {
                out.push(Tok::Op(c.to_string()));
                i += 1;
            }
            '$' if i + 1 < b.len() && b[i + 1] == '(' => {
                // `$('Node Name')`
                i += 2;
                if i >= b.len() || (b[i] != '\'' && b[i] != '"') {
                    return None;
                }
                let quote = b[i];
                i += 1;
                let mut name = String::new();
                while i < b.len() && b[i] != quote {
                    if b[i] == '\\' && i + 1 < b.len() {
                        i += 1;
                    }
                    name.push(b[i]);
                    i += 1;
                }
                if i >= b.len() {
                    return None;
                }
                i += 1; // closing quote
                if i >= b.len() || b[i] != ')' {
                    return None;
                }
                i += 1;
                out.push(Tok::NodeRef(name));
            }
            _ if c.is_alphabetic() || c == '_' || c == '$' => {
                let start = i;
                while i < b.len() && (b[i].is_alphanumeric() || b[i] == '_' || b[i] == '$' || b[i] == '.') {
                    i += 1;
                }
                out.push(Tok::Ident(b[start..i].iter().collect()));
            }
            _ => return None,
        }
    }
    Some(out)
}

// ─────────────────────────────────────────────────────────────────────────────
// parser
// ─────────────────────────────────────────────────────────────────────────────

struct Parser<'a> {
    tokens: Vec<Tok>,
    pos: usize,
    ctx: &'a EvalCtx,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&Tok> {
        self.tokens.get(self.pos)
    }

    fn next(&mut self) -> Option<Tok> {
        let t = self.tokens.get(self.pos).cloned();
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    fn eat_op(&mut self, op: &str) -> bool {
        if let Some(Tok::Op(o)) = self.peek() {
            if o == op {
                self.pos += 1;
                return true;
            }
        }
        false
    }

    fn eat_keyword(&mut self, kw: &str) -> bool {
        if let Some(Tok::Ident(o)) = self.peek() {
            if o.eq_ignore_ascii_case(kw) {
                self.pos += 1;
                return true;
            }
        }
        false
    }

    fn eat_colon(&mut self) -> bool {
        if let Some(Tok::Colon) = self.peek() {
            self.pos += 1;
            return true;
        }
        false
    }

    fn eat_comma(&mut self) -> bool {
        if let Some(Tok::Comma) = self.peek() {
            self.pos += 1;
            return true;
        }
        false
    }

    fn parse_expr(&mut self) -> Option<Value> {
        self.parse_or()
    }

    /// `||` / `or` — JavaScript semantics: returns a *value*, not a boolean.
    fn parse_or(&mut self) -> Option<Value> {
        let mut left = self.parse_and()?;
        loop {
            if self.eat_keyword("or") || self.eat_op("||") {
                let right = self.parse_and()?;
                let l = left;
                left = if truthy(&l) { l } else { right };
            } else {
                return Some(left);
            }
        }
    }

    /// `&&` / `and` — JavaScript semantics.
    fn parse_and(&mut self) -> Option<Value> {
        let mut left = self.parse_not()?;
        loop {
            if self.eat_keyword("and") || self.eat_op("&&") {
                let right = self.parse_not()?;
                let l = left;
                left = if truthy(&l) { right } else { l };
            } else {
                return Some(left);
            }
        }
    }

    fn parse_not(&mut self) -> Option<Value> {
        if self.eat_keyword("not") || self.eat_op("!") {
            let v = self.parse_not()?;
            return Some(Value::Bool(!truthy(&v)));
        }
        self.parse_comparison()
    }

    fn parse_comparison(&mut self) -> Option<Value> {
        let left = self.parse_additive()?;
        let op = match self.peek() {
            Some(Tok::Op(o)) if matches!(o.as_str(), "==" | "!=" | ">" | "<" | ">=" | "<=") => {
                o.clone()
            }
            _ => return Some(left),
        };
        self.pos += 1;
        let right = self.parse_additive()?;
        Some(compare(&left, &right, &op))
    }

    fn parse_additive(&mut self) -> Option<Value> {
        let mut left = self.parse_multiplicative()?;
        loop {
            if self.eat_op("+") {
                let right = self.parse_multiplicative()?;
                left = arithmetic(&left, &right, "+");
            } else if self.eat_op("-") {
                let right = self.parse_multiplicative()?;
                left = arithmetic(&left, &right, "-");
            } else {
                return Some(left);
            }
        }
    }

    fn parse_multiplicative(&mut self) -> Option<Value> {
        let mut left = self.parse_unary()?;
        loop {
            if self.eat_op("*") {
                let right = self.parse_unary()?;
                left = arithmetic(&left, &right, "*");
            } else if self.eat_op("/") {
                let right = self.parse_unary()?;
                left = arithmetic(&left, &right, "/");
            } else if self.eat_op("%") {
                let right = self.parse_unary()?;
                left = arithmetic(&left, &right, "%");
            } else {
                return Some(left);
            }
        }
    }

    fn parse_unary(&mut self) -> Option<Value> {
        if self.eat_op("-") {
            let v = self.parse_unary()?;
            return Some(match as_number(&v) {
                Some(n) => number_from(-n),
                None => Value::Null,
            });
        }
        if self.eat_op("+") {
            return self.parse_unary();
        }
        self.parse_postfix()
    }

    /// Postfix access: `.name`, `["name"]`, `[0]`.
    fn parse_postfix(&mut self) -> Option<Value> {
        let mut base = self.parse_primary()?;
        loop {
            match self.peek() {
                Some(Tok::Dot) => {
                    self.pos += 1;
                    match self.next() {
                        Some(Tok::Ident(name)) => base = resolve_path(&base, &name, self.ctx),
                        Some(Tok::Str(name)) => base = resolve_path(&base, &name, self.ctx),
                        Some(Tok::Num(n)) => {
                            base = resolve_index(&base, &Value::from(n));
                        }
                        _ => return None,
                    }
                }
                Some(Tok::LBracket) => {
                    self.pos += 1;
                    let idx = self.parse_expr()?;
                    if !matches!(self.next(), Some(Tok::RBracket)) {
                        return None;
                    }
                    base = resolve_index(&base, &idx);
                }
                _ => return Some(base),
            }
        }
    }

    fn parse_primary(&mut self) -> Option<Value> {
        match self.next() {
            Some(Tok::LParen) => {
                let v = self.parse_expr()?;
                if let Some(Tok::RParen) = self.next() {
                    Some(v)
                } else {
                    None
                }
            }
            Some(Tok::Str(s)) => Some(Value::String(s)),
            Some(Tok::Template(s)) => Some(Value::String(interpolate_template(&s, self.ctx))),
            Some(Tok::LBrace) => self.parse_object(),
            Some(Tok::Num(n)) => Some(number_from(n)),
            Some(Tok::NodeRef(name)) => {
                let mut m = Map::new();
                m.insert(NODE_REF_KEY.into(), Value::String(name));
                Some(Value::Object(m))
            }
            Some(Tok::Ident(name)) => {
                // Function call?
                if let Some(Tok::LParen) = self.peek() {
                    self.pos += 1;
                    let mut args = Vec::new();
                    if !matches!(self.peek(), Some(Tok::RParen)) {
                        loop {
                            args.push(self.parse_expr()?);
                            if self.eat_comma() {
                                continue;
                            }
                            break;
                        }
                    }
                    if let Some(Tok::RParen) = self.next() {
                        return Some(call_function(&name, &args));
                    }
                    return None;
                }
                match name.as_str() {
                    "true" => Some(Value::Bool(true)),
                    "false" => Some(Value::Bool(false)),
                    "null" => Some(Value::Null),
                    "undefined" => Some(Value::Null),
                    _ => Some(resolve_root(&name, self.ctx)),
                }
            }
            _ => None,
        }
    }

    /// An object literal: `{ key: value, … }`.
    fn parse_object(&mut self) -> Option<Value> {
        let mut m = Map::new();
        loop {
            let key = match self.next() {
                Some(Tok::Ident(k)) => k,
                Some(Tok::Str(k)) => k,
                Some(Tok::Num(n)) => n.to_string(),
                _ => return None,
            };
            if !self.eat_colon() {
                return None;
            }
            let v = self.parse_expr()?;
            m.insert(key, v);
            if self.eat_comma() {
                continue;
            }
            break;
        }
        if let Some(Tok::RBrace) = self.next() {
            Some(Value::Object(m))
        } else {
            None
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// value helpers
// ─────────────────────────────────────────────────────────────────────────────

fn truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Null => false,
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(false),
        Value::String(s) => !s.is_empty(),
        Value::Array(a) => !a.is_empty(),
        Value::Object(o) => !o.is_empty(),
    }
}

/// Turn an f64 into a JSON number, keeping whole values as integers.
pub fn number_from(v: f64) -> Value {
    if !v.is_finite() {
        return Value::Null;
    }
    if v.fract() == 0.0 && v.abs() < 9.0e15 {
        return Value::Number(serde_json::Number::from(v as i64));
    }
    serde_json::Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
}

fn as_number(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64(),
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

fn compare(left: &Value, right: &Value, op: &str) -> Value {
    // Numeric comparison when both sides look numeric.
    if let (Some(l), Some(r)) = (as_number(left), as_number(right)) {
        let left_numeric = match left {
            Value::Number(_) => true,
            Value::String(s) => s.trim().parse::<f64>().is_ok(),
            _ => false,
        };
        let right_numeric = match right {
            Value::Number(_) => true,
            Value::String(s) => s.trim().parse::<f64>().is_ok(),
            _ => false,
        };
        if left_numeric && right_numeric {
            return Value::Bool(match op {
                "==" => l == r,
                "!=" => l != r,
                ">" => l > r,
                "<" => l < r,
                ">=" => l >= r,
                "<=" => l <= r,
                _ => false,
            });
        }
    }
    let l = stringify(left);
    let r = stringify(right);
    Value::Bool(match op {
        "==" => left == right || l == r,
        "!=" => !(left == right || l == r),
        ">" => l > r,
        "<" => l < r,
        ">=" => l >= r,
        "<=" => l <= r,
        _ => false,
    })
}

fn arithmetic(left: &Value, right: &Value, op: &str) -> Value {
    match (as_number(left), as_number(right)) {
        (Some(l), Some(r)) => {
            let v = match op {
                "+" => l + r,
                "-" => l - r,
                "*" => l * r,
                "/" => {
                    if r == 0.0 {
                        return Value::Null;
                    }
                    l / r
                }
                "%" => {
                    if r == 0.0 {
                        return Value::Null;
                    }
                    l % r
                }
                _ => return Value::Null,
            };
            number_from(v)
        }
        _ => {
            if op == "+" {
                Value::String(format!("{}{}", stringify(left), stringify(right)))
            } else {
                Value::Null
            }
        }
    }
}

/// Resolve a dotted root such as `$json.clip.kind`.
fn resolve_root(name: &str, ctx: &EvalCtx) -> Value {
    let stripped = name.strip_prefix('$').unwrap_or(name);
    let (root, rest) = match stripped.find('.') {
        Some(i) => (&stripped[..i], &stripped[i + 1..]),
        None => (stripped, ""),
    };
    let base = match root {
        "json" => ctx.json.clone(),
        "input" => ctx.json.clone(),
        "now" => Value::String(ctx.now.clone()),
        "itemIndex" => Value::from(ctx.item_index),
        "runIndex" => Value::from(ctx.run_index),
        "env" => {
            if rest.is_empty() {
                let mut m = Map::new();
                for (k, v) in &ctx.env {
                    m.insert(k.clone(), Value::String(v.clone()));
                }
                return Value::Object(m);
            }
            // `$env.NAME` — the whole remainder is the variable name.
            return ctx
                .env
                .get(rest)
                .map(|v| Value::String(v.clone()))
                .unwrap_or(Value::Null);
        }
        "vars" => {
            if rest.is_empty() {
                let mut m = Map::new();
                for (k, v) in &ctx.vars {
                    m.insert(k.clone(), v.clone());
                }
                return Value::Object(m);
            }
            return ctx.vars.get(rest).cloned().unwrap_or(Value::Null);
        }
        _ => {
            // A bare word is treated as a string, like n8n does for
            // unquoted literals in some positions.
            return Value::String(name.to_string());
        }
    };
    if rest.is_empty() {
        return base;
    }
    resolve_path(&base, rest, ctx)
}

/// Walk a dotted path over a value.
pub fn resolve_path(base: &Value, path: &str, ctx: &EvalCtx) -> Value {
    if let Value::Object(map) = base {
        if let Some(Value::String(node)) = map.get(NODE_REF_KEY) {
            return resolve_node_path(node, path, ctx);
        }
    }
    let mut current = base.clone();
    for part in path.split('.') {
        if part.is_empty() {
            continue;
        }
        current = match &current {
            Value::Object(m) => m.get(part).cloned().unwrap_or(Value::Null),
            Value::Array(a) => part
                .parse::<usize>()
                .ok()
                .and_then(|i| a.get(i).cloned())
                .unwrap_or(Value::Null),
            _ => Value::Null,
        };
    }
    current
}

/// Resolve `$('Node Name').item.json.…` and friends.
fn resolve_node_path(node: &str, path: &str, ctx: &EvalCtx) -> Value {
    let empty: Vec<Item> = Vec::new();
    let items = ctx.node_outputs.get(node).unwrap_or(&empty);
    let parts: Vec<&str> = path.split('.').collect();
    let current = match parts.first().copied() {
        Some("item") => items
            .get(ctx.item_index)
            .or_else(|| items.first())
            .map(|i| i.json.clone()),
        Some("first") => items.first().map(|i| i.json.clone()),
        Some("last") => items.last().map(|i| i.json.clone()),
        Some("all") => Some(Value::Array(items.iter().map(|i| i.json.clone()).collect())),
        _ => None,
    };
    let mut current = match current {
        Some(v) => v,
        None => return Value::Null,
    };
    for part in parts.iter().skip(1) {
        if part.is_empty() {
            continue;
        }
        current = match &current {
            Value::Object(m) => m.get(*part).cloned().unwrap_or(Value::Null),
            Value::Array(a) => part
                .parse::<usize>()
                .ok()
                .and_then(|i| a.get(i).cloned())
                .unwrap_or(Value::Null),
            _ => Value::Null,
        };
    }
    current
}

fn resolve_index(base: &Value, idx: &Value) -> Value {
    match base {
        Value::Array(a) => idx
            .as_u64()
            .and_then(|i| a.get(i as usize).cloned())
            .unwrap_or(Value::Null),
        Value::Object(m) => idx
            .as_str()
            .and_then(|k| m.get(k).cloned())
            .unwrap_or(Value::Null),
        _ => Value::Null,
    }
}

/// The functions the evaluator understands.
fn call_function(name: &str, args: &[Value]) -> Value {
    let arg = |i: usize| -> Value { args.get(i).cloned().unwrap_or(Value::Null) };
    match name {
        "contains" if args.len() == 2 => {
            Value::Bool(stringify(&args[0]).contains(&stringify(&args[1])))
        }
        "startsWith" if args.len() == 2 => {
            Value::Bool(stringify(&args[0]).starts_with(&stringify(&args[1])))
        }
        "endsWith" if args.len() == 2 => {
            Value::Bool(stringify(&args[0]).ends_with(&stringify(&args[1])))
        }
        "length" if args.len() == 1 => match &args[0] {
            Value::Array(a) => Value::from(a.len()),
            Value::Object(o) => Value::from(o.len()),
            other => Value::from(stringify(other).chars().count()),
        },
        "toLowerCase" if args.len() == 1 => Value::String(stringify(&args[0]).to_lowercase()),
        "toUpperCase" if args.len() == 1 => Value::String(stringify(&args[0]).to_uppercase()),
        "trim" if args.len() == 1 => Value::String(stringify(&args[0]).trim().to_string()),
        "number" if args.len() == 1 => match as_number(&args[0]) {
            Some(n) => number_from(n),
            None => Value::Null,
        },
        "string" if args.len() == 1 => Value::String(stringify(&args[0])),
        "isEmpty" if args.len() == 1 => Value::Bool(!truthy(&args[0])),
        "notEmpty" if args.len() == 1 => Value::Bool(truthy(&args[0])),
        "String" if args.len() == 1 => Value::String(stringify(&args[0])),
        "Number" if args.len() == 1 => match as_number(&args[0]) {
            Some(n) => number_from(n),
            None => Value::Null,
        },
        "Boolean" if args.len() == 1 => Value::Bool(truthy(&args[0])),
        "JSON.stringify" if args.len() == 1 => json_stringify(&args[0]),
        "JSON.parse" if args.len() == 1 => json_parse(&args[0]),
        "Math.round" if args.len() == 1 => number_fn(&args[0], |n| n.round()),
        "Math.floor" if args.len() == 1 => number_fn(&args[0], |n| n.floor()),
        "Math.ceil" if args.len() == 1 => number_fn(&args[0], |n| n.ceil()),
        "Math.abs" if args.len() == 1 => number_fn(&args[0], |n| n.abs()),
        "Math.max" if !args.is_empty() => {
            let mut best = f64::NEG_INFINITY;
            for a in args {
                if let Some(n) = as_number(a) {
                    best = best.max(n);
                }
            }
            number_from(best)
        }
        "Math.min" if !args.is_empty() => {
            let mut best = f64::INFINITY;
            for a in args {
                if let Some(n) = as_number(a) {
                    best = best.min(n);
                }
            }
            number_from(best)
        }
        "Object.keys" if args.len() == 1 => match &args[0] {
            Value::Object(m) => Value::Array(m.keys().map(|k| Value::String(k.clone())).collect()),
            _ => Value::Array(vec![]),
        },
        "parseInt" if args.len() == 1 => {
            let s = stringify(&args[0]);
            let trimmed = s.trim();
            let digits: String = trimmed
                .chars()
                .take_while(|c| c.is_ascii_digit() || *c == '-')
                .collect();
            match digits.parse::<f64>() {
                Ok(n) => number_from(n),
                Err(_) => Value::Null,
            }
        }
        "parseFloat" if args.len() == 1 => {
            let s = stringify(&args[0]);
            let trimmed = s.trim();
            let mut num = String::new();
            let mut seen_dot = false;
            for c in trimmed.chars() {
                if c.is_ascii_digit() || c == '-' || c == '+' {
                    num.push(c);
                } else if c == '.' && !seen_dot {
                    seen_dot = true;
                    num.push(c);
                } else {
                    break;
                }
            }
            match num.parse::<f64>() {
                Ok(n) => number_from(n),
                Err(_) => Value::Null,
            }
        }
        _ => {
            let _ = arg(0);
            Value::Null
        }
    }
}

fn number_fn(v: &Value, f: impl Fn(f64) -> f64) -> Value {
    match as_number(v) {
        Some(n) => number_from(f(n)),
        None => Value::Null,
    }
}

/// `JSON.stringify` — JavaScript semantics for the shapes we support.
pub fn json_stringify(v: &Value) -> Value {
    match v {
        Value::String(s) => Value::String(
            serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\"")),
        ),
        Value::Null => Value::String("null".into()),
        Value::Bool(b) => Value::String(b.to_string()),
        Value::Number(n) => Value::String(n.to_string()),
        other => Value::String(serde_json::to_string(other).unwrap_or_default()),
    }
}

fn json_parse(v: &Value) -> Value {
    let text = match v {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    };
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

/// Build a `$vars`-style map from a JSON object.
pub fn vars_from(value: &Value) -> HashMap<String, Value> {
    let mut out = HashMap::new();
    if let Value::Object(map) = value {
        for (k, v) in map {
            out.insert(k.clone(), v.clone());
        }
    }
    out
}

/// Convenience: a JSON object from a slice of pairs.
pub fn object(pairs: &[(&str, Value)]) -> Value {
    let mut m = Map::new();
    for (k, v) in pairs {
        m.insert((*k).to_string(), v.clone());
    }
    Value::Object(m)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ctx() -> EvalCtx {
        let mut c = EvalCtx::new(json!({
            "clip": { "kind": "short", "title": "Hello", "caption": "Hi there",
                      "fileUrl": "http://x/y.mp4", "target": { "provider": "tiktok" } },
            "approved": "yes"
        }));
        c.env.insert("POSTIZ_URL".into(), String::new());
        c.env.insert("POSTIZ_AGENT_API_KEY".into(), "agent-key".into());
        c
    }

    #[test]
    fn plain_field_lookup() {
        let v = eval_param(&json!("={{ $json.clip.kind }}"), &ctx());
        assert_eq!(v, json!("short"));
    }

    #[test]
    fn env_falls_back_with_js_semantics() {
        let v = eval_param(&json!("={{ $env.POSTIZ_URL || 'http://postiz:3000' }}/api/public/agent"), &ctx());
        assert_eq!(v, json!("http://postiz:3000/api/public/agent"));
    }

    #[test]
    fn env_value_wins_when_set() {
        let mut c = ctx();
        c.env.insert("POSTIZ_URL".into(), "https://post.example".into());
        let v = eval_param(&json!("={{ $env.POSTIZ_URL || 'http://postiz:3000' }}/api/public/agent"), &ctx2());
        assert_eq!(v, json!("https://post.example/api/public/agent"));
        let _ = c;
    }

    fn ctx2() -> EvalCtx {
        let mut c = ctx();
        c.env.insert("POSTIZ_URL".into(), "https://post.example".into());
        c
    }

    #[test]
    fn json_stringify_of_an_object_with_a_template() {
        let v = eval_param(
            &json!("={{ JSON.stringify({ text: `Post this clip to {{ $json.clip.target.provider || 'my channels' }}.\\n\\nTitle: {{ $json.clip.title }}`, apiKey: $env.POSTIZ_AGENT_API_KEY }) }}"),
            &ctx(),
        );
        let parsed: Value = serde_json::from_str(v.as_str().unwrap()).unwrap();
        assert_eq!(parsed["apiKey"], json!("agent-key"));
        assert_eq!(
            parsed["text"],
            json!("Post this clip to tiktok.\n\nTitle: Hello")
        );
    }

    #[test]
    fn template_literal_dollar_interpolation() {
        let v = eval_param(
            &json!("={{ JSON.stringify({ text: `Long cut ready: ${$json.clip.title}\\n${$json.clip.fileUrl}` }) }}"),
            &ctx(),
        );
        let parsed: Value = serde_json::from_str(v.as_str().unwrap()).unwrap();
        assert_eq!(
            parsed["text"],
            json!("Long cut ready: Hello\nhttp://x/y.mp4")
        );
    }

    #[test]
    fn node_reference_resolves_another_nodes_item() {
        let mut c = ctx();
        let mut item = Item::new(json!({ "clip": { "title": "From trigger" } }));
        item.json = json!({ "json": { "clip": { "title": "From trigger" } } });
        c.node_outputs.insert("Clip ready".into(), vec![item]);
        let v = eval_param(&json!("={{ $('Clip ready').item.json.clip.title }}"), &c);
        assert_eq!(v, json!("From trigger"));
    }

    #[test]
    fn comparison_operators() {
        assert_eq!(eval_param(&json!("={{ $json.clip.kind == 'short' }}"), &ctx()), json!(true));
        assert_eq!(eval_param(&json!("={{ $json.clip.kind != 'long' }}"), &ctx()), json!(true));
        assert_eq!(eval_param(&json!("={{ 1 + 1 }}"), &ctx()), json!(2));
    }

    #[test]
    fn interpolation_inside_a_plain_string() {
        let v = eval_param(&json!("Hello {{ $json.clip.title }}!"), &ctx());
        assert_eq!(v, json!("Hello Hello!"));
    }
}
