//! The HTML subset of the Bot API. Telegram refuses a message with broken markup, so this does too.

const TAGS: &[&str] = &[
    "a",
    "b",
    "blockquote",
    "code",
    "del",
    "em",
    "i",
    "ins",
    "pre",
    "s",
    "span",
    "strike",
    "strong",
    "tg-emoji",
    "tg-spoiler",
    "u",
];

/// Returns the visible text, or the error text of the Bot API.
pub fn visible_text(html: &str) -> Result<String, String> {
    let mut out = String::new();
    let mut open: Vec<String> = Vec::new();
    let mut rest = html;
    let offset = |rest: &str| html.len() - rest.len();
    while let Some(position) = rest.find(['<', '&']) {
        let (before, tail) = rest.split_at(position);
        out.push_str(before);
        if let Some(tail) = tail.strip_prefix('&') {
            let known = [("lt;", "<"), ("gt;", ">"), ("amp;", "&"), ("quot;", "\"")];
            if let Some((name, text)) = known.iter().find(|(name, _)| tail.starts_with(name)) {
                out.push_str(text);
                rest = tail.get(name.len()..).unwrap_or_default();
            } else if let Some((code, after)) = tail.strip_prefix('#').and_then(|tail| tail.split_once(';')) {
                let number = match code.strip_prefix('x') {
                    Some(hex) => u32::from_str_radix(hex, 16).ok(),
                    None => code.parse().ok(),
                };
                out.extend(number.and_then(char::from_u32));
                rest = after;
            } else {
                out.push('&');
                rest = tail;
            }
            continue;
        }
        let start = offset(tail);
        let Some((tag, after)) = tail.get(1..).and_then(|tail| tail.split_once('>')) else {
            return Err(format!("Bad Request: can't parse entities: Unclosed start tag at byte offset {start}"));
        };
        if let Some(name) = tag.strip_prefix('/') {
            let name = name.trim().to_lowercase();
            match open.pop() {
                Some(expected) if expected == name => {}
                Some(expected) => {
                    return Err(format!("Bad Request: can't parse entities: Unmatched end tag at byte offset {start}, expected \"</{expected}>\", found \"</{name}>\""));
                }
                None => {
                    return Err(format!(
                        "Bad Request: can't parse entities: Unexpected end tag at byte offset {start}"
                    ));
                }
            }
        } else {
            let name = tag.split_whitespace().next().unwrap_or_default().to_lowercase();
            if !TAGS.contains(&name.as_str()) {
                return Err(format!(
                    "Bad Request: can't parse entities: Unsupported start tag \"{name}\" at byte offset {start}"
                ));
            }
            open.push(name);
        }
        rest = after;
    }
    out.push_str(rest);
    match open.pop() {
        Some(name) => {
            Err(format!("Bad Request: can't parse entities: Can't find end tag corresponding to start tag \"{name}\""))
        }
        None => Ok(out),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_reads_tags_and_entities() {
        assert_eq!(visible_text("a <b>1 &lt; 2</b> &#39;x&#x27; & y").as_deref(), Ok("a 1 < 2 'x' & y"));
        assert_eq!(visible_text("<a href=\"https://timba.cc/?a=1&amp;b=2\">go</a>").as_deref(), Ok("go"));
    }

    #[test]
    fn it_refuses_what_telegram_refuses() {
        for text in ["<b>open", "close</b>", "<b><i>x</b></i>", "1 <2> 3", "a < b"] {
            assert!(visible_text(text).is_err(), "{text}");
        }
    }
}
