//! Filter list preprocessor directives (`!#if`, `!#else`, `!#endif`, `!#include`).
//!
//! Lists written for uBlock Origin guard filters with conditions such as
//! `!#if env_chromium` or `!#if !env_mv3`. HormuzBlocker evaluates them as a
//! Chromium MV3 build of uBO would.

/// Tokens that are true for HormuzBlocker. Every other token is false.
/// `ext_ubol` marks filters written for uBlock Origin Lite, which runs under
/// the same declarativeNetRequest constraints as HormuzBlocker.
pub const TRUE_TOKENS: &[&str] = &["env_chromium", "env_mv3", "ext_ublock", "ext_ubol", "cap_user_stylesheet"];

/// What the preprocessor makes of one line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Directive {
    /// A filter line in an active block.
    Active,
    /// A line inside a block whose condition is false.
    Inactive,
    /// A preprocessor line (`!#if`, `!#else`, `!#endif`).
    Control,
    /// `!#include`, which this compiler does not follow.
    Include,
}

/// Tracks nested `!#if` blocks while reading a list line by line.
#[derive(Debug, Default)]
pub struct Preprocessor {
    /// For each open block: (this branch active, any enclosing block inactive).
    stack: Vec<(bool, bool)>,
}

impl Preprocessor {
    pub fn line(&mut self, line: &str) -> Directive {
        let t = line.trim();
        if let Some(expr) = t.strip_prefix("!#if ") {
            let parent_off = self.inactive();
            self.stack.push((eval(expr), parent_off));
            return Directive::Control;
        }
        if t == "!#else" {
            if let Some(top) = self.stack.last_mut() {
                top.0 = !top.0;
            }
            return Directive::Control;
        }
        if t == "!#endif" {
            self.stack.pop();
            return Directive::Control;
        }
        if self.inactive() {
            return Directive::Inactive;
        }
        if t.starts_with("!#include") {
            return Directive::Include;
        }
        Directive::Active
    }

    fn inactive(&self) -> bool {
        self.stack.last().is_some_and(|&(on, parent_off)| !on || parent_off)
    }
}

/// Evaluates a condition: tokens, `!`, `&&`, `||` and parentheses.
pub fn eval(expr: &str) -> bool {
    let tokens = tokenize(expr);
    let mut pos = 0;
    let v = parse_or(&tokens, &mut pos);
    v && pos == tokens.len()
}

fn tokenize(s: &str) -> Vec<String> {
    let mut out = Vec::new();
    let chars: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_whitespace() {
            i += 1;
        } else if (c == '&' || c == '|') && chars.get(i + 1) == Some(&c) {
            out.push(format!("{c}{c}"));
            i += 2;
        } else if c == '!' || c == '(' || c == ')' {
            out.push(c.to_string());
            i += 1;
        } else {
            let start = i;
            while i < chars.len() && (chars[i].is_alphanumeric() || chars[i] == '_') {
                i += 1;
            }
            if i == start {
                i += 1; // skip an unknown character
            }
            out.push(chars[start..i].iter().collect());
        }
    }
    out
}

fn parse_or(t: &[String], pos: &mut usize) -> bool {
    let mut v = parse_and(t, pos);
    while t.get(*pos).map(String::as_str) == Some("||") {
        *pos += 1;
        let r = parse_and(t, pos);
        v = v || r;
    }
    v
}

fn parse_and(t: &[String], pos: &mut usize) -> bool {
    let mut v = parse_not(t, pos);
    while t.get(*pos).map(String::as_str) == Some("&&") {
        *pos += 1;
        let r = parse_not(t, pos);
        v = v && r;
    }
    v
}

fn parse_not(t: &[String], pos: &mut usize) -> bool {
    match t.get(*pos).map(String::as_str) {
        Some("!") => {
            *pos += 1;
            !parse_not(t, pos)
        }
        Some("(") => {
            *pos += 1;
            let v = parse_or(t, pos);
            if t.get(*pos).map(String::as_str) == Some(")") {
                *pos += 1;
            }
            v
        }
        Some(tok) => {
            *pos += 1;
            TRUE_TOKENS.contains(&tok)
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expressions() {
        assert!(eval("env_chromium"));
        assert!(!eval("env_firefox"));
        assert!(eval("!env_firefox"));
        assert!(eval("env_chromium && env_mv3"));
        assert!(!eval("env_chromium && adguard"));
        assert!(eval("env_firefox || ext_ublock"));
        assert!(eval("!(env_firefox || env_safari)"));
        assert!(!eval("false"));
    }

    #[test]
    fn nesting_and_else() {
        let mut p = Preprocessor::default();
        let lines = ["a", "!#if env_firefox", "b", "!#if env_chromium", "c", "!#endif", "!#else", "d", "!#endif", "e"];
        let active: Vec<&str> = lines.iter().copied().filter(|l| p.line(l) == Directive::Active).collect();
        assert_eq!(active, ["a", "d", "e"]);
    }
}
